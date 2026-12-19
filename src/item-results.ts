import { baseName } from "./check-jobs.ts"
import { isRecord } from "./config.ts"

// What an item's result is logged as, by the items step; a later run reads
// it from the job's log.
const ITEM = "Skipwise-Item: "
const ITEM_LINE = /^\S+ Skipwise-Item: (.*)$/

type Get = (path: string) => Promise<Response>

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

// One item's result in a run: a passed or failed line, no line yet while a
// job of its check still runs, or none with every job finished.
export type ItemState = {
  check: string
  item: string
  is: "passed" | "failed" | "running" | "missing"
}

// The item results an item check logged in one run, read from the logs of
// its finished jobs (the job named like it or its matrix jobs); running:
// one of those jobs has not finished. A fail in any job wins.
async function itemResults(
  get: Get,
  jobs: Record<string, unknown>[],
  check: string
): Promise<{ done: Map<string, boolean>; running: boolean }> {
  const own = jobs.filter(
    (j) => typeof j.name === "string" && baseName(j.name) === check
  )
  const finished = own.filter((j) => j.status === "completed")
  // A skipped job has no log; one that can't be read counts as no lines.
  const logs = await Promise.all(
    finished
      .filter((j) => j.conclusion !== "skipped")
      .map((j) =>
        get(`/actions/jobs/${String(j.id)}/logs`).then(
          (r) => r.text(),
          () => ""
        )
      )
  )
  const done = new Map<string, boolean>()
  for (const log of logs) {
    for (const [item, passed] of readItemLines(log)) {
      done.set(item, (done.get(item) ?? true) && passed)
    }
  }
  return { done, running: finished.length < own.length }
}

/** Each wanted item's state in a run, by check, read in parallel. */
export async function itemStates(
  get: Get,
  jobs: Record<string, unknown>[],
  wanted: Map<string, string[]>
): Promise<ItemState[]> {
  const checks = [...wanted].filter(([, items]) => items.length > 0)
  const found = await Promise.all(
    checks.map(async ([check, items]) => {
      const { done, running } = await itemResults(get, jobs, check)
      return items.map((item): ItemState => {
        const passed = done.get(item)
        if (passed !== undefined) {
          return { check, item, is: passed ? "passed" : "failed" }
        }
        return { check, item, is: running ? "running" : "missing" }
      })
    })
  )
  return found.flat()
}
