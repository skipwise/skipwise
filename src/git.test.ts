import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { readChanges } from "./git.ts"
import { shallowRepo } from "./test-repo.ts"

test("fetches the missing commits of a push and lists changed files", () => {
  const { clone, first, second } = shallowRepo()
  const range = {
    fetch: [first, second],
    depth: 1,
    base: first,
    head: second,
    hintCommit: second,
    configFrom: first,
  }
  const { files, message } = readChanges(range, clone)
  assert.deepEqual(files, ["a.txt", "b.txt"])
  assert.match(message, /Skipwise-Run: docs/)
})

test("fetches the parent of a merge-style head", () => {
  const { clone, second } = shallowRepo()
  const range = {
    fetch: [second],
    depth: 2,
    base: `${second}^1`,
    head: second,
    hintCommit: second,
    configFrom: `${second}^1`,
  }
  assert.deepEqual(readChanges(range, clone).files, ["a.txt", "b.txt"])
})

test("throws when a commit cannot be fetched", () => {
  const { clone, second } = shallowRepo()
  const missing = "d".repeat(40)
  const range = {
    fetch: [missing],
    depth: 1,
    base: missing,
    head: second,
    hintCommit: second,
    configFrom: missing,
  }
  assert.throws(() => readChanges(range, clone))
})

test("does not fetch when the commits are already there", () => {
  const { clone, first, second } = shallowRepo()
  readChanges(
    {
      fetch: [first],
      depth: 1,
      base: first,
      head: second,
      hintCommit: second,
      configFrom: first,
    },
    clone
  )
  rmSync(join(clone, "..", "origin"), { recursive: true })
  const range = {
    fetch: [first, second],
    depth: 1,
    base: first,
    head: second,
    hintCommit: second,
    configFrom: first,
  }
  assert.deepEqual(readChanges(range, clone).files, ["a.txt", "b.txt"])
})
