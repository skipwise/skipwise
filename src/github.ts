import type { ConfigResult } from "./config.ts"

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

// One line of error text: a multi-line error would cut a log annotation short.
export function errorText(error: unknown): string {
  return String(error).replaceAll(/[\r\n]+/g, " ")
}

// A GET on this repository in the GitHub API with the job's token. Throws
// when GitHub does not answer 2xx.
export async function githubGet(
  env: Env,
  path: string,
  signal: AbortSignal,
  accept = "application/vnd.github+json"
): Promise<Response> {
  const api = env.GITHUB_API_URL ?? "https://api.github.com"
  const response = await fetch(`${api}/repos/${env.GITHUB_REPOSITORY}${path}`, {
    headers: { authorization: `Bearer ${env.INPUT_TOKEN ?? ""}`, accept },
    signal,
  })
  if (!response.ok)
    throw new Error(`the GitHub API answered ${response.status}`)
  return response
}
