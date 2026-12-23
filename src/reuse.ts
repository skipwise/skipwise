import { readFileSync } from "node:fs"
import { join } from "node:path"

import { isRecord, records } from "./config.ts"
import { apiJobs, checkRuns } from "./check-jobs.ts"
import { SHA } from "./event.ts"
import { changedFiles, git } from "./git.ts"
import { type Env, errorText, githubRequest, type Run } from "./github.ts"
import { itemStates } from "./item-results.ts"
import { jobName, workflowPath } from "./job-graph.ts"
import { itemKey } from "./planner.ts"

const PAGE = 100

// run: the older run where the check is still running; without it, it passed.
type Passed = Record<string, { commit: string; files: string[]; run?: number }>

// passed: per check, an earlier pass or a run of it still going. open: older
// runs of this pull request that have not finished, so the plan can cancel
// the ones it uses nothing from.
export type Earlier = { passed: Passed; open: number[] }

type Pr = { number: number; headRef: string; headRepo: unknown }

// What one plan run tested: its pull request, merge commit and the checks it
// ran, with each item it ran by itemKey. Printed at the start of a log line,
// so file names in the summary table cannot fake it.
type Tested = { pr: number; merge: string; ran: string[] }

const TESTED = "Skipwise-Tested: "
const TESTED_LINE = /^\S+ Skipwise-Tested: (.*)$/
const MAX_RUNS = 10
const MAX_COMMITS = 100
// Each try reads everything again under its own limit; a slow GitHub answer
// must not make every check that passed run again.
const TRIES_MS = [10_000, 30_000]

export function readPr(event: unknown): Pr | undefined {
  const pr = isRecord(event) ? event.pull_request : undefined
  const head = isRecord(pr) ? pr.head : undefined
  if (!isRecord(pr) || typeof pr.number !== "number" || !isRecord(head)) {
    return undefined
  }
  if (typeof head.ref !== "string" || !isRecord(head.repo)) return undefined
  return { number: pr.number, headRef: head.ref, headRepo: head.repo.id }
}

// The other runs of this workflow for the pull request's branch, from the
// same head repository (not a fork's branch of the same name), newest first.
export async function prRuns(
  env: Env,
  pr: Pr,
  signal: AbortSignal
): Promise<Record<string, unknown>[]> {
  const workflow = /\/([^/@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? "")?.[1]
  if (workflow === undefined) throw new Error("the workflow could not be read")
  const path = `/actions/workflows/${encodeURIComponent(workflow)}/runs?event=pull_request&branch=${encodeURIComponent(pr.headRef)}&per_page=${MAX_RUNS}`
  const body: unknown = await (await githubRequest(env, path, signal)).json()
  return records(isRecord(body) ? body.workflow_runs : []).filter(
    (r) =>
      r.id !== Number(env.GITHUB_RUN_ID) &&
      isRecord(r.head_repository) &&
      r.head_repository.id === pr.headRepo
  )
}

// The jobs of a run's latest attempt, or of the given attempt, every page
// of them, or the pages up to max jobs.
export async function runJobs(
  env: Env,
  id: number,
  signal: AbortSignal,
  attempt?: number,
  max = Infinity
): Promise<Record<string, unknown>[]> {
  const path =
    attempt === undefined
      ? `/actions/runs/${id}/jobs?filter=latest&per_page=${PAGE}`
      : `/actions/runs/${id}/attempts/${attempt}/jobs?per_page=${PAGE}`
  const jobs: Record<string, unknown>[] = []
  for (let page = 1; jobs.length < max; page++) {
    const response = await githubRequest(env, `${path}&page=${page}`, signal)
    const body: unknown = await response.json()
    const listed = records(isRecord(body) ? body.jobs : [])
    jobs.push(...listed)
    const total = isRecord(body) ? Number(body.total_count) : NaN
    if (listed.length < PAGE || jobs.length >= total) break
  }
  return jobs
}

// The log line a later run reads; only pull request runs print it.
export function testedLine(
  { env, event }: Run,
  ran: string[]
): string | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  const pr = readPr(event)
  if (pr === undefined || !SHA.test(env.GITHUB_SHA ?? "")) return undefined
  const tested: Tested = { pr: pr.number, merge: env.GITHUB_SHA ?? "", ran }
  return `${TESTED}${JSON.stringify(tested)}`
}

function readTested(log: string): Tested | undefined {
  const line = log.split(/\r?\n/).findLast((l) => TESTED_LINE.test(l))
  const json = TESTED_LINE.exec(line ?? "")?.[1]
  if (json === undefined) return undefined
  const raw: unknown = JSON.parse(json)
  if (
    !isRecord(raw) ||
    typeof raw.pr !== "number" ||
    typeof raw.merge !== "string" ||
    !Array.isArray(raw.ran) ||
    !raw.ran.every((r) => typeof r === "string")
  ) {
    return undefined
  }
  return { pr: raw.pr, merge: raw.merge, ran: raw.ran }
}

// "success" only when everything that ran the check passed (its job, its
// matrix jobs, or the steps named like it: checkRuns); "running" when none
// failed and one has no result yet; "none" when nothing ran it or one was
// cancelled or skipped, so an older run may decide.
export function result(
  jobs: Record<string, unknown>[],
  name: string
): "success" | "failed" | "running" | "none" {
  const own = checkRuns(name, apiJobs({ jobs })).runs
  const dropped = own.some(
    (j) => j.conclusion === "cancelled" || j.conclusion === "skipped"
  )
  if (own.length === 0 || dropped) return "none"
  const done = own.filter((j) => j.conclusion !== null)
  if (done.some((j) => j.conclusion !== "success")) return "failed"
  return done.length === own.length ? "success" : "running"
}

function parents(cwd: string, commit: string): string[] {
  return git(cwd, ["cat-file", "-p", commit])
    .split("\n")
    .filter((l) => l.startsWith("parent "))
    .map((l) => l.slice("parent ".length))
}

// Files changed between the merge commit an earlier run tested and this one,
// or undefined when it cannot be compared: the base moved, the earlier head
// is not in this pull request any more (force push), or git cannot fetch it.
function changedSince(
  cwd: string,
  merge: string,
  head: unknown,
  current: { sha: string; base: string | undefined },
  prCommits: unknown[]
): string[] | undefined {
  if (!SHA.test(merge) || !prCommits.includes(head)) return undefined
  try {
    git(cwd, ["fetch", "--no-tags", "--quiet", "--depth=1", "origin", merge])
    const [base, earlierHead] = parents(cwd, merge)
    if (base !== current.base || earlierHead !== head) return undefined
    return changedFiles(cwd, merge, current.sha)
  } catch {
    return undefined
  }
}

// The plan job as the jobs API names it: GITHUB_JOB is the job's id, and a
// job with `name:` is listed under that name.
function planJobName({ env, cwd }: Run): string {
  const path = workflowPath(env)
  const text = path && readFileSync(join(cwd, path), "utf8")
  const name = text && jobName(text, env.GITHUB_JOB ?? "")
  if (!name) throw new Error("the plan job's name could not be read")
  return name
}

// Newest run first; per check, the newest run that has a result decides. A
// check still running counts only in a run older than this one.
// checks: the checks without items; lists: each item check's items, each
// decided on its own by itemKey.
async function search(
  run: Run,
  checks: string[],
  lists: Map<string, string[]>,
  timeoutMs: number
): Promise<Earlier> {
  const { env, cwd } = run
  const pr = readPr(run.event)
  const sha = env.GITHUB_SHA ?? ""
  if (pr === undefined || !SHA.test(sha)) {
    throw new Error("this run's pull request could not be read")
  }
  const planName = planJobName(run)
  const current = { sha, base: parents(cwd, sha)[0] }
  const signal = AbortSignal.timeout(timeoutMs)
  const get = (path: string) => githubRequest(env, path, signal)
  // A re-run (such as the full run "+full" starts) also reuses what its
  // previous attempt passed, as the newest candidate.
  const previous = Number(env.GITHUB_RUN_ATTEMPT) - 1
  const ownRun = `/actions/runs/${env.GITHUB_RUN_ID ?? ""}`
  const [others, commitsBody, before] = await Promise.all([
    prRuns(env, pr, signal),
    get(`/pulls/${pr.number}/commits?per_page=${MAX_COMMITS}`).then(
      (r): Promise<unknown> => r.json()
    ),
    previous >= 1
      ? get(`${ownRun}/attempts/${previous}`).then((r): Promise<unknown> =>
          r.json()
        )
      : undefined,
  ])
  const runs = isRecord(before) ? [before, ...others] : others
  const prCommits = records(commitsBody).map((c) => c.sha)
  if (prCommits.length >= MAX_COMMITS) {
    throw new Error(`the pull request has ${MAX_COMMITS}+ commits`)
  }
  const own = Number(env.GITHUB_RUN_NUMBER)
  const older = (r: Record<string, unknown>) =>
    typeof r.run_number === "number" && r.run_number < own
  const open = runs
    .filter((r) => older(r) && r.status !== "completed")
    .map((r) => Number(r.id))
  // Every candidate's jobs at once; logs and git only for the runs walked.
  const jobLists = await Promise.all(
    runs.map((r) =>
      runJobs(env, Number(r.id), signal, r === before ? previous : undefined)
    )
  )
  const items = [...lists].flatMap(([c, list]) =>
    list.map((i) => itemKey(c, i))
  )
  const pending = new Set([...checks, ...items])
  const passed: [string, Passed[string]][] = []
  for (const [i, run] of runs.entries()) {
    if (pending.size === 0) break
    const jobs = jobLists[i] ?? []
    const plan = jobs.find((j) => j.name === planName)
    if (plan === undefined) continue
    const green: string[] = []
    const running = new Set<string>()
    const undecided = items.some((n) => pending.has(n))
    for (const name of checks.filter((n) => pending.has(n))) {
      const outcome = result(jobs, name)
      if (outcome === "failed") pending.delete(name)
      if (outcome === "success") green.push(name)
      if (outcome === "running" && older(run)) running.add(name)
    }
    green.push(...running)
    // The log is read only when a job passed or runs, or an item is still
    // undecided; it counts only when the plan ran its check (or item).
    if (green.length === 0 && !undecided) continue
    const log = await get(`/actions/jobs/${String(plan.id)}/logs`).then((r) =>
      r.text()
    )
    const tested = readTested(log)
    if (tested === undefined || tested.pr !== pr.number) continue
    // Only the items this run's plan ran, and are still undecided.
    const wanted = new Map(
      [...lists].map(([c, list]) => [
        c,
        list.filter((i) => {
          const key = itemKey(c, i)
          return pending.has(key) && tested.ran.includes(key)
        }),
      ])
    )
    const getLog = (path: string) =>
      githubRequest(env, path, AbortSignal.timeout(timeoutMs))
    for (const state of await itemStates(getLog, jobs, wanted)) {
      const key = itemKey(state.check, state.item)
      // One whose result can't be read may have failed: it runs again.
      if (state.is === "failed" || state.is === "unread") pending.delete(key)
      if (state.is === "passed") green.push(key)
      if (state.is === "running" && older(run)) {
        running.add(key)
        green.push(key)
      }
    }
    const ran = green.filter((n) => tested.ran.includes(n))
    if (ran.length === 0) continue
    const files = changedSince(
      cwd,
      tested.merge,
      run.head_sha,
      current,
      prCommits
    )
    for (const name of ran) {
      pending.delete(name)
      if (files === undefined) continue
      const commit = String(run.head_sha)
      const inFlight = running.has(name) ? { run: Number(run.id) } : {}
      passed.push([name, { commit, files, ...inFlight }])
    }
  }
  return { passed: Object.fromEntries(passed), open }
}

// Earlier passes on this pull request, and checks still running in older
// runs, read with the job's own token. Only with "reusePassed": true; any
// error means nothing is reused.
// lists: each item check's items (listItems).
export async function findPassed(
  run: Run,
  lists: Map<string, string[]>,
  triesMs = TRIES_MS
): Promise<Earlier | undefined> {
  const { config } = run
  if (run.env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  if (!config.ok || !config.reusePassed) return undefined
  const plain = config.checks.filter((c) => c.items.length === 0)
  const names = plain.map((c) => c.name)
  for (const [i, timeoutMs] of triesMs.entries()) {
    try {
      return await search(run, names, lists, timeoutMs)
    } catch (error) {
      const slow = error instanceof Error && error.name === "TimeoutError"
      if (slow && i < triesMs.length - 1) continue
      console.log(`Skipwise reuses no earlier passes: ${errorText(error)}`)
      return undefined
    }
  }
  return undefined
}
