import assert from "node:assert/strict"
import { test } from "node:test"

import { parseHint, pickStage } from "./event.ts"

const A = "a".repeat(40)
const B = "b".repeat(40)
const M = "c".repeat(40)

function pr(draft: unknown) {
  return { pull_request: { draft, head: { sha: B } } }
}

function push(ref: string, before = A, after = B) {
  return { ref, before, after, repository: { default_branch: "main" } }
}

test("draft pull request is quick and diffs the merge commit", () => {
  assert.deepEqual(pickStage("pull_request", pr(true), M), {
    stage: "quick",
    why: "draft pull request",
    range: { fetch: [M], depth: 2, base: `${M}^1`, head: M, hintCommit: B },
  })
})

test("a pull request that is not a draft is final", () => {
  for (const draft of [false, undefined, "true"]) {
    assert.equal(pickStage("pull_request", pr(draft), M).stage, "final")
  }
})

test("push to a side branch is quick and diffs before..after", () => {
  assert.deepEqual(pickStage("push", push("refs/heads/fix"), ""), {
    stage: "quick",
    why: "push to a branch",
    range: { fetch: [A, B], depth: 1, base: A, head: B, hintCommit: B },
  })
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
    ["pull_request", { pull_request: { draft: true } }, M],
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
  assert.deepEqual(parseHint("x\n\nSkipwise-Run: ,\n"), [])
  assert.equal(parseHint("fix typo\n\nsee Skipwise-Run: style"), undefined)
  assert.equal(parseHint(""), undefined)
})
