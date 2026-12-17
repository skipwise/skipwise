import { call, endpointOf, oidcToken, readPlan } from "./report.ts"

type Env = Record<string, string | undefined>

const TIMEOUT_MS = 5000

/**
 * Plan mode: sends the decisions just made to the dashboard, so its live
 * view shows what runs next before the jobs start. The same data as the
 * run report's checks (names, run or skip, fixed reasons) with the stage
 * and run id, signed with the same OIDC token. Only when the plan job may
 * ask for one (`permissions: id-token: write`); best effort: a slow or
 * missing dashboard never fails or holds up the plan. Returns the line to
 * log, or undefined when there is nothing to say.
 */
export async function sendPlan(
  env: Env,
  planJson: string
): Promise<string | undefined> {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    return undefined
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const { stage, checks } = readPlan(planJson)
    const token = await oidcToken(env, signal)
    await call("the Skipwise endpoint", `${endpointOf(env)}/api/v1/plans`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: 1,
        runId: Number(env.GITHUB_RUN_ID),
        runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
        stage,
        checks,
      }),
      signal,
    })
    return undefined
  } catch (error) {
    const text = String(error).replaceAll(/[\r\n]+/g, " ")
    return `Skipwise: the live view did not get this plan (${text}); the plan is unchanged.`
  }
}
