import { setTimeout as sleep } from "node:timers/promises"

import { isRecord } from "./config.ts"
import { type Env, errorText, githubRequest } from "./github.ts"

const POLL_MS = 5_000
const MAX_POLLS = 120
const TIMEOUT_MS = 10_000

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

// Waits for the quick run to end, then re-runs it, once, while it is still
// the pull request's newest commit: the re-run is its full run. A newer
// commit's own run decides instead.
export async function fullRun(env: Env, pollMs = POLL_MS): Promise<Outcome> {
  const id = env.INPUT_RUN ?? ""
  if (!/^\d+$/.test(id))
    return { text: `"${id}" is not a run id.`, error: true }
  const skip = (why: string) => ({ text: `No full run: ${why}.`, error: false })
  try {
    let run = await read(env, `/actions/runs/${id}`)
    for (let i = 0; run.status !== "completed"; i += 1) {
      if (i >= MAX_POLLS) return skip(`run ${id} did not end in time`)
      await sleep(pollMs)
      run = await read(env, `/actions/runs/${id}`)
    }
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
