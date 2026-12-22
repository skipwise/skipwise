import { appendFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { isRecord } from "./config.ts"
import { startFull, startRetry } from "./full.ts"
import {
  type Adopted,
  adoptedChecks,
  adoptedOutcome,
  itemsRan,
  type Outcome,
  RECHECKS,
} from "./gate-items.ts"
import { type Env, errorText } from "./github.ts"
import { type PlanOutput, readPlan } from "./plan-output.ts"
import { report } from "./report.ts"
import { result, runJobs } from "./reuse.ts"

const POLL_MS = 30_000
const RECHECK_MS = 10_000
const TIMEOUT_MS = 10_000
const MAX_MISSES = 3

// What the gate job's `needs` say: the jobs that failed or were cancelled,
// each job's result by id, and the plan from the one whose `plan` output is
// a Skipwise plan.
export type Needs = {
  bad: string[]
  results: Map<string, unknown>
  plan: PlanOutput | undefined
}

// One line for the log and the job summary; error lines turn the gate red.
type Say = (text: string, error?: boolean) => void

// The needs input, `${{ toJSON(needs) }}`; undefined when it is not that.
export function readNeeds(text: string): Needs | undefined {
  let needs: unknown
  try {
    needs = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(needs)) return undefined
  const bad: string[] = []
  const results = new Map<string, unknown>()
  let plan: PlanOutput | undefined
  for (const [id, need] of Object.entries(needs)) {
    if (!isRecord(need)) return undefined
    results.set(id, need.result)
    if (need.result === "failure" || need.result === "cancelled") bad.push(id)
    const output = isRecord(need.outputs) ? need.outputs.plan : undefined
    if (plan === undefined && typeof output === "string") {
      plan = readPlan(output)
    }
  }
  return { bad, results, plan }
}

// Every check the plan ran here (not adopted) needs a result in this run: a
// job it needs with the check's id that did not skip, else a job or step
// named like it that did not skip (jobs API). A skip (the job's own `if:`,
// or a job it needs skipped) would let the gate go green untested, so it is
// red. Without the jobs API only ids decide, and the rest is a warning.
async function plannedRan(
  env: Env,
  { results }: Needs,
  checks: string[],
  say: Say
): Promise<boolean> {
  let ok = true
  const skipped = checks.filter((c) => results.get(c) === "skipped")
  for (const name of skipped) {
    say(
      `${name} was planned but skipped (its own \`if:\` or a job it needs skipped it).`,
      true
    )
    ok = false
  }
  const rest = checks.filter((c) => !results.has(c))
  if (rest.length === 0) return ok
  let jobs: Record<string, unknown>[]
  try {
    jobs = await runJobs(
      env,
      Number(env.GITHUB_RUN_ID),
      AbortSignal.timeout(TIMEOUT_MS)
    )
  } catch (error) {
    say(
      `Could not read this run's jobs (${errorText(error)}), so ${rest.join(", ")} could not be confirmed as run; give the gate job \`actions: read\`.`
    )
    return ok
  }
  for (const name of rest.filter((c) => result(jobs, c) === "none")) {
    say(
      `${name} was planned but has no result: its job or step skipped, or none is named "${name}". Name the job (or its step) like the check, or give it \`if: needs.plan.outputs.${name}\` without other conditions that skip it.`,
      true
    )
    ok = false
  }
  return ok
}

// Waits until every adopted check finished in its older run, polling the
// jobs API: one call per poll, one older run at a time. true: each passed. A
// fail, a cancel or a read error is red with the reason.
async function waitAdopted(
  env: Env,
  adopted: Adopted[],
  say: Say,
  pollMs: number,
  recheckMs: number
): Promise<boolean> {
  const label = (a: Adopted) =>
    a.items === undefined ? a.name : `${a.name}: ${a.items.join(", ")}`
  for (const a of adopted) {
    say(`Waiting for ${label(a)} in run ${a.run}, which tests the same files.`)
  }
  for (const run of new Set(adopted.map((a) => a.run))) {
    const group = adopted.filter((a) => a.run === run)
    let misses = 0
    let rechecks = 0
    for (;;) {
      let outcomes: { name: string; is: Outcome }[]
      try {
        const jobs = await runJobs(env, run, AbortSignal.timeout(TIMEOUT_MS))
        outcomes = await Promise.all(
          group.map((a) => adoptedOutcome(env, jobs, a))
        )
        misses = 0
      } catch (error) {
        // A long wait outlasts a passing GitHub hiccup; three misses in a
        // row do not.
        misses += 1
        if (misses < MAX_MISSES) {
          await sleep(pollMs)
          continue
        }
        say(
          `Could not read run ${run}'s jobs (${errorText(error)}). Re-run this job to check again.`,
          true
        )
        return false
      }
      // An item's log shows up a few seconds after its job ends, so a missing
      // item is read again, RECHECKS times recheckMs apart, before it counts.
      const late = outcomes.some(
        (o, i) => o.is === "none" && group[i]?.items !== undefined
      )
      const failed = outcomes.some((o) => o.is === "failed")
      if (late && !failed && rechecks < RECHECKS) {
        rechecks += 1
        await sleep(recheckMs)
        continue
      }
      const bad = outcomes.find((o) => o.is === "failed" || o.is === "none")
      if (bad !== undefined) {
        say(
          bad.is === "failed"
            ? `${bad.name} failed in run ${run}, on the same files as this run: fix it and push again.`
            : `${bad.name} did not finish in run ${run} (cancelled or skipped). Re-run all jobs to run it here.`,
          true
        )
        return false
      }
      if (outcomes.every((o) => o.is === "success")) break
      await sleep(pollMs)
    }
    for (const a of group) say(`${label(a)} passed in run ${run}.`)
  }
  return true
}

// The name GitHub gives the gate step, unless the workflow renames it.
const GATE_STEP = /^Run skipwise\/skipwise\/gate@/

function steps(job: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(job.steps) ? job.steps.filter(isRecord) : []
}

// The job's first failed step, undefined when none failed. A job the stop
// step cancelled after its step failed keeps that step's failure.
export function failedStep(job: Record<string, unknown>): string | undefined {
  const step = steps(job).find((s) => s.conclusion === "failure")
  return step === undefined ? undefined : String(step.name)
}

// "<job> failed at step <step>" for each job with a failed step.
export function failedSteps(jobs: Record<string, unknown>[]): string[] {
  return jobs.flatMap((job) => {
    const step = failedStep(job)
    return step === undefined
      ? []
      : [`${String(job.name)} failed at step ${step}`]
  })
}

// Whether a check really failed in this job: a failed step, or a job GitHub
// failed itself (a lost runner, a timeout). Not a job someone cancelled by
// hand, and not the gate job, which fails on every quick run.
export function checkFailed(job: Record<string, unknown>): boolean {
  if (steps(job).some((s) => GATE_STEP.test(String(s.name)))) return false
  return (
    failedStep(job) !== undefined ||
    job.conclusion === "failure" ||
    job.conclusion === "timed_out"
  )
}

// The jobs of this run's latest attempt, and per job name the failed step of
// the attempt before when this run is a re-run (empty when that can't be
// read); retried: a check failed on the attempt before.
async function readJobs(env: Env): Promise<{
  jobs: Record<string, unknown>[]
  before: Map<string, string>
  retried: boolean
}> {
  const run = Number(env.GITHUB_RUN_ID)
  const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? 1)
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const [jobs, earlier] = await Promise.all([
    runJobs(env, run, signal),
    attempt > 1 ? runJobs(env, run, signal, attempt - 1).catch(() => []) : [],
  ])
  const before = new Map<string, string>()
  for (const job of earlier) {
    const step = failedStep(job)
    if (step !== undefined) before.set(String(job.name), step)
  }
  return { jobs, before, retried: earlier.some(checkFailed) }
}

// Whether a job the gate needs failed or was cancelled (bad: their ids),
// named by the failed step when the jobs API can tell it. On a re-run, a job
// that failed on the attempt before too "failed twice", and one that passes
// now is named, so a flaky check is not hidden. The verdict comes from needs
// alone, so a read error only leaves the names out. retry: a check failed
// on this attempt (not only the gate) and on none before, as the retry
// helper decides.
async function runFailed(
  env: Env,
  bad: string[],
  say: Say
): Promise<{ red: boolean; retry: boolean }> {
  if (bad.length === 0 && Number(env.GITHUB_RUN_ATTEMPT ?? 1) <= 1) {
    return { red: false, retry: false }
  }
  const { jobs, before, retried } = await readJobs(env).catch(() => ({
    jobs: [],
    before: new Map<string, string>(),
    retried: false,
  }))
  let named = false
  for (const job of jobs.filter((j) => j.status === "completed")) {
    const name = String(job.name)
    const earlier = before.get(name)
    const step = failedStep(job)
    const failed =
      job.conclusion === "failure" || job.conclusion === "cancelled"
    if (step !== undefined && failed && bad.length > 0) {
      const twice = earlier === undefined ? "" : " twice"
      say(`${name} failed${twice} at step ${step}`, true)
      named = true
    } else if (job.conclusion === "success" && earlier !== undefined) {
      say(
        `${name} failed at step ${earlier} on the attempt before and passed on this one (attempt ${env.GITHUB_RUN_ATTEMPT}).`
      )
    }
  }
  if (bad.length === 0) return { red: false, retry: false }
  if (!named) say(`${bad.join(", ")} failed or was cancelled.`, true)
  return { red: true, retry: !retried && jobs.some(checkFailed) }
}

// The gate's verdict for this run. true (green) only on a full run where no
// job it needs failed and whose adopted checks all passed in their older
// runs.
export async function gate(
  env: Env,
  needs: Needs | undefined,
  say: Say,
  pollMs = POLL_MS,
  recheckMs = RECHECK_MS
): Promise<boolean> {
  if (needs === undefined) {
    say("The gate step needs the input `needs: ${{ toJSON(needs) }}`.", true)
    return false
  }
  const itemsOk =
    needs.plan === undefined ||
    (await itemsRan(env, needs.plan, say, needs.bad.length === 0, recheckMs))
  const failed = await runFailed(env, needs.bad, say)
  if (failed.red) {
    if (failed.retry && needs.plan?.retry === true) await startRetry(env, say)
    return false
  }
  const { plan } = needs
  if (plan === undefined) {
    say(
      "No answer from Skipwise, so this is not a full run. The gate job needs the plan job, and the plan job its `plan` output.",
      true
    )
    return false
  }
  const planned = plan.checks.filter(
    (c) => c.decision === "run" && c.adopt === undefined
  )
  const names = planned.map((c) => c.name)
  if (!(await plannedRan(env, needs, names, say)) || !itemsOk) return false
  const adopted = adoptedChecks(plan)
  if (!(await waitAdopted(env, adopted, say, pollMs, recheckMs))) return false
  if (plan.full) {
    await startFull(env, say)
    return false
  }
  if (plan.stage !== "final") {
    say(
      "No full run yet: push once without a Skipwise-Run line before merge.",
      true
    )
    return false
  }
  const taken = adopted.length
  say(
    taken === 0
      ? "Every check ran and passed."
      : `Every check passed (${taken} in an older run, on the same files).`
  )
  return true
}

async function main(): Promise<void> {
  const env = process.env
  const summary = env.GITHUB_STEP_SUMMARY
  if (summary) appendFileSync(summary, "### Skipwise gate\n\n")
  const needs = readNeeds(env.INPUT_NEEDS ?? "")
  const green = await gate(env, needs, (text, error = false) => {
    console.log(error ? `::error::${text}` : text)
    if (summary) appendFileSync(summary, `${text}\n\n`)
  })
  if (!green) process.exitCode = 1
  // After the verdict, so the report has every job's time, and red runs too.
  if (needs?.plan !== undefined) console.log(await report(env, needs.plan))
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(`::error::Skipwise gate failed: ${errorText(error)}`)
    process.exitCode = 1
  }
}
