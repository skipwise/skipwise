import { isRecord } from "./config.ts"
import { type PlanOutput, readPlan } from "./plan-output.ts"

// What the gate job's `needs` say: the jobs that failed or were cancelled,
// each job's result by id, and the plan from the one whose `plan` output is
// a Skipwise plan.
export type Needs = {
  bad: string[]
  results: Map<string, unknown>
  plan: PlanOutput | undefined
}

// The needs, `${{ toJSON(needs) }}`; undefined when it is not that.
export function readNeeds(text: string): Needs | undefined {
  let needs: unknown
  try {
    needs = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(needs)) return undefined
  const bad: string[] = []
  const results = new Map<string, unknown>()
  let plan: PlanOutput | undefined
  for (const [id, need] of Object.entries(needs)) {
    if (!isRecord(need)) return undefined
    results.set(id, need.result)
    if (need.result === "failure" || need.result === "cancelled") bad.push(id)
    const output = isRecord(need.outputs) ? need.outputs.plan : undefined
    if (plan === undefined && typeof output === "string") {
      plan = readPlan(output)
    }
  }
  return { bad, results, plan }
}
