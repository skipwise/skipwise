import { appendFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { isRecord } from "./config.ts"
import { startFull } from "./full.ts"
import { type Env, errorText } from "./github.ts"
import { attemptJobs, result, runJobs } from "./reuse.ts"

const POLL_MS = 30_000
const TIMEOUT_MS = 10_000
const MAX_MISSES = 3

// A check this run took from an older run where it was still running.
type Adopted = { name: string; run: number }

// full: a quick run whose Skipwise-Run line had "+full".
type GatePlan = { final: boolean; full: boolean; adopted: Adopted[] }

// One line for the log and the job summary; error lines turn the gate red.
type Say = (text: string, error?: boolean) => void

function readPlan(text: string): GatePlan | undefined {
  try {
    const plan: unknown = JSON.parse(text)
    if (!isRecord(plan) || !Array.isArray(plan.checks)) return undefined
    const adopted: Adopted[] = []
    for (const c of plan.checks) {
      if (!isRecord(c) || typeof c.name !== "string") return undefined
      if (c.adopt === undefined) continue
      if (!Number.isSafeInteger(c.adopt)) return undefined
      adopted.push({ name: c.name, run: Number(c.adopt) })
    }
    return {
      final: plan.stage === "final",
      full: plan.stage !== "final" && plan.full === true,
      adopted,
    }
  } catch {
    return undefined
  }
}

// Waits until every adopted check finished in its older run, polling the
// jobs API: one call per poll, one older run at a time. true: each passed. A
// fail, a cancel or a read error is red with the reason.
async function waitAdopted(
  env: Env,
  adopted: Adopted[],
  say: Say,
  pollMs: number
): Promise<boolean> {
  for (const { name, run } of adopted) {
    say(`Waiting for ${name} in run ${run}, which tests the same files.`)
  }
  for (const run of new Set(adopted.map((a) => a.run))) {
    const names = adopted.filter((a) => a.run === run).map((a) => a.name)
    let misses = 0
    for (;;) {
      let jobs: Record<string, unknown>[]
      try {
        jobs = await runJobs(env, run, AbortSignal.timeout(TIMEOUT_MS))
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
      const outcomes = names.map((name) => ({ name, is: result(jobs, name) }))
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
    for (const name of names) say(`${name} passed in run ${run}.`)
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
function failedStep(job: Record<string, unknown>): string | undefined {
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
// read).
async function readJobs(
  env: Env
): Promise<{ jobs: Record<string, unknown>[]; before: Map<string, string> }> {
  const run = Number(env.GITHUB_RUN_ID)
  const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? 1)
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const [jobs, earlier] = await Promise.all([
    runJobs(env, run, signal),
    attempt > 1
      ? attemptJobs(env, run, attempt - 1, signal).catch(() => [])
      : [],
  ])
  const before = new Map<string, string>()
  for (const job of earlier) {
    const step = failedStep(job)
    if (step !== undefined) before.set(String(job.name), step)
  }
  return { jobs, before }
}

// Red with the failed step's name when a finished job of this run failed or
// was cancelled. On a re-run, a job that failed on the attempt before too
// "failed twice", and one that passes now is named, so a flaky check is not
// hidden. A read error says nothing: the workflow's own failure check keeps
// the gate red.
async function runFailed(env: Env, say: Say): Promise<boolean> {
  let read: Awaited<ReturnType<typeof readJobs>>
  try {
    read = await readJobs(env)
  } catch {
    return false
  }
  const { jobs, before } = read
  const done = jobs.filter((j) => j.status === "completed")
  for (const job of done) {
    const step = before.get(String(job.name))
    if (job.conclusion === "success" && step !== undefined) {
      say(
        `${String(job.name)} failed at step ${step} on the attempt before and passed on this one (attempt ${env.GITHUB_RUN_ATTEMPT}).`
      )
    }
  }
  const named = done.flatMap((job) => {
    const step = failedStep(job)
    if (step === undefined) return []
    const twice = before.has(String(job.name)) ? " twice" : ""
    return [`${String(job.name)} failed${twice} at step ${step}`]
  })
  for (const line of named) say(line, true)
  if (named.length > 0) return true
  const bad = done.some(
    (j) => j.conclusion === "failure" || j.conclusion === "cancelled"
  )
  if (bad) say("A check failed or was cancelled.", true)
  return bad
}

// The gate's verdict for this run. true (green) only on a full run where no
// job failed and whose adopted checks all passed in their older runs.
export async function gate(
  env: Env,
  say: Say,
  pollMs = POLL_MS
): Promise<boolean> {
  if (await runFailed(env, say)) return false
  const plan = readPlan(env.INPUT_PLAN ?? "")
  if (plan === undefined) {
    say("No answer from Skipwise, so this is not a full run.", true)
    return false
  }
  if (!(await waitAdopted(env, plan.adopted, say, pollMs))) return false
  if (plan.full) {
    await startFull(env, say)
    return false
  }
  if (!plan.final) {
    say(
      "No full run yet: push once without a Skipwise-Run line before merge.",
      true
    )
    return false
  }
  const taken = plan.adopted.length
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
  const green = await gate(env, (text, error = false) => {
    console.log(error ? `::error::${text}` : text)
    if (summary) appendFileSync(summary, `${text}\n\n`)
  })
  if (!green) process.exitCode = 1
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(`::error::Skipwise gate failed: ${errorText(error)}`)
    process.exitCode = 1
  }
}
