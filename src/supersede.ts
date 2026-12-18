import { type Env, errorText, GitHubError, githubRequest } from "./github.ts"

const TIMEOUT_MS = 10_000

// Cancels the open older runs of this pull request except the kept ones,
// which run checks this run takes: what Skipwise does instead of the
// workflow's cancel-in-progress. Never throws; returns one log line per run.
export async function cancelRuns(
  env: Env,
  open: number[],
  kept: number[]
): Promise<string[]> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  return Promise.all(
    open
      .filter((id) => !kept.includes(id))
      .map(async (id) => {
        try {
          await githubRequest(env, `/actions/runs/${id}/cancel`, signal, {
            method: "POST",
          })
          return `Skipwise cancelled run ${id}: this push replaces it and needs nothing from it.`
        } catch (error) {
          // 409: the run finished in the meantime.
          if (error instanceof GitHubError && error.status === 409) {
            return `Skipwise left run ${id} alone: it already finished.`
          }
          const refused = error instanceof GitHubError && error.status === 403
          const why = refused
            ? "GitHub refused the job's token (403); give the plan job `actions: write`"
            : errorText(error)
          return `::warning::Skipwise could not cancel run ${id}, which this push replaces: ${why}`
        }
      })
  )
}
