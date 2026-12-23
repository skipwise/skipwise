import { setTimeout as sleep } from "node:timers/promises"

import { githubRequest, type Env, errorText } from "./github.ts"
import { type ItemState, itemStates } from "./item-results.ts"
import { type PlanOutput } from "./plan-output.ts"
import { result, runJobs } from "./reuse.ts"

const TIMEOUT_MS = 10_000
export const RECHECKS = 3

// One line for the log and the job summary; error lines turn the gate red.
type Say = (text: string, error?: boolean) => void

// A check this run took from an older run where it was still running; items:
// for an item check, the items it took.
export type Adopted = { name: string; run: number; items?: string[] }

export type Outcome = ReturnType<typeof result>

const label = ({ check, item }: ItemState) => `${check}: ${item}`
// An adopted check's result in its older run; for items, the first that
// failed (or has no result) is named, and it runs while one has no result
// and a job of the check is still going.
export async function adoptedOutcome(
  env: Env,
  jobs: Record<string, unknown>[],
  { name, items }: Adopted
): Promise<{ name: string; is: Outcome }> {
  if (items === undefined) return { name, is: result(jobs, name) }
  const get = (path: string) =>
    githubRequest(env, path, AbortSignal.timeout(TIMEOUT_MS))
  const states = await itemStates(get, jobs, new Map([[name, items]]))
  const first = (is: ItemState["is"]) => states.find((s) => s.is === is)
  const failed = first("failed")
  if (failed !== undefined) return { name: label(failed), is: "failed" }
  if (first("running") !== undefined) return { name, is: "running" }
  const unread = first("unread")
  if (unread !== undefined) throw new Error(`no log for ${label(unread)}`)
  const missing = first("missing")
  if (missing !== undefined) return { name: label(missing), is: "none" }
  return { name, is: "success" }
}

// Per older run, the checks and items this run took from it.
export function adoptedChecks(plan: PlanOutput): Adopted[] {
  return plan.checks.flatMap(({ name, adopt, items = [] }) => {
    const own = adopt === undefined ? [] : [{ name, run: adopt }]
    const runs = new Set(items.flatMap((i) => i.adopt ?? []))
    const taken = [...runs].map((run) => ({
      name,
      run,
      items: items.filter((i) => i.adopt === run).map((i) => i.name),
    }))
    return [...own, ...taken]
  })
}

// Every item the plan ran here needs a passed line from the items step in
// this run; each one that failed is named, red, and so is each one with no
// line when no job failed (else a failed or stopped job explains it).
// Without the jobs API it is a warning, and the jobs' results decide.
export async function itemsRan(
  env: Env,
  plan: PlanOutput,
  say: Say,
  nameMissing: boolean,
  waitMs: number
): Promise<boolean> {
  const expected = new Map(
    plan.checks.flatMap(({ name, decision, items }) =>
      decision === "run" && items !== undefined
        ? [[name, items.filter((i) => i.decision === "run").map((i) => i.name)]]
        : []
    )
  )
  if (expected.size === 0) return true
  let states: ItemState[] = []
  // A job's log shows up a few seconds after the job ends, so missing items
  // are read again, RECHECKS times waitMs apart, before they count as missing.
  for (let read = 0; read <= RECHECKS; read++) {
    if (read > 0) await sleep(waitMs)
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    try {
      const jobs = await runJobs(env, Number(env.GITHUB_RUN_ID), signal)
      const get = (path: string) =>
        githubRequest(env, path, AbortSignal.timeout(TIMEOUT_MS))
      states = await itemStates(get, jobs, expected)
    } catch (error) {
      if (read > 0) break
      say(
        `Could not read this run's item results (${errorText(error)}); give the gate job \`actions: read\`.`
      )
      return true
    }
    const is = (state: ItemState["is"]) => states.some((s) => s.is === state)
    if (!nameMissing || is("failed") || !(is("missing") || is("unread"))) break
  }
  const bad = states.filter((s) => s.is !== "passed")
  const named = nameMissing ? bad : bad.filter((s) => s.is === "failed")
  const unread = named.filter((s) => s.is === "unread")
  if (unread.length > 0) {
    say(
      `GitHub did not give the logs that hold the results of ${unread.length} item(s) (${unread.slice(0, 3).map(label).join(", ")}${unread.length > 3 ? ", …" : ""}). Re-run this job to read them again.`,
      true
    )
  }
  for (const state of named.filter((s) => s.is !== "unread")) {
    say(
      state.is === "failed"
        ? `${label(state)} failed.`
        : `${label(state)} was planned but has no result: run it with skipwise/skipwise/items@v1 in its check's job.`,
      true
    )
  }
  return bad.length === 0
}
