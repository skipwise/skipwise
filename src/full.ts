import { setTimeout as sleep } from "node:timers/promises"

import { isRecord } from "./config.ts"
import {
  type Env,
  errorText,
  GitHubError,
  githubRequest,
  readRun,
} from "./github.ts"
import { readPr } from "./reuse.ts"

const POLL_MS = 5_000
const MAX_POLLS = 120
const TIMEOUT_MS = 10_000
// The helper workflow that re-runs a passed "+full" quick run, or a failed
// run's failed jobs.
const HELPER = "skipwise-after.yml"

// What the step did: error when it could not tell or could not re-run.
export type Outcome = { text: string; error: boolean }

async function read(env: Env, path: string): Promise<Record<string, unknown>> {
  const response = await githubRequest(
    env,
    path,
    AbortSignal.timeout(TIMEOUT_MS)
  )
  const body: unknown = await response.json()
  return isRecord(body) ? body : {}
}

// Starts the helper workflow on the default branch (so a pull request cannot
// change it) with these inputs; undefined when it started, else why not.
async function startHelper(
  env: Env,
  event: unknown,
  inputs: Record<string, string>
): Promise<string | undefined> {
  const repo = isRecord(event) ? event.repository : undefined
  const ref = isRecord(repo) ? repo.default_branch : undefined
  try {
    if (typeof ref !== "string")
      throw new Error("the event has no default branch")
    await githubRequest(
      env,
      `/actions/workflows/${HELPER}/dispatches`,
      AbortSignal.timeout(TIMEOUT_MS),
      { method: "POST", body: { ref, inputs } }
    )
    return undefined
  } catch (error) {
    const status = error instanceof GitHubError ? error.status : 0
    if (status === 404) {
      return `.github/workflows/${HELPER} is not on the default branch (copy it from examples/ in skipwise/skipwise)`
    }
    if (status === 403) {
      return "GitHub refused the job's token (403); give the gate job `actions: write` (a fork's pull request can't)"
    }
    return errorText(error)
  }
}

// For the gate of a passed "+full" quick run: starts the helper, which
// re-runs this run once it ends. Only a pull request's token can, and only
// once per run: the re-run is final, so its gate never gets here.
export async function startFull(
  env: Env,
  say: (text: string, error?: boolean) => void
): Promise<void> {
  const push = "Push once without a Skipwise-Run line for the full run."
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    say(`+full works on pull requests only. ${push}`, true)
    return
  }
  // "Re-run failed jobs" keeps the quick plan; the helper re-runs only
  // attempt 1, so a re-run starts nothing.
  if (env.GITHUB_RUN_ATTEMPT !== undefined && env.GITHUB_RUN_ATTEMPT !== "1") {
    say(`This run was re-run, so +full starts nothing. ${push}`, true)
    return
  }
  const { event } = readRun(env, process.cwd())
  const why = await startHelper(env, event, { run: env.GITHUB_RUN_ID ?? "" })
  if (why === undefined) {
    say(
      "This quick run passed, so Skipwise started the full run, as +full asked: it re-runs this run once it ends, and its gate decides."
    )
    return
  }
  say(`Could not start the full run: ${why}. ${push}`, true)
}

// For the gate when a check failed and retryOnce is on: starts the helper,
// which re-runs this run's failed jobs once it ends, unless it was retried
// already or a newer commit was pushed.
export async function startRetry(
  env: Env,
  say: (text: string, error?: boolean) => void
): Promise<void> {
  const { event } = readRun(env, process.cwd())
  const repo = isRecord(event) ? event.repository : undefined
  const pr = readPr(event)
  if (pr !== undefined && isRecord(repo) && pr.headRepo !== repo.id) {
    say("Not retried: this pull request is from a fork.")
    return
  }
  const why = await startHelper(env, event, {
    run: env.GITHUB_RUN_ID ?? "",
    mode: "retry",
  })
  say(
    why === undefined
      ? `retryOnce is on, so Skipwise started the retry: ${HELPER} re-runs the failed jobs once this run ends.`
      : `Could not start the retry: ${why}.`,
    why !== undefined
  )
}

// The run once it ended, polling; undefined when it did not end in time.
export async function endedRun(
  env: Env,
  id: string,
  pollMs = POLL_MS
): Promise<Record<string, unknown> | undefined> {
  let run: Record<string, unknown> = {}
  for (let i = 0; run.status !== "completed"; i += 1) {
    if (i >= MAX_POLLS) return undefined
    if (i > 0) await sleep(pollMs)
    run = await read(env, `/actions/runs/${id}`)
  }
  return run
}

// Waits for the quick run to end, then re-runs it, once, while it is still
// the pull request's newest commit: the re-run is its full run. A newer
// commit's own run decides instead.
export async function fullRun(env: Env, pollMs = POLL_MS): Promise<Outcome> {
  const id = env.INPUT_RUN ?? ""
  if (!/^\d+$/.test(id))
    return { text: `"${id}" is not a run id.`, error: true }
  const skip = (why: string) => ({ text: `No full run: ${why}.`, error: false })
  try {
    const run = await endedRun(env, id, pollMs)
    if (run === undefined) return skip(`run ${id} did not end in time`)
    if (run.event !== "pull_request") return skip("not a pull request run")
    if (run.run_attempt !== 1) return skip(`run ${id} was re-run already`)
    if (run.conclusion === "cancelled") return skip(`run ${id} was cancelled`)
    const prs = Array.isArray(run.pull_requests) ? run.pull_requests : []
    const pr: unknown = prs[0]
    if (!isRecord(pr) || typeof pr.number !== "number") {
      return skip(`run ${id} has no pull request in this repository`)
    }
    const current = await read(env, `/pulls/${pr.number}`)
    const head = isRecord(current.head) ? current.head.sha : undefined
    if (current.state !== "open") return skip(`#${pr.number} is not open`)
    if (head !== run.head_sha) {
      return skip(`#${pr.number} has a newer commit, whose own run decides`)
    }
    await githubRequest(
      env,
      `/actions/runs/${id}/rerun`,
      AbortSignal.timeout(TIMEOUT_MS),
      { method: "POST" }
    )
    return {
      text: `Skipwise re-ran run ${id} as the full run of #${pr.number}.`,
      error: false,
    }
  } catch (error) {
    return {
      text: `Could not start the full run of run ${id}: ${errorText(error)}. Give this job \`permissions: { actions: write, pull-requests: read }\`.`,
      error: true,
    }
  }
}

if (process.argv[1] === import.meta.filename) {
  const { text, error } = await fullRun(process.env)
  console.log(error ? `::error::${text}` : text)
  if (error) process.exitCode = 1
}
