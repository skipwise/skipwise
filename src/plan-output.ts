import { isRecord } from "./config.ts"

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
// gate. full: a quick run whose Skipwise-Run line had "+full".
export type PlanOutput = {
  stage: "quick" | "final"
  hint: string[]
  full: boolean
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
    checks,
  }
}
