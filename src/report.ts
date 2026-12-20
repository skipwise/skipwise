import { readFileSync } from "node:fs"

import { isRecord, OUTPUT_NAME } from "./config.ts"
import { apiJobs, type ApiJob, checkJob } from "./check-jobs.ts"
import { type Env, errorText, githubRequest } from "./github.ts"
import { MAX_JOBS, MAX_NAME, readJobGraph } from "./job-graph.ts"
import { type PlanOutput } from "./plan-output.ts"

const AUDIENCE = "skipwise.dev"
const TIMEOUT_MS = 10_000
const PAGE = 100

// Labels, not URLs, in errors: the OIDC request URL carries a token.
export async function call(
  label: string,
  url: string,
  init: RequestInit
): Promise<Response> {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`${label} answered ${response.status}`)
  return response
}

const KEPT_REASONS = new Set([
  "not in the agent hint",
  "no matching files changed",
  "marked always",
  "final stage runs every check",
])

// The planner's reasons can name files or echo commit text, so only fixed
// wording or a check name sent anyway leaves the runner; anything else
// becomes "other".
function safeReason(reason: string, names: Set<string>): string {
  if (KEPT_REASONS.has(reason)) return reason
  if (reason.startsWith("needed by ")) {
    const need = reason.slice("needed by ".length)
    return names.has(need) ? reason : "needed by another check"
  }
  if (/^passed on \S+, no matching files changed since$/.test(reason)) {
    return "passed earlier, no matching files changed since"
  }
  if (
    /^running in run \d+ on \S+, no matching files changed since$/.test(reason)
  ) {
    return "running in an earlier run, no matching files changed since"
  }
  if (reason.endsWith(" changed (CI or Skipwise config)")) {
    return "CI or Skipwise config changed"
  }
  if (reason.endsWith(" changed")) return "files changed"
  if (/^unknown check ".*" in hint$/.test(reason))
    return "unknown check in hint"
  if (
    /^(check "|\.skipwise\.json |skipwise error|planner error)/.test(reason)
  ) {
    return "error, every check runs"
  }
  return "other"
}

// A name GitHub can take as an output (any other fails the plan job), up to
// the dashboard's length.
const sendable = (name: string) =>
  OUTPUT_NAME.test(name) && name.length <= MAX_NAME

// Only these fields leave the runner, whatever else the plan holds.
export function safePlan(plan: PlanOutput): {
  stage: string
  hint: string[]
  checks: {
    name: string
    decision: string
    reason: string
    items?: { total: number; run: number }
  }[]
} {
  const kept = plan.checks.filter((c) => sendable(c.name))
  const names = new Set(kept.map((c) => c.name))
  const checks = kept.map(({ name, decision, reason, items, itemsTotal }) => ({
    name,
    decision,
    reason: safeReason(reason, names),
    // An item check's counts: every item, and how many of them ran.
    ...(items &&
      itemsTotal !== undefined && {
        items: {
          total: itemsTotal,
          run: items.filter((i) => i.decision === "run").length,
        },
      }),
  }))
  // The hint is commit-message text, so only the check names in it are kept.
  const hint = [...new Set(plan.hint.filter((h) => names.has(h)))]
  return { stage: plan.stage, hint, checks }
}

// Paged up to the job graph's limit.
async function readJobs(env: Env, signal: AbortSignal): Promise<ApiJob[]> {
  const run = `/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs`
  const jobs: ApiJob[] = []
  for (let page = 1; page <= MAX_JOBS / PAGE; page++) {
    const response = await githubRequest(
      env,
      `${run}?per_page=${PAGE}&page=${page}`,
      signal
    )
    const body: unknown = await response.json()
    jobs.push(...apiJobs(body))
    const listed = isRecord(body) && Array.isArray(body.jobs) ? body.jobs : []
    if (listed.length < PAGE) break
  }
  return jobs
}

export async function oidcToken(
  env: Env,
  signal: AbortSignal
): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!url || !token) {
    throw new Error(
      "no OIDC token: give the job `permissions: id-token: write`"
    )
  }
  const response = await call(
    "the GitHub OIDC service",
    `${url}&audience=${AUDIENCE}`,
    { headers: { authorization: `Bearer ${token}` }, signal }
  )
  const body: unknown = await response.json()
  if (!isRecord(body) || typeof body.value !== "string") {
    throw new Error("the GitHub OIDC service gave no token")
  }
  return body.value
}

// The head commit of a pull request, not GitHub's merge commit.
function headSha(env: Env): string | undefined {
  try {
    const event: unknown = JSON.parse(
      readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")
    )
    const pr = isRecord(event) ? event.pull_request : undefined
    const head = isRecord(pr) ? pr.head : undefined
    if (isRecord(head) && typeof head.sha === "string") return head.sha
  } catch {
    // No event file: fall back to GITHUB_SHA.
  }
  return env.GITHUB_SHA
}

/**
 * The endpoint input without a trailing slash, or skipwise.dev. The OIDC
 * token is minted for skipwise.dev, so it only goes over https to
 * skipwise.dev or a subdomain, or to a local test server; anything else
 * throws.
 */
export function endpointOf(env: Env): string {
  const endpoint = (env.INPUT_ENDPOINT || `https://${AUDIENCE}`).replace(
    /\/+$/,
    ""
  )
  const { protocol, hostname } = new URL(endpoint)
  const local = hostname === "localhost" || hostname === "127.0.0.1"
  const ours = hostname === AUDIENCE || hostname.endsWith(`.${AUDIENCE}`)
  if (
    (protocol === "https:" && (ours || local)) ||
    (protocol === "http:" && local)
  ) {
    return endpoint
  }
  throw new Error(`the endpoint must be https://${AUDIENCE} or a subdomain`)
}

async function send(env: Env, output: PlanOutput): Promise<string> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const endpoint = endpointOf(env)
  const plan = safePlan(output)
  // Job times are optional: a token that may not read jobs sends none.
  const [jobs, token, graph] = await Promise.all([
    readJobs(env, signal).catch(() => undefined),
    oidcToken(env, signal),
    readJobGraph(env, signal),
  ])
  const checks = plan.checks.map((c) => ({
    ...c,
    job: jobs && checkJob(c.name, jobs),
  }))
  const body = {
    version: 1,
    runId: Number(env.GITHUB_RUN_ID),
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    sha: headSha(env),
    stage: plan.stage,
    hint: plan.hint,
    checks,
    jobs: graph,
  }
  await call("the Skipwise endpoint", `${endpoint}/api/v1/runs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  })
  return `Skipwise: run reported to ${endpoint}`
}

export function hasOidc(env: Env): boolean {
  return Boolean(
    env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  )
}

// The gate's report to the dashboard, only when the job may ask for an OIDC
// token; without one (Dependabot, a fork, no `id-token: write`) one plain
// line. Never fails or holds up the gate: any error is a warning.
export async function report(env: Env, plan: PlanOutput): Promise<string> {
  if (!hasOidc(env)) {
    return "Skipwise: not reported to the dashboard (no OIDC token: a Dependabot or fork run, or no `id-token: write`)."
  }
  try {
    return await send(env, plan)
  } catch (error) {
    return `::warning::Skipwise could not report this run: ${errorText(error)}`
  }
}
