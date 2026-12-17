import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { OUTPUT_NAME, readConfig } from "./config.ts"
import { parseHint, pickStage } from "./event.ts"
import { readChanges } from "./git.ts"
import { type Env, errorText, type Run } from "./github.ts"
import { workflowPath } from "./job-graph.ts"
import { type Plan, plan, runAll } from "./planner.ts"
import { report } from "./report.ts"
import { sendPlan } from "./live-plan.ts"
import { findPassed, testedLine } from "./reuse.ts"

const LOCAL_WORKFLOW =
  /^[\t -]*uses:\s*["']?\.\/(\.github\/workflows\/[^\s"'#@]+)/gm

// final: every check runs because of the stage or an error, or a pull request
// skips by paths with skipOnFinal, so the gate may turn green. A quick run is
// never final, even when every check ran. hint is
// the agent's Skipwise-Run list on a quick run.
export type ActionResult = {
  why: string
  final: boolean
  plan: Plan
  hint?: string[]
}

export function readRun(env: Env, cwd: string): Run {
  let event: unknown
  try {
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"))
  } catch {
    // No event: pickStage runs every check.
  }
  return { env, cwd, event, config: readConfig(cwd) }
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
  const hint = changes && parseHint(changes.message)
  const workflows = workflowFiles(env, cwd)
  if (changes === undefined || hint === undefined) {
    const why =
      changes === undefined
        ? stage.why
        : "no Skipwise-Run line in the head commit"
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
      }),
    }
  }
  return {
    why: `${stage.why} with a Skipwise-Run line`,
    final: false,
    plan: plan(config, {
      stage: "quick",
      changedFiles: changes.files,
      hint,
      passed,
      workflowFiles: workflows,
    }),
    hint,
  }
}

// Every failure runs every check: unknown names leave the outputs empty, and
// the workflow treats an empty output as "run". passed: earlier passes on this
// pull request, from findPassed.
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
    return { why: reason, final: true, plan: runAll(names, reason) }
  }
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/[\r\n]/g, " ")
}

// Shown in the summary and as a log warning.
function ignoredText({ plan: result }: ActionResult): string | undefined {
  if (result.ignored === undefined) return undefined
  return `Skipwise-Run names that are not checks, ignored: ${result.ignored.join(", ")}`
}

export function summary(result: ActionResult): string {
  const { why, plan: decisions } = result
  const lines = [`### Skipwise: ${cell(why)}`, ""]
  const ignored = ignoredText(result)
  if (ignored !== undefined) lines.push(`**Warning:** ${cell(ignored)}`, "")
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
  }
  return `${lines.join("\n")}\n`
}

// The decisions as one line of JSON, for report mode in the gate job. job:
// the plan job's id, so the gate can tell which job outputs are the plan's.
function planJson(
  { final, plan: result, hint = [] }: ActionResult,
  job?: string
): string {
  return JSON.stringify({
    stage: final ? "final" : "quick",
    job,
    hint,
    checks: result.checks.map((c) => ({
      name: c.name,
      decision: c.run ? "run" : "skip",
      reason: c.reason,
    })),
  })
}

// A name GitHub cannot take as an output is left out, so its job runs. A
// check named "final" only appears in an invalid config, where final is true.
export function outputs(result: ActionResult, job?: string): string {
  const lines = result.plan.checks
    .filter(
      (c) => OUTPUT_NAME.test(c.name) && c.name !== "final" && c.name !== "plan"
    )
    .map((c) => `${c.name}=${c.run}\n`)
  return `${lines.join("")}plan=${planJson(result, job)}\nfinal=${result.final}\n`
}

async function main(): Promise<void> {
  const env = process.env
  if (env.INPUT_REPORT === "true") {
    console.log(await report(env))
    return
  }
  const run = readRun(env, env.GITHUB_WORKSPACE ?? process.cwd())
  const result = decideRun(run, await findPassed(run))
  const text = summary(result)
  const job = env.GITHUB_JOB
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs(result, job))
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text)
  console.log(text)
  const ignored = ignoredText(result)
  if (ignored !== undefined) console.log(`::warning::${ignored}`)
  const ran = result.plan.checks.filter((c) => c.run).map((c) => c.name)
  const tested = testedLine(run, ran)
  if (tested !== undefined) console.log(tested)
  const live = await sendPlan(env, planJson(result, job))
  if (live !== undefined) console.log(live)
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(
      `::warning::Skipwise failed, so every check runs: ${errorText(error)}`
    )
  }
}
