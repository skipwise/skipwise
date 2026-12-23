import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

import { adoptedRuns, decideRun, outputs } from "./action.ts"
import { gate } from "./gate.ts"
import { readNeeds } from "./gate-needs.ts"
import { readRun } from "./github.ts"
import { listItems } from "./items.ts"
import { findPassed, testedLine } from "./reuse.ts"
import { cancelRuns } from "./supersede.ts"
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
  // How many of the first requests get no answer.
  hang?: number
  // Jobs of runs other than 11, by run id.
  runJobs?: Record<string, unknown[]>
  // This run's (12) attempt 1, and its jobs.
  attempt?: unknown
  attemptJobs?: unknown[]
}

async function fakeApi(api: Api) {
  const seen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(url)
    if (seen.length <= (api.hang ?? 0)) return
    res.statusCode = api.status ?? 200
    if (url.includes("/workflows/ci.yml/runs")) {
      res.end(JSON.stringify({ workflow_runs: api.runs }))
    } else if (url.includes("/pulls/7/commits")) {
      res.end(JSON.stringify((api.commits ?? []).map((sha) => ({ sha }))))
    } else if (url.includes("/runs/12/attempts/1/jobs")) {
      res.end(JSON.stringify({ jobs: api.attemptJobs }))
    } else if (url.endsWith("/runs/12/attempts/1")) {
      res.end(JSON.stringify(api.attempt))
    } else if (/\/runs\/\d+\/jobs/.test(url)) {
      const id = /\/runs\/(\d+)\/jobs/.exec(url)?.[1] ?? ""
      const jobs = id === "11" ? api.jobs : api.runJobs?.[id]
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1)
      const listed = (jobs ?? []).slice((page - 1) * 100, page * 100)
      res.end(JSON.stringify({ jobs: listed }))
    } else if (url.endsWith("/cancel")) {
      res.statusCode = 202
      res.end()
    } else {
      res.end(api.log)
    }
  }).listen(0)
  await new Promise((resolve) => server.once("listening", resolve))
  const address = server.address()
  const port =
    typeof address === "object" && address !== null ? address.port : 0
  return {
    seen,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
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
    GITHUB_RUN_NUMBER: "12",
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

async function passedWith(
  r: ReturnType<typeof repo>,
  api: Api,
  extra: Record<string, string> = {},
  triesMs?: number[]
) {
  const fake = await fakeApi(api)
  try {
    const run = readRun({ ...env(r, fake.url), ...extra }, r.clone)
    const found = await findPassed(
      run,
      listItems(r.clone, run.config.ok ? run.config.checks : []),
      triesMs
    )
    return { passed: found?.passed, open: found?.open, seen: fake.seen }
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

test("a re-run reuses what its previous attempt passed on the same commit", async () => {
  const r = repo()
  const line = JSON.stringify({ pr: 7, merge: r.m1, ran: ["test"] })
  const { passed, seen } = await passedWith(
    r,
    {
      runs: [{ id: 12, head_sha: r.h1, head_repository: { id: 1 } }],
      commits: [r.h0, r.h1],
      attempt: { id: 12, run_number: 12, head_sha: r.h1, status: "completed" },
      attemptJobs: [
        { id: 201, name: "plan", conclusion: "success" },
        { id: 202, name: "test", conclusion: "success" },
        { id: 203, name: "docs", conclusion: "skipped" },
      ],
      log: `2026-12-19T00:00:01Z Skipwise-Tested: ${line}\n`,
    },
    { GITHUB_RUN_ATTEMPT: "2" }
  )
  assert.deepEqual(passed, { test: { commit: r.h1, files: [] } })
  assert.ok(seen.includes("/repos/acme/app/actions/jobs/201/logs"))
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

test("checks run as steps of one job are reused one by one", async () => {
  const style = (test: string | null, docs: string | null) => ({
    id: 102,
    name: "style",
    conclusion: test === null || docs === null ? null : "failure",
    steps: [
      { name: "Set up job", conclusion: "success" },
      { name: "test", conclusion: test },
      { name: "docs", conclusion: docs },
    ],
  })
  const withStyle = (r: ReturnType<typeof repo>, job: unknown): Api => ({
    ...earlier(r),
    jobs: [...(earlier(r).jobs ?? []).slice(0, 1), job],
  })
  const r = repo()
  const failed = await passedWith(r, withStyle(r, style("success", "failure")))
  assert.deepEqual(Object.keys(failed.passed ?? {}), ["test"])
  const skipped = await passedWith(r, withStyle(r, style("skipped", "success")))
  assert.deepEqual(Object.keys(skipped.passed ?? {}), ["docs"])
  const going = await passedWith(r, {
    ...running(r, [style("success", null)]),
  })
  assert.deepEqual(going.passed?.docs?.run, 11)
  assert.equal(going.passed?.test?.run, undefined)
})

test("a lookup GitHub does not answer in time is tried once more", async () => {
  const r = repo()
  const tries = [200, 5_000]
  const slow = await passedWith(r, { ...earlier(r), hang: 1 }, {}, tries)
  assert.deepEqual(Object.keys(slow.passed ?? {}), ["test", "docs"])
  const dead = await passedWith(
    r,
    { ...earlier(r), hang: Infinity },
    {},
    [100, 100]
  )
  assert.equal(dead.passed, undefined)
  const refused = await passedWith(r, { status: 403 }, {}, tries)
  assert.ok(refused.seen.length <= 2)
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
    assert.equal(await findPassed(readRun(push, r.clone), new Map()), undefined)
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

// Run 11 on H0 is still going: its plan is done, its jobs are not.
function running(r: ReturnType<typeof repo>, jobs: unknown[]): Api {
  const base = earlier(r)
  return {
    ...base,
    runs: [
      { id: 12, run_number: 12, head_sha: r.h1, head_repository: { id: 1 } },
      {
        id: 11,
        run_number: 11,
        status: "in_progress",
        head_sha: r.h0,
        head_repository: { id: 1 },
      },
    ],
    jobs: [{ id: 101, name: "plan", conclusion: "success" }, ...jobs],
  }
}

test("a check still running in an older run is adopted when its files did not change", async () => {
  const r = repo()
  const { passed, open } = await passedWith(
    r,
    running(r, [
      { id: 102, name: "test", conclusion: null },
      { id: 103, name: "docs", conclusion: null },
    ])
  )
  assert.deepEqual(open, [11])
  assert.deepEqual(passed?.docs, {
    commit: r.h0,
    files: ["test/a.ts"],
    run: 11,
  })
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(
    result.plan.checks.map((c) => [c.name, c.run, c.adopt, c.reason]),
    [
      ["test", true, undefined, "final stage runs every check"],
      [
        "docs",
        false,
        11,
        `running in run 11 on ${r.h0.slice(0, 7)}, no matching files changed since`,
      ],
    ]
  )
  assert.deepEqual(adoptedRuns(result), [11])
  assert.match(outputs(result), /"adopt":11/)
})

test("a running check is not adopted from a newer run, nor when a matrix job already failed", async () => {
  const r = repo()
  const newer = running(r, [{ id: 103, name: "docs", conclusion: null }])
  newer.runs = [{ ...(newer.runs?.[1] ?? {}), run_number: 13 }]
  assert.deepEqual((await passedWith(r, newer)).passed, {})
  const leg = await passedWith(
    r,
    running(r, [
      { id: 103, name: "docs (a)", conclusion: null },
      { id: 104, name: "docs (b)", conclusion: "failure" },
    ])
  )
  assert.deepEqual(leg.passed, {})
})

test("a check that reruns takes its needs back from the older run", () => {
  const r = repo()
  writeFileSync(
    join(r.clone, ".skipwise.json"),
    JSON.stringify({
      reusePassed: true,
      checks: {
        test: { paths: ["test/**"], needs: ["docs"] },
        docs: { paths: ["docs/**"] },
      },
    })
  )
  const passed = { docs: { commit: r.h0, files: ["test/a.ts"], run: 11 } }
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(adoptedRuns(result), [])
  assert.deepEqual(result.plan.checks[1], {
    name: "docs",
    run: true,
    reason: "needed by test",
  })
})

// Two pushes, two runs at once. Push 1 (H0) starts run 11 with the slow
// matrix check "test". Push 2 (H1) only touches docs, so run 12 keeps
// run 11 going, runs docs itself, and its gate waits for run 11's test.
test("simulation: a re-push keeps the slow matrix check running and the gate adopts it", async () => {
  const r = repo({ first: { "test/a.ts": "2" }, next: { "docs/a.md": "2" } })
  const legs = (conclusion: string | null) => [
    { id: 102, name: "test (group 1)", conclusion },
    { id: 103, name: "test (group 2)", conclusion },
  ]
  const api = running(r, [
    ...legs(null),
    { id: 104, name: "docs", conclusion: null },
  ])
  const fake = await fakeApi(api)
  const timeline: string[] = []
  try {
    const e = env(r, fake.url)
    const found = await findPassed(readRun(e, r.clone), new Map())
    const result = decideRun(readRun(e, r.clone), found?.passed)
    for (const c of result.plan.checks) {
      timeline.push(
        `run 12 plan: ${c.name} ${c.run ? "run" : "skip"} (${c.reason})`
      )
    }
    const kept = adoptedRuns(result)
    const cancelled = await cancelRuns(e, found?.open ?? [], kept)
    timeline.push(
      `run 12 plan: cancels ${cancelled.length} runs, keeps run ${kept.join()}`
    )
    const plan = /^plan=(.*)$/m.exec(outputs(result))?.[1] ?? ""
    const before = fake.seen.length
    // Run 11's matrix passes after the gate's second poll.
    const planJob = api.jobs?.[0] ?? {}
    Object.defineProperty(api, "jobs", {
      get: () => {
        if (fake.seen.length - before < 3) return [planJob, ...legs(null)]
        if (fake.seen.length - before === 3) {
          timeline.push("run 11: test (group 1) and (group 2) pass")
        }
        return [planJob, ...legs("success")]
      },
    })
    const needs = {
      plan: { result: "success", outputs: { plan } },
      docs: { result: "success" },
    }
    const green = await gate(
      e,
      readNeeds(JSON.stringify(needs)),
      (text) => timeline.push(`run 12 gate: ${text}`),
      1
    )
    assert.equal(green, true)
    assert.equal(fake.seen.length - before, 3)
    assert.ok(!fake.seen.some((u) => u.endsWith("/cancel")))
  } finally {
    fake.close()
  }
  assert.deepEqual(timeline, [
    `run 12 plan: test skip (running in run 11 on ${r.h0.slice(0, 7)}, no matching files changed since)`,
    "run 12 plan: docs run (final stage runs every check)",
    "run 12 plan: cancels 0 runs, keeps run 11",
    "run 12 gate: Waiting for test in run 11, which tests the same files.",
    "run 11: test (group 1) and (group 2) pass",
    "run 12 gate: test passed in run 11.",
    "run 12 gate: Every check passed (1 in an older run, on the same files).",
  ])
})

// A third push: run 11 took test from run 10 and runs docs; run 12 takes
// test straight from run 10 and cancels run 11, which it needs nothing from.
test("a third push adopts from the first run and cancels the middle one", async () => {
  const r = repo({ first: { "test/a.ts": "2" }, next: { "docs/a.md": "2" } })
  const api = running(r, [
    { id: 102, name: "test", conclusion: "skipped" },
    { id: 103, name: "docs", conclusion: null },
  ])
  api.runs = [
    ...(api.runs ?? []),
    {
      id: 10,
      run_number: 10,
      status: "in_progress",
      head_sha: r.h0,
      head_repository: { id: 1 },
    },
  ]
  api.runJobs = {
    "10": [
      { id: 91, name: "plan", conclusion: "success" },
      { id: 92, name: "test", conclusion: null },
    ],
  }
  const fake = await fakeApi(api)
  try {
    const e = env(r, fake.url)
    const found = await findPassed(readRun(e, r.clone), new Map())
    const result = decideRun(readRun(e, r.clone), found?.passed)
    assert.deepEqual(adoptedRuns(result), [10])
    assert.deepEqual(found?.open, [11, 10])
    assert.deepEqual(
      await cancelRuns(e, found?.open ?? [], adoptedRuns(result)),
      [
        "Skipwise cancelled run 11: this push replaces it and needs nothing from it.",
      ]
    )
  } finally {
    fake.close()
  }
})

test("items: each one reuses its own newest result; a failed item reruns", async () => {
  const items = { "comp/a/x": "1", "comp/b/x": "1", "comp/c/x": "1" }
  const r = repo({
    first: { ...items, "test/a.ts": "2" },
    next: { "comp/a/x": "2" },
  })
  const config = { reusePassed: true, checks: { ui: { items: ["comp/*"] } } }
  writeFileSync(join(r.clone, ".skipwise.json"), JSON.stringify(config))
  const tested = JSON.stringify({
    pr: 7,
    merge: r.m0,
    ran: ["ui", "ui comp/a", "ui comp/b", "ui comp/c"],
  })
  const line = (item: string, passed: boolean) =>
    `2026-12-19T00:00:02Z Skipwise-Item: ${JSON.stringify({ item, passed })}`
  const { passed } = await passedWith(r, {
    ...earlier(r),
    jobs: [
      { id: 101, name: "plan", status: "completed", conclusion: "success" },
      { id: 102, name: "ui (comp/a comp/b)", status: "completed" },
      { id: 103, name: "ui (comp/c)", status: "completed" },
    ],
    log: [
      `2026-12-19T00:00:01Z Skipwise-Tested: ${tested}`,
      line("comp/a", true),
      line("comp/b", true),
      line("comp/c", false),
    ].join("\n"),
  })
  assert.deepEqual(passed, {
    "ui comp/a": { commit: r.h0, files: ["comp/a/x"] },
    "ui comp/b": { commit: r.h0, files: ["comp/a/x"] },
  })
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(
    result.plan.checks[0]?.items?.map((i) => [i.name, i.run]),
    [
      ["comp/a", true],
      ["comp/b", false],
      ["comp/c", true],
    ]
  )
  const lines = outputs(result).split("\n")
  assert.equal(lines[0], `ui=${JSON.stringify(["comp/a", "comp/c"])}`)
})

test("items: a passed line in a job on the second page of 100 counts", async () => {
  const items = { "comp/a/x": "1", "comp/b/x": "1" }
  const r = repo({ first: items, next: { "comp/a/x": "2" } })
  const config = { reusePassed: true, checks: { ui: { items: ["comp/*"] } } }
  writeFileSync(join(r.clone, ".skipwise.json"), JSON.stringify(config))
  const tested = JSON.stringify({
    pr: 7,
    merge: r.m0,
    ran: ["ui", "ui comp/a", "ui comp/b"],
  })
  const filler = Array.from({ length: 99 }, (_, i) => ({
    id: 200 + i,
    name: `other ${i}`,
    status: "completed",
    conclusion: "success",
  }))
  const { passed, seen } = await passedWith(r, {
    ...earlier(r),
    jobs: [
      { id: 101, name: "plan", status: "completed", conclusion: "success" },
      ...filler,
      { id: 102, name: "ui (comp/a comp/b)", status: "completed" },
    ],
    log: [
      `2026-12-19T00:00:01Z Skipwise-Tested: ${tested}`,
      `2026-12-19T00:00:02Z Skipwise-Item: ${JSON.stringify({ item: "comp/b", passed: true })}`,
    ].join("\n"),
  })
  assert.deepEqual(passed, {
    "ui comp/b": { commit: r.h0, files: ["comp/a/x"] },
  })
  assert.ok(
    seen.some((u) =>
      u.endsWith("/runs/11/jobs?filter=latest&per_page=100&page=2")
    )
  )
})

test("items: an item planned in an older run whose job still runs is adopted", async () => {
  const items = { "comp/a/x": "1", "comp/b/x": "1" }
  const r = repo({ first: items, next: { "comp/a/x": "2" } })
  const config = { reusePassed: true, checks: { ui: { items: ["comp/*"] } } }
  writeFileSync(join(r.clone, ".skipwise.json"), JSON.stringify(config))
  const tested = JSON.stringify({
    pr: 7,
    merge: r.m0,
    ran: ["ui", "ui comp/a", "ui comp/b"],
  })
  const { passed } = await passedWith(r, {
    ...earlier(r),
    runs: [
      { id: 11, run_number: 11, head_sha: r.h0, head_repository: { id: 1 } },
    ],
    jobs: [
      { id: 101, name: "plan", status: "completed", conclusion: "success" },
      { id: 102, name: "ui (comp/a comp/b)", status: "in_progress" },
    ],
    log: `2026-12-19T00:00:01Z Skipwise-Tested: ${tested}`,
  })
  assert.deepEqual(passed, {
    "ui comp/a": { commit: r.h0, files: ["comp/a/x"], run: 11 },
    "ui comp/b": { commit: r.h0, files: ["comp/a/x"], run: 11 },
  })
  const result = decideRun(readRun(env(r, ""), r.clone), passed)
  assert.deepEqual(
    result.plan.checks[0]?.items?.map((i) => [i.name, i.run, i.adopt]),
    [
      ["comp/a", true, undefined],
      ["comp/b", false, 11],
    ]
  )
  assert.deepEqual(adoptedRuns(result), [11])
})
