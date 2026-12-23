import { setTimeout as sleep } from "node:timers/promises"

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

// GitHub answers some of many log downloads at once with an error, so a few
// go at a time, each asked again LOG_TRIES times in all.
const LOGS_AT_ONCE = 8
const LOG_TRIES = 4
const LOG_RETRY_MS = 500

// A job's log; undefined when GitHub never gave it.
async function readLog(
  get: Get,
  id: string,
  retryMs: number
): Promise<string | undefined> {
  for (let tried = 1; ; tried++) {
    try {
      return await (await get(`/actions/jobs/${id}/logs`)).text()
    } catch {
      if (tried === LOG_TRIES) return undefined
      await sleep(retryMs * 2 ** (tried - 1))
    }
  }
}

async function readLogs(
  get: Get,
  ids: string[],
  retryMs: number
): Promise<(string | undefined)[]> {
  const logs: (string | undefined)[] = []
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const at = next++
      logs[at] = await readLog(get, ids[at] ?? "", retryMs)
    }
  }
  await Promise.all(Array.from({ length: LOGS_AT_ONCE }, worker))
  return logs
}

// One item's result in a run: a passed or failed line, no line yet while a
// job of its check still runs, unread when a log that may hold its line could
// not be read, or missing with every job finished and read.
export type ItemState = {
  check: string
  item: string
  is: "passed" | "failed" | "running" | "unread" | "missing"
}

// The item results an item check logged in one run, read from the logs of
// its finished jobs (the job named like it or its matrix jobs); running:
// one of those jobs has not finished. A fail in any job wins.
async function itemResults(
  get: Get,
  jobs: Record<string, unknown>[],
  check: string,
  retryMs: number
): Promise<{ done: Map<string, boolean>; running: boolean; unread: boolean }> {
  const own = jobs.filter(
    (j) => typeof j.name === "string" && baseName(j.name) === check
  )
  const finished = own.filter((j) => j.status === "completed")
  // A skipped job has no log.
  const logs = await readLogs(
    get,
    finished.filter((j) => j.conclusion !== "skipped").map((j) => String(j.id)),
    retryMs
  )
  const done = new Map<string, boolean>()
  for (const log of logs) {
    for (const [item, passed] of readItemLines(log ?? "")) {
      done.set(item, (done.get(item) ?? true) && passed)
    }
  }
  return {
    done,
    running: finished.length < own.length,
    unread: logs.includes(undefined),
  }
}

/** Each wanted item's state in a run, by check. */
export async function itemStates(
  get: Get,
  jobs: Record<string, unknown>[],
  wanted: Map<string, string[]>,
  retryMs = LOG_RETRY_MS
): Promise<ItemState[]> {
  const checks = [...wanted].filter(([, items]) => items.length > 0)
  const found = await Promise.all(
    checks.map(async ([check, items]) => {
      const { done, running, unread } = await itemResults(
        get,
        jobs,
        check,
        retryMs
      )
      const none = running ? "running" : unread ? "unread" : "missing"
      return items.map((item): ItemState => {
        const passed = done.get(item)
        if (passed !== undefined) {
          return { check, item, is: passed ? "passed" : "failed" }
        }
        return { check, item, is: none }
      })
    })
  )
  return found.flat()
}
