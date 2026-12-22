import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { gate } from "./gate.ts"
import { readNeeds } from "./gate-needs.ts"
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
  const bodies: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    seen.push(`${req.method} ${url}`)
    req.on("data", (chunk: Buffer) => bodies.push(String(chunk)))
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
  return { seen, bodies, env, close: () => server.close() }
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

// The gate job's needs input: the plan job, the lint job that passed, and
// each of bad with its result.
const needsOf = (planText: string, bad: Record<string, string> = {}) =>
  JSON.stringify({
    plan: { result: "success", outputs: { plan: planText } },
    ...Object.fromEntries(
      Object.entries({ lint: "success", ...bad }).map(([id, result]) => [
        id,
        { result, outputs: {} },
      ])
    ),
  })

async function verdict(
  jobs: unknown[],
  planText: string,
  status = 200,
  own: unknown[] = [],
  extra: Record<string, string> = {},
  bad: Record<string, string> = {}
) {
  const gh = await fakeGitHub(jobs, status, 202, own)
  const said: [string, boolean][] = []
  try {
    const green = await gate(
      { ...gh.env, ...extra },
      readNeeds(needsOf(planText, bad)),
      (text, error = false) => said.push([text, error]),
      1
    )
    return { green, said, seen: gh.seen, bodies: gh.bodies }
  } finally {
    gh.close()
  }
}

test("a full first attempt that adopted nothing and failed nothing is green without reading GitHub", async () => {
  const { green, said, seen } = await verdict([], plan("final"))
  assert.equal(green, true)
  assert.deepEqual(said, [["Every check ran and passed.", false]])
  assert.deepEqual(seen, [])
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
  const { green, said } = await verdict(
    [],
    plan("final"),
    200,
    [STYLE, test, gate],
    {},
    { style: "cancelled", test: "cancelled" }
  )
  assert.equal(green, false)
  assert.deepEqual(said, [
    ['style failed at step Run echo "lint fails"; sleep 45; exit 1', true],
  ])
})

// The gate on attempt 2 of run 10, after attempt 1's jobs before.
async function retried(
  own: unknown[],
  before: unknown[],
  bad: Record<string, string> = {}
) {
  const gh = await fakeGitHub([], 200, 202, own, before)
  const said: [string, boolean][] = []
  try {
    const env = { ...gh.env, GITHUB_RUN_ATTEMPT: "2" }
    const needs = readNeeds(needsOf(plan("final"), bad))
    const green = await gate(env, needs, (text, error = false) =>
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
  const { green, said } = await retried([STYLE], [STYLE], {
    style: "cancelled",
  })
  assert.equal(green, false)
  assert.deepEqual(said, [
    [
      'style failed twice at step Run echo "lint fails"; sleep 45; exit 1',
      true,
    ],
  ])
})

test("a failed or cancelled need without a failed step keeps the gate red", async () => {
  const cancelled = { ...STYLE, steps: [] }
  const { green, said } = await verdict(
    [],
    plan("final"),
    200,
    [cancelled],
    {},
    { style: "cancelled", build: "failure" }
  )
  assert.equal(green, false)
  assert.deepEqual(said, [["style, build failed or was cancelled.", true]])
})

test("needs decide: red without the jobs API, green past a step allowed to fail", async () => {
  const unread = await verdict(
    [],
    plan("final"),
    403,
    [],
    {},
    {
      test: "failure",
    }
  )
  assert.equal(unread.green, false)
  assert.deepEqual(unread.said, [["test failed or was cancelled.", true]])
  const allowed = {
    name: "lint",
    status: "completed",
    conclusion: "success",
    steps: [{ name: "Run optional audit", conclusion: "failure" }],
  }
  const passed = await verdict([], plan("final"), 200, [allowed])
  assert.equal(passed.green, true)
  assert.deepEqual(passed.said, [["Every check ran and passed.", false]])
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

test("a passed +full quick run starts the full run and stays red", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"))
  const eventPath = join(dir, "event.json")
  writeFileSync(
    eventPath,
    JSON.stringify({ repository: { default_branch: "main" } })
  )
  const pr = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath }
  const full = JSON.stringify({
    stage: "quick",
    hint: [],
    full: true,
    checks: [],
  })
  const started = await verdict([], full, 200, [], pr)
  assert.equal(started.green, false)
  assert.ok(
    started.seen.includes(
      "POST /repos/acme/app/actions/workflows/skipwise-after.yml/dispatches"
    )
  )
  assert.deepEqual(JSON.parse(started.bodies.join("")), {
    ref: "main",
    inputs: { run: "10" },
  })
  assert.equal(started.said.at(-1)?.[1], false)
  const missing = await verdict([], full, 404, [], pr)
  assert.match(
    missing.said.at(-1)?.[0] ?? "",
    /skipwise-after.yml is not on the default branch/
  )
  assert.equal(missing.said.at(-1)?.[1], true)
  const push = await verdict([], full, 200, [], { GITHUB_EVENT_NAME: "push" })
  assert.equal(
    push.seen.some((u) => u.includes("dispatches")),
    false
  )
  assert.equal(push.said.at(-1)?.[1], true)
  const rerun = await verdict([], full, 200, [], {
    ...pr,
    GITHUB_RUN_ATTEMPT: "2",
  })
  assert.equal(
    rerun.seen.some((u) => u.includes("dispatches")),
    false
  )
  assert.deepEqual(rerun.said.at(-1), [
    "This run was re-run, so +full starts nothing. Push once without a Skipwise-Run line for the full run.",
    true,
  ])
  // A failed job keeps it red without starting anything.
  const failed = await verdict(
    [],
    full,
    200,
    [{ name: "lint", status: "completed", conclusion: "failure" }],
    pr,
    { lint: "failure" }
  )
  assert.equal(
    failed.seen.some((u) => u.includes("dispatches")),
    false
  )
})

test("no needs, no plan, a malformed plan or a run unreadable three times in a row is red", async () => {
  for (const text of ["", "{}", plan("final").replace('"lint"', "1")]) {
    const { green, said } = await verdict([], text)
    assert.equal(green, false, text)
    assert.match(said.at(-1)?.[0] ?? "", /^No answer from Skipwise/)
  }
  for (const needs of ["", "[]", '{"plan":1}']) {
    assert.equal(readNeeds(needs), undefined, needs)
  }
  const said: string[] = []
  assert.equal(await gate({}, undefined, (text) => said.push(text)), false)
  assert.deepEqual(said, [
    "The gate step needs the input `needs-file`, a file holding `${{ toJSON(needs) }}`.",
  ])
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

test("a planned check that skipped, or has no job or step, keeps the gate red", async () => {
  const skipped = await verdict(
    [],
    plan("final"),
    200,
    [],
    {},
    { lint: "skipped" }
  )
  assert.equal(skipped.green, false)
  assert.deepEqual(skipped.said, [
    [
      "lint was planned but skipped (its own `if:` or a job it needs skipped it).",
      true,
    ],
  ])
  assert.deepEqual(skipped.seen, [])
  // Not a job of its own: the step named like it decides.
  const needs = JSON.stringify({
    plan: { result: "success", outputs: { plan: plan("final") } },
  })
  const style = (conclusion: string) => ({
    name: "style",
    status: "completed",
    conclusion: "success",
    steps: [{ name: "lint", conclusion }],
  })
  for (const [own, green] of [
    [[style("success")], true],
    [[style("skipped")], false],
    [[{ ...style("success"), steps: [] }], false],
  ] as const) {
    const gh = await fakeGitHub([], 200, 202, [...own])
    const said: [string, boolean][] = []
    try {
      const result = await gate(
        gh.env,
        readNeeds(needs),
        (t, e = false) => said.push([t, e]),
        1
      )
      assert.equal(result, green, JSON.stringify(said))
      if (!green)
        assert.match(
          said[0]?.[0] ?? "",
          /^lint was planned but has no result: .*Name the job \(or its step\) like the check/
        )
    } finally {
      gh.close()
    }
  }
  // Without the jobs API, only a warning: the needs ids still decide.
  const gh = await fakeGitHub([], 403)
  const said: [string, boolean][] = []
  try {
    assert.equal(
      await gate(
        gh.env,
        readNeeds(needs),
        (t, e = false) => said.push([t, e]),
        1
      ),
      true
    )
    assert.match(
      said[0]?.[0] ?? "",
      /lint could not be confirmed as run; give the gate job `actions: read`/
    )
    assert.equal(said[0]?.[1], false)
  } finally {
    gh.close()
  }
})

const DISPATCH =
  "POST /repos/acme/app/actions/workflows/skipwise-after.yml/dispatches"

// The gate of a run where style failed at a step, with retryOnce on unless
// retry is false, on attempt 2 when before (attempt 1's jobs) is given.
async function retryGate(
  own: unknown[],
  {
    retry = true,
    fork = false,
    before = undefined as unknown[] | undefined,
  } = {}
) {
  const eventPath = join(mkdtempSync(join(tmpdir(), "gate-")), "event.json")
  const head = { ref: "fix", repo: { id: fork ? 2 : 1 } }
  writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { id: 1, default_branch: "main" },
      pull_request: { number: 5, head },
    })
  )
  const gh = await fakeGitHub([], 200, 202, own, before)
  const said: [string, boolean][] = []
  try {
    const env = {
      ...gh.env,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_RUN_ATTEMPT: before === undefined ? "1" : "2",
    }
    const planText = JSON.stringify({
      stage: "final",
      hint: [],
      retry,
      checks: [],
    })
    const needs = readNeeds(needsOf(planText, { style: "cancelled" }))
    const green = await gate(env, needs, (text, error = false) =>
      said.push([text, error])
    )
    return { green, said, seen: gh.seen, bodies: gh.bodies }
  } finally {
    gh.close()
  }
}

test("a failed check with retryOnce on starts the retry and stays red", async () => {
  const { green, said, seen, bodies } = await retryGate([STYLE])
  assert.equal(green, false)
  assert.ok(seen.includes(DISPATCH))
  assert.deepEqual(JSON.parse(bodies.join("")), {
    ref: "main",
    inputs: { run: "10", mode: "retry" },
  })
  assert.deepEqual(said.at(-1), [
    "retryOnce is on, so Skipwise started the retry: skipwise-after.yml re-runs the failed jobs once this run ends.",
    false,
  ])
})

test("no retry is started when retryOnce is off or no check really failed", async () => {
  const off = await retryGate([STYLE], { retry: false })
  const byHand = await retryGate([{ ...STYLE, steps: [] }])
  const passed = await verdict(
    [],
    JSON.stringify({ stage: "final", hint: [], retry: true, checks: [] })
  )
  for (const { seen } of [off, byHand, passed]) {
    assert.equal(seen.includes(DISPATCH), false)
  }
  assert.equal(passed.green, true)
})

test("a run whose attempt before failed a check is not retried twice", async () => {
  const { said, seen } = await retryGate([STYLE], { before: [STYLE] })
  assert.equal(seen.includes(DISPATCH), false)
  assert.match(said.at(-1)?.[0] ?? "", /failed twice/)
})

test("a fork's pull request starts no retry and says so", async () => {
  const { said, seen } = await retryGate([STYLE], { fork: true })
  assert.equal(seen.includes(DISPATCH), false)
  assert.deepEqual(said.at(-1), [
    "Not retried: this pull request is from a fork.",
    false,
  ])
})

// Linux takes at most 128 KB for one environment value, and the runner hands
// each input to the gate as one (INPUT_<NAME>).
const ENV_LIMIT = 128 * 1024

test("the example gate job keeps its inputs far under Linux's limit with 10000 items", () => {
  const items = Array.from({ length: 10_000 }, (_, i) => ({
    name: `components/icons/icon-${i}`,
    decision: "run",
    reason: `components/icons/icon-${i}/icon.tsx changed`,
  }))
  const plan = {
    stage: "final",
    hint: [],
    checks: [{ ...items[0], name: "e2e", items }],
  }
  const groups = [items.map((i) => i.name).join(" ")]
  // GitHub's toJSON(needs) is indented by 2.
  const needs = JSON.stringify(
    {
      plan: {
        result: "success",
        outputs: { plan: JSON.stringify(plan), e2e: JSON.stringify(groups) },
      },
      e2e: { result: "success", outputs: {} },
    },
    null,
    2
  )
  const workflow = readFileSync("examples/workflow.yml", "utf8")
  const job = workflow.slice(workflow.indexOf("\n  gate:"))
  const fill = (text: string, temp: string) =>
    text
      .replaceAll("${{ toJSON(needs) }}", needs)
      .replaceAll("${{ runner.temp }}", temp)
  const temp = mkdtempSync(join(tmpdir(), "skipwise-gate-"))
  // The step before the gate, run as the runner does: from a script file.
  const script = /run: \|\n((?: {10}.*\n)+)/.exec(job)?.[1] ?? ""
  const file = join(temp, "step.sh")
  writeFileSync(file, fill(script.replaceAll(/^ {10}/gm, ""), temp))
  execFileSync("bash", ["-e", file], {
    env: { ...process.env, RUNNER_TEMP: temp },
  })
  const inputs =
    /uses: skipwise\/skipwise\/gate@v1\n {8}with:\n((?: {10}.*\n)+)/
      .exec(job)?.[1]
      ?.trim()
      .split("\n")
      .map((line) => line.trim().split(": "))
  assert.notEqual(inputs, undefined)
  for (const [name = "", value = ""] of inputs ?? []) {
    const entry = `INPUT_${name.toUpperCase()}=${fill(value, temp)}`
    assert.ok(entry.length < ENV_LIMIT / 100, `${name}: ${entry.length} bytes`)
  }
  const path = inputs?.find(([name]) => name === "needs-file")?.[1] ?? ""
  const read = readNeeds(readFileSync(fill(path, temp), "utf8"))
  assert.equal(read?.plan?.checks[0]?.items?.length, 10_000)
})
