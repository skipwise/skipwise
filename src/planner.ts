import { matchesGlob } from "node:path"

import {
  CONFIG_FILE,
  type Check,
  type ConfigResult,
  isRecord,
} from "./config.ts"

// adopt: the older run whose still-running job this check takes the result
// of; the gate waits for it.
type Unit = { name: string; run: boolean; reason: string; adopt?: number }

// items: an item check's decision per item, the check runs when one does.
type Decision = Unit & { items?: Unit[] }

// An item's name in the plan (and in passed and the tested line): its check
// and its folder, neither of which may hold a space.
export function itemKey(check: string, item: string): string {
  return `${check} ${item}`
}

// A check as planned: an item becomes a check of its own, with its item
// check in parent.
type Planned = Check & { parent?: string }

// ignored: names in the hint that are not checks.
export type Plan = {
  runAll: boolean
  reason?: string
  checks: Decision[]
  ignored?: string[]
}

// Per check, the newest earlier pass on this pull request: its head commit
// and the files changed between the tree it tested and this one. run: the
// check is still running there, in that older run.
type Passed = Map<string, { commit: string; files: string[]; run?: number }>

// The files that decide how CI runs. workflows: the workflow file that runs
// Skipwise and the local ones it calls; when unknown, every workflow counts.
type Rules = { workflows: string[] | undefined; globs: string[] }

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

function isRuleFile(file: string, rules: Rules): boolean {
  if (file === CONFIG_FILE || file.startsWith(".github/actions/")) return true
  if (rules.globs.some((g) => matches(file, g))) return true
  return rules.workflows === undefined
    ? file.startsWith(".github/workflows/")
    : rules.workflows.includes(file)
}

// matchesGlob never lets * or ** match a name starting with a dot, so also
// compare with those dots removed: dotfiles count as matching (unsure = run).
function undot(path: string): string {
  return path.replaceAll(/(^|\/)\./g, "$1")
}

export function matches(file: string, pattern: string): boolean {
  return matchesGlob(file, pattern) || matchesGlob(undot(file), undot(pattern))
}

function cleanPath(file: string): string {
  return file.replace(/^(\.\/)+/, "")
}

// Anything malformed means no reuse, so every check decides as without it.
function readPassed(value: unknown): Passed | undefined {
  if (!isRecord(value)) return undefined
  const passed: Passed = new Map()
  for (const [name, entry] of Object.entries(value)) {
    if (
      !isRecord(entry) ||
      typeof entry.commit !== "string" ||
      !isStringList(entry.files) ||
      (entry.run !== undefined && !Number.isSafeInteger(entry.run))
    ) {
      return undefined
    }
    const run = typeof entry.run === "number" ? { run: entry.run } : {}
    passed.set(name, {
      commit: entry.commit,
      files: entry.files.map(cleanPath),
      ...run,
    })
  }
  return passed
}

// A check that would run is skipped when it passed earlier on this pull
// request and none of its files, nor any rule file, changed since. Checks it
// needs still run (addNeeds comes after).
function reuse(
  checks: Check[],
  decisions: Decision[],
  passed: Passed,
  rules: Rules
): void {
  const byName = new Map(checks.map((c) => [c.name, c]))
  for (const decision of decisions) {
    const check = byName.get(decision.name)
    const earlier = passed.get(decision.name)
    if (!decision.run || check === undefined || check.always) continue
    if (earlier === undefined) continue
    if (earlier.files.some((f) => isRuleFile(f, rules))) continue
    if (earlier.files.some((f) => check.paths.some((p) => matches(f, p)))) {
      continue
    }
    const commit = earlier.commit.slice(0, 7)
    decision.run = false
    if (earlier.run === undefined) {
      decision.reason = `passed on ${commit}, no matching files changed since`
      continue
    }
    decision.adopt = earlier.run
    decision.reason = `running in run ${earlier.run} on ${commit}, no matching files changed since`
  }
}

export const NOT_CHANGED = "no matching files changed"

// An item skipped because none of its files changed: the summary folds these
// and the plan output leaves them out, so a huge repo stays small.
export const unchanged = (u: Unit) => !u.run && u.reason === NOT_CHANGED

function decide(check: Check, files: string[], hint?: string[]): Decision {
  const { name } = check
  if (check.always) return { name, run: true, reason: "marked always" }
  const matched = files.find((f) => check.paths.some((p) => matches(f, p)))
  if (matched === undefined) {
    return { name, run: false, reason: NOT_CHANGED }
  }
  if (hint !== undefined && !hint.includes(name)) {
    return { name, run: false, reason: "not in the agent hint" }
  }
  return { name, run: true, reason: `${matched} changed` }
}

// A check that runs also runs every check it needs, and theirs in turn.
function addNeeds(checks: Planned[], decisions: Decision[]): void {
  const byName = new Map(decisions.map((d) => [d.name, d]))
  const shown = new Map(checks.map((c) => [c.name, c.parent ?? c.name]))
  const needs = new Map(checks.map((c) => [c.name, c.needs]))
  const queue = decisions.filter((d) => d.run).map((d) => d.name)
  while (queue.length > 0) {
    const name = queue.pop() ?? ""
    for (const need of needs.get(name) ?? []) {
      const decision = byName.get(need)
      if (decision === undefined || decision.run) continue
      decision.run = true
      decision.reason = `needed by ${shown.get(name) ?? name}`
      delete decision.adopt
      queue.push(need)
    }
  }
}

function planQuick(
  changedFiles: unknown,
  hint: string[] | undefined,
  checks: Check[],
  names: string[],
  passed: Passed | undefined,
  rules: Rules
): Plan {
  if (!isStringList(changedFiles) || changedFiles.length === 0) {
    return runAll(names, "changed files missing or empty")
  }
  const files = changedFiles.map(cleanPath)
  const ruleFile = files.find((f) => isRuleFile(f, rules))
  if (ruleFile !== undefined) {
    return runAll(names, `${ruleFile} changed (CI or Skipwise config)`)
  }
  const narrow = hint?.length ? hint : undefined
  const decisions = checks.map((c) => decide(c, files, narrow))
  if (passed !== undefined) reuse(checks, decisions, passed, rules)
  addNeeds(checks, decisions)
  return { runAll: false, checks: decisions }
}

// The final stage runs every check, minus reused passes. Reuse needs the
// pull request's changed files, and none of them may be a rule file.
function finalAll(
  checks: Check[],
  names: string[],
  changedFiles: unknown,
  passed: Passed | undefined,
  rules: Rules
): Plan {
  const all = runAll(names, "final stage runs every check")
  if (
    passed === undefined ||
    !isStringList(changedFiles) ||
    changedFiles.some((f) => isRuleFile(cleanPath(f), rules))
  ) {
    return all
  }
  reuse(checks, all.checks, passed, rules)
  if (all.checks.every((c) => c.run)) return all
  addNeeds(checks, all.checks)
  return { runAll: false, checks: all.checks }
}

// Per item check, its item folders; anything malformed is no items.
function readItems(value: unknown): Map<string, string[]> {
  const lists = new Map<string, string[]>()
  if (!isRecord(value)) return lists
  for (const [name, items] of Object.entries(value)) {
    if (isStringList(items)) lists.set(name, items)
  }
  return lists
}

// Each item of an item check becomes a check of its own: its folder plus
// the check's paths, which every item shares. A check that needs an item
// check needs each of its items.
function expand(checks: Check[], lists: Map<string, string[]>): Planned[] {
  const units = (name: string): string[] => {
    const check = checks.find((c) => c.name === name)
    if (check === undefined || check.items.length === 0) return [name]
    return (lists.get(name) ?? []).map((item) => itemKey(name, item))
  }
  return checks.flatMap((check) => {
    const needs = check.needs.flatMap(units)
    if (check.items.length === 0) return [{ ...check, needs }]
    return (lists.get(check.name) ?? []).map((item) => ({
      ...check,
      name: itemKey(check.name, item),
      parent: check.name,
      paths: [...check.paths, `${item}/**`],
      needs,
      items: [],
    }))
  })
}

// Back to one decision per check: an item check runs when one of its items
// does, and gives that item's reason (or its first item's). An item left out
// of the plan had no changed file.
function fold(
  result: Plan,
  checks: Check[],
  lists: Map<string, string[]>
): Plan {
  const byName = new Map(result.checks.map((d) => [d.name, d]))
  const decisions = checks.map((check): Decision => {
    const { name } = check
    if (check.items.length === 0) {
      return byName.get(name) ?? { name, run: true, reason: "not planned" }
    }
    const items = (lists.get(name) ?? []).map((item) => ({
      run: false,
      reason: NOT_CHANGED,
      ...byName.get(itemKey(name, item)),
      name: item,
    }))
    const shown = items.find((i) => i.run) ?? items[0]
    // Without its list it can't skip safely; an empty list has no item to
    // run (and fails the plan job).
    if (shown === undefined) {
      return lists.has(name)
        ? { name, run: false, reason: "no folder matches its items", items }
        : { name, run: true, reason: "its items were not given", items }
    }
    return { name, run: shown.run, reason: shown.reason, items }
  })
  return { ...result, checks: decisions }
}

// Takes the parsed .skipwise.json and the rest of the input as read; anything
// it cannot read runs every check. items: per item check, its item folders;
// changed: per item check, the ones with a changed file, which alone are
// planned on every stage (a check not in it plans every item).
export function plan(config: ConfigResult, input: unknown): Plan {
  if (!config.ok) return runAll(config.names, config.reason)
  const body = isRecord(input) ? input : {}
  const lists = readItems(body.items)
  const changed = new Map([...lists, ...readItems(body.changed)])
  const units = expand(config.checks, changed)
  return fold(planUnits(config, units, input), config.checks, lists)
}

function planUnits(
  config: ConfigResult & { ok: true },
  checks: Planned[],
  input: unknown
): Plan {
  const names = checks.map((c) => c.name)
  try {
    const body = isRecord(input) ? input : {}
    const passed = config.reusePassed ? readPassed(body.passed) : undefined
    const workflows =
      isStringList(body.workflowFiles) && body.workflowFiles.length > 0
        ? body.workflowFiles.map(cleanPath)
        : undefined
    const rules = { workflows, globs: config.ruleFiles.map(cleanPath) }
    // With skipOnFinal, the final stage skips by paths like quick, but a hint
    // never narrows it.
    if (body.stage === "final") {
      if (!config.skipOnFinal || body.changedFiles === undefined) {
        return finalAll(checks, names, body.changedFiles, passed, rules)
      }
      return planQuick(
        body.changedFiles,
        undefined,
        checks,
        names,
        passed,
        rules
      )
    }
    if (body.stage !== "quick") {
      return runAll(names, `unknown stage "${String(body.stage)}"`)
    }
    const { hint } = body
    if (hint !== undefined && !isStringList(hint)) {
      return runAll(names, "hint is not a list of check names")
    }
    // Unknown names are ignored (the final run is the safety net); with none
    // left, the hint is like an empty Skipwise-Run line.
    const checkNames = config.checks.map((c) => c.name)
    const known = hint?.filter((h) => checkNames.includes(h))
    const ignored = hint?.filter((h) => !checkNames.includes(h)) ?? []
    const narrow = known?.flatMap((h) =>
      checks.filter((c) => (c.parent ?? c.name) === h).map((c) => c.name)
    )
    const result = planQuick(
      body.changedFiles,
      narrow,
      checks,
      names,
      passed,
      rules
    )
    return ignored.length > 0 ? { ...result, ignored } : result
  } catch (error) {
    return runAll(names, `planner error: ${String(error)}`)
  }
}
