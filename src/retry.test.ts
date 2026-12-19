import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { parseConfig } from "./config.ts"
import { type Outcome, retry } from "./retry.ts"

const HEAD = "a".repeat(40)
const NEWER = "c".repeat(40)

const step = (name: string, conclusion: string) => ({ name, conclusion })
const job = (name: string, conclusion: string, steps: unknown[] = []) => ({
  name,
  status: "completed",
  conclusion,
  steps,
})
const GATE = job("gate", "failure", [
  step("Run skipwise/skipwise/gate@v1", "failure"),
])
const FLAKY = job("test", "cancelled", [
  step("Run actions/checkout@v7", "success"),
  step("Run npm test", "failure"),
  step("Run skipwise/skipwise/stop@v1", "success"),
])

type Fake = {
  attempts?: unknown[][]
  config?: unknown
  head?: string
  rerunStatus?: number
}

// A local server plays the GitHub API: run 42's attempts answer with their
// jobs (attempt 1 first), .skipwise.json at HEAD with config, the fix branch
// with head, and the re-run call with rerunStatus.
async function fakeGitHub({
  attempts = [[job("build", "success"), FLAKY, GATE]],
  config = { retryOnce: true, checks: { test: { always: true } } },
  head = HEAD,
  rerunStatus = 201,
}: Fake = {}) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(`${req.method} ${url}`)
    const attempt = /\/actions\/runs\/42\/attempts\/(\d+)\/jobs/.exec(url)
    if (attempt !== null) {
      res.end(JSON.stringify({ jobs: attempts[Number(attempt[1]) - 1] }))
      return
    }
    if (url === `/repos/acme/app/contents/.skipwise.json?ref=${HEAD}`) {
      res.end(JSON.stringify(config))
      return
    }
    if (url === "/repos/acme/app/branches/fix") {
      res.end(JSON.stringify({ commit: { sha: head } }))
      return
    }
    res.statusCode = url.endsWith("/rerun-failed-jobs") ? rerunStatus : 404
    res.end()
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  return { seen, base: `http://127.0.0.1:${port}`, close: () => server.close() }
}

const RERUN = "POST /repos/acme/app/actions/runs/42/rerun-failed-jobs"

// Every outcome the step reported for a finished run 42 of branch fix, and
// the requests it made.
async function said(
  fake: Fake = {},
  run: Record<string, unknown> = {}
): Promise<{ outcomes: Outcome[]; seen: string[] }> {
  const attempts = fake.attempts ?? [[]]
  const gh = await fakeGitHub(fake)
  try {
    const eventPath = join(mkdtempSync(join(tmpdir(), "skipwise-")), "e.json")
    const workflowRun = {
      id: 42,
      run_attempt: attempts.length,
      conclusion: "cancelled",
      head_sha: HEAD,
      head_branch: "fix",
      head_repository: { full_name: "acme/app" },
      ...run,
    }
    writeFileSync(eventPath, JSON.stringify({ workflow_run: workflowRun }))
    const env = {
      GITHUB_API_URL: gh.base,
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_EVENT_PATH: eventPath,
      INPUT_TOKEN: "gh-token",
    }
    const outcomes: Outcome[] = []
    await retry(env, (o) => outcomes.push(o))
    return { outcomes, seen: gh.seen }
  } finally {
    gh.close()
  }
}

test("a step that failed on the first attempt re-runs the failed jobs once", async () => {
  const { outcomes, seen } = await said({
    attempts: [[job("build", "success"), FLAKY, GATE]],
  })
  assert.deepEqual(outcomes, [
    {
      text: "Run 42 (attempt 1) ended cancelled: test failed at step Run npm test. Retrying once: GitHub re-runs the failed and cancelled jobs, the jobs that need them and the gate, as attempt 2.",
      warning: false,
    },
  ])
  assert.equal(seen.at(-1), RERUN)
})

test("a job GitHub failed without a failed step (a lost runner) is retried", async () => {
  const { outcomes, seen } = await said({
    attempts: [[job("test", "failure"), GATE]],
  })
  assert.match(outcomes[0]?.text ?? "", /: test failure\. Retrying once/)
  assert.equal(seen.at(-1), RERUN)
})

test("a passing quick run, red only at the gate, is not retried", async () => {
  const { outcomes, seen } = await said(
    { attempts: [[job("test", "success"), GATE]] },
    { conclusion: "failure" }
  )
  assert.deepEqual(outcomes, [
    {
      text: "Run 42 (attempt 1) ended failure: not retried, no step of a check failed (only the gate, or a cancel by hand).",
      warning: false,
    },
  ])
  assert.ok(!seen.includes(RERUN))
})

test("a run cancelled by hand, with no failed step, is not retried", async () => {
  const { outcomes, seen } = await said({
    attempts: [[job("test", "cancelled", [step("Run npm test", "cancelled")])]],
  })
  assert.match(outcomes[0]?.text ?? "", /no step of a check failed/)
  assert.ok(!seen.includes(RERUN))
})

test("a run that already failed on an earlier attempt is never retried again", async () => {
  const { outcomes, seen } = await said({
    attempts: [
      [FLAKY, GATE],
      [FLAKY, GATE],
    ],
  })
  assert.deepEqual(outcomes, [
    {
      text: "Run 42 (attempt 2) ended cancelled: not retried, a check failed on an earlier attempt too, so this run had its one retry.",
      warning: false,
    },
  ])
  assert.ok(!seen.includes(RERUN))
})

test("a full run after a clean quick attempt still gets its one retry", async () => {
  const { seen } = await said({
    attempts: [
      [job("test", "success"), GATE],
      [FLAKY, GATE],
    ],
  })
  assert.equal(seen.at(-1), RERUN)
})

test("a newer commit on the branch means no retry", async () => {
  const { outcomes, seen } = await said({ head: NEWER, attempts: [[FLAKY]] })
  assert.match(outcomes[0]?.text ?? "", /a newer commit was pushed to fix\.$/)
  assert.ok(!seen.includes(RERUN))
})

test("retryOnce off, or a config Skipwise can't read, means no retry", async () => {
  const off = await said({
    config: { checks: { test: { always: true } } },
    attempts: [[FLAKY]],
  })
  assert.match(
    off.outcomes[0]?.text ?? "",
    /retryOnce is off in .skipwise.json/
  )
  const bad = await said({
    config: { retryOnce: "yes", checks: { test: { always: true } } },
    attempts: [[FLAKY]],
  })
  assert.match(bad.outcomes[0]?.text ?? "", /retryOnce must be true or false/)
  assert.ok(!off.seen.includes(RERUN) && !bad.seen.includes(RERUN))
})

test("a passing run, or one from a fork, reads nothing", async () => {
  const passed = await said({}, { conclusion: "success" })
  assert.deepEqual(passed.outcomes, [
    {
      text: "Run 42 (attempt 1) ended success: nothing to retry.",
      warning: false,
    },
  ])
  const fork = await said({}, { head_repository: { full_name: "other/app" } })
  assert.match(fork.outcomes[0]?.text ?? "", /not retried, it is from a fork/)
  assert.deepEqual([...passed.seen, ...fork.seen], [])
})

test("a refused token is a warning with the permissions to add", async () => {
  const { outcomes } = await said({ rerunStatus: 403, attempts: [[FLAKY]] })
  assert.deepEqual(outcomes.at(-1), {
    text: "Not retried: GitHub refused the job's token (403). Add `permissions: { actions: write, contents: read }` to this job.",
    warning: true,
  })
})

test("retryOnce must be true or false", () => {
  const checks = { test: { always: true } }
  assert.equal(parseConfig({ retryOnce: 1, checks }).ok, false)
  const on = parseConfig({ retryOnce: true, checks })
  assert.ok(on.ok && on.retryOnce)
})
