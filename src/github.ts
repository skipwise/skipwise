import { readFileSync } from "node:fs"

import { type ConfigResult, readConfig } from "./config.ts"

// The runner's environment variables, as process.env holds them.
export type Env = Record<string, string | undefined>

// What a plan run reads once and hands on: the event file (undefined when it
// cannot be read) and .skipwise.json.
export type Run = {
  env: Env
  cwd: string
  event: unknown
  config: ConfigResult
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

// One line of error text: a multi-line error would cut a log annotation short.
export function errorText(error: unknown): string {
  return String(error).replaceAll(/[\r\n]+/g, " ")
}

// What githubRequest throws when GitHub does not answer 2xx.
export class GitHubError extends Error {
  status: number

  constructor(status: number) {
    super(`the GitHub API answered ${status}`)
    this.status = status
  }
}

// A request (GET unless method says otherwise, with an optional JSON body)
// on this repository in the GitHub API with the job's token. Throws a
// GitHubError when GitHub does not answer 2xx.
export async function githubRequest(
  env: Env,
  path: string,
  signal: AbortSignal,
  {
    accept = "application/vnd.github+json",
    method = "GET",
    body,
  }: { accept?: string; method?: string; body?: unknown } = {}
): Promise<Response> {
  const api = env.GITHUB_API_URL ?? "https://api.github.com"
  const response = await fetch(`${api}/repos/${env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.INPUT_TOKEN ?? ""}`,
      accept,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  if (!response.ok) throw new GitHubError(response.status)
  return response
}
