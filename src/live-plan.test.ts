import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { sendPlan } from "./live-plan.ts"
import { type PlanOutput } from "./plan-output.ts"

const PLAN: PlanOutput = {
  stage: "quick",
  hint: ["types"],
  full: false,
  retry: false,
  checks: [
    { name: "types", decision: "run", reason: "src/secret-file.ts changed" },
    { name: "e2e", decision: "skip", reason: "not in the agent hint" },
  ],
}

type Seen = { url: string; auth: string; body: string }

// One local server plays the OIDC service and the endpoint.
async function fakeServer(endpointStatus = 201) {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += String(chunk)
    const url = req.url ?? ""
    seen.push({ url, auth: req.headers.authorization ?? "", body })
    if (url.startsWith("/oidc")) res.end(JSON.stringify({ value: "jwt-123" }))
    else {
      res.statusCode = endpointStatus
      res.end()
    }
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  return { seen, base: `http://127.0.0.1:${port}`, close: () => server.close() }
}

const env = (base: string) => ({
  INPUT_ENDPOINT: `${base}/`,
  INPUT_TOKEN: "gh-token",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "2",
  ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?x=1`,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
})

test("the plan's decisions go to the dashboard, signed, with fixed reasons only", async () => {
  const fake = await fakeServer()
  try {
    assert.equal(await sendPlan(env(fake.base), PLAN), undefined)
    const post = fake.seen.find((r) => r.url === "/api/v1/plans")
    assert.equal(post?.auth, "Bearer jwt-123")
    assert.doesNotMatch(post?.body ?? "", /gh-token|req-token|secret-file/)
    assert.deepEqual(JSON.parse(post?.body ?? ""), {
      version: 1,
      runId: 123,
      runAttempt: 2,
      stage: "quick",
      checks: [
        { name: "types", decision: "run", reason: "files changed" },
        { name: "e2e", decision: "skip", reason: "not in the agent hint" },
      ],
    })
  } finally {
    fake.close()
  }
})

test("without id-token permission nothing is sent and nothing is said", async () => {
  const fake = await fakeServer()
  try {
    const { ACTIONS_ID_TOKEN_REQUEST_URL: _, ...noOidc } = env(fake.base)
    assert.equal(await sendPlan(noOidc, PLAN), undefined)
    assert.equal(fake.seen.length, 0)
  } finally {
    fake.close()
  }
})

test("a dashboard that refuses (an older one: 404) gives one plain line, never a throw", async () => {
  const fake = await fakeServer(404)
  try {
    const line = await sendPlan(env(fake.base), PLAN)
    assert.match(line ?? "", /^Skipwise: the live view did not get this plan/)
    assert.doesNotMatch(line ?? "", /::warning::|::error::/)
  } finally {
    fake.close()
  }
})

test("an endpoint off skipwise.dev gets no token", async () => {
  const fake = await fakeServer()
  try {
    const other = { ...env(fake.base), INPUT_ENDPOINT: "https://example.com" }
    const line = await sendPlan(other, PLAN)
    assert.match(line ?? "", /must be https:\/\/skipwise\.dev/)
    assert.equal(fake.seen.length, 0)
  } finally {
    fake.close()
  }
})
