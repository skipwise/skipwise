import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { git as gitIn } from "./git.ts"

// Test helper: a throwaway origin repo and a shallow clone of it.
export function git(cwd: string, ...args: string[]): string {
  return gitIn(cwd, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    ...args,
  ]).trim()
}

// An origin with two commits, and a depth-1 clone like actions/checkout makes.
// files: more files the second commit adds.
export function shallowRepo(
  message = "second\n\nSkipwise-Run: docs",
  files: Record<string, string> = {}
): {
  clone: string
  first: string
  second: string
} {
  const root = mkdtempSync(join(tmpdir(), "skipwise-"))
  const origin = join(root, "origin")
  git(root, "init", "--quiet", "-b", "main", origin)
  writeFileSync(join(origin, "a.txt"), "a")
  git(origin, "add", ".")
  git(origin, "commit", "--quiet", "-m", "first")
  writeFileSync(join(origin, "b.txt"), "b")
  writeFileSync(join(origin, "a.txt"), "a2")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(origin, file)), { recursive: true })
    writeFileSync(join(origin, file), text)
  }
  git(origin, "add", ".")
  git(origin, "commit", "--quiet", "-m", message)
  const clone = join(root, "clone")
  git(root, "clone", "--quiet", "--depth=1", `file://${origin}`, clone)
  return {
    clone,
    first: git(origin, "rev-parse", "HEAD^"),
    second: git(origin, "rev-parse", "HEAD"),
  }
}
