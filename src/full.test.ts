import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { fullRun } from "./full.ts"

const SHA = "a".repeat(40)

// A local server plays the GitHub API: run 7 is running for the first
// `polls` reads, then answers with run; pull request 3 with pr.
async function fakeGitHub(
  run: Record<string, unknown>,
  pr: Record<string, unknown>,
  polls = 0,
  rerunStatus = 201
) {
  const seen: string[] = []
  let reads = 0
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(`${req.method} ${url}`)
    if (url.endsWith("/rerun")) {
      res.statusCode = rerunStatus
      res.end("{}")
      return
    }
    if (url.endsWith("/actions/runs/7")) {
      reads += 1
      const body = reads <= polls ? { status: "in_progress" } : run
      res.end(JSON.stringify(body))
      return
    }
    res.end(JSON.stringify(url.endsWith("/pulls/3") ? pr : {}))
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  const env = {
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    GITHUB_REPOSITORY: "acme/app",
    INPUT_RUN: "7",
    INPUT_TOKEN: "gh-token",
  }
  return { seen, env, close: () => server.close() }
}

const RUN = {
  status: "completed",
  conclusion: "failure",
  event: "pull_request",
  run_attempt: 1,
  head_sha: SHA,
  pull_requests: [{ number: 3 }],
}
const PR = { state: "open", head: { sha: SHA } }

async function outcome(
  run: Record<string, unknown>,
  pr: Record<string, unknown> = PR,
  polls = 0,
  rerunStatus = 201
) {
  const gh = await fakeGitHub(run, pr, polls, rerunStatus)
  try {
    const result = await fullRun(gh.env, 1)
    return {
      ...result,
      reran: gh.seen.includes("POST /repos/acme/app/actions/runs/7/rerun"),
    }
  } finally {
    gh.close()
  }
}

test("waits for the quick run to end, then re-runs it once", async () => {
  const done = await outcome(RUN, PR, 2)
  assert.deepEqual(done, {
    text: "Skipwise re-ran run 7 as the full run of #3.",
    error: false,
    reran: true,
  })
})

test("never re-runs a re-run, a cancelled run, a closed or newer pull request", async () => {
  const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
    [{ ...RUN, run_attempt: 2 }, PR, "run 7 was re-run already"],
    [{ ...RUN, conclusion: "cancelled" }, PR, "run 7 was cancelled"],
    [{ ...RUN, event: "push" }, PR, "not a pull request run"],
    [
      { ...RUN, pull_requests: [] },
      PR,
      "run 7 has no pull request in this repository",
    ],
    [RUN, { ...PR, state: "closed" }, "#3 is not open"],
    [
      RUN,
      { ...PR, head: { sha: "b".repeat(40) } },
      "#3 has a newer commit, whose own run decides",
    ],
  ]
  for (const [run, pr, why] of cases) {
    assert.deepEqual(await outcome(run, pr), {
      text: `No full run: ${why}.`,
      error: false,
      reran: false,
    })
  }
})

test("a bad run id or a refused re-run is an error", async () => {
  assert.equal((await fullRun({ INPUT_RUN: "7; x" })).error, true)
  const refused = await outcome(RUN, PR, 0, 403)
  assert.equal(refused.error, true)
  assert.match(refused.text, /answered 403.*actions: write/)
})
