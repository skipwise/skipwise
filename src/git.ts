import { execFileSync } from "node:child_process"

import type { Range } from "./event.ts"

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function hasCommit(cwd: string, ref: string): boolean {
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    return true
  } catch {
    return false
  }
}

// Fetches only what is missing, using the credentials actions/checkout left
// behind, so no token is needed. Throws when git cannot answer.
export function readChanges(
  range: Range,
  cwd: string
): { files: string[]; message: string } {
  const { base, head, hintCommit } = range
  if (![base, head, hintCommit].every((ref) => hasCommit(cwd, ref))) {
    git(cwd, [
      "fetch",
      "--no-tags",
      "--quiet",
      `--depth=${range.depth}`,
      "origin",
      ...range.fetch,
    ])
  }
  const files = git(cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
  ])
    .split("\0")
    .filter((f) => f !== "")
  const message = git(cwd, ["log", "-1", "--format=%B", hintCommit])
  return { files, message }
}
