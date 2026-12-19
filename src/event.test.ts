import assert from "node:assert/strict"
import { test } from "node:test"

import { hintStage, parseHint, pickStage } from "./event.ts"

const A = "a".repeat(40)
const B = "b".repeat(40)
const M = "c".repeat(40)

function pr(draft: unknown) {
  return { pull_request: { draft, head: { sha: B } } }
}

function push(ref: string, before = A, after = B) {
  return { ref, before, after, repository: { default_branch: "main" } }
}

test("a pull request, draft or not, is quick and diffs the merge commit", () => {
  for (const draft of [true, false, undefined]) {
    assert.deepEqual(pickStage("pull_request", pr(draft), M), {
      stage: "quick",
      why: "pull request",
      range: {
        fetch: [M],
        depth: 2,
        base: `${M}^1`,
        head: M,
        hintCommit: B,
        configFrom: `${M}^1`,
      },
    })
  }
})

test("push to a side branch is quick and diffs before..after", () => {
  assert.deepEqual(pickStage("push", push("refs/heads/fix"), ""), {
    stage: "quick",
    why: "push to a branch",
    range: {
      fetch: [A, B],
      depth: 1,
      base: A,
      head: B,
      hintCommit: B,
      configFrom: "refs/heads/main",
    },
  })
})

test("push to the default branch is final and keeps before..after for its items", () => {
  const stage = pickStage("push", push("refs/heads/main"), "")
  assert.equal(stage.stage, "final")
  assert.equal(stage.why, "push to the default branch")
  assert.deepEqual(stage.range && [stage.range.base, stage.range.head], [A, B])
})

test("final: default branch, merge queue, other events", () => {
  const cases: [string, unknown, RegExp][] = [
    ["push", push("refs/heads/main"), /default branch/],
    ["push", push("refs/tags/v1"), /not to a branch/],
    ["push", push("refs/heads/new", "0".repeat(40)), /new branch/],
    ["merge_group", {}, /merge queue/],
    ["workflow_dispatch", {}, /"workflow_dispatch"/],
  ]
  for (const [name, event, why] of cases) {
    const stage = pickStage(name, event, M)
    assert.equal(stage.stage, "final")
    assert.match(stage.why, why)
  }
})

test("fail open: unreadable events are final", () => {
  const cases: [string, unknown, string][] = [
    ["pull_request", null, M],
    ["pull_request", pr(true), "--upload-pack=x"],
    ["pull_request", { pull_request: {} }, M],
    ["push", push("refs/heads/fix", "-x"), ""],
    ["push", { ...push("refs/heads/fix"), deleted: true }, ""],
    ["push", "nope", ""],
  ]
  for (const [name, event, sha] of cases) {
    assert.equal(pickStage(name, event, sha).stage, "final")
  }
})

test("hint comes from the last Skipwise-Run line", () => {
  assert.deepEqual(parseHint("fix typo\n\nSkipwise-Run: style, types\n"), [
    "style",
    "types",
  ])
  assert.deepEqual(parseHint("x\n\nskipwise-run: docs\nSkipwise-Run: style"), [
    "style",
  ])
  assert.deepEqual(parseHint("x\n\nSkipwise-Run: a b,c ,  d\t e\n"), [
    "a",
    "b",
    "c",
    "d",
    "e",
  ])
  assert.deepEqual(parseHint("x\n\nSkipwise-Run: ,\n"), [])
  assert.equal(parseHint("fix typo\n\nsee Skipwise-Run: style"), undefined)
  assert.equal(parseHint(""), undefined)
})

test("+full is kept apart from the hint and makes a re-run final", () => {
  const stage = pickStage("pull_request", pr(false), M)
  const message = "x\n\nSkipwise-Run: style +full"
  const quick = hintStage(stage, { message })
  assert.equal(quick.final, false)
  if (!quick.final) {
    assert.deepEqual(quick.hint, ["style"])
    assert.equal(quick.full, true)
  }
  assert.equal(hintStage(stage, { message }, 2).final, true)
  const plain = hintStage(stage, { message: "x\n\nSkipwise-Run: style" }, 2)
  assert.equal(plain.final, false)
  if (!plain.final) assert.equal(plain.full, false)
  assert.equal(
    hintStage(stage, { message: "x\n\nSkipwise-Run: +full" }, Number.NaN).final,
    false
  )
})

test("key=value words are vars, kept apart from the hint, and kept on the +full re-run", () => {
  const stage = pickStage("pull_request", pr(false), M)
  const message = "x\n\nSkipwise-Run: test runner=big +full shards=4"
  const quick = hintStage(stage, { message })
  assert.equal(quick.final, false)
  if (!quick.final) {
    assert.deepEqual(quick.hint, ["test"])
    assert.deepEqual(quick.vars, ["runner=big", "shards=4"])
  }
  assert.deepEqual(hintStage(stage, { message }, 2), {
    final: true,
    why: "full run asked with +full (attempt 2)",
    vars: ["runner=big", "shards=4"],
  })
  const plain = hintStage(stage, { message: "x" })
  assert.deepEqual(plain, {
    final: true,
    why: "no Skipwise-Run line in the head commit",
  })
})
