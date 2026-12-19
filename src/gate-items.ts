import { githubRequest, type Env, errorText } from "./github.ts"
import { itemVerdicts } from "./item-results.ts"
import { type PlanOutput } from "./plan-output.ts"
import { result, runJobs } from "./reuse.ts"

const TIMEOUT_MS = 10_000

// One line for the log and the job summary; error lines turn the gate red.
type Say = (text: string, error?: boolean) => void

// A check this run took from an older run where it was still running; items:
// for an item check, the items it took.
export type Adopted = { name: string; run: number; items?: string[] }

export type Outcome = ReturnType<typeof result>
// An adopted check's result in its older run; for items, the first that
// failed (or has no result) is named, and it runs while one has no result
// and a job of the check is still going.
export async function adoptedOutcome(
  env: Env,
  jobs: Record<string, unknown>[],
  { name, items }: Adopted
): Promise<{ name: string; is: Outcome }> {
  if (items === undefined) return { name, is: result(jobs, name) }
  const get = (path: string) =>
    githubRequest(env, path, AbortSignal.timeout(TIMEOUT_MS))
  const { failed, missing, running } = await itemVerdicts(get, jobs, {
    [name]: items,
  })
  if (failed[0] !== undefined) return { name: failed[0], is: "failed" }
  if (running.length > 0) return { name, is: "running" }
  if (missing[0] !== undefined) return { name: missing[0], is: "none" }
  return { name, is: "success" }
}

// Per older run, the checks and items this run took from it.
export function adoptedChecks(plan: PlanOutput): Adopted[] {
  return plan.checks.flatMap(({ name, adopt, items = [] }) => {
    const own = adopt === undefined ? [] : [{ name, run: adopt }]
    const runs = new Set(items.flatMap((i) => i.adopt ?? []))
    const taken = [...runs].map((run) => ({
      name,
      run,
      items: items.filter((i) => i.adopt === run).map((i) => i.name),
    }))
    return [...own, ...taken]
  })
}

// Every item the plan ran here needs a passed line from the items step in
// this run; each one that failed or has none is named, red. Without the jobs
// API it is a warning, and the jobs' results decide.
export async function itemsRan(
  env: Env,
  plan: PlanOutput,
  say: Say
): Promise<boolean> {
  const expected = Object.fromEntries(
    plan.checks.flatMap(({ name, decision, items }) =>
      decision === "run" && items !== undefined
        ? [[name, items.filter((i) => i.decision === "run").map((i) => i.name)]]
        : []
    )
  )
  if (Object.keys(expected).length === 0) return true
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let verdicts: Awaited<ReturnType<typeof itemVerdicts>>
  try {
    const jobs = await runJobs(env, Number(env.GITHUB_RUN_ID), signal)
    const get = (path: string) => githubRequest(env, path, signal)
    verdicts = await itemVerdicts(get, jobs, expected)
  } catch (error) {
    say(
      `Could not read this run's item results (${errorText(error)}); give the gate job \`actions: read\`.`
    )
    return true
  }
  const { failed, missing, running } = verdicts
  for (const item of failed) say(`${item} failed.`, true)
  for (const item of [...missing, ...running]) {
    say(
      `${item} was planned but has no result: run it with skipwise/skipwise/items@v1 in its check's job.`,
      true
    )
  }
  return failed.length + missing.length + running.length === 0
}
