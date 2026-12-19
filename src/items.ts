import type { Check, ConfigResult } from "./config.ts"
import { git } from "./git.ts"
import { itemKey, matches, type Plan } from "./planner.ts"

// An item is a folder name in a matrix value and a space-separated group, so
// it holds no space or comma.
const ITEM = /^[^\s,]+$/

/**
 * Per item check, its items: the folders in the checkout that match one of
 * its `items` patterns and hold a file git tracks, sorted.
 */
export function listItems(cwd: string, checks: Check[]): Map<string, string[]> {
  const lists = new Map<string, string[]>()
  const itemChecks = checks.filter((c) => c.items.length > 0)
  if (itemChecks.length === 0) return lists
  const folders = new Set<string>()
  for (const file of git(cwd, ["ls-files", "-z"]).split("\0")) {
    const parts = file.split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      folders.add(parts.slice(0, i).join("/"))
    }
  }
  const sorted = [...folders].sort()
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

/** The items to run, perJob at a time, each group joined by spaces. */
function groups(items: string[], perJob: number): string[] {
  const out: string[] = []
  for (let i = 0; i < items.length; i += perJob) {
    out.push(items.slice(i, i + perJob).join(" "))
  }
  return out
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

/** Per item check, every item, perJob to a group. */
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
