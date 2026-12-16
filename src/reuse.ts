import { readFileSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE, isRecord, parseConfig } from "./config.ts"
import { SHA } from "./event.ts"
import { changedFiles, git } from "./git.ts"

type Env = Record<string, string | undefined>

type Passed = Record<string, { commit: string; files: string[] }>

type Pr = { number: number; headRef: string; headRepo: unknown }

// What one plan run tested: its pull request, merge commit and the checks it
// ran. Printed at the start of a log line, so file names in the summary table
// cannot fake it.
type Tested = { pr: number; merge: string; ran: string[] }

const TESTED = "Skipwise-Tested: "
const TESTED_LINE = /^\S+ Skipwise-Tested: (.*)$/
const MAX_RUNS = 10
const MAX_COMMITS = 100
const TIMEOUT_MS = 10_000

function readPr(env: Env): Pr | undefined {
  const event: unknown = JSON.parse(
    readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")
  )
  const pr = isRecord(event) ? event.pull_request : undefined
  const head = isRecord(pr) ? pr.head : undefined
  if (!isRecord(pr) || typeof pr.number !== "number" || !isRecord(head)) {
    return undefined
  }
  if (typeof head.ref !== "string" || !isRecord(head.repo)) return undefined
  return { number: pr.number, headRef: head.ref, headRepo: head.repo.id }
}

// The log line a later run reads; only pull request runs print it.
export function testedLine(env: Env, ran: string[]): string | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  try {
    const pr = readPr(env)
    if (pr === undefined || !SHA.test(env.GITHUB_SHA ?? "")) return undefined
    const tested: Tested = { pr: pr.number, merge: env.GITHUB_SHA ?? "", ran }
    return `${TESTED}${JSON.stringify(tested)}`
  } catch {
    return undefined
  }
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

function api(env: Env, signal: AbortSignal) {
  const root = `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`
  return async (path: string): Promise<Response> => {
    const response = await fetch(`${root}${path}`, {
      headers: {
        authorization: `Bearer ${env.INPUT_TOKEN ?? ""}`,
        accept: "application/vnd.github+json",
      },
      signal,
    })
    if (!response.ok) {
      throw new Error(`the GitHub API answered ${response.status}`)
    }
    return response
  }
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

// "success" only when every job named like the check, or like "<check> (...)"
// as GitHub names matrix jobs, passed; "none" when one has no result
// (running, cancelled, skipped), so an older run may decide.
function result(
  jobs: Record<string, unknown>[],
  name: string
): "success" | "failed" | "none" {
  const own = jobs.filter(
    (j) =>
      j.name === name ||
      (typeof j.name === "string" &&
        j.name.startsWith(`${name} (`) &&
        j.name.endsWith(")"))
  )
  const open = own.some(
    (j) =>
      j.conclusion === null ||
      j.conclusion === "cancelled" ||
      j.conclusion === "skipped"
  )
  if (own.length === 0 || open) return "none"
  return own.every((j) => j.conclusion === "success") ? "success" : "failed"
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

// Newest run first; per check, the newest run that has a result decides.
async function search(env: Env, cwd: string, names: string[]): Promise<Passed> {
  const pr = readPr(env)
  const workflow = /\/([^/@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? "")?.[1]
  const sha = env.GITHUB_SHA ?? ""
  if (pr === undefined || workflow === undefined || !SHA.test(sha)) {
    throw new Error("this run's pull request or workflow could not be read")
  }
  const current = { sha, base: parents(cwd, sha)[0] }
  const get = api(env, AbortSignal.timeout(TIMEOUT_MS))
  const [runsBody, commitsBody]: unknown[] = await Promise.all([
    get(
      `/actions/workflows/${encodeURIComponent(workflow)}/runs?event=pull_request&branch=${encodeURIComponent(pr.headRef)}&per_page=${MAX_RUNS}`
    ).then((r) => r.json()),
    get(`/pulls/${pr.number}/commits?per_page=${MAX_COMMITS}`).then((r) =>
      r.json()
    ),
  ])
  const prCommits = records(commitsBody).map((c) => c.sha)
  if (prCommits.length >= MAX_COMMITS) {
    throw new Error(`the pull request has ${MAX_COMMITS}+ commits`)
  }
  const runs = records(isRecord(runsBody) ? runsBody.workflow_runs : []).filter(
    (r) =>
      r.id !== Number(env.GITHUB_RUN_ID) &&
      isRecord(r.head_repository) &&
      r.head_repository.id === pr.headRepo
  )
  const pending = new Set(names)
  const passed: [string, Passed[string]][] = []
  for (const run of runs) {
    if (pending.size === 0) break
    const jobsBody: unknown = await get(
      `/actions/runs/${String(run.id)}/jobs?filter=latest&per_page=100`
    ).then((r) => r.json())
    const jobs = records(isRecord(jobsBody) ? jobsBody.jobs : [])
    const plan = jobs.find((j) => j.name === env.GITHUB_JOB)
    if (plan === undefined) continue
    const green: string[] = []
    for (const name of pending) {
      const outcome = result(jobs, name)
      if (outcome === "failed") pending.delete(name)
      if (outcome === "success") green.push(name)
    }
    // The log is read only when a job passed; a pass counts only when the
    // plan ran its check.
    if (green.length === 0) continue
    const log = await get(`/actions/jobs/${String(plan.id)}/logs`).then((r) =>
      r.text()
    )
    const tested = readTested(log)
    if (tested === undefined || tested.pr !== pr.number) continue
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
      if (files !== undefined) {
        passed.push([name, { commit: String(run.head_sha), files }])
      }
    }
  }
  return Object.fromEntries(passed)
}

// Earlier passes on this pull request, read with the job's own token. Only
// with "reusePassed": true; any error means nothing is reused.
export async function findPassed(
  env: Env,
  cwd: string
): Promise<Passed | undefined> {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  try {
    const config = parseConfig(
      JSON.parse(readFileSync(join(cwd, CONFIG_FILE), "utf8"))
    )
    if (!config.ok || !config.reusePassed) return undefined
    const names = config.checks.map((c) => c.name)
    return await search(env, cwd, names)
  } catch (error) {
    const text = String(error).replaceAll(/[\r\n]+/g, " ")
    console.log(`Skipwise reuses no earlier passes: ${text}`)
    return undefined
  }
}
