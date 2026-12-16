import { readFileSync } from "node:fs"

import { isRecord } from "./config.ts"
import { readJobGraph } from "./job-graph.ts"

type Env = Record<string, string | undefined>

type Job = {
  conclusion: unknown
  createdAt: unknown
  startedAt: unknown
  completedAt: unknown
}

type Check = { name: string; decision: string; reason: string; job?: Job }

const AUDIENCE = "skipwise.dev"
const TIMEOUT_MS = 10_000

// Labels, not URLs, in errors: the OIDC request URL carries a token.
async function call(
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
// wording leaves the runner; anything else becomes "other".
function safeReason(reason: string): string {
  if (KEPT_REASONS.has(reason)) return reason
  // Names a check, which is sent anyway.
  if (reason.startsWith("needed by ")) return reason
  if (/^passed on \S+, no matching files changed since$/.test(reason)) {
    return "passed earlier, no matching files changed since"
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

function isCheck(value: unknown): value is Check {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.decision === "string" &&
    typeof value.reason === "string"
  )
}

function readPlan(text: string): {
  stage: string
  hint: string[]
  checks: Check[]
} {
  const plan: unknown = JSON.parse(text)
  if (
    !isRecord(plan) ||
    (plan.stage !== "quick" && plan.stage !== "final") ||
    !Array.isArray(plan.hint) ||
    !plan.hint.every((h) => typeof h === "string") ||
    !Array.isArray(plan.checks) ||
    !plan.checks.every(isCheck)
  ) {
    throw new Error("the plan input is not a Skipwise plan")
  }
  // Only these fields are sent, whatever else the input holds.
  const checks = plan.checks.map(({ name, decision, reason }) => ({
    name,
    decision,
    reason: safeReason(reason),
  }))
  return { stage: plan.stage, hint: plan.hint, checks }
}

async function readJobs(
  env: Env,
  signal: AbortSignal
): Promise<Map<string, Job>> {
  const api = env.GITHUB_API_URL ?? "https://api.github.com"
  const run = `${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
  const response = await call(
    "the GitHub jobs API",
    `${api}/repos/${run}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`,
    {
      headers: {
        authorization: `Bearer ${env.INPUT_TOKEN ?? ""}`,
        accept: "application/vnd.github+json",
      },
      signal,
    }
  )
  const body: unknown = await response.json()
  const jobs = new Map<string, Job>()
  const list = isRecord(body) && Array.isArray(body.jobs) ? body.jobs : []
  for (const job of list.filter(isRecord)) {
    if (typeof job.name !== "string" || jobs.has(job.name)) continue
    jobs.set(job.name, {
      conclusion: job.conclusion,
      createdAt: job.created_at,
      startedAt: job.started_at,
      completedAt: job.completed_at,
    })
  }
  return jobs
}

async function oidcToken(env: Env, signal: AbortSignal): Promise<string> {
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

async function send(env: Env): Promise<string> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const plan = readPlan(env.INPUT_PLAN ?? "")
  const [jobs, token, graph] = await Promise.all([
    readJobs(env, signal),
    oidcToken(env, signal),
    readJobGraph(env, signal),
  ])
  const checks = plan.checks.map((c) => ({ ...c, job: jobs.get(c.name) }))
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
  const endpoint = (env.INPUT_ENDPOINT || `https://${AUDIENCE}`).replace(
    /\/+$/,
    ""
  )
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

// Report mode never fails or holds up the job: any error is a warning.
export async function report(env: Env): Promise<string> {
  try {
    return await send(env)
  } catch (error) {
    const text = String(error).replaceAll(/[\r\n]+/g, " ")
    return `::warning::Skipwise could not report this run: ${text}`
  }
}
