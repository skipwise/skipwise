import { readFileSync } from "node:fs"
import { join } from "node:path"

import { type Env, githubRequest } from "./github.ts"

type GraphJob = { name: string; needs: string[] }

type RawJob = { id: string; name?: string; needs: string[]; if?: string }

// The dashboard's limits; past them the field is left out.
export const MAX_JOBS = 200
export const MAX_NAME = 100
const MAX_NEEDS = 50

// Only plain and simple quoted scalars: escapes, anchors, aliases, tags,
// block and flow values are beyond this parser, so they make the whole file
// unparsable.
function scalar(raw: string): string {
  const quoted = /^\s*(?:"([^"\\]*)"|'([^']*)')\s*(#.*)?$/.exec(raw)
  if (quoted) return quoted[1] ?? quoted[2] ?? ""
  const value = raw.replace(/(^|\s)#.*$/, "").trim()
  if (value === "" || /^["'&*!|>{[]/.test(value)) {
    throw new Error(`unsupported value: ${value}`)
  }
  return value
}

function flowList(raw: string): string[] {
  const inner = /^\s*\[([^\]]*)\]\s*(#.*)?$/.exec(raw)?.[1]
  if (inner === undefined) throw new Error("bad list")
  return inner.trim() === "" ? [] : inner.split(",").map(scalar)
}

function indentOf(line: string): number {
  const indent = /^ */.exec(line)?.[0].length ?? 0
  if (line[indent] === "\t") throw new Error("tab indent")
  return indent
}

// The `jobs:` block's lines, without blank and comment-only ones.
function jobLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l))
  if (start === -1) throw new Error("no jobs block")
  const block: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue
    if (indentOf(line) === 0) break
    block.push(line)
  }
  return block
}

function readJobs(text: string): RawJob[] {
  const lines = jobLines(text)
  const jobIndent = indentOf(lines[0] ?? "")
  let propIndent = 0
  let inNeeds = false
  const jobs: RawJob[] = []
  for (const line of lines) {
    const indent = indentOf(line)
    const text = line.trim()
    if (indent < jobIndent) throw new Error("bad indent")
    if (indent === jobIndent) {
      const id = /^([^\s:#][^:]*):\s*(#.*)?$/.exec(text)?.[1]
      if (id === undefined) throw new Error(`bad job line: ${text}`)
      jobs.push({ id: scalar(id), needs: [] })
      propIndent = 0
      inNeeds = false
      continue
    }
    const job = jobs.at(-1)
    if (job === undefined) throw new Error("no job")
    if (propIndent === 0) propIndent = indent
    if (inNeeds && indent >= propIndent && text.startsWith("- ")) {
      job.needs.push(scalar(text.slice(2)))
      continue
    }
    if (indent !== propIndent) continue
    inNeeds = false
    const [, key, value = ""] = /^([\w-]+):(.*)$/.exec(text) ?? []
    if (key === "name") job.name = scalar(value)
    if (key === "if") job.if = value
    if (key !== "needs") continue
    if (value.trim().startsWith("[")) job.needs = flowList(value)
    else if (/^\s*(#.*)?$/.test(value)) inNeeds = true
    else job.needs = [scalar(value)]
  }
  return jobs
}

// A name with an expression can't be worked out here, so the job id stands
// in for it.
const nameOf = (j: RawJob) =>
  j.name === undefined || j.name.includes("${{") ? j.id : j.name

// The name GitHub gives job `id`, or undefined when there is no such job or
// its name has an expression.
export function jobName(text: string, id: string): string | undefined {
  const job = readJobs(text).find((j) => j.id === id)
  if (job === undefined || job.name?.includes("${{")) return undefined
  return job.name ?? job.id
}

// Each job as GitHub names it, and the jobs it waits for.
export function parseJobGraph(text: string): GraphJob[] {
  const jobs = readJobs(text)
  if (jobs.length === 0 || jobs.length > MAX_JOBS) {
    throw new Error(`${jobs.length} jobs`)
  }
  const named = jobs.map((j) => ({ ...j, name: nameOf(j) }))
  const names = new Map(named.map((j) => [j.id, j.name]))
  return named.map(({ name, ...job }) => {
    const needs = job.needs.map((id) => {
      const need = names.get(id)
      if (need === undefined) throw new Error(`unknown job ${id}`)
      return need
    })
    if (name.length > MAX_NAME || needs.length > MAX_NEEDS) {
      throw new Error("over the dashboard's limits")
    }
    return { name, needs }
  })
}

// For each output of the plan job (id planJob) a job's one-line `if:` reads
// (needs.plan.outputs.x), the jobs that read it: a check that runs as a step
// of a shared job. planJob is a job id, so it holds no regex characters.
export function jobsByOutput(
  text: string,
  planJob: string
): Map<string, string[]> {
  const byOutput = new Map<string, string[]>()
  const output = new RegExp(
    String.raw`\bneeds\.${planJob}\.outputs\.([A-Za-z0-9_-]+)`,
    "g"
  )
  for (const job of readJobs(text)) {
    const names = (job.if ?? "").matchAll(output)
    for (const output of new Set([...names].map((m) => m[1] ?? ""))) {
      byOutput.set(output, [...(byOutput.get(output) ?? []), nameOf(job)])
    }
  }
  return byOutput
}

// The running workflow's path, like ".github/workflows/ci.yml".
export function workflowPath(env: Env): string | undefined {
  return /^[^/]+\/[^/]+\/(\.github\/workflows\/[^@]+)@/.exec(
    env.GITHUB_WORKFLOW_REF ?? ""
  )?.[1]
}

// The running workflow, from the checkout when there is one, else from the
// GitHub API with the run's token (needs `contents: read`).
async function workflowText(env: Env, signal: AbortSignal): Promise<string> {
  const path = workflowPath(env)
  if (path === undefined) throw new Error("no workflow path")
  try {
    return readFileSync(join(env.GITHUB_WORKSPACE ?? "", path), "utf8")
  } catch {
    // Not checked out: fetch it.
  }
  const response = await githubRequest(
    env,
    `/contents/${path}?ref=${env.GITHUB_WORKFLOW_SHA}`,
    signal,
    { accept: "application/vnd.github.raw+json" }
  )
  return response.text()
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

// Optional: any failure leaves the graph out of the report, and checks
// without a job of their own untimed (also when the plan job is unknown).
export async function readJobGraph(
  env: Env,
  signal: AbortSignal,
  planJob: string | undefined
): Promise<{
  graph?: GraphJob[]
  byOutput?: Map<string, string[]>
}> {
  const text = await workflowText(env, signal).catch(() => undefined)
  if (text === undefined) return {}
  return {
    graph: attempt(() => parseJobGraph(text)),
    byOutput:
      planJob === undefined
        ? undefined
        : attempt(() => jobsByOutput(text, planJob)),
  }
}
