import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { OUTPUT_NAME } from "./config.ts"
import { hintStage, pickStage, type Stage } from "./event.ts"
import { readChanges } from "./git.ts"
import { type Env, errorText, readRun, type Run } from "./github.ts"
import {
  allGroups,
  itemNotes,
  changedItems,
  itemErrors,
  itemLists,
  listItems,
  ranUnits,
  runGroups,
} from "./items.ts"
import { jobOutputs, workflowPath } from "./job-graph.ts"
import { type PlanOutput } from "./plan-output.ts"
import { NOT_CHANGED, type Plan, plan, runAll, unchanged } from "./planner.ts"
import { ignoredText, summary } from "./summary.ts"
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
// per item check, its item folders; groups: per item check that runs, its
// items to run here, perJob to a group; notes: lines for the summary about
// how the items run.
export type ActionResult = {
  why: string
  final: boolean
  plan: Plan
  hint?: string[]
  full?: boolean
  vars?: PickedVars
  items?: Map<string, string[]>
  groups?: Record<string, string[]>
  notes?: string[]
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

type Changes = ReturnType<typeof readChanges>

// A quick stage's diff, which it can't plan without; a final stage's only
// picks the items to run, so one that can't be read runs every item.
function stageChanges(stage: Stage, cwd: string): Changes | undefined {
  if (stage.range === undefined) return undefined
  try {
    return readChanges(stage.range, cwd)
  } catch (error) {
    if (stage.stage === "quick") throw error
    return undefined
  }
}

function planRun(
  { env, cwd, config }: Run,
  passed: unknown,
  lists: Map<string, string[]>,
  stage: Stage,
  changes: Changes | undefined,
  scoped: Map<string, string[]> | undefined
): ActionResult {
  const decided = hintStage(stage, changes, Number(env.GITHUB_RUN_ATTEMPT))
  const workflows = workflowFiles(env, cwd)
  const words = decided.vars ?? []
  const base =
    words.length > 0 && stage.stage === "quick"
      ? baseVars(cwd, stage.range)
      : undefined
  const vars = config.ok ? pickVars(config.vars, words, base) : undefined
  const items = Object.fromEntries(lists)
  const changed = scoped && Object.fromEntries(scoped)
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
        changed,
      }),
      vars,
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
      changed,
    }),
    hint,
    full,
    vars,
  }
}

// Every failure runs every check it can name; with no names, unreachable
// fails the plan job. passed: earlier passes on this pull request, from
// findPassed; lists: each item check's items, listed here when not given.
export function decideRun(
  run: Run,
  passed?: unknown,
  lists?: Map<string, string[]>
): ActionResult {
  const { config, env } = run
  if (!config.ok) {
    const { reason, names } = config
    return { why: reason, final: true, plan: runAll(names, reason) }
  }
  let listed = lists
  let scoped: Map<string, string[]> | undefined
  try {
    listed ??= listItems(run.cwd, config.checks)
    const event = env.GITHUB_EVENT_NAME ?? ""
    const stage = pickStage(event, run.event, env.GITHUB_SHA ?? "")
    const changes = stageChanges(stage, run.cwd)
    scoped = changes && changedItems(config.checks, listed, changes.files)
    const result = planRun(run, passed, listed, stage, changes, scoped)
    const groups = runGroups(result.plan, config.checks)
    const everyItem = listed.size > 0 && scoped === undefined
    return {
      ...result,
      items: listed,
      groups,
      notes: itemNotes(groups, config.checks, everyItem),
    }
  } catch (error) {
    const names = config.checks.map((c) => c.name)
    const reason = `skipwise error: ${String(error)}`
    const vars = pickVars(config.vars, [], undefined)
    // The changed items of an item check run (all of them when the changes
    // weren't read), when its items could be listed; none changed skips it.
    const lists = scoped ?? listed
    const groups = lists && allGroups(lists, config.checks)
    const result = runAll(names, reason)
    for (const check of result.checks) {
      if (groups?.[check.name]?.length === 0) {
        check.run = false
        check.reason = NOT_CHANGED
      }
    }
    return {
      why: reason,
      final: true,
      plan: result,
      vars,
      groups,
      notes:
        groups &&
        itemNotes(groups, config.checks, !scoped && (listed?.size ?? 0) > 0),
    }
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
export function outputs(result: ActionResult): string {
  const value = (name: string, run: boolean): string => {
    const groups = result.groups?.[name]
    return !run ? "" : groups ? JSON.stringify(groups) : "true"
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
  const lists = itemLists(run.cwd, run.config)
  const earlier = await findPassed(run, lists ?? new Map())
  const result = decideRun(run, earlier?.passed, lists)
  const text = summary(result)
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs(result))
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text)
  console.log(text)
  for (const ignored of ignoredText(result)) {
    console.log(`::warning::${ignored}`)
  }
  const tested = testedLine(run, ranUnits(result.plan))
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
