import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { gate } from "./gate.ts"
import { cancelRuns } from "./supersede.ts"

// A local server plays the GitHub API: this run's (10) jobs answer from own,
// its first attempt's from before, run 11's from jobs, each cancel with
// cancelStatus, and any request with status when set.
async function fakeGitHub(
  jobs: unknown[],
  status = 200,
  cancelStatus = 202,
  own: unknown[] = [],
  before: unknown[] = []
) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(`${req.method} ${url}`)
    res.statusCode = url.endsWith("/cancel") ? cancelStatus : status
    if (url.includes("/actions/runs/10/jobs")) {
      res.end(JSON.stringify({ jobs: own }))
      return
    }
    if (url.includes("/actions/runs/10/attempts/1/jobs")) {
      res.end(JSON.stringify({ jobs: before }))
      return
    }
    res.end(
      url.includes("/actions/runs/11/jobs") ? JSON.stringify({ jobs }) : ""
    )
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  const env = {
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_RUN_ID: "10",
    INPUT_TOKEN: "gh-token",
  }
  return { seen, env, close: () => server.close() }
}

const plan = (stage: string, adopt?: number) =>
  JSON.stringify({
    stage,
    hint: [],
    checks: [
      { name: "lint", decision: "run", reason: "final stage runs every check" },
      { name: "big", decision: "skip", reason: "running", adopt },
    ],
  })

async function verdict(
  jobs: unknown[],
  planText: string,
  status = 200,
  own: unknown[] = []
) {
  const gh = await fakeGitHub(jobs, status, 202, own)
  const said: [string, boolean][] = []
  try {
    const green = await gate(
      { ...gh.env, INPUT_PLAN: planText },
      (text, error = false) => said.push([text, error]),
      1
    )
    return { green, said, seen: gh.seen }
  } finally {
    gh.close()
  }
}

test("a full run that adopted nothing is green after reading only its own jobs", async () => {
  const { green, said, seen } = await verdict([], plan("final"))
  assert.equal(green, true)
  assert.deepEqual(said, [["Every check ran and passed.", false]])
  assert.deepEqual(seen, [
    "GET /repos/acme/app/actions/runs/10/jobs?filter=latest&per_page=100",
  ])
})

// The demo run's style job: cancelled by the stop step after its step failed.
const STYLE = {
  name: "style",
  status: "completed",
  conclusion: "cancelled",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: 'Run echo "lint fails"; sleep 45; exit 1', conclusion: "failure" },
    { name: "Run skipwise/skipwise/stop@v1", conclusion: "success" },
  ],
}

test("a job of this run with a failed step names it, even when cancelled", async () => {
  const gate = {
    name: "gate",
    status: "in_progress",
    conclusion: null,
    steps: [{ name: "Run exit 1", conclusion: "failure" }],
  }
  const test = { ...STYLE, name: "test", steps: [] }
  const { green, said } = await verdict([], plan("final"), 200, [
    STYLE,
    test,
    gate,
  ])
  assert.equal(green, false)
  assert.deepEqual(said, [
    ['style failed at step Run echo "lint fails"; sleep 45; exit 1', true],
  ])
})

// The gate on attempt 2 of run 10, after attempt 1's jobs before.
async function retried(own: unknown[], before: unknown[]) {
  const gh = await fakeGitHub([], 200, 202, own, before)
  const said: [string, boolean][] = []
  try {
    const env = {
      ...gh.env,
      GITHUB_RUN_ATTEMPT: "2",
      INPUT_PLAN: plan("final"),
    }
    const green = await gate(env, (text, error = false) =>
      said.push([text, error])
    )
    return { green, said }
  } finally {
    gh.close()
  }
}

test("a retry that passes is green and names the step that failed before", async () => {
  const passed = { ...STYLE, conclusion: "success", steps: [] }
  const { green, said } = await retried([passed], [STYLE])
  assert.equal(green, true)
  assert.deepEqual(said, [
    [
      'style failed at step Run echo "lint fails"; sleep 45; exit 1 on the attempt before and passed on this one (attempt 2).',
      false,
    ],
    ["Every check ran and passed.", false],
  ])
})

test("a job that fails on the retry too failed twice", async () => {
  const { green, said } = await retried([STYLE], [STYLE])
  assert.equal(green, false)
  assert.deepEqual(said, [
    [
      'style failed twice at step Run echo "lint fails"; sleep 45; exit 1',
      true,
    ],
  ])
})

test("a failed or cancelled job without a failed step keeps the gate red", async () => {
  const cancelled = { ...STYLE, steps: [] }
  const { green, said } = await verdict([], plan("final"), 200, [cancelled])
  assert.equal(green, false)
  assert.deepEqual(said, [["A check failed or was cancelled.", true]])
})

test("a check that failed or was cancelled in the older run turns the gate red", async () => {
  const failed = await verdict(
    [
      { name: "big (1)", conclusion: "success" },
      { name: "big (2)", conclusion: "failure" },
    ],
    plan("final", 11)
  )
  assert.equal(failed.green, false)
  assert.deepEqual(failed.said.at(-1), [
    "big failed in run 11, on the same files as this run: fix it and push again.",
    true,
  ])
  const cancelled = await verdict(
    [{ name: "big", conclusion: "cancelled" }],
    plan("final", 11)
  )
  assert.deepEqual(cancelled.said.at(-1), [
    "big did not finish in run 11 (cancelled or skipped). Re-run all jobs to run it here.",
    true,
  ])
})

test("a quick run waits for the adopted check, then stays red", async () => {
  const { green, said } = await verdict(
    [{ name: "big", conclusion: "success" }],
    plan("quick", 11)
  )
  assert.equal(green, false)
  assert.deepEqual(said.slice(1), [
    ["big passed in run 11.", false],
    [
      "No full run yet: push once without a Skipwise-Run line before merge.",
      true,
    ],
  ])
})

test("no plan, a malformed plan or a run unreadable three times in a row is red", async () => {
  for (const text of ["", "{}", plan("final").replace('"lint"', "1")]) {
    assert.equal((await verdict([], text)).green, false, text)
  }
  const unread = await verdict([], plan("final", 11), 403)
  assert.equal(unread.seen.filter((u) => u.includes("/runs/11/")).length, 3)
  assert.deepEqual(unread.said.at(-1), [
    "Could not read run 11's jobs (Error: the GitHub API answered 403). Re-run this job to check again.",
    true,
  ])
})

test("cancelling a replaced run that finished or may not be cancelled never throws", async () => {
  const finished = await fakeGitHub([], 200, 409)
  const refused = await fakeGitHub([], 200, 403)
  try {
    assert.deepEqual(await cancelRuns(finished.env, [11], []), [
      "Skipwise left run 11 alone: it already finished.",
    ])
    assert.deepEqual(finished.seen, [
      "POST /repos/acme/app/actions/runs/11/cancel",
    ])
    assert.match(
      (await cancelRuns(refused.env, [11], []))[0] ?? "",
      /^::warning::.*give the plan job `actions: write`$/
    )
  } finally {
    finished.close()
    refused.close()
  }
})
