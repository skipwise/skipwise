import { type ActionResult } from "./action.ts"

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
  for (const c of decisions.checks) {
    for (const [name, u] of [
      [c.name, c] as const,
      ...(c.items ?? []).map((i) => [`${c.name}: ${i.name}`, i] as const),
    ]) {
      lines.push(
        `| ${cell(name)} | ${u.run ? "run" : "skip"} | ${cell(u.reason)} |`
      )
    }
  }
  return `${lines.join("\n")}\n`
}
