import { isRecord } from "./config.ts"

// Commits to fetch and compare: base..head is the change, and the head
// commit's message carries the agent's hint. configFrom: where the config
// that allows the hint's vars is read, a commit or a branch to fetch.
export type Range = {
  fetch: string[]
  depth: number
  base: string
  head: string
  hintCommit: string
  configFrom: string
}

// range on a final stage: a push to the default branch, whose diff picks the
// items to run.
export type Stage =
  | { stage: "final"; why: string; range?: Range }
  | { stage: "quick"; why: string; range: Range }

export const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const NO_COMMIT = /^0+$/

function final(why: string): Stage {
  return { stage: "final", why }
}

function sha(value: unknown): string | undefined {
  return typeof value === "string" && SHA.test(value) ? value : undefined
}

// The pull_request run checks out GitHub's merge commit: its first parent is
// the base branch, so merge^1..merge is exactly what the PR would change.
function pullRequest(event: Record<string, unknown>, merge: string): Stage {
  const pr = isRecord(event.pull_request) ? event.pull_request : {}
  const head = sha(isRecord(pr.head) ? pr.head.sha : undefined)
  const commit = sha(merge)
  if (head === undefined || commit === undefined) {
    return final("pull request commits could not be read")
  }
  return {
    stage: "quick",
    why: "pull request",
    range: {
      fetch: [commit],
      depth: 2,
      base: `${commit}^1`,
      head: commit,
      hintCommit: head,
      configFrom: `${commit}^1`,
    },
  }
}

function push(event: Record<string, unknown>): Stage {
  const { ref } = event
  const repo = isRecord(event.repository) ? event.repository : {}
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) {
    return final("push is not to a branch")
  }
  if (typeof event.before === "string" && NO_COMMIT.test(event.before)) {
    return final("new branch, nothing to compare with")
  }
  const before = sha(event.before)
  const after = sha(event.after)
  if (before === undefined || after === undefined || event.deleted === true) {
    return final("push commits could not be read")
  }
  const range = {
    fetch: [before, after],
    depth: 1,
    base: before,
    head: after,
    hintCommit: after,
    configFrom: `refs/heads/${String(repo.default_branch)}`,
  }
  if (ref === `refs/heads/${String(repo.default_branch)}`) {
    return { stage: "final", why: "push to the default branch", range }
  }
  return { stage: "quick", why: "push to a branch", range }
}

// Only a pull request or a push to a side branch can be quick, and only when
// the head commit has a Skipwise-Run line (the action checks that); anything
// else, including events Skipwise does not know, runs every check.
export function pickStage(
  name: string,
  event: unknown,
  mergeSha: string
): Stage {
  const body = isRecord(event) ? event : {}
  if (name === "pull_request") return pullRequest(body, mergeSha)
  if (name === "push") return push(body)
  if (name === "merge_group") return final("merge queue")
  return final(`event "${name}" runs every check`)
}

// The word on the Skipwise-Run line that asks for the full run once the
// quick run passes.
const FULL = "+full"

// A quick stage stays quick only when the head commit message (from changes,
// undefined when nothing was read) has a Skipwise-Run line; hint is that list
// without "+full" and key=value words, full says whether it had "+full", and
// vars holds the key=value words. attempt is the run's GITHUB_RUN_ATTEMPT: a
// re-run of a "+full" quick run is the full run, and keeps the line's vars
// (same commit).
export function hintStage<T extends { message: string }>(
  stage: Stage,
  changes: T | undefined,
  attempt = 1
):
  | { final: true; why: string; vars?: string[] }
  | {
      final: false
      why: string
      hint: string[]
      full: boolean
      vars: string[]
      changes: T
    } {
  if (stage.stage === "final" || changes === undefined) {
    return { final: true, why: stage.why }
  }
  const line = parseHint(changes.message)
  if (line === undefined) {
    return { final: true, why: "no Skipwise-Run line in the head commit" }
  }
  const full = line.includes(FULL)
  const vars = line.filter((w) => w.includes("="))
  if (full && attempt > 1) {
    return {
      final: true,
      why: `full run asked with ${FULL} (attempt ${attempt})`,
      vars,
    }
  }
  return {
    final: false,
    why: `${stage.why} with a Skipwise-Run line`,
    hint: line.filter((w) => w !== FULL && !w.includes("=")),
    full,
    vars,
    changes,
  }
}

// The last "Skipwise-Run: style,types" line in the commit message; names are
// split by commas, spaces or both.
export function parseHint(message: string): string[] | undefined {
  const line = message.split("\n").findLast((l) => /^skipwise-run:/i.test(l))
  if (line === undefined) return undefined
  return line
    .slice(line.indexOf(":") + 1)
    .split(/[\s,]+/)
    .filter((n) => n !== "")
}
