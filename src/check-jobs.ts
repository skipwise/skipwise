import { isRecord } from "./config.ts"

/** One job of the run as the GitHub jobs API lists it. */
export type ApiJob = {
  name: string
  conclusion: unknown
  createdAt: unknown
  startedAt: unknown
  completedAt: unknown
}

/**
 * A check's job as reported: its own job; its matrix jobs merged, with
 * `count` of them and runnerMs their summed run time; or the one job that
 * runs it as a step, named in `in` (its time is an upper bound for the step;
 * a skipped step gets only the name).
 */
export type CheckJob = Omit<ApiJob, "name"> & {
  runnerMs?: number
  count?: number
  in?: string
}

// Worst first: a merged matrix takes the worst result of its jobs.
const RESULTS = [
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "success",
  "neutral",
  "skipped",
]

export function apiJobs(body: unknown): ApiJob[] {
  const list = isRecord(body) && Array.isArray(body.jobs) ? body.jobs : []
  return list.filter(isRecord).flatMap((job) =>
    typeof job.name === "string"
      ? [
          {
            name: job.name,
            conclusion: job.conclusion,
            createdAt: job.created_at,
            startedAt: job.started_at,
            completedAt: job.completed_at,
          },
        ]
      : []
  )
}

const at = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN)

// The earliest (or latest) of the times, or null when one is missing.
function pick(values: unknown[], latest: boolean): unknown {
  if (values.some((v) => Number.isNaN(at(v)))) return null
  return values.reduce((a, b) => (at(b) > at(a) === latest ? b : a))
}

function merge(jobs: ApiJob[]): CheckJob {
  const [first] = jobs
  if (first !== undefined && jobs.length === 1) {
    const { name: _, ...job } = first
    return job
  }
  const results = jobs.map((j) => j.conclusion)
  const times = (key: "createdAt" | "startedAt" | "completedAt") =>
    jobs.map((j) => j[key])
  const ms = jobs.map((j) => at(j.completedAt) - at(j.startedAt))
  const merged: CheckJob = {
    conclusion: results.includes(null)
      ? null
      : (RESULTS.find((r) => results.includes(r)) ?? null),
    createdAt: pick(times("createdAt"), false),
    startedAt: pick(times("startedAt"), false),
    completedAt: pick(times("completedAt"), true),
    count: jobs.length,
  }
  if (ms.every((m) => m >= 0)) merged.runnerMs = ms.reduce((a, b) => a + b)
  return merged
}

// The job named `name`, else its matrix jobs, `name (a, b)`.
function jobsNamed(name: string, jobs: ApiJob[]): ApiJob[] {
  const own = jobs.filter((j) => j.name === name)
  if (own.length > 0) return own.slice(0, 1)
  return jobs.filter(
    (j) => j.name.startsWith(`${name} (`) && j.name.endsWith(")")
  )
}

/** The job a check ran (or, skipped, would run) in, or undefined when none can be told. */
export function checkJob(
  check: string,
  ran: boolean,
  jobs: ApiJob[],
  byOutput: Map<string, string[]> | undefined
): CheckJob | undefined {
  const own = jobsNamed(check, jobs)
  if (own.length > 0) return merge(own)
  const owners = byOutput?.get(check) ?? []
  const [owner] = owners
  if (owner === undefined || owners.length > 1) return undefined
  const none = {
    conclusion: null,
    createdAt: null,
    startedAt: null,
    completedAt: null,
  }
  if (!ran) return { ...none, in: owner }
  const shared = jobsNamed(owner, jobs)
  return shared.length > 0 ? { ...merge(shared), in: owner } : undefined
}
