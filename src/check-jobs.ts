import { isRecord, records } from "./config.ts"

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

// "test (24)" -> "test": GitHub names a matrix job's legs "<job> (a, b)",
// and cuts a long name short with "..." before its ")".
export const baseName = (job: string) =>
  job.replace(/ \((?:.*\)|.*\.\.\.)$/, "")

/**
 * What ran a check in this run: the job named like it or its matrix jobs;
 * else the steps named like it (a check run as a step of a shared job), with
 * `in` the names of the jobs holding them.
 */
export function checkRuns(
  check: string,
  jobs: ApiJob[]
): { runs: Timed[]; in?: string[] } {
  const own = jobs.filter((j) => j.name === check || baseName(j.name) === check)
  if (own.length > 0) return { runs: own }
  const holders = jobs.filter((j) => j.steps.some((s) => s.name === check))
  return {
    runs: holders.flatMap((j) => j.steps.filter((s) => s.name === check)),
    in: [...new Set(holders.map((j) => baseName(j.name)))],
  }
}

/**
 * The job a check ran in, or the step named like it, or undefined when none
 * can be told: steps named like it in two different jobs, or a job that was
 * skipped before its steps were listed.
 */
export function checkJob(check: string, jobs: ApiJob[]): CheckJob | undefined {
  const { runs, in: owners = [] } = checkRuns(check, jobs)
  if (runs.length === 0 || owners.length > 1) return undefined
  const [owner] = owners
  return owner === undefined ? merge(runs) : { ...merge(runs), in: owner }
}
