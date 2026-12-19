import { baseName } from "./check-jobs.ts"
import { isRecord } from "./config.ts"
import { itemKey } from "./planner.ts"

// What an item's result is logged as, by the items step; a later run reads
// it from the job's log.
const ITEM = "Skipwise-Item: "
const ITEM_LINE = /^\S+ Skipwise-Item: (.*)$/

type Get = (path: string) => Promise<Response>

/** An item's result in a check job's log: passed or failed, by item. */
type ItemResults = { done: Map<string, boolean>; running: boolean }

export function itemLine(item: string, passed: boolean): string {
  return `${ITEM}${JSON.stringify({ item, passed })}`
}

// Per item, its last result line in the log.
export function readItemLines(log: string): Map<string, boolean> {
  const done = new Map<string, boolean>()
  for (const line of log.split(/\r?\n/)) {
    const json = ITEM_LINE.exec(line)?.[1]
    if (json === undefined) continue
    try {
      const raw: unknown = JSON.parse(json)
      if (
        isRecord(raw) &&
        typeof raw.item === "string" &&
        typeof raw.passed === "boolean"
      ) {
        done.set(raw.item, raw.passed)
      }
    } catch {
      // Not a line the items step printed.
    }
  }
  return done
}

/**
 * The item results an item check logged in one run, read from the logs of
 * its finished jobs (the job named like it or its matrix jobs); running:
 * one of those jobs has not finished.
 */
async function itemResults(
  get: Get,
  jobs: Record<string, unknown>[],
  check: string
): Promise<ItemResults> {
  const own = jobs.filter(
    (j) => typeof j.name === "string" && baseName(j.name) === check
  )
  const finished = own.filter((j) => j.status === "completed")
  const logs = await Promise.all(
    finished.map((j) =>
      get(`/actions/jobs/${String(j.id)}/logs`).then((r) => r.text())
    )
  )
  const done = new Map<string, boolean>()
  for (const log of logs) {
    for (const [item, passed] of readItemLines(log)) {
      // A fail in any job of the run wins over a pass in another.
      done.set(item, (done.get(item) ?? true) && passed)
    }
  }
  return { done, running: finished.length < own.length }
}

/**
 * What one earlier run says about items still undecided (pending, by
 * itemKey): passed, failed, or running there (its plan planned the item,
 * none of the check's jobs logged it yet, and one is still going, in a run
 * older than this one).
 */
export async function earlierItems(
  get: Get,
  jobs: Record<string, unknown>[],
  pending: string[],
  planned: Record<string, string[]>,
  older: boolean
): Promise<{ passed: string[]; failed: string[]; running: string[] }> {
  const found = {
    passed: [] as string[],
    failed: [] as string[],
    running: [] as string[],
  }
  for (const [check, items] of Object.entries(planned)) {
    const keys = items.map((i) => itemKey(check, i))
    if (!keys.some((k) => pending.includes(k))) continue
    const { done, running } = await itemResults(get, jobs, check)
    for (const item of items) {
      const key = itemKey(check, item)
      if (!pending.includes(key)) continue
      const passed = done.get(item)
      if (passed === true) found.passed.push(key)
      if (passed === false) found.failed.push(key)
      if (passed === undefined && running && older) found.running.push(key)
    }
  }
  return found
}

/**
 * Items, by check, that did not pass in a run: failed (a failed line),
 * missing (no line, every job of the check finished) or running (no line
 * yet, a job still going). Each named "<check>: <item>".
 */
export async function itemVerdicts(
  get: Get,
  jobs: Record<string, unknown>[],
  expected: Record<string, string[]>
): Promise<{ failed: string[]; missing: string[]; running: string[] }> {
  const out = {
    failed: [] as string[],
    missing: [] as string[],
    running: [] as string[],
  }
  for (const [check, items] of Object.entries(expected)) {
    if (items.length === 0) continue
    const { done, running } = await itemResults(get, jobs, check)
    for (const item of items) {
      const label = `${check}: ${item}`
      const passed = done.get(item)
      if (passed === false) out.failed.push(label)
      else if (passed === undefined) {
        out[running ? "running" : "missing"].push(label)
      }
    }
  }
  return out
}
