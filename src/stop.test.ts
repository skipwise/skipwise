import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { type Outcome, stop } from "./stop.ts"

const HEAD = "a".repeat(40)
const MERGE = "b".repeat(40)

type Seen = { method: string; url: string; auth: string }

// A local server plays the GitHub API: the head commit answers with message,
// the branch's runs (this one, number 5, plus 6 when newer), and the cancel
// call with cancelStatus.
async function fakeGitHub(message: string, cancelStatus = 202, newer = false) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push({
      method: req.method ?? "",
      url,
      auth: req.headers.authorization ?? "",
    })
    if (url.endsWith(`/commits/${HEAD}`)) {
      res.end(JSON.stringify({ commit: { message } }))
      return
    }
    const repo = { id: 1 }
    const own = { id: 42, run_number: 5, head_repository: repo }
    if (
      url.includes(
        "/actions/workflows/ci.yml/runs?event=pull_request&branch=fix"
      )
    ) {
      const later = { id: 43, run_number: 6, head_repository: repo }
      const runs = newer ? [later, own] : [own]
      res.end(JSON.stringify({ workflow_runs: runs }))
      return
    }
    res.statusCode = url.endsWith("/cancel") ? cancelStatus : 404
    res.end()
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  return { seen, base: `http://127.0.0.1:${port}`, close: () => server.close() }
}

// A workspace with .skipwise.json (unless config is false) and a pull
// request event.
function setup(
  base: string,
  { config = true, name = "pull_request", stopOnFinal = false } = {}
) {
  const cwd = mkdtempSync(join(tmpdir(), "skipwise-stop-"))
  if (config) {
    const checks = { checks: { test: { paths: ["src/**"] } }, stopOnFinal }
    writeFileSync(join(cwd, ".skipwise.json"), JSON.stringify(checks))
  }
  const eventPath = join(cwd, "event.json")
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 7,
        head: { sha: HEAD, ref: "fix", repo: { id: 1 } },
      },
    })
  )
  const env = {
    GITHUB_API_URL: base,
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_EVENT_NAME: name,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: MERGE,
    GITHUB_WORKFLOW_REF: "acme/app/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_NUMBER: "5",
    INPUT_TOKEN: "gh-token",
  }
  return { cwd, env }
}

const cancels = (seen: Seen[]) =>
  seen.filter(
    (r) =>
      r.method === "POST" && r.url === "/repos/acme/app/actions/runs/42/cancel"
  )

// Every outcome the step reported, in order.
async function said(env: Record<string, string>, cwd: string) {
  const outcomes: Outcome[] = []
  await stop(env, cwd, (o) => outcomes.push(o))
  return outcomes
}

test("a failed job on a quick run says so, then cancels the rest of the run", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test")
  try {
    const { cwd, env } = setup(gh.base)
    assert.deepEqual(await said(env, cwd), [
      {
        text: "Quick run (pull request with a Skipwise-Run line) and this job failed: cancelling the rest of this run.",
        warning: false,
      },
    ])
    assert.equal(cancels(gh.seen).length, 1)
    assert.equal(cancels(gh.seen)[0]?.auth, "Bearer gh-token")
  } finally {
    gh.close()
  }
})

test("a run a newer push replaced is never cancelled", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test", 202, true)
  try {
    const { cwd, env } = setup(gh.base)
    assert.deepEqual(await said(env, cwd), [
      {
        text: "A newer push replaced this run: nothing cancelled, since the newer run may wait for checks still running here.",
        warning: false,
      },
    ])
    assert.equal(cancels(gh.seen).length, 0)
  } finally {
    gh.close()
  }
})

test("no Skipwise-Run line is a full run: nothing is cancelled", async () => {
  const gh = await fakeGitHub("run every check")
  try {
    const { cwd, env } = setup(gh.base)
    assert.deepEqual(await said(env, cwd), [
      {
        text: "Full run (no Skipwise-Run line in the head commit): nothing cancelled, so every check finishes.",
        warning: false,
      },
    ])
    assert.equal(cancels(gh.seen).length, 0)
  } finally {
    gh.close()
  }
})

test("stopOnFinal: a full run is cancelled too, without reading the commit", async () => {
  const gh = await fakeGitHub("run every check")
  try {
    const { cwd, env } = setup(gh.base, { stopOnFinal: true })
    assert.deepEqual(await said(env, cwd), [
      {
        text: "stopOnFinal is on and this job failed: cancelling the rest of this run.",
        warning: false,
      },
    ])
    assert.equal(cancels(gh.seen).length, 1)
    assert.equal(
      gh.seen.some((r) => r.url.includes("/commits/")),
      false
    )
  } finally {
    gh.close()
  }
})

test("stopOnFinal: a run a newer push replaced is still never cancelled", async () => {
  const gh = await fakeGitHub("run every check", 202, true)
  try {
    const { cwd, env } = setup(gh.base, { stopOnFinal: true })
    const [outcome] = await said(env, cwd)
    assert.match(outcome?.text ?? "", /^A newer push replaced this run/)
    assert.equal(cancels(gh.seen).length, 0)
  } finally {
    gh.close()
  }
})

test("stopOnFinal: a merge queue run is cancelled with no other call", async () => {
  const gh = await fakeGitHub("run every check")
  try {
    const { cwd, env } = setup(gh.base, {
      name: "merge_group",
      stopOnFinal: true,
    })
    await said(env, cwd)
    assert.deepEqual(
      gh.seen.map((r) => r.url),
      ["/repos/acme/app/actions/runs/42/cancel"]
    )
  } finally {
    gh.close()
  }
})

test("a final event makes no API call at all", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test")
  try {
    const { cwd, env } = setup(gh.base, { name: "merge_group" })
    const [outcome] = await said(env, cwd)
    assert.match(outcome?.text ?? "", /^Full run \(merge queue\)/)
    assert.deepEqual(gh.seen, [])
  } finally {
    gh.close()
  }
})

test("a refused token gets the permission line to add", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test", 403)
  try {
    const { cwd, env } = setup(gh.base)
    const outcome = (await said(env, cwd)).at(-1)
    assert.equal(outcome?.warning, true)
    assert.match(
      outcome?.text ?? "",
      /^Nothing cancelled: .*`permissions: \{ actions: write, contents: read \}`/
    )
  } finally {
    gh.close()
  }
})

test("any other API error is a warning, never a throw", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test", 500)
  try {
    const { cwd, env } = setup(gh.base)
    assert.deepEqual((await said(env, cwd)).at(-1), {
      text: "Nothing cancelled: Error: the GitHub API answered 500",
      warning: true,
    })
  } finally {
    gh.close()
  }
})

test("no .skipwise.json in this job (no checkout) is a warning, nothing called", async () => {
  const gh = await fakeGitHub("fix\n\nSkipwise-Run: test")
  try {
    const { cwd, env } = setup(gh.base, { config: false })
    const [outcome] = await said(env, cwd)
    assert.equal(outcome?.warning, true)
    assert.match(outcome?.text ?? "", /^Nothing cancelled: .*actions\/checkout/)
    assert.deepEqual(gh.seen, [])
  } finally {
    gh.close()
  }
})
