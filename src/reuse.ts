import { readFileSync } from "node:fs"
import { join } from "node:path"

import { isRecord, records } from "./config.ts"
import { apiJobs, checkRuns } from "./check-jobs.ts"
import { SHA } from "./event.ts"
import { changedFiles, git } from "./git.ts"
import { type Env, errorText, githubRequest, type Run } from "./github.ts"
import { earlierItems } from "./item-results.ts"
import { listItems } from "./items.ts"
import { jobName, workflowPath } from "./job-graph.ts"
import { itemKey } from "./planner.ts"

// run: the older run where the check is still running; without it, it passed.
type Passed = Record<string, { commit: string; files: string[]; run?: number }>

// passed: per check, an earlier pass or a run of it still going. open: older
// runs of this pull request that have not finished, so the plan can cancel
// the ones it uses nothing from.
export type Earlier = { passed: Passed; open: number[] }

type Pr = { number: number; headRef: string; headRepo: unknown }

// What one plan run tested: its pull request, merge commit, the checks it
// ran and, per item check, the items it ran. Printed at the start of a log
// line, so file names in the summary table cannot fake it.
type Tested = {
  pr: number
  merge: string
  ran: string[]
  items?: Record<string, string[]>
}

const TESTED = "Skipwise-Tested: "
const TESTED_LINE = /^\S+ Skipwise-Tested: (.*)$/
const MAX_RUNS = 10
const MAX_COMMITS = 100
const TIMEOUT_MS = 10_000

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

// The jobs of a run's latest attempt, or of the given attempt.
export async function runJobs(
  env: Env,
  id: number,
  signal: AbortSignal,
  attempt?: number
): Promise<Record<string, unknown>[]> {
  const path =
    attempt === undefined
      ? `/actions/runs/${id}/jobs?filter=latest&per_page=100`
      : `/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`
  const body: unknown = await (await githubRequest(env, path, signal)).json()
  return records(isRecord(body) ? body.jobs : [])
}

// The log line a later run reads; only pull request runs print it.
export function testedLine(
  { env, event }: Run,
  ran: string[],
  items: Record<string, string[]> = {}
): string | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  const pr = readPr(event)
  if (pr === undefined || !SHA.test(env.GITHUB_SHA ?? "")) return undefined
  const merge = env.GITHUB_SHA ?? ""
  const tested: Tested =
    Object.keys(items).length === 0
      ? { pr: pr.number, merge, ran }
      : { pr: pr.number, merge, ran, items }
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
  const items: Record<string, string[]> = {}
  for (const [check, list] of Object.entries(
    isRecord(raw.items) ? raw.items : {}
  )) {
    if (Array.isArray(list)) {
      items[check] = list.filter((i) => typeof i === "string")
    }
  }
  return { pr: raw.pr, merge: raw.merge, ran: raw.ran, items }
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
// checks: the checks without items; items: each item of the item checks,
// by itemKey.
async function search(
  run: Run,
  checks: string[],
  items: string[]
): Promise<Earlier> {
  const { env, cwd } = run
  const pr = readPr(run.event)
  const sha = env.GITHUB_SHA ?? ""
  if (pr === undefined || !SHA.test(sha)) {
    throw new Error("this run's pull request could not be read")
  }
  const planName = planJobName(run)
  const current = { sha, base: parents(cwd, sha)[0] }
  const signal = AbortSignal.timeout(TIMEOUT_MS)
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
  const pending = new Set([...checks, ...items])
  const passed: [string, Passed[string]][] = []
  for (const [i, run] of runs.entries()) {
    if (pending.size === 0) break
    const jobs = jobLists[i] ?? []
    const plan = jobs.find((j) => j.name === planName)
    if (plan === undefined) continue
    const green: string[] = []
    const running = new Set<string>()
    const undecided = items.filter((n) => pending.has(n))
    for (const name of checks.filter((n) => pending.has(n))) {
      const outcome = result(jobs, name)
      if (outcome === "failed") pending.delete(name)
      if (outcome === "success") green.push(name)
      if (outcome === "running" && older(run)) running.add(name)
    }
    green.push(...running)
    // The log is read only when a job passed or runs, or an item is still
    // undecided; it counts only when the plan ran its check (or item).
    if (green.length === 0 && undecided.length === 0) continue
    const log = await get(`/actions/jobs/${String(plan.id)}/logs`).then((r) =>
      r.text()
    )
    const tested = readTested(log)
    if (tested === undefined || tested.pr !== pr.number) continue
    const byItem = await earlierItems(
      get,
      jobs,
      undecided,
      tested.items ?? {},
      older(run)
    )
    for (const key of byItem.failed) pending.delete(key)
    for (const key of byItem.running) running.add(key)
    const ran = [
      ...green.filter((n) => tested.ran.includes(n)),
      ...byItem.passed,
      ...byItem.running,
    ]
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
export async function findPassed(run: Run): Promise<Earlier | undefined> {
  const { config } = run
  if (run.env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  if (!config.ok || !config.reusePassed) return undefined
  try {
    const lists = listItems(run.cwd, config.checks)
    const plain = config.checks.filter((c) => c.items.length === 0)
    const items = config.checks.flatMap((c) =>
      (lists.get(c.name) ?? []).map((item) => itemKey(c.name, item))
    )
    return await search(
      run,
      plain.map((c) => c.name),
      items
    )
  } catch (error) {
    console.log(`Skipwise reuses no earlier passes: ${errorText(error)}`)
    return undefined
  }
}
