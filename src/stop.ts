import { appendFileSync } from "node:fs"

import { isRecord } from "./config.ts"
import { hintStage, pickStage } from "./event.ts"
import {
  type Env,
  errorText,
  GitHubError,
  githubRequest,
  readRun,
} from "./github.ts"
import { prRuns, readPr } from "./reuse.ts"

const TIMEOUT_MS = 10_000

// What the step did, for the log and the job summary. warning: nothing was
// cancelled because Skipwise could not tell or could not cancel.
export type Outcome = { text: string; warning: boolean }

function unsure(text: string): Outcome {
  return { text: `Nothing cancelled: ${text}`, warning: true }
}

async function commitMessage(
  env: Env,
  sha: string,
  signal: AbortSignal
): Promise<string> {
  const response = await githubRequest(env, `/commits/${sha}`, signal)
  const body: unknown = await response.json()
  const commit = isRecord(body) && isRecord(body.commit) ? body.commit : {}
  if (typeof commit.message !== "string") {
    throw new Error("the head commit message could not be read")
  }
  return commit.message
}

// Whether a newer run of this workflow exists for the same pull request. It
// may wait for checks still running here, so this run is left alone; when it
// takes nothing from this run, it cancels this run itself.
async function replaced(
  env: Env,
  event: unknown,
  signal: AbortSignal
): Promise<boolean> {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return false
  const pr = readPr(event)
  if (pr === undefined) throw new Error("the pull request could not be read")
  const own = Number(env.GITHUB_RUN_NUMBER)
  const runs = await prRuns(env, pr, signal)
  return runs.some(
    (r) => typeof r.run_number === "number" && r.run_number > own
  )
}

// Whether this run stops after a failed job, and whether a newer run
// replaced it. With stopOnFinal every run stops; without it only a quick
// run, worked out the way the plan job does (same event, same head commit
// message, no git), read next to the newer-run check to save a round trip.
async function decide(
  env: Env,
  event: unknown,
  stopOnFinal: boolean,
  signal: AbortSignal
): Promise<
  { stop: false; why: string } | { stop: true; why: string; newer: boolean }
> {
  if (stopOnFinal) {
    const newer = await replaced(env, event, signal)
    return { stop: true, why: "stopOnFinal is on", newer }
  }
  const stage = pickStage(
    env.GITHUB_EVENT_NAME ?? "",
    event,
    env.GITHUB_SHA ?? ""
  )
  if (stage.stage === "final") return { stop: false, why: stage.why }
  const [message, newer] = await Promise.all([
    commitMessage(env, stage.range.hintCommit, signal),
    replaced(env, event, signal),
  ])
  const decided = hintStage(stage, { message })
  return decided.final
    ? { stop: false, why: decided.why }
    : { stop: true, why: `Quick run (${decided.why})`, newer }
}

// Cancels this workflow run when decide says it stops.
// Never throws: anything unsure is a warning and the run keeps going. say
// gets each outcome as it happens, so the log and summary explain a cancel
// even when the runner stops this step right after it.
export async function stop(
  env: Env,
  cwd: string,
  say: (outcome: Outcome) => void
): Promise<void> {
  try {
    const { event, config } = readRun(env, cwd)
    if (!config.ok) {
      say(
        unsure(
          `${config.reason}, so this counts as a full run. Without actions/checkout in this job, add it before this step.`
        )
      )
      return
    }
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const decided = await decide(env, event, config.stopOnFinal, signal)
    if (!decided.stop) {
      say({
        text: `Full run (${decided.why}): nothing cancelled, so every check finishes.`,
        warning: false,
      })
      return
    }
    if (decided.newer) {
      say({
        text: "A newer push replaced this run: nothing cancelled, since the newer run may wait for checks still running here.",
        warning: false,
      })
      return
    }
    say({
      text: `${decided.why} and this job failed: cancelling the rest of this run.`,
      warning: false,
    })
    await githubRequest(
      env,
      `/actions/runs/${env.GITHUB_RUN_ID}/cancel`,
      signal,
      { method: "POST" }
    )
  } catch (error) {
    const refused = error instanceof GitHubError && error.status === 403
    say(
      unsure(
        refused
          ? "GitHub refused the job's token (403). Add `permissions: { actions: write, contents: read }` to this job."
          : errorText(error)
      )
    )
  }
}

async function main(): Promise<void> {
  const env = process.env
  const summary = env.GITHUB_STEP_SUMMARY
  if (summary) appendFileSync(summary, "### Skipwise stop\n\n")
  await stop(
    env,
    env.GITHUB_WORKSPACE ?? process.cwd(),
    ({ text, warning }) => {
      console.log(warning ? `::warning::${text}` : text)
      if (summary) appendFileSync(summary, `${text}\n\n`)
    }
  )
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(`::warning::Skipwise stop failed: ${errorText(error)}`)
  }
}
