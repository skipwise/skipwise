import type { Check } from "./config.ts"
import { git } from "./git.ts"
import { matches, type Plan } from "./planner.ts"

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
export function groups(items: string[], perJob: number): string[] {
  const out: string[] = []
  for (let i = 0; i < items.length; i += perJob) {
    out.push(items.slice(i, i + perJob).join(" "))
  }
  return out
}

/** The items each item check runs here, by check. */
export function ranItems(plan: Plan): Record<string, string[]> {
  const ran = plan.checks.flatMap((c) =>
    c.items === undefined
      ? []
      : [[c.name, c.items.filter((i) => i.run).map((i) => i.name)] as const]
  )
  return Object.fromEntries(ran)
}
