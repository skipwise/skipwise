import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { gate } from "./gate.ts"
import { cancelRuns } from "./supersede.ts"

// A local server plays the GitHub API: run 11's jobs answer from jobs, each
// cancel with cancelStatus, and any request with status when set.
async function fakeGitHub(jobs: unknown[], status = 200, cancelStatus = 202) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(`${req.method} ${url}`)
    res.statusCode = url.endsWith("/cancel") ? cancelStatus : status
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

async function verdict(jobs: unknown[], planText: string, status = 200) {
  const gh = await fakeGitHub(jobs, status)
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

test("a full run that adopted nothing is green without an API call", async () => {
  const { green, said, seen } = await verdict([], plan("final"))
  assert.equal(green, true)
  assert.deepEqual(said, [["Every check ran and passed.", false]])
  assert.deepEqual(seen, [])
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
  assert.equal(unread.seen.length, 3)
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
