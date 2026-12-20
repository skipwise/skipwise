import { appendFileSync } from "node:fs"

import { CONFIG_FILE, isRecord, parseConfig } from "./config.ts"
import { endedRun } from "./full.ts"
import { checkFailed, failedStep } from "./gate.ts"
import { type Env, errorText, GitHubError, githubRequest } from "./github.ts"
import { runJobs } from "./reuse.ts"

const TIMEOUT_MS = 10_000

// What the step did, for the log and the job summary. warning: Skipwise could
// not tell or could not ask for the retry.
export type Outcome = { text: string; warning: boolean }

// The finished run the gate passed in.
type Finished = {
  id: number
  attempt: number
  conclusion: string
  sha: string
  branch: string
  repo: string
}

function readFinished(run: unknown): Finished | undefined {
  if (!isRecord(run) || !isRecord(run.head_repository)) return undefined
  const { id, run_attempt, conclusion, head_sha, head_branch } = run
  const repo = run.head_repository.full_name
  if (
    typeof id !== "number" ||
    typeof run_attempt !== "number" ||
    typeof head_sha !== "string" ||
    typeof head_branch !== "string" ||
    typeof repo !== "string"
  ) {
    return undefined
  }
  return {
    id,
    attempt: run_attempt,
    conclusion: String(conclusion),
    sha: head_sha,
    branch: head_branch,
    repo,
  }
}

// retryOnce from .skipwise.json at the run's head commit, or why not.
async function retryOn(
  env: Env,
  sha: string,
  signal: AbortSignal
): Promise<true | string> {
  const response = await githubRequest(
    env,
    `/contents/${CONFIG_FILE}?ref=${sha}`,
    signal,
    { accept: "application/vnd.github.raw+json" }
  )
  const config = parseConfig(JSON.parse(await response.text()))
  if (!config.ok) return config.reason
  return config.retryOnce || `retryOnce is off in ${CONFIG_FILE}`
}

async function branchHead(
  env: Env,
  branch: string,
  signal: AbortSignal
): Promise<unknown> {
  const path = `/branches/${encodeURIComponent(branch)}`
  const body: unknown = await (await githubRequest(env, path, signal)).json()
  return isRecord(body) && isRecord(body.commit) ? body.commit.sha : undefined
}

// The checks that failed in the run's last attempt, or why it is not
// retried. Each read only when the one before leaves a retry possible: the
// config (one call without retryOnce), the last attempt's jobs, then the
// branch head and the earlier attempts' jobs at once.
async function decide(
  env: Env,
  run: Finished,
  signal: AbortSignal
): Promise<string | Record<string, unknown>[]> {
  const on = await retryOn(env, run.sha, signal)
  if (on !== true) return on
  const jobs = await runJobs(env, run.id, signal, run.attempt)
  const failed = jobs.filter(checkFailed)
  if (failed.length === 0) {
    return "no step of a check failed (only the gate, or a cancel by hand)"
  }
  const earlier = Array.from({ length: run.attempt - 1 }, (_, i) => i + 1)
  const [head, before] = await Promise.all([
    branchHead(env, run.branch, signal),
    Promise.all(earlier.map((n) => runJobs(env, run.id, signal, n))),
  ])
  if (before.flat().some(checkFailed)) {
    return "a check failed on an earlier attempt too, so this run had its one retry"
  }
  if (head !== run.sha) return `a newer commit was pushed to ${run.branch}`
  return failed
}

// Re-runs the failed and cancelled jobs of the finished run once, when
// retryOnce is on, a check really failed, no earlier attempt failed and no
// newer commit was pushed. It waits for the run (its id from the gate, the
// run input) to end first. Never throws: anything unsure is a warning, and
// nothing is retried.
export async function retry(
  env: Env,
  say: (outcome: Outcome) => void,
  pollMs?: number
): Promise<void> {
  try {
    const id = env.INPUT_RUN ?? ""
    if (!/^\d+$/.test(id)) {
      say({ text: `Not retried: "${id}" is not a run id.`, warning: true })
      return
    }
    const run = readFinished(await endedRun(env, id, pollMs))
    if (run === undefined) {
      say({
        text: `Not retried: run ${id} did not end in time, or GitHub did not say what it ran on.`,
        warning: true,
      })
      return
    }
    const ended = `Run ${run.id} (attempt ${run.attempt}) ended ${run.conclusion}`
    if (run.conclusion !== "failure" && run.conclusion !== "cancelled") {
      say({ text: `${ended}: nothing to retry.`, warning: false })
      return
    }
    if (run.repo !== env.GITHUB_REPOSITORY) {
      say({ text: `${ended}: not retried, it is from a fork.`, warning: false })
      return
    }
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const failed = await decide(env, run, signal)
    if (typeof failed === "string") {
      say({ text: `${ended}: not retried, ${failed}.`, warning: false })
      return
    }
    const named = failed.map((job) => {
      const step = failedStep(job)
      return `${String(job.name)} ${step === undefined ? String(job.conclusion) : `failed at step ${step}`}`
    })
    say({
      text: `${ended}: ${named.join("; ")}. Retrying once: GitHub re-runs the failed and cancelled jobs, the jobs that need them and the gate, as attempt ${run.attempt + 1}.`,
      warning: false,
    })
    await githubRequest(
      env,
      `/actions/runs/${run.id}/rerun-failed-jobs`,
      signal,
      { method: "POST" }
    )
  } catch (error) {
    const refused = error instanceof GitHubError && error.status === 403
    say({
      text: `Not retried: ${
        refused
          ? "GitHub refused the job's token (403). Add `permissions: { actions: write, contents: read }` to this job."
          : errorText(error)
      }`,
      warning: true,
    })
  }
}

async function main(): Promise<void> {
  const env = process.env
  const summary = env.GITHUB_STEP_SUMMARY
  if (summary) appendFileSync(summary, "### Skipwise retry\n\n")
  await retry(env, ({ text, warning }) => {
    console.log(warning ? `::warning::${text}` : text)
    if (summary) appendFileSync(summary, `${text}\n\n`)
  })
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(`::warning::Skipwise retry failed: ${errorText(error)}`)
  }
}
