import { type ActionResult } from "./action.ts"
import { NOT_CHANGED, unchanged } from "./planner.ts"

// Item rows shown per item check; items skipped as unchanged fold into one.
const MAX_ITEM_ROWS = 50

const count = (n: number) => n.toLocaleString("en-US")

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/[\r\n]/g, " ")
}

// Shown in the summary and as log warnings.
export function ignoredText({ plan: result, vars }: ActionResult): string[] {
  const lines: string[] = []
  if (result.ignored !== undefined) {
    lines.push(
      `Skipwise-Run names that are not checks, ignored: ${result.ignored.join(", ")}`
    )
  }
  if (vars !== undefined && vars.ignored.length > 0) {
    lines.push(`Skipwise-Run vars ignored: ${vars.ignored.join(", ")}`)
  }
  return lines
}

function varsText({ vars }: ActionResult): string | undefined {
  if (vars === undefined || vars.values.length === 0) return undefined
  const values = vars.values.map(
    (v) => `${v.name}=${v.value}${v.from === "hint" ? " (from the hint)" : ""}`
  )
  return `Vars: ${values.join(", ")}`
}

export function summary(result: ActionResult): string {
  const { why, plan: decisions } = result
  const lines = [`### Skipwise: ${cell(why)}`, ""]
  for (const ignored of ignoredText(result)) {
    lines.push(`**Warning:** ${cell(ignored)}`, "")
  }
  const vars = varsText(result)
  if (vars !== undefined) lines.push(cell(vars), "")
  if (decisions.runAll && decisions.reason !== why) {
    lines.push(`Every check runs: ${cell(decisions.reason ?? "")}`, "")
  }
  for (const note of result.notes ?? []) lines.push(cell(note), "")
  if (decisions.checks.length === 0) {
    lines.push("No checks were read, so every job runs.")
    return `${lines.join("\n")}\n`
  }
  lines.push("| Check | Decision | Reason |", "| --- | --- | --- |")
  const row = (name: string, decision: string, reason: string) =>
    lines.push(`| ${cell(name)} | ${decision} | ${cell(reason)} |`)
  for (const c of decisions.checks) {
    row(c.name, c.run ? "run" : "skip", c.reason)
    const items = c.items ?? []
    const shown = items.filter((i) => !unchanged(i))
    for (const i of shown.slice(0, MAX_ITEM_ROWS)) {
      row(`${c.name}: ${i.name}`, i.run ? "run" : "skip", i.reason)
    }
    if (shown.length > MAX_ITEM_ROWS) {
      row(`… and ${count(shown.length - MAX_ITEM_ROWS)} more`, "", "")
    }
    const folded = items.length - shown.length
    if (folded > 0) {
      row(`${c.name}: ${count(folded)} items`, "skip", NOT_CHANGED)
    }
  }
  return `${lines.join("\n")}\n`
}
