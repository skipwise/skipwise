import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE, parseConfig } from "./config.ts"
import { parseHint, pickStage } from "./event.ts"
import { readChanges } from "./git.ts"
import { workflowPath } from "./job-graph.ts"
import { type Plan, plan, runAll } from "./planner.ts"
import { report } from "./report.ts"
import { sendPlan } from "./live-plan.ts"
import { findPassed, testedLine } from "./reuse.ts"

const OUTPUT_NAME = /^[A-Za-z0-9_-]+$/
const LOCAL_WORKFLOW =
  /^[\t -]*uses:\s*["']?\.\/(\.github\/workflows\/[^\s"'#@]+)/gm

type Env = Record<string, string | undefined>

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

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"))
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
  config: unknown,
  env: Env,
  cwd: string,
  passed: unknown
): ActionResult {
  const event = readJson(env.GITHUB_EVENT_PATH ?? "")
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
      plan: plan({
        config,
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
    plan: plan({
      config,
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
export function decideRun(
  env: Env,
  cwd: string,
  passed?: unknown
): ActionResult {
  let config: unknown
  try {
    config = readJson(join(cwd, CONFIG_FILE))
  } catch (error) {
    const reason = `${CONFIG_FILE} could not be read: ${String(error)}`
    return { why: reason, final: true, plan: runAll([], reason) }
  }
  const parsed = parseConfig(config)
  if (!parsed.ok) {
    const { reason, names } = parsed
    return { why: reason, final: true, plan: runAll(names, reason) }
  }
  try {
    return planRun(config, env, cwd, passed)
  } catch (error) {
    const names = parsed.checks.map((c) => c.name)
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

// The decisions as one line of JSON, for report mode in the gate job.
function planJson({ final, plan: result, hint = [] }: ActionResult): string {
  return JSON.stringify({
    stage: final ? "final" : "quick",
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
export function outputs(result: ActionResult): string {
  const lines = result.plan.checks
    .filter(
      (c) => OUTPUT_NAME.test(c.name) && c.name !== "final" && c.name !== "plan"
    )
    .map((c) => `${c.name}=${c.run}\n`)
  return `${lines.join("")}plan=${planJson(result)}\nfinal=${result.final}\n`
}

async function main(): Promise<void> {
  const env = process.env
  if (env.INPUT_REPORT === "true") {
    console.log(await report(env))
    return
  }
  const cwd = env.GITHUB_WORKSPACE ?? process.cwd()
  const result = decideRun(env, cwd, await findPassed(env, cwd))
  const text = summary(result)
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs(result))
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text)
  console.log(text)
  const ignored = ignoredText(result)
  if (ignored !== undefined) console.log(`::warning::${ignored}`)
  const ran = result.plan.checks.filter((c) => c.run).map((c) => c.name)
  const tested = testedLine(env, ran)
  if (tested !== undefined) console.log(tested)
  const live = await sendPlan(env, planJson(result))
  if (live !== undefined) console.log(live)
}

if (process.argv[1] === import.meta.filename) {
  try {
    await main()
  } catch (error) {
    console.log(
      `::warning::Skipwise failed, so every check runs: ${String(error)}`
    )
  }
}
