import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { git, readChanges } from "./git.ts"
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

test("reads git output bigger than 1 MB", () => {
  const dir = mkdtempSync(join(tmpdir(), "skipwise-big-"))
  try {
    git(dir, ["init", "-q"])
    writeFileSync(join(dir, "big.txt"), "x".repeat(2 * 1024 * 1024))
    const blob = git(dir, ["hash-object", "-w", "big.txt"]).trim()
    assert.equal(git(dir, ["cat-file", "-p", blob]).length, 2 * 1024 * 1024)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
