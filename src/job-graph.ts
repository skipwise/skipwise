import { readFileSync } from "node:fs"
import { join } from "node:path"

import { type Env, githubRequest } from "./github.ts"

type GraphJob = { name: string; needs: string[] }

// outputs: the keys of its `outputs:` block, when it has one.
type RawJob = { id: string; name?: string; needs: string[]; outputs?: string[] }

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
  let outputIndent: number | undefined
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
      outputIndent = undefined
      continue
    }
    const job = jobs.at(-1)
    if (job === undefined) throw new Error("no job")
    if (propIndent === 0) propIndent = indent
    if (inNeeds && indent >= propIndent && text.startsWith("- ")) {
      job.needs.push(scalar(text.slice(2)))
      continue
    }
    if (outputIndent !== undefined && indent > propIndent) {
      outputIndent ||= indent
      const output = /^([\w-]+):/.exec(text)?.[1]
      if (indent === outputIndent && output !== undefined) {
        job.outputs?.push(output)
      }
      continue
    }
    if (indent !== propIndent) continue
    inNeeds = false
    outputIndent = undefined
    const [, key, value = ""] = /^([\w-]+):(.*)$/.exec(text) ?? []
    if (key === "name") job.name = scalar(value)
    if (key === "outputs") {
      if (!/^\s*(#.*)?$/.test(value)) throw new Error("outputs on one line")
      job.outputs = []
      outputIndent = 0
    }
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

// The keys of job `id`'s `outputs:` block, [] without one, or undefined
// when there is no such job.
export function jobOutputs(text: string, id: string): string[] | undefined {
  const job = readJobs(text).find((j) => j.id === id)
  return job && (job.outputs ?? [])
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

// Optional: any failure leaves the graph out of the report.
export async function readJobGraph(
  env: Env,
  signal: AbortSignal
): Promise<GraphJob[] | undefined> {
  try {
    return parseJobGraph(await workflowText(env, signal))
  } catch {
    return undefined
  }
}
