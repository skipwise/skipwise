import { spawnSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type Env, errorText } from "./github.ts"
import { itemLine } from "./item-results.ts"

// Runs the command once per item, with the item's folder in ITEM, and logs
// each item's result as soon as it ends, so a later run reuses the ones that
// passed even when another item fails or the job is cancelled. Returns the
// failed items.
export function runItems(
  env: Env,
  items: string[],
  command: string,
  log: (line: string) => void
): string[] {
  const failed: string[] = []
  for (const item of items) {
    log(`::group::${item}`)
    const passed = bash(env, command, { ITEM: item })
    log("::endgroup::")
    if (!passed) failed.push(item)
    log(itemLine(item, passed))
  }
  return failed
}

function bash(env: Env, command: string, extra: Env): boolean {
  const ran = spawnSync("bash", ["-eo", "pipefail", "-c", command], {
    cwd: env.GITHUB_WORKSPACE,
    env: { ...env, ...extra },
    stdio: "inherit",
  })
  return ran.status === 0
}

// Runs the command once for the whole group, with the items in ITEMS. It
// reports each item's result as a line "<item> passed" or "<item> failed" in
// the file at SKIPWISE_RESULTS; an item it leaves out passed when the command
// passed, and failed otherwise. Returns the failed items, and whether the
// command itself passed.
export function runGroup(
  env: Env,
  items: string[],
  command: string,
  log: (line: string) => void
): { failed: string[]; ok: boolean } {
  const file = join(mkdtempSync(join(tmpdir(), "skipwise-")), "results")
  const ok = bash(env, command, {
    ITEMS: items.join(" "),
    SKIPWISE_RESULTS: file,
  })
  let text = ""
  try {
    text = readFileSync(file, "utf8")
  } catch {
    // No file: every item takes the command's result.
  }
  const reported = new Map<string, boolean>()
  for (const line of text.split(/\r?\n/)) {
    const [item = "", result] = line.trim().split(/\s+/)
    if (items.includes(item) && (result === "passed" || result === "failed")) {
      reported.set(item, result === "passed")
    }
  }
  const failed: string[] = []
  for (const item of items) {
    const passed = reported.get(item) ?? ok
    if (!passed) failed.push(item)
    log(itemLine(item, passed))
  }
  return { failed, ok }
}

function main(): void {
  const env = process.env
  const items = (env.INPUT_ITEMS ?? "").split(/\s+/).filter((i) => i !== "")
  const each = (env.INPUT_RUN ?? "").trim()
  const group = (env["INPUT_RUN-GROUP"] ?? "").trim()
  if (items.length === 0 || (each === "") === (group === "")) {
    console.log(
      "::error::The items step needs the input items, and one of run or run-group."
    )
    process.exitCode = 1
    return
  }
  const log = (line: string) => console.log(line)
  const { failed, ok } =
    group === ""
      ? { failed: runItems(env, items, each, log), ok: true }
      : runGroup(env, items, group, log)
  const text =
    failed.length === 0
      ? `Every item passed: ${items.join(", ")}.`
      : `Failed: ${failed.join(", ")}. Passed: ${items.filter((i) => !failed.includes(i)).join(", ") || "none"}.`
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### Skipwise items\n\n${text}\n`)
  }
  if (!ok) console.log("::error::The run-group command failed.")
  if (failed.length > 0 || !ok) {
    console.log(`::error::${text}`)
    process.exitCode = 1
  } else {
    console.log(text)
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    main()
  } catch (error) {
    console.log(`::error::Skipwise items failed: ${errorText(error)}`)
    process.exitCode = 1
  }
}
