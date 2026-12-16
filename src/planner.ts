import { matchesGlob } from "node:path"

import { CONFIG_FILE, type Check, isRecord, parseConfig } from "./config.ts"

type Decision = { name: string; run: boolean; reason: string }

export type Plan = { runAll: boolean; reason?: string; checks: Decision[] }

// Per check, the newest earlier pass on this pull request: its head commit
// and the files changed between the tree it tested and this one.
type Passed = Map<string, { commit: string; files: string[] }>

const RULE_DIRS = [".github/workflows/", ".github/actions/"]

export function runAll(names: string[], reason: string): Plan {
  return {
    runAll: true,
    reason,
    checks: names.map((name) => ({ name, run: true, reason })),
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
}

function isRuleFile(file: string): boolean {
  return file === CONFIG_FILE || RULE_DIRS.some((dir) => file.startsWith(dir))
}

// matchesGlob never lets * or ** match a name starting with a dot, so also
// compare with those dots removed: dotfiles count as matching (unsure = run).
function undot(path: string): string {
  return path.replaceAll(/(^|\/)\./g, "$1")
}

function matches(file: string, pattern: string): boolean {
  return matchesGlob(file, pattern) || matchesGlob(undot(file), undot(pattern))
}

function cleanPath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^(\.\/)+/, "")
}

// Anything malformed means no reuse, so every check decides as without it.
function readPassed(value: unknown): Passed | undefined {
  if (!isRecord(value)) return undefined
  const passed: Passed = new Map()
  for (const [name, entry] of Object.entries(value)) {
    if (
      !isRecord(entry) ||
      typeof entry.commit !== "string" ||
      !isStringList(entry.files)
    ) {
      return undefined
    }
    passed.set(name, {
      commit: entry.commit,
      files: entry.files.map(cleanPath),
    })
  }
  return passed
}

// A check that would run is skipped when it passed earlier on this pull
// request and none of its files, nor any rule file, changed since. Checks it
// needs still run (addNeeds comes after).
function reuse(checks: Check[], decisions: Decision[], passed: Passed): void {
  for (const decision of decisions) {
    const check = checks.find((c) => c.name === decision.name)
    const earlier = passed.get(decision.name)
    if (!decision.run || check === undefined || check.always) continue
    if (earlier === undefined || earlier.files.some(isRuleFile)) continue
    if (earlier.files.some((f) => check.paths.some((p) => matches(f, p)))) {
      continue
    }
    decision.run = false
    decision.reason = `passed on ${earlier.commit.slice(0, 7)}, no matching files changed since`
  }
}

function decide(check: Check, files: string[], hint?: string[]): Decision {
  const { name } = check
  if (check.always) return { name, run: true, reason: "marked always" }
  const matched = files.find((f) => check.paths.some((p) => matches(f, p)))
  if (matched === undefined) {
    return { name, run: false, reason: "no matching files changed" }
  }
  if (hint !== undefined && !hint.includes(name)) {
    return { name, run: false, reason: "not in the agent hint" }
  }
  return { name, run: true, reason: `${matched} changed` }
}

// A check that runs also runs every check it needs, and theirs in turn.
function addNeeds(checks: Check[], decisions: Decision[]): void {
  const byName = new Map(decisions.map((d) => [d.name, d]))
  const needs = new Map(checks.map((c) => [c.name, c.needs]))
  const queue = decisions.filter((d) => d.run).map((d) => d.name)
  while (queue.length > 0) {
    const name = queue.pop() ?? ""
    for (const need of needs.get(name) ?? []) {
      const decision = byName.get(need)
      if (decision === undefined || decision.run) continue
      decision.run = true
      decision.reason = `needed by ${name}`
      queue.push(need)
    }
  }
}

function planQuick(
  changedFiles: unknown,
  hint: unknown,
  checks: Check[],
  names: string[],
  passed: Passed | undefined
): Plan {
  if (!isStringList(changedFiles) || changedFiles.length === 0) {
    return runAll(names, "changed files missing or empty")
  }
  if (hint !== undefined && !isStringList(hint)) {
    return runAll(names, "hint is not a list of check names")
  }
  const unknown = hint?.find((h) => !names.includes(h))
  if (unknown !== undefined) {
    return runAll(names, `unknown check "${unknown}" in hint`)
  }
  const files = changedFiles.map(cleanPath)
  const ruleFile = files.find(isRuleFile)
  if (ruleFile !== undefined) {
    return runAll(names, `${ruleFile} changed (CI or Skipwise config)`)
  }
  const narrow = hint?.length ? hint : undefined
  const decisions = checks.map((c) => decide(c, files, narrow))
  if (passed !== undefined) reuse(checks, decisions, passed)
  addNeeds(checks, decisions)
  return { runAll: false, checks: decisions }
}

// The final stage runs every check, minus reused passes. Reuse needs the
// pull request's changed files, and none of them may be a rule file.
function finalAll(
  checks: Check[],
  names: string[],
  changedFiles: unknown,
  passed: Passed | undefined
): Plan {
  const all = runAll(names, "final stage runs every check")
  if (
    passed === undefined ||
    !isStringList(changedFiles) ||
    changedFiles.some((f) => isRuleFile(cleanPath(f)))
  ) {
    return all
  }
  reuse(checks, all.checks, passed)
  if (all.checks.every((c) => c.run)) return all
  addNeeds(checks, all.checks)
  return { runAll: false, checks: all.checks }
}

// Takes the raw request body; anything it cannot read runs every check.
export function plan(input: unknown): Plan {
  let names: string[] = []
  try {
    const body = isRecord(input) ? input : {}
    const config = parseConfig(body.config)
    if (!config.ok) return runAll(config.names, config.reason)
    names = config.checks.map((c) => c.name)
    const passed = config.reusePassed ? readPassed(body.passed) : undefined
    // With skipOnFinal, the final stage skips by paths like quick, but a hint
    // never narrows it.
    if (body.stage === "final") {
      if (!config.skipOnFinal || body.changedFiles === undefined) {
        return finalAll(config.checks, names, body.changedFiles, passed)
      }
      return planQuick(
        body.changedFiles,
        undefined,
        config.checks,
        names,
        passed
      )
    }
    if (body.stage !== "quick") {
      return runAll(names, `unknown stage "${String(body.stage)}"`)
    }
    return planQuick(body.changedFiles, body.hint, config.checks, names, passed)
  } catch (error) {
    return runAll(names, `planner error: ${String(error)}`)
  }
}
