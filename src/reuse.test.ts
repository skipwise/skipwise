import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

import { decideRun } from "./action.ts"
import { readRun } from "./github.ts"
import { findPassed, testedLine } from "./reuse.ts"
import { git } from "./test-repo.ts"

const CONFIG = {
  reusePassed: true,
  checks: {
    test: { paths: ["test/**"] },
    docs: { paths: ["docs/**"] },
  },
}

function commit(repo: string, files: Record<string, string>, msg: string) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), text)
  }
  git(repo, "add", ".")
  git(repo, "commit", "--quiet", "-m", msg)
  return git(repo, "rev-parse", "HEAD")
}

// GitHub's merge commit: first parent the base, second the head.
function merge(repo: string, base: string, head: string): string {
  git(repo, "checkout", "--quiet", "--detach", base)
  git(repo, "merge", "--quiet", "--no-ff", "--no-edit", head)
  return git(repo, "rev-parse", "HEAD")
}

// A pull request with two pushes: H0 (tested earlier, as merge M0) and H1
// (this run, M1). The clone is a depth-1 checkout of M1, like
// actions/checkout makes.
function repo({
  first = { "test/a.ts": "2" },
  next = { "test/a.ts": "3" },
  baseMoves = false,
  planName = "",
}: {
  first?: Record<string, string>
  next?: Record<string, string>
  baseMoves?: boolean
  planName?: string
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "skipwise-"))
  const origin = join(root, "origin")
  git(root, "init", "--quiet", "-b", "main", origin)
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true")
  const base = commit(origin, { "test/a.ts": "1", "docs/a.md": "1" }, "base")
  git(origin, "checkout", "--quiet", "-b", "fix")
  const h0 = commit(origin, first, "fix one")
  const h1 = commit(origin, next, "fix two")
  const m0 = merge(origin, base, h0)
  let base1 = base
  if (baseMoves) {
    git(origin, "checkout", "--quiet", "main")
    base1 = commit(origin, { "other.txt": "x" }, "main moved")
  }
  const m1 = merge(origin, base1, h1)
  git(origin, "checkout", "--quiet", "main")
  const clone = join(root, "clone")
  git(root, "clone", "--quiet", "--depth=1", `file://${origin}`, clone)
  git(clone, "fetch", "--quiet", "--depth=1", "origin", m1)
  git(clone, "checkout", "--quiet", "--detach", m1)
  writeFileSync(join(clone, ".skipwise.json"), JSON.stringify(CONFIG))
  const name = planName === "" ? "" : `\n    name: ${planName}`
  mkdirSync(join(clone, ".github/workflows"), { recursive: true })
  writeFileSync(
    join(clone, ".github/workflows/ci.yml"),
    `jobs:\n  plan:${name}\n    runs-on: ubuntu-latest\n`
  )
  return { root, clone, h0, h1, m0, m1 }
}

type Api = {
  runs?: unknown[]
  commits?: string[]
  jobs?: unknown[]
  log?: string
  status?: number
}

async function fakeApi(api: Api) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(url)
    res.statusCode = api.status ?? 200
    if (url.includes("/workflows/ci.yml/runs")) {
      res.end(JSON.stringify({ workflow_runs: api.runs }))
    } else if (url.includes("/pulls/7/commits")) {
      res.end(JSON.stringify((api.commits ?? []).map((sha) => ({ sha }))))
    } else if (url.includes("/runs/11/jobs")) {
      res.end(JSON.stringify({ jobs: api.jobs }))
    } else {
      res.end(api.log)
    }
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  return { seen, url: `http://127.0.0.1:${port}`, close: () => server.close() }
}

function env(r: ReturnType<typeof repo>, apiUrl: string) {
  const eventPath = join(r.root, "event.json")
  const head = { sha: r.h1, ref: "fix", repo: { id: 1 } }
  writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { number: 7, head } })
  )
  return {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: r.m1,
    GITHUB_API_URL: apiUrl,
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_WORKFLOW_REF: "acme/app/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_JOB: "plan",
    GITHUB_RUN_ID: "12",
    INPUT_TOKEN: "gh-token",
  }
}

// An earlier run 11 on H0 whose plan ran test and docs, both green.
function earlier(r: ReturnType<typeof repo>, tested = {}): Api {
  const line = JSON.stringify({
    pr: 7,
    merge: r.m0,
    ran: ["test", "docs"],
    ...tested,
  })
  return {
    runs: [
      { id: 12, head_sha: r.h1, head_repository: { id: 1 } },
      { id: 11, head_sha: r.h0, head_repository: { id: 1 } },
    ],
    commits: [r.h0, r.h1],
    jobs: [
      { id: 101, name: "plan", conclusion: "success" },
      { id: 102, name: "test", conclusion: "success" },
      { id: 103, name: "docs", conclusion: "success" },
    ],
    log: `2026-12-16T00:00:00Z | docs | run | Skipwise-Tested: {"pr":7} |\n2026-12-16T00:00:01Z Skipwise-Tested: ${line}\n`,
  }
}

async function passedWith(r: ReturnType<typeof repo>, api: Api) {
  const fake = await fakeApi(api)
  try {
    return {
      passed: await findPassed(readRun(env(r, fake.url), r.clone)),
      seen: fake.seen,
    }
  } finally {
    fake.close()
  }
}

test("a check that passed earlier is reused; one whose files changed reruns", async () => {
  const r = repo()
  const { passed, seen } = await passedWith(r, earlier(r))
  assert.deepEqual(passed, {
    test: { commit: r.h0, files: ["test/a.ts"] },
    docs: { commit: r.h0, files: ["test/a.ts"] },
  })
  assert.equal(seen.length, 4)
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.equal(result.final, true)
  assert.deepEqual(
    result.plan.checks.map((c) => [c.name, c.run, c.reason]),
    [
      ["test", true, "final stage runs every check"],
      [
        "docs",
        false,
        `passed on ${r.h0.slice(0, 7)}, no matching files changed since`,
      ],
    ]
  )
})

test("matrix jobs count for their check only when all of them passed", async () => {
  const r = repo()
  const matrix = (second: string): Api => ({
    ...earlier(r),
    jobs: [
      { id: 101, name: "plan", conclusion: "success" },
      { id: 102, name: "test (node 22, linux)", conclusion: "success" },
      { id: 103, name: "test (node 24, linux)", conclusion: second },
      { id: 104, name: "docs", conclusion: "success" },
      { id: 105, name: "docs-extra (a)", conclusion: "failure" },
    ],
  })
  const green = await passedWith(r, matrix("success"))
  assert.deepEqual(Object.keys(green.passed ?? {}), ["test", "docs"])
  const partial = await passedWith(r, matrix("failure"))
  assert.deepEqual(Object.keys(partial.passed ?? {}), ["docs"])
})

test("a rule file changed since the pass runs everything", async () => {
  const r = repo({ next: { ".github/workflows/ci.yml": "x" } })
  const { passed } = await passedWith(r, earlier(r))
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(
    result.plan.checks.map((c) => c.run),
    [true, true]
  )
})

test("a workflow edited earlier in the pull request reuses nothing", async () => {
  const r = repo({
    first: { "test/a.ts": "2", ".github/workflows/ci.yml": "x" },
  })
  const { passed } = await passedWith(r, earlier(r))
  assert.deepEqual(Object.keys(passed ?? {}), ["test", "docs"])
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(
    result.plan.checks.map((c) => [c.run, c.reason]),
    [
      [true, "final stage runs every check"],
      [true, "final stage runs every check"],
    ]
  )
})

test("a plan job with a name: is found by that name", async () => {
  const named = (r: ReturnType<typeof repo>): Api => ({
    ...earlier(r),
    jobs: [
      { id: 101, name: "Plan the run", conclusion: "success" },
      ...(earlier(r).jobs ?? []).slice(1),
    ],
  })
  const r = repo({ planName: "Plan the run" })
  const { passed } = await passedWith(r, named(r))
  assert.deepEqual(Object.keys(passed ?? {}), ["test", "docs"])
  const plain = repo()
  assert.deepEqual((await passedWith(plain, named(plain))).passed, {})
  const expression = repo({ planName: "Plan ${{ github.ref }}" })
  const unread = await passedWith(expression, named(expression))
  assert.deepEqual([unread.passed, unread.seen], [undefined, []])
})

test("nothing is reused when it cannot be compared", async () => {
  const cases: [
    string,
    ReturnType<typeof repo>,
    (a: Api, r: ReturnType<typeof repo>) => Api,
  ][] = [
    ["base moved", repo({ baseMoves: true }), (a) => a],
    ["force push dropped H0", repo(), (a, r) => ({ ...a, commits: [r.h1] })],
    [
      "merge commit missing",
      repo(),
      (a) => ({
        ...a,
        log: a.log?.replaceAll(/"merge":"\w+"/g, `"merge":"${"1".repeat(40)}"`),
      }),
    ],
    [
      "other pull request",
      repo(),
      (a) => ({ ...a, log: a.log?.replace('"pr":7,', '"pr":8,') }),
    ],
    [
      "other fork",
      repo(),
      (a, r) => ({
        ...a,
        runs: [{ id: 11, head_sha: r.h0, head_repository: { id: 2 } }],
      }),
    ],
    ["no log line", repo(), (a) => ({ ...a, log: "nothing here\n" })],
    [
      "failed later",
      repo(),
      (a) => ({
        ...a,
        jobs: [
          ...(a.jobs ?? []).slice(0, 1),
          { id: 102, name: "test", conclusion: "failure" },
          { id: 103, name: "docs", conclusion: "failure" },
        ],
      }),
    ],
  ]
  for (const [why, r, change] of cases) {
    const { passed } = await passedWith(r, change(earlier(r), r))
    assert.deepEqual(passed, {}, why)
  }
})

test("API errors, other events and reusePassed off read nothing", async () => {
  const r = repo()
  assert.equal((await passedWith(r, { status: 403 })).passed, undefined)
  writeFileSync(
    join(r.clone, ".skipwise.json"),
    JSON.stringify({ ...CONFIG, reusePassed: false })
  )
  const off = await passedWith(r, earlier(r))
  assert.deepEqual([off.passed, off.seen], [undefined, []])
  const fake = await fakeApi(earlier(r))
  try {
    const push = { ...env(r, fake.url), GITHUB_EVENT_NAME: "push" }
    assert.equal(await findPassed(readRun(push, r.clone)), undefined)
    assert.deepEqual(fake.seen, [])
  } finally {
    fake.close()
  }
})

test("the tested line names the pull request, merge commit and checks run", () => {
  const r = repo()
  const line = testedLine(readRun(env(r, ""), r.clone), ["test"])
  assert.equal(
    line,
    `Skipwise-Tested: {"pr":7,"merge":"${r.m1}","ran":["test"]}`
  )
  assert.equal(
    testedLine(readRun({ ...env(r, ""), GITHUB_EVENT_NAME: "push" }, r.clone), [
      "test",
    ]),
    undefined
  )
})
