import assert from "node:assert/strict"
import { test } from "node:test"

import { jobOutputs, parseJobGraph } from "./job-graph.ts"

test("simple needs", () => {
  const text = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: make
  test:
    needs: build
    steps:
      - run: make test
`
  assert.deepEqual(parseJobGraph(text), [
    { name: "build", needs: [] },
    { name: "test", needs: ["build"] },
  ])
})

test("list and string needs, quotes and comments", () => {
  const text = `jobs:
  # the first job
  a:
    runs-on: x
  "b":
    needs: [a] # after a
  c:
    needs:
      - a
      - 'b'
  d:
    needs:
    - c
    steps:
    - run: echo
  "e #1":
    name: 'Build #1' # quoted
  gate:
    needs: [ a, "b", c, d, "e #1" ]
on: push
`
  assert.deepEqual(parseJobGraph(text), [
    { name: "a", needs: [] },
    { name: "b", needs: ["a"] },
    { name: "c", needs: ["a", "b"] },
    { name: "d", needs: ["c"] },
    { name: "Build #1", needs: [] },
    { name: "gate", needs: ["a", "b", "c", "d", "Build #1"] },
  ])
})

test("a job's name: overrides its id, also in needs", () => {
  const text = `jobs:
  lint:
    name: Lint code
    steps:
      - name: not the job name
        run: npm run lint
  test:
    name: "Unit tests"
    needs: lint
`
  assert.deepEqual(parseJobGraph(text), [
    { name: "Lint code", needs: [] },
    { name: "Unit tests", needs: ["Lint code"] },
  ])
})

test("a matrix job is one node; a name with an expression falls back to the id", () => {
  const text = `jobs:
  test:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
        node: [22, 24]
    runs-on: \${{ matrix.os }}
  e2e:
    name: e2e \${{ matrix.browser }}
    strategy:
      matrix:
        browser: [chrome, firefox]
  gate:
    needs: [test, e2e]
`
  assert.deepEqual(parseJobGraph(text), [
    { name: "test", needs: [] },
    { name: "e2e", needs: [] },
    { name: "gate", needs: ["test", "e2e"] },
  ])
})

test("unparsable files throw", () => {
  const cases = [
    "",
    "on: push\n",
    "jobs: { a: { runs-on: x } }\n",
    "jobs:\n  a:\n    needs: [b\n",
    "jobs:\n  a:\n    needs: missing\n",
    "jobs:\n  a:\n    name: &anchor A\n",
    "jobs:\n  a:\n    name: >\n      folded\n",
    "jobs:\n\ta:\n\t\tneeds: b\n",
    "jobs:\n    a:\n  b:\n",
    "jobs:\n  not a job line\n",
    "jobs:\n  a:\n    name: \"a'\n",
    "jobs:\n  a:\n    name: 'it''s'\n",
    'jobs:\n  a:\n    name: "say \\"hi\\""\n',
    'jobs:\n  a:\n    needs: ["b, c"]\n  b:\n',
  ]
  for (const text of cases) {
    assert.throws(() => parseJobGraph(text), `should throw: ${text}`)
  }
})

test("past the dashboard's limits it throws", () => {
  const jobs = (n: number) =>
    `jobs:\n${Array.from({ length: n }, (_, i) => `  j${i}:\n    runs-on: x\n`).join("")}`
  assert.equal(parseJobGraph(jobs(200)).length, 200)
  assert.throws(() => parseJobGraph(jobs(201)))
  assert.throws(() =>
    parseJobGraph(`jobs:\n  a:\n    name: ${"x".repeat(101)}\n`)
  )
  const many = Array.from({ length: 51 }, (_, i) => `j${i}`)
  assert.throws(() =>
    parseJobGraph(`${jobs(51)}  gate:\n    needs: [${many.join(", ")}]\n`)
  )
})

test("a job's outputs are the keys of its outputs block", () => {
  const text = `jobs:
  plan:
    outputs:
      plan: \${{ steps.s.outputs.plan }}
      # a comment
      build: >-
        \${{ steps.s.outputs.build }}
    steps:
      - id: s
  gate:
    needs: plan
`
  assert.deepEqual(jobOutputs(text, "plan"), ["plan", "build"])
  assert.deepEqual(jobOutputs(text, "gate"), [])
  assert.equal(jobOutputs(text, "nope"), undefined)
})
