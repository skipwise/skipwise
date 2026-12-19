import type { Check, ConfigResult } from "./config.ts"
import { git } from "./git.ts"
import { itemKey, matches, type Plan } from "./planner.ts"

// An item is a folder name in a matrix value and a space-separated group, so
// it holds no space or comma.
const ITEM = /^[^\s,]+$/

// Every folder that holds one of the files, at any depth.
function foldersOf(files: string[]): Set<string> {
  const folders = new Set<string>()
  for (const file of files) {
    const parts = file.split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      folders.add(parts.slice(0, i).join("/"))
    }
  }
  return folders
}

/**
 * Per item check, its items: the folders in the checkout that match one of
 * its `items` patterns and hold a file git tracks, sorted.
 */
export function listItems(cwd: string, checks: Check[]): Map<string, string[]> {
  const lists = new Map<string, string[]>()
  const itemChecks = checks.filter((c) => c.items.length > 0)
  if (itemChecks.length === 0) return lists
  const files = git(cwd, ["ls-files", "-z"]).split("\0")
  const sorted = [...foldersOf(files)].sort()
  for (const check of itemChecks) {
    const found = sorted.filter((f) => check.items.some((p) => matches(f, p)))
    lists.set(check.name, found)
  }
  return lists
}

/**
 * Each item check's items, listed once for reuse and the plan; undefined
 * when git can't list them, so the plan lists them again and, failing, runs
 * every check.
 */
export function itemLists(
  cwd: string,
  config: ConfigResult
): Map<string, string[]> | undefined {
  try {
    return listItems(cwd, config.ok ? config.checks : [])
  } catch {
    return undefined
  }
}

/**
 * Why an item check can't run: no folder matches it, or a folder name
 * would break its matrix value. Each fails the plan job.
 */
export function itemErrors(lists: Map<string, string[]>): string[] {
  const errors: string[] = []
  for (const [name, items] of lists) {
    if (items.length === 0) {
      errors.push(
        `Check "${name}" has no items: no folder matches its items patterns.`
      )
    }
    const bad = items.find((item) => !ITEM.test(item))
    if (bad !== undefined) {
      errors.push(
        `Check "${name}" has item "${bad}", whose name has a space or comma; rename the folder.`
      )
    }
  }
  return errors
}

// GitHub runs at most this many jobs from one matrix.
const MAX_JOBS = 256

// Items per group: perJob, or more when perJob would need over MAX_JOBS jobs.
function groupSize(count: number, perJob: number): number {
  return Math.max(perJob, Math.ceil(count / MAX_JOBS))
}

/**
 * Per item check, only its items that a changed file touches: one under its
 * folder, or one of the check's shared paths (then every item).
 */
export function changedItems(
  checks: Check[],
  lists: Map<string, string[]>,
  files: string[]
): Map<string, string[]> {
  const folders = foldersOf(files)
  const out = new Map(lists)
  for (const { name, paths } of checks) {
    const items = lists.get(name)
    if (items === undefined) continue
    if (files.some((f) => paths.some((p) => matches(f, p)))) continue
    out.set(
      name,
      items.filter((i) => folders.has(i))
    )
  }
  return out
}

/** The items to run, a group at a time, each group joined by spaces. */
function groups(items: string[], perJob: number): string[] {
  const size = groupSize(items.length, perJob)
  const out: string[] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size).join(" "))
  }
  return out
}

/** Per item check whose groups grew past perJob, a line that says so. */
export function cappedText(
  groupsByCheck: Record<string, string[]>,
  checks: Check[]
): string[] {
  return checks.flatMap(({ name, perJob }) => {
    const count = (groupsByCheck[name] ?? []).reduce(
      (n, group) => n + group.split(" ").length,
      0
    )
    const size = groupSize(count, perJob)
    if (size === perJob) return []
    const jobs = Math.ceil(count / perJob)
    return [
      `${name}: ${count} items run as ${Math.ceil(count / size)} jobs of up to ${size} (perJob ${perJob} would be ${jobs} jobs, over GitHub's ${MAX_JOBS}).`,
    ]
  })
}

// For the summary: why every item runs, and each check whose groups grew
// past perJob.
export function itemNotes(
  groups: Record<string, string[]>,
  checks: Check[],
  everyItem: boolean
): string[] {
  const unsure = "Every item runs: Skipwise could not tell which files changed."
  return [...(everyItem ? [unsure] : []), ...cappedText(groups, checks)]
}

/** Per item check that runs, its items to run here, perJob to a group. */
export function runGroups(
  plan: Plan,
  checks: Check[]
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const { name, run, items } of plan.checks) {
    const check = checks.find((c) => c.name === name)
    if (!run || items === undefined || check === undefined) continue
    const ran = items.filter((i) => i.run).map((i) => i.name)
    out[name] = groups(ran, check.perJob)
  }
  return out
}

/** Per item check, the items given, perJob to a group. */
export function allGroups(
  lists: Map<string, string[]>,
  checks: Check[]
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const check of checks) {
    const items = lists.get(check.name)
    if (items !== undefined) out[check.name] = groups(items, check.perJob)
  }
  return out
}

/** The checks that run here, and each item that runs here by itemKey. */
export function ranUnits(plan: Plan): string[] {
  return plan.checks.flatMap((c) =>
    c.run
      ? [
          c.name,
          ...(c.items ?? [])
            .filter((i) => i.run)
            .map((i) => itemKey(c.name, i.name)),
        ]
      : []
  )
}
