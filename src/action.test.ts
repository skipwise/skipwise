import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { decideRun, summary } from "./action.ts"
import { shallowRepo } from "./test-repo.ts"

const CONFIG = {
  checks: {
    style: { paths: ["*.txt"] },
    docs: { paths: ["*.txt"] },
    build: { paths: ["src/**"] },
  },
}

function draft(head: string) {
  return { pull_request: { draft: true, head: { sha: head } } }
}

// A shallow clone with .skipwise.json and a draft pull request event whose
// head and merge commit are the second commit, unless `sha` says otherwise.
function setup(config: unknown = CONFIG, sha?: string) {
  const repo = shallowRepo()
  if (config !== null) {
    writeFileSync(join(repo.clone, ".skipwise.json"), JSON.stringify(config))
  }
  const head = sha ?? repo.second
  const eventPath = join(repo.clone, "..", "event.json")
  writeFileSync(eventPath, JSON.stringify(draft(head)))
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: head,
  }
  return { clone: repo.clone, env }
}

test("draft pull request plans from the diff and the commit hint", () => {
  const { clone, env } = setup()
  const result = decideRun(env, clone)
  assert.equal(result.why, "draft pull request")
  assert.deepEqual(
    result.plan.checks.map((c) => [c.name, c.run, c.reason]),
    [
      ["style", false, "not in the agent hint"],
      ["docs", true, "a.txt changed"],
      ["build", false, "no matching files changed"],
    ]
  )
})

test("fail open: a missing config runs every job", () => {
  const { clone, env } = setup(null)
  const result = decideRun(env, clone)
  assert.equal(result.plan.runAll, true)
  assert.deepEqual(result.plan.checks, [])
  assert.match(result.why, /\.skipwise\.json could not be read/)
})

test("fail open: a git error runs every check", () => {
  const { clone, env } = setup(CONFIG, "d".repeat(40))
  const result = decideRun(env, clone)
  assert.equal(result.plan.runAll, true)
  assert.match(result.plan.reason ?? "", /skipwise error/)
  assert.deepEqual(
    result.plan.checks.map((c) => c.run),
    [true, true, true]
  )
})

test("fail open: an unreadable event runs every check", () => {
  const { clone, env } = setup()
  const result = decideRun({ ...env, GITHUB_EVENT_PATH: "/nope" }, clone)
  assert.equal(result.plan.runAll, true)
  assert.equal(result.plan.checks.length, 3)
})

test("summary lists each check, its decision and reason", () => {
  const text = summary({
    why: "draft pull request",
    plan: {
      runAll: false,
      checks: [
        { name: "docs", run: true, reason: "a|b.md changed" },
        { name: "build", run: false, reason: "no matching files changed" },
      ],
    },
  })
  assert.equal(
    text,
    [
      "### Skipwise: draft pull request",
      "",
      "| Check | Decision | Reason |",
      "| --- | --- | --- |",
      "| docs | run | a\\|b.md changed |",
      "| build | skip | no matching files changed |",
      "",
    ].join("\n")
  )
})
