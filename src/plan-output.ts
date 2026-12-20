import { isRecord } from "./config.ts"
import { type Plan, unchanged } from "./planner.ts"

// adopt: the older run whose still-running check this one takes the result
// of; the gate waits for it.
type PlanUnit = {
  name: string
  decision: "run" | "skip"
  reason: string
  adopt?: number
}

// items: an item check's decision per item, but for those skipped as
// unchanged; itemsTotal: its items in all; itemsSkipped: those left out.
type PlanCheck = PlanUnit & {
  items?: PlanUnit[]
  itemsTotal?: number
  itemsSkipped?: number
}

// The plan job's `plan` output: the decisions as one line of JSON, for the
// gate. full: a quick run whose Skipwise-Run line had "+full"; retry:
// retryOnce is on.
export type PlanOutput = {
  stage: "quick" | "final"
  hint: string[]
  full: boolean
  retry: boolean
  checks: PlanCheck[]
}

function readUnit(value: unknown): PlanUnit | undefined {
  if (!isRecord(value)) return undefined
  const { name, decision, reason, adopt } = value
  if (
    typeof name !== "string" ||
    (decision !== "run" && decision !== "skip") ||
    typeof reason !== "string"
  ) {
    return undefined
  }
  if (adopt === undefined) return { name, decision, reason }
  return typeof adopt === "number" && Number.isSafeInteger(adopt)
    ? { name, decision, reason, adopt }
    : undefined
}

function readCheck(value: unknown): PlanCheck | undefined {
  const check = readUnit(value)
  const raw = isRecord(value) ? value.items : undefined
  if (check === undefined || raw === undefined) return check
  if (!Array.isArray(raw)) return undefined
  const items = raw.map(readUnit)
  return items.every((i) => i !== undefined) ? { ...check, items } : undefined
}

// undefined when the text is not a Skipwise plan.
export function readPlan(text: string): PlanOutput | undefined {
  let plan: unknown
  try {
    plan = JSON.parse(text)
  } catch {
    return undefined
  }
  if (
    !isRecord(plan) ||
    (plan.stage !== "quick" && plan.stage !== "final") ||
    !Array.isArray(plan.hint) ||
    !plan.hint.every((h) => typeof h === "string") ||
    !Array.isArray(plan.checks)
  ) {
    return undefined
  }
  const checks: PlanCheck[] = []
  for (const raw of plan.checks) {
    const check = readCheck(raw)
    if (check === undefined) return undefined
    checks.push(check)
  }
  return {
    stage: plan.stage,
    hint: plan.hint,
    full: plan.stage === "quick" && plan.full === true,
    retry: plan.retry === true,
    checks,
  }
}

const unit = ({ name, run, reason, adopt }: Plan["checks"][number]) => ({
  name,
  decision: run ? ("run" as const) : ("skip" as const),
  reason,
  adopt,
})

// The decisions for the gate, sent as one line of JSON. Items skipped as
// unchanged are left out (an item not listed is not planned), counted instead.
export function planOutput({
  final,
  plan: result,
  hint = [],
  full = false,
  retry = false,
}: {
  final: boolean
  plan: Plan
  hint?: string[]
  full?: boolean
  retry?: boolean
}): PlanOutput {
  return {
    stage: final ? "final" : "quick",
    hint,
    full,
    retry,
    checks: result.checks.map((c) => {
      if (c.items === undefined) return unit(c)
      const items = c.items.filter((i) => !unchanged(i))
      return {
        ...unit(c),
        items: items.map(unit),
        itemsTotal: c.items.length,
        itemsSkipped: c.items.length - items.length,
      }
    }),
  }
}
