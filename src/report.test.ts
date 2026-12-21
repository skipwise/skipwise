import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { type PlanOutput } from "./plan-output.ts"
import { report } from "./report.ts"

const PLAN: PlanOutput = {
  stage: "quick",
  hint: ["types"],
  full: false,
  retry: false,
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
// firstPage: the jobs on page 1, before JOBS on page 2.
async function fakeServer(endpointStatus = 201, firstPage?: unknown[]) {
  const seen: Seen[] = []
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = ""
    for await (const chunk of req) body += String(chunk)
    const url = req.url ?? ""
    seen.push({ url, auth: req.headers.authorization ?? "", body })
    if (
      url.startsWith("/repos/") &&
      req.headers.authorization === "Bearer no-jobs"
    ) {
      res.statusCode = 403
      res.end()
    } else if (url.startsWith("/repos/acme/app/contents/")) {
      res.end(WORKFLOW)
    } else if (firstPage !== undefined && url.endsWith("&page=1")) {
      res.end(JSON.stringify({ jobs: firstPage }))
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
    const line = await report(env(fake.base), PLAN)
    assert.equal(line, `Skipwise: run reported to ${fake.base}`)
    assert.deepEqual(fake.seen.map((r) => [r.url, r.auth]).sort(), [
      ["/api/v1/runs", "Bearer jwt-123"],
      ["/oidc?x=1&audience=skipwise.dev", "Bearer req-token"],
      [
        "/repos/acme/app/actions/runs/123/attempts/2/jobs?per_page=100&page=1",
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
      [
        { ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/x?" },
        /fetch failed/,
      ],
      [
        { INPUT_ENDPOINT: "https://example.com" },
        /must be https:\/\/skipwise\.dev/,
      ],
      [{ INPUT_ENDPOINT: "https://skipwise.dev.example.com" }, /must be/],
      [{ INPUT_ENDPOINT: "https://skipwise.dev@example.com" }, /must be/],
      [{ INPUT_ENDPOINT: "http://skipwise.dev" }, /must be/],
      [{ INPUT_ENDPOINT: "not a url" }, /Invalid URL/],
    ]
    for (const [extra, message] of cases) {
      const line = await report(env(fake.base, extra), PLAN)
      assert.match(line, /^::warning::Skipwise could not report this run: /)
      assert.match(line, message)
    }
  } finally {
    fake.close()
  }
})

test("without an OIDC token (Dependabot, a fork) nothing is sent: one plain line", async () => {
  const fake = await fakeServer()
  try {
    const line = await report(
      env(fake.base, { ACTIONS_ID_TOKEN_REQUEST_URL: "" }),
      PLAN
    )
    assert.match(
      line,
      /^Skipwise: not reported to the dashboard \(no OIDC token/
    )
    assert.equal(fake.seen.length, 0)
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
    ["needed by c0", "needed by c0"],
    ["needed by build", "needed by another check"],
    ["not in the agent hint", "not in the agent hint"],
    ["no folder matches its items", "no folder matches its items"],
    ["changed files missing or empty", "other"],
  ]
  const plan: PlanOutput = {
    stage: "final",
    hint: [],
    full: false,
    retry: false,
    checks: reasons.map(([reason], i) => ({
      name: `c${i}`,
      decision: "run",
      reason,
    })),
  }
  try {
    await report(env(fake.base), plan)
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

test("an item check sends its counts, never its item names", async () => {
  const fake = await fakeServer()
  const plan: PlanOutput = {
    stage: "quick",
    hint: [],
    full: false,
    retry: false,
    checks: [
      { name: "types", decision: "run", reason: "marked always" },
      {
        name: "pages",
        decision: "run",
        reason: "marked always",
        items: [
          { name: "pages/a", decision: "run", reason: "marked always" },
          { name: "pages/b", decision: "run", reason: "marked always" },
          {
            name: "pages/c",
            decision: "skip",
            reason: "not in the agent hint",
          },
        ],
        itemsTotal: 40,
        itemsSkipped: 37,
      },
    ],
  }
  try {
    await report(env(fake.base), plan)
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
    assert.deepEqual(
      JSON.parse(post).checks.map((c: Record<string, unknown>) => c.items),
      [undefined, { total: 40, run: 2 }]
    )
    assert.doesNotMatch(post, /pages\/a/)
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
    await report(env(fake.base, { ...extra, ...more }), PLAN)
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

test("only check names leave the hint; odd check names are left out", async () => {
  const fake = await fakeServer()
  const plan: PlanOutput = {
    ...PLAN,
    hint: ["types", "types", "free text from a commit", "e2e"],
    checks: [
      ...PLAN.checks,
      { name: "has space", decision: "run", reason: "marked always" },
      { name: "x".repeat(101), decision: "run", reason: "marked always" },
    ],
  }
  try {
    await report(env(fake.base), plan)
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
    const sent: { hint: string[]; checks: { name: string }[] } =
      JSON.parse(post)
    assert.deepEqual(sent.hint, ["types", "e2e"])
    assert.deepEqual(
      sent.checks.map((c) => c.name),
      ["types", "e2e"]
    )
  } finally {
    fake.close()
  }
})

test("a token that may not read jobs still sends the run, untimed", async () => {
  const fake = await fakeServer()
  try {
    const line = await report(env(fake.base, { INPUT_TOKEN: "no-jobs" }), PLAN)
    assert.equal(line, `Skipwise: run reported to ${fake.base}`)
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
    const sent: { checks: { job?: unknown }[] } = JSON.parse(post)
    assert.deepEqual(
      sent.checks.map((c) => c.job),
      [undefined, undefined]
    )
  } finally {
    fake.close()
  }
})

test("the jobs API is read a page at a time, up to 200 jobs", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ name: `j${i}` }))
  const fake = await fakeServer(201, filler)
  try {
    await report(env(fake.base), PLAN)
    const pages = fake.seen.filter((r) => r.url.includes("/jobs?"))
    assert.deepEqual(
      pages.map((r) => r.url.slice(r.url.indexOf("?"))),
      ["?per_page=100&page=1", "?per_page=100&page=2"]
    )
    const post = fake.seen.find((r) => r.url === "/api/v1/runs")?.body ?? "{}"
    const sent: { checks: { job?: unknown }[] } = JSON.parse(post)
    assert.notEqual(sent.checks[0]?.job, undefined)
  } finally {
    fake.close()
  }
})
