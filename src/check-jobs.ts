import { isRecord } from "./config.ts"

type Timed = {
  name: string
  conclusion: unknown
  createdAt: unknown
  startedAt: unknown
  completedAt: unknown
}

/** One job of the run as the GitHub jobs API lists it, with its steps. */
export type ApiJob = Timed & { steps: Timed[] }

/**
 * A check's job as reported: its own job; its matrix jobs merged, with
 * `count` of them and runnerMs their summed run time; or the step named like
 * the check, with the job that ran it in `in` (merged the same way across a
 * matrix).
 */
export type CheckJob = Omit<Timed, "name"> & {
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

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

// A step has no created time; it is queued once its job starts.
function timed(item: Record<string, unknown>, name: string): Timed {
  return {
    name,
    conclusion: item.conclusion,
    createdAt: item.created_at ?? item.started_at,
    startedAt: item.started_at,
    completedAt: item.completed_at,
  }
}

export function apiJobs(body: unknown): ApiJob[] {
  const jobs = records(isRecord(body) ? body.jobs : [])
  return jobs.flatMap((job) =>
    typeof job.name === "string"
      ? [
          {
            ...timed(job, job.name),
            steps: records(job.steps).flatMap((s) =>
              typeof s.name === "string" ? [timed(s, s.name)] : []
            ),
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

function merge(jobs: Timed[]): CheckJob {
  const [first] = jobs
  if (first !== undefined && jobs.length === 1) {
    const { conclusion, createdAt, startedAt, completedAt } = first
    return { conclusion, createdAt, startedAt, completedAt }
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

// "test (24)" -> "test": a matrix job's legs share one name.
const baseName = (job: string) => job.replace(/ \(.*\)$/, "")

/**
 * The job a check ran in, or the step named like it, or undefined when none
 * can be told: steps named like it in two different jobs, or a job that was
 * skipped before its steps were listed.
 */
export function checkJob(check: string, jobs: ApiJob[]): CheckJob | undefined {
  const own = jobsNamed(check, jobs)
  if (own.length > 0) return merge(own)
  const holders = jobs.filter((j) => j.steps.some((s) => s.name === check))
  const owners = new Set(holders.map((j) => baseName(j.name)))
  const [owner] = owners
  if (owner === undefined || owners.size > 1) return undefined
  const steps = holders.flatMap((j) => j.steps.filter((s) => s.name === check))
  return { ...merge(steps), in: owner }
}
