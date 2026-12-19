import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { type Check, OUTPUT_NAME } from "./config.ts"
import { hintStage, pickStage } from "./event.ts"
import { readChanges } from "./git.ts"
import { type Env, errorText, readRun, type Run } from "./github.ts"
import { groups, itemErrors, listItems, ranItems } from "./items.ts"
import { jobOutputs, workflowPath } from "./job-graph.ts"
import { type PlanOutput } from "./plan-output.ts"
import { type Plan, plan, runAll } from "./planner.ts"
import { sendPlan } from "./live-plan.ts"
import { findPassed, testedLine } from "./reuse.ts"
import { cancelRuns } from "./supersede.ts"
import { baseVars, type PickedVars, pickVars } from "./vars.ts"

const LOCAL_WORKFLOW =
  /^[\t -]*uses:\s*["']?\.\/(\.github\/workflows\/[^\s"'#@]+)/gm

// final: every check runs because of the stage or an error, or a pull request
// skips by paths with skipOnFinal, so the gate may turn green. A quick run is
// never final, even when every check ran. hint is
// the agent's Skipwise-Run list on a quick run; full: the line also had
// "+full", so the gate starts the full run when this quick run passes. vars:
// each declared var's value, and the line's key=value words not used. items:
// per item check, its item folders.
export type ActionResult = {
  why: string
  final: boolean
  plan: Plan
  hint?: string[]
  full?: boolean
  vars?: PickedVars
  items?: Map<string, string[]>
}

// The workflow file that runs Skipwise (from GITHUB_WORKFLOW_REF) and every
// local workflow it calls, in turn. undefined when one cannot be read, so the
// planner counts every workflow file.
function workflowFiles(env: Env, cwd: string): string[] | undefined {
  const first = workflowPath(env)
  if (first === undefined) return undefined
  const queue = [first]
  const found = new Set<string>()
  while (queue.length > 0) {
    const file = queue.pop() ?? ""
    if (file.includes("..")) return undefined
    if (found.has(file)) continue
    found.add(file)
    try {
      const text = readFileSync(join(cwd, file), "utf8")
      for (const m of text.matchAll(LOCAL_WORKFLOW)) queue.push(m[1] ?? "")
    } catch {
      return undefined
    }
  }
  return [...found]
}

function planRun(
  { env, cwd, event, config }: Run,
  passed: unknown
): ActionResult {
  const stage = pickStage(
    env.GITHUB_EVENT_NAME ?? "",
    event,
    env.GITHUB_SHA ?? ""
  )
  const changes =
    stage.stage === "quick" ? readChanges(stage.range, cwd) : undefined
  const decided = hintStage(stage, changes, Number(env.GITHUB_RUN_ATTEMPT))
  const workflows = workflowFiles(env, cwd)
  const words = decided.vars ?? []
  const base =
    words.length > 0 && stage.stage === "quick"
      ? baseVars(cwd, stage.range)
      : undefined
  const vars = config.ok ? pickVars(config.vars, words, base) : undefined
  const lists = config.ok ? listItems(cwd, config.checks) : new Map()
  const items = Object.fromEntries(lists)
  if (decided.final) {
    const { why } = decided
    // A push diff covers only that push, not the whole branch, so only a
    // pull request's final run may skip by paths.
    const changedFiles =
      env.GITHUB_EVENT_NAME === "pull_request" ? changes?.files : undefined
    return {
      why,
      final: true,
      plan: plan(config, {
        stage: "final",
        changedFiles,
        passed,
        workflowFiles: workflows,
        items,
      }),
      vars,
      items: lists,
    }
  }
  const { why, hint, full, changes: read } = decided
  return {
    why,
    final: false,
    plan: plan(config, {
      stage: "quick",
      changedFiles: read.files,
      hint,
      passed,
      workflowFiles: workflows,
      items,
    }),
    hint,
    full,
    vars,
    items: lists,
  }
}

// Every failure runs every check it can name; with no names, unreachable
// fails the plan job. passed: earlier passes on this pull request, from
// findPassed.
export function decideRun(run: Run, passed?: unknown): ActionResult {
  const { config } = run
  if (!config.ok) {
    const { reason, names } = config
    return { why: reason, final: true, plan: runAll(names, reason) }
  }
  try {
    return planRun(run, passed)
  } catch (error) {
    const names = config.checks.map((c) => c.name)
    const reason = `skipwise error: ${String(error)}`
    const vars = pickVars(config.vars, [], undefined)
    return { why: reason, final: true, plan: runAll(names, reason), vars }
  }
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/[\r\n]/g, " ")
}

// Shown in the summary and as log warnings.
function ignoredText({ plan: result, vars }: ActionResult): string[] {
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
  if (decisions.checks.length === 0) {
    lines.push("No checks were read, so every job runs.")
    return `${lines.join("\n")}\n`
  }
  lines.push("| Check | Decision | Reason |", "| --- | --- | --- |")
  for (const c of decisions.checks) {
    const decision = c.run ? "run" : "skip"
    lines.push(`| ${cell(c.name)} | ${decision} | ${cell(c.reason)} |`)
    for (const i of c.items ?? []) {
      const item = `${c.name}: ${i.name}`
      lines.push(
        `| ${cell(item)} | ${i.run ? "run" : "skip"} | ${cell(i.reason)} |`
      )
    }
  }
  return `${lines.join("\n")}\n`
}

// The decisions for the gate, sent as one line of JSON.
function planOutput({
  final,
  plan: result,
  hint = [],
  full = false,
}: ActionResult): PlanOutput {
  return {
    stage: final ? "final" : "quick",
    hint,
    full,
    checks: result.checks.map((c) => ({
      name: c.name,
      decision: c.run ? "run" : "skip",
      reason: c.reason,
      adopt: c.adopt,
      items: c.items?.map((i) => ({
        name: i.name,
        decision: i.run ? "run" : "skip",
        reason: i.reason,
        adopt: i.adopt,
      })),
    })),
  }
}

// The older runs whose still-running checks this run takes the results of.
export function adoptedRuns({ plan: result }: ActionResult): number[] {
  const units = result.checks.flatMap((c) => [c, ...(c.items ?? [])])
  return [...new Set(units.flatMap((u) => u.adopt ?? []))]
}

// "true" runs a check's job and empty skips it, so a job reads
// `if: needs.plan.outputs.<check>`; an item check that runs gets its items
// to run instead, as a JSON list of groups for `strategy.matrix`. A name
// GitHub cannot take as an output gets no line; unreachable fails the plan
// job for it. Each var's value follows, such as
// `runs-on: ${{ needs.plan.outputs.runner }}`.
export function outputs(result: ActionResult, checks: Check[] = []): string {
  const ran = ranItems(result.plan)
  const value = (name: string, run: boolean): string => {
    const items = ran[name]
    if (!run) return ""
    if (items === undefined) return "true"
    const perJob = checks.find((c) => c.name === name)?.perJob ?? 1
    return JSON.stringify(groups(items, perJob))
  }
  const lines = result.plan.checks
    .filter((c) => OUTPUT_NAME.test(c.name) && c.name !== "plan")
    .map((c) => `${c.name}=${value(c.name, c.run)}\n`)
  for (const v of result.vars?.values ?? [])
    lines.push(`${v.name}=${v.value}\n`)
  return `${lines.join("")}plan=${JSON.stringify(planOutput(result))}\n`
}

// The keys of the plan job's `outputs:` in the workflow file of this run,
// from the checkout; undefined when they can't be read (such as a plan job
// in a called workflow).
function planJobOutputs({ env, cwd }: Run): string[] | undefined {
  const path = workflowPath(env)
  if (path === undefined) return undefined
  try {
    const text = readFileSync(join(cwd, path), "utf8")
    return jobOutputs(text, env.GITHUB_JOB ?? "")
  } catch {
    return undefined
  }
}

/**
 * Why a check could never run, each an error that fails the plan job, so
 * the gate (which needs it) turns red: an empty output skips a job, so a
 * check without its output line would be skipped for good. warning: the
 * workflow could not be read to compare its outputs.
 */
export function unreachable(
  run: Run,
  result: ActionResult
): { errors: string[]; warning?: string } {
  const names = result.plan.checks.map((c) => c.name)
  if (names.length === 0) {
    return { errors: [`No check to plan (${result.why}), so none would run.`] }
  }
  const bad = names.filter((n) => !OUTPUT_NAME.test(n) || n === "plan")
  if (bad.length > 0) {
    return {
      errors: bad.map(
        (n) =>
          `Check "${n}" can't be an output: use letters, digits, _ and -, and not "plan".`
      ),
    }
  }
  const items = itemErrors(result.items ?? new Map())
  const have = planJobOutputs(run)
  if (have === undefined) {
    return {
      errors: items,
      warning:
        "Skipwise could not read the plan job's outputs from the workflow file, so it did not check that every check has one.",
    }
  }
  const id = run.env.GITHUB_ACTION ?? ""
  const step = id === "" || id.startsWith("__") ? "skipwise" : id
  const vars = result.vars?.values.map((v) => v.name) ?? []
  const missing = ["plan", ...names, ...vars]
    .filter((n) => !have.includes(n))
    .map(
      (n) =>
        `The plan job has no output "${n}": add \`${n}: \${{ steps.${step}.outputs.${n} }}\` under its outputs.`
    )
  return { errors: [...items, ...missing] }
}

async function main(): Promise<void> {
  const env = process.env
  const run = readRun(env, env.GITHUB_WORKSPACE ?? process.cwd())
  const earlier = await findPassed(run)
  const result = decideRun(run, earlier?.passed)
  const text = summary(result)
  if (env.GITHUB_OUTPUT)
    appendFileSync(
      env.GITHUB_OUTPUT,
      outputs(result, run.config.ok ? run.config.checks : [])
    )
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text)
  console.log(text)
  for (const ignored of ignoredText(result)) {
    console.log(`::warning::${ignored}`)
  }
  const ran = result.plan.checks.filter((c) => c.run).map((c) => c.name)
  const tested = testedLine(run, ran, ranItems(result.plan))
  if (tested !== undefined) console.log(tested)
  const [cancelled, live] = await Promise.all([
    cancelRuns(env, earlier?.open ?? [], adoptedRuns(result)),
    sendPlan(env, planOutput(result)),
  ])
  for (const line of cancelled) console.log(line)
  if (live !== undefined) console.log(live)
  const { errors, warning } = unreachable(run, result)
  if (warning !== undefined) console.log(`::warning::${warning}`)
  for (const error of errors) console.log(`::error::${error}`)
  if (errors.length > 0) process.exitCode = 1
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(
      `::error::Skipwise failed, so no check runs and the gate stays red: ${errorText(error)}`
    )
    process.exitCode = 1
  }
}
