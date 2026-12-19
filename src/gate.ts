import { appendFileSync, readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { isRecord } from "./config.ts"
import { type Env, errorText, GitHubError, githubRequest } from "./github.ts"
import { result, runJobs } from "./reuse.ts"

const POLL_MS = 30_000
const TIMEOUT_MS = 10_000
const MAX_MISSES = 3
// The workflow that re-runs a passed "+full" quick run as its full run.
const FULL_WORKFLOW = "skipwise-after.yml"

// A check this run took from an older run where it was still running.
type Adopted = { name: string; run: number }

// full: the quick run's Skipwise-Run line had "+full".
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
    return { final: plan.stage === "final", full: plan.full === true, adopted }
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

// "<job> failed at step <step>" for each job with a failed step. A job the
// stop step cancelled after its step failed keeps that step's failure.
export function failedSteps(jobs: Record<string, unknown>[]): string[] {
  return jobs.flatMap((job) => {
    const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : []
    const step = steps.find((s) => s.conclusion === "failure")
    return step === undefined
      ? []
      : [`${String(job.name)} failed at step ${String(step.name)}`]
  })
}

// Red with the failed step's name when a finished job of this run failed or
// was cancelled. A read error says nothing: the workflow's own failure check
// keeps the gate red.
async function runFailed(env: Env, say: Say): Promise<boolean> {
  let jobs: Record<string, unknown>[]
  try {
    const run = Number(env.GITHUB_RUN_ID)
    jobs = await runJobs(env, run, AbortSignal.timeout(TIMEOUT_MS))
  } catch {
    return false
  }
  const done = jobs.filter((j) => j.status === "completed")
  const named = failedSteps(done)
  for (const line of named) say(line, true)
  if (named.length > 0) return true
  const bad = done.some(
    (j) => j.conclusion === "failure" || j.conclusion === "cancelled"
  )
  if (bad) say("A check failed or was cancelled.", true)
  return bad
}

// Starts the helper workflow on the default branch (so a pull request
// cannot change it), which re-runs this run once it ends: that re-run is the
// full run. Only a pull request's token can, and only once per run: the
// re-run is final, so its gate never gets here.
async function startFull(env: Env, say: Say): Promise<void> {
  const push = "Push once without a Skipwise-Run line for the full run."
  try {
    if (env.GITHUB_EVENT_NAME !== "pull_request") {
      say(`+full works on pull requests only. ${push}`, true)
      return
    }
    const event: unknown = JSON.parse(
      readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")
    )
    const repo = isRecord(event) ? event.repository : undefined
    const ref = isRecord(repo) ? repo.default_branch : undefined
    if (typeof ref !== "string")
      throw new Error("no default branch in the event")
    const path = `/actions/workflows/${FULL_WORKFLOW}/dispatches`
    const body = { ref, inputs: { run: env.GITHUB_RUN_ID ?? "" } }
    await githubRequest(env, path, AbortSignal.timeout(TIMEOUT_MS), {
      method: "POST",
      body,
    })
    say(
      "This quick run passed, so Skipwise started the full run, as +full asked: it re-runs this run once it ends, and its gate decides."
    )
  } catch (error) {
    const status = error instanceof GitHubError ? error.status : 0
    const why =
      status === 404
        ? `.github/workflows/${FULL_WORKFLOW} is not on the default branch (see "Full run on request" in the README)`
        : status === 403
          ? "GitHub refused the job's token (403); give the gate job `actions: write` (a fork's pull request can't)"
          : errorText(error)
    say(`Could not start the full run: ${why}. ${push}`, true)
  }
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
  if (!plan.final && plan.full) {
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
