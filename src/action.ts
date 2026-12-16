import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE, parseConfig } from "./config.ts"
import { parseHint, pickStage } from "./event.ts"
import { readChanges } from "./git.ts"
import { type Plan, plan, runAll } from "./planner.ts"
import { report } from "./report.ts"
import { findPassed, testedLine } from "./reuse.ts"

const OUTPUT_NAME = /^[A-Za-z0-9_-]+$/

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
      plan: plan({ config, stage: "final", changedFiles, passed }),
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

export function summary({ why, plan: result }: ActionResult): string {
  const lines = [`### Skipwise: ${cell(why)}`, ""]
  if (result.runAll && result.reason !== why) {
    lines.push(`Every check runs: ${cell(result.reason ?? "")}`, "")
  }
  if (result.checks.length === 0) {
    lines.push("No checks were read, so every job runs.")
    return `${lines.join("\n")}\n`
  }
  lines.push("| Check | Decision | Reason |", "| --- | --- | --- |")
  for (const c of result.checks) {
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
  const ran = result.plan.checks.filter((c) => c.run).map((c) => c.name)
  const tested = testedLine(env, ran)
  if (tested !== undefined) console.log(tested)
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
