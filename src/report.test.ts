import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { report } from "./report.ts"

const PLAN = {
  stage: "quick",
  hint: ["types"],
  checks: [
    { name: "types", decision: "run", reason: "src/a.ts changed" },
    { name: "e2e", decision: "skip", reason: "not in the agent hint" },
  ],
}

const JOBS = {
  jobs: [
    {
      name: "types",
      conclusion: "success",
      created_at: "2026-12-15T10:00:00Z",
      started_at: "2026-12-15T10:00:05Z",
      completed_at: "2026-12-15T10:01:00Z",
      steps: [{ name: "secret step" }],
    },
    { name: "gate", conclusion: null },
  ],
}

const WORKFLOW = `jobs:
  types:
    steps:
      - run: echo secret command
  gate:
    needs: [types]
`

type Seen = { url: string; auth: string; body: string }

// One local server plays the GitHub API, the OIDC service and the endpoint.
async function fakeServer(endpointStatus = 201) {
  const seen: Seen[] = []
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = ""
    for await (const chunk of req) body += String(chunk)
    const url = req.url ?? ""
    seen.push({ url, auth: req.headers.authorization ?? "", body })
    if (url.startsWith("/repos/acme/app/contents/")) {
      res.end(WORKFLOW)
    } else if (url.startsWith("/repos/")) {
      res.end(JSON.stringify(JOBS))
    } else if (url.startsWith("/oidc")) {
      res.end(JSON.stringify({ value: "jwt-123" }))
    } else {
      res.statusCode = endpointStatus
      res.end()
    }
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  const base = `http://127.0.0.1:${port}`
  return { seen, base, close: () => server.close() }
}

function env(base: string, extra: Record<string, string> = {}) {
  const eventPath = join(mkdtempSync(join(tmpdir(), "skipwise-")), "e.json")
  writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { head: { sha: "h".repeat(40) } } })
  )
  return {
    INPUT_REPORT: "true",
    INPUT_PLAN: JSON.stringify(PLAN),
    INPUT_ENDPOINT: `${base}/`,
    INPUT_TOKEN: "gh-token",
    GITHUB_API_URL: base,
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REF: "refs/pull/5/merge",
    GITHUB_SHA: "m".repeat(40),
    ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?x=1`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
    ...extra,
  }
}

test("report sends the plan with job timings, signed with the OIDC token", async () => {
  const fake = await fakeServer()
  try {
    const line = await report(env(fake.base))
    assert.equal(line, `Skipwise: run reported to ${fake.base}`)
    assert.deepEqual(fake.seen.map((r) => [r.url, r.auth]).sort(), [
      ["/api/v1/runs", "Bearer jwt-123"],
      ["/oidc?x=1&audience=skipwise.dev", "Bearer req-token"],
      [
        "/repos/acme/app/actions/runs/123/attempts/2/jobs?per_page=100",
        "Bearer gh-token",
      ],
    ])
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? ""
    assert.doesNotMatch(post, /gh-token|req-token|secret step|src\/a\.ts/)
    assert.deepEqual(JSON.parse(post), {
      version: 1,
      runId: 123,
      runAttempt: 2,
      event: "pull_request",
      ref: "refs/pull/5/merge",
      sha: "h".repeat(40),
      stage: "quick",
      hint: ["types"],
      checks: [
        {
          name: "types",
          decision: "run",
          reason: "files changed",
          job: {
            conclusion: "success",
            createdAt: "2026-12-15T10:00:00Z",
            startedAt: "2026-12-15T10:00:05Z",
            completedAt: "2026-12-15T10:01:00Z",
          },
        },
        { name: "e2e", decision: "skip", reason: "not in the agent hint" },
      ],
    })
  } finally {
    fake.close()
  }
})

test("errors become warnings, never a failure", async () => {
  const fake = await fakeServer(500)
  try {
    const cases: [Record<string, string>, RegExp][] = [
      [{}, /the Skipwise endpoint answered 500/],
      [{ INPUT_PLAN: "" }, /JSON/],
      [{ INPUT_PLAN: "{}" }, /not a Skipwise plan/],
      [
        { INPUT_PLAN: '{"stage":"quick","hint":[],"checks":[{}]}' },
        /not a Skipwise plan/,
      ],
      [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, /id-token: write/],
      [{ GITHUB_API_URL: "http://127.0.0.1:1" }, /fetch failed/],
    ]
    for (const [extra, message] of cases) {
      const line = await report(env(fake.base, extra))
      assert.match(line, /^::warning::Skipwise could not report this run: /)
      assert.match(line, message)
    }
  } finally {
    fake.close()
  }
})

test("reasons that could name files or commit text are replaced", async () => {
  const fake = await fakeServer()
  const reasons: [string, string][] = [
    ["src/secret.ts changed", "files changed"],
    [
      "passed on abc1234, no matching files changed since",
      "passed earlier, no matching files changed since",
    ],
    [
      ".github/workflows/ci.yml changed (CI or Skipwise config)",
      "CI or Skipwise config changed",
    ],
    ['unknown check "x/y.ts" in hint', "unknown check in hint"],
    [
      ".skipwise.json could not be read: ENOENT /home/me/repo",
      "error, every check runs",
    ],
    ['check "a" has unknown key "b"', "error, every check runs"],
    ["skipwise error: Error: git failed in /tmp/x", "error, every check runs"],
    ["needed by build", "needed by build"],
    ["not in the agent hint", "not in the agent hint"],
    ["changed files missing or empty", "other"],
  ]
  const plan = {
    stage: "final",
    hint: [],
    checks: reasons.map(([reason], i) => ({
      name: `c${i}`,
      decision: "run",
      reason,
    })),
  }
  try {
    await report(env(fake.base, { INPUT_PLAN: JSON.stringify(plan) }))
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
    const sent: { checks: { reason: string }[] } = JSON.parse(post)
    assert.deepEqual(
      sent.checks.map((c) => c.reason),
      reasons.map(([, safe]) => safe)
    )
  } finally {
    fake.close()
  }
})

test("the job graph is sent from the checkout, else from the contents API", async () => {
  const fake = await fakeServer()
  const workspace = mkdtempSync(join(tmpdir(), "skipwise-"))
  const graph = [
    { name: "types", needs: [] },
    { name: "gate", needs: ["types"] },
  ]
  const extra = {
    GITHUB_WORKFLOW_REF: "acme/app/.github/workflows/ci.yml@refs/pull/5/merge",
    GITHUB_WORKFLOW_SHA: "w".repeat(40),
    GITHUB_WORKSPACE: workspace,
  }
  const sent = async (more: Record<string, string> = {}) => {
    fake.seen.length = 0
    await report(env(fake.base, { ...extra, ...more }))
    return fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
  }
  try {
    const fetched = await sent()
    assert.ok(
      fake.seen.some(
        (r) =>
          r.url ===
            `/repos/acme/app/contents/.github/workflows/ci.yml?ref=${"w".repeat(40)}` &&
          r.auth === "Bearer gh-token"
      )
    )
    assert.doesNotMatch(fetched, /secret command|ci\.yml/)
    assert.deepEqual(JSON.parse(fetched).jobs, graph)

    mkdirSync(join(workspace, ".github/workflows"), { recursive: true })
    writeFileSync(
      join(workspace, ".github/workflows/ci.yml"),
      WORKFLOW.replace("types:", "types:\n    name: Types")
    )
    const local = await sent()
    assert.ok(!fake.seen.some((r) => r.url.includes("/contents/")))
    assert.deepEqual(JSON.parse(local).jobs, [
      { name: "Types", needs: [] },
      { name: "gate", needs: ["Types"] },
    ])

    writeFileSync(join(workspace, ".github/workflows/ci.yml"), "jobs: {}")
    assert.equal(JSON.parse(await sent()).jobs, undefined)
  } finally {
    fake.close()
  }
})
