import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { decideRun, outputs, unreachable } from "./action.ts"
import { summary } from "./summary.ts"
import { readRun } from "./github.ts"
import { shallowRepo } from "./test-repo.ts"

const CONFIG = {
  checks: {
    style: { paths: ["*.txt"] },
    docs: { paths: ["*.txt"] },
    build: { paths: ["src/**"] },
  },
}

const LINE = "second\n\nSkipwise-Run: docs"

type Event = (repo: ReturnType<typeof shallowRepo>, head: string) => unknown

function pr(draft: boolean): Event {
  return (_repo, head) => ({ pull_request: { draft, head: { sha: head } } })
}

function push(branch: string): Event {
  return (repo, head) => ({
    ref: `refs/heads/${branch}`,
    before: repo.first,
    after: head,
    repository: { default_branch: "main" },
  })
}

// A shallow clone with .skipwise.json and an event (a draft pull request by
// default) whose head and merge commit are the second commit, unless `sha`
// says otherwise.
function setup(
  config: unknown = CONFIG,
  sha?: string,
  { event = pr(true), message = LINE, name = "pull_request", files = {} } = {}
) {
  const repo = shallowRepo(message, files)
  if (config !== null) {
    writeFileSync(join(repo.clone, ".skipwise.json"), JSON.stringify(config))
  }
  const head = sha ?? repo.second
  const eventPath = join(repo.clone, "..", "event.json")
  writeFileSync(eventPath, JSON.stringify(event(repo, head)))
  const env = {
    GITHUB_EVENT_NAME: name,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: head,
  }
  return { clone: repo.clone, env }
}

test("pull request with a Skipwise-Run line plans from the diff and hint", () => {
  const { clone, env } = setup()
  const result = decideRun(readRun(env, clone))
  assert.equal(result.why, "pull request with a Skipwise-Run line")
  assert.equal(result.final, false)
  assert.deepEqual(
    result.plan.checks.map((c) => [c.name, c.run, c.reason]),
    [
      ["style", false, "not in the agent hint"],
      ["docs", true, "a.txt changed"],
      ["build", false, "no matching files changed"],
    ]
  )
})

test("the commit line, not draft status, picks quick or final", () => {
  const cases: [string, Event, string, boolean][] = [
    ["pull_request", pr(false), LINE, false],
    ["pull_request", pr(true), "second", true],
    ["pull_request", pr(false), "second", true],
    ["push", push("fix"), LINE, false],
    ["push", push("fix"), "second", true],
    ["push", push("main"), LINE, true],
  ]
  for (const [name, event, message, final] of cases) {
    const { clone, env } = setup(CONFIG, undefined, { event, message, name })
    const result = decideRun(readRun(env, clone))
    assert.equal(result.final, final, `${name} ${message}`)
    assert.equal(result.plan.runAll, final)
  }
})

test("+full stays quick on attempt 1 and is the full run on a re-run", () => {
  const message = "second\n\nSkipwise-Run: docs +full"
  const first = setup(CONFIG, undefined, { message })
  const quick = decideRun(readRun(first.env, first.clone))
  assert.equal(quick.final, false)
  assert.deepEqual(quick.hint, ["docs"])
  assert.equal(quick.plan.ignored, undefined)
  const plan = outputs(quick)
    .split("\n")
    .find((l) => l.startsWith("plan="))
  assert.equal(JSON.parse(plan?.slice("plan=".length) ?? "").full, true)
  const again = setup({ ...CONFIG, skipOnFinal: true }, undefined, { message })
  const env = { ...again.env, GITHUB_RUN_ATTEMPT: "2" }
  const full = decideRun(readRun(env, again.clone))
  assert.equal(full.final, true)
  assert.equal(full.why, "full run asked with +full (attempt 2)")
  // skipOnFinal still skips by paths on this full run.
  assert.deepEqual(
    full.plan.checks.map((c) => c.run),
    [true, true, false]
  )
  const plain = setup(CONFIG)
  const rerun = { ...plain.env, GITHUB_RUN_ATTEMPT: "2" }
  assert.equal(decideRun(readRun(rerun, plain.clone)).final, false)
})

test("skipOnFinal: a final run skips by paths and stays final", () => {
  const config = { ...CONFIG, skipOnFinal: true }
  const { clone, env } = setup(config, undefined, { message: "second" })
  const result = decideRun(readRun(env, clone))
  assert.equal(result.final, true)
  assert.equal(result.why, "no Skipwise-Run line in the head commit")
  assert.deepEqual(
    result.plan.checks.map((c) => [c.name, c.run, c.reason]),
    [
      ["style", true, "a.txt changed"],
      ["docs", true, "a.txt changed"],
      ["build", false, "no matching files changed"],
    ]
  )
  assert.match(outputs(result), /\nbuild=\nplan=\{"stage":"final",/)
  for (const branch of ["main", "fix"]) {
    const event = { event: push(branch), message: "second", name: "push" }
    const pushed = setup(config, undefined, event)
    assert.equal(decideRun(readRun(pushed.env, pushed.clone)).plan.runAll, true)
  }
})

test("outputs: true runs, empty skips, then the plan as one line of JSON", () => {
  const repo = setup()
  const quick = decideRun(readRun(repo.env, repo.clone))
  const lines = outputs(quick).split("\n")
  assert.deepEqual(lines.slice(0, 3), ["style=", "docs=true", "build="])
  assert.deepEqual(JSON.parse(lines[3]?.slice("plan=".length) ?? ""), {
    stage: "quick",
    hint: ["docs"],
    full: false,
    retry: false,
    checks: [
      { name: "style", decision: "skip", reason: "not in the agent hint" },
      { name: "docs", decision: "run", reason: "a.txt changed" },
      { name: "build", decision: "skip", reason: "no matching files changed" },
    ],
  })
  assert.deepEqual(lines.slice(4), [""])
})

// The second commit edits batch.yml; ci.yml runs Skipwise.
function workflows(ci: string | undefined, ref = WORKFLOW_REF) {
  const files = { ".github/workflows/batch.yml": "x" }
  const { clone, env } = setup(CONFIG, undefined, { files })
  if (ci !== undefined) {
    mkdirSync(join(clone, ".github/workflows"), { recursive: true })
    writeFileSync(join(clone, ".github/workflows/ci.yml"), ci)
  }
  const full = {
    ...env,
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_WORKFLOW_REF: ref,
  }
  return decideRun(readRun(full, clone)).plan
}

const WORKFLOW_REF = "acme/app/.github/workflows/ci.yml@refs/pull/1/merge"

test("an edit to a workflow that does not run Skipwise skips as usual", () => {
  const result = workflows("jobs: {}")
  assert.equal(result.runAll, false)
  const comment = workflows("# uses: ./.github/workflows/batch.yml\n")
  assert.equal(comment.runAll, false)
  assert.deepEqual(
    result.checks.map((c) => c.run),
    [false, true, false]
  )
})

test("an edit to a workflow it calls, or an unknown workflow, runs everything", () => {
  const calls = "    uses: ./.github/workflows/batch.yml\n"
  for (const result of [
    workflows(calls),
    workflows(`${calls}    uses: ./.github/workflows/../../x.yml\n`),
    workflows(undefined),
    workflows("jobs: {}", ""),
    workflows("jobs: {}", "acme/app/ci.yml@v1"),
  ]) {
    assert.equal(result.runAll, true)
    assert.match(result.reason ?? "", /batch\.yml changed/)
  }
})

test("unknown Skipwise-Run names show as a warning in the summary", () => {
  const message = "second\n\nSkipwise-Run: docs nope,  style"
  const { clone, env } = setup(CONFIG, undefined, { message })
  const result = decideRun(readRun(env, clone))
  assert.deepEqual(result.plan.ignored, ["nope"])
  assert.deepEqual(
    result.plan.checks.map((c) => c.run),
    [true, true, false]
  )
  assert.match(
    summary(result),
    /\n\*\*Warning:\*\* Skipwise-Run names that are not checks, ignored: nope\n/
  )
  const log = execFileSync(process.execPath, ["src/action.ts"], {
    env: { ...env, GITHUB_WORKSPACE: clone },
    encoding: "utf8",
  })
  assert.match(
    log,
    /^::warning::Skipwise-Run names that are not checks, ignored: nope$/m
  )
})

test("fail open: a missing config runs every job", () => {
  const { clone, env } = setup(null)
  const result = decideRun(readRun(env, clone))
  assert.equal(result.plan.runAll, true)
  assert.deepEqual(result.plan.checks, [])
  assert.equal(result.final, true)
  assert.match(result.why, /\.skipwise\.json could not be read/)
})

test("fail open: a git error runs every check", () => {
  const { clone, env } = setup(CONFIG, "d".repeat(40))
  const result = decideRun(readRun(env, clone))
  assert.equal(result.plan.runAll, true)
  assert.match(result.plan.reason ?? "", /skipwise error/)
  assert.equal(result.final, true)
  assert.deepEqual(
    result.plan.checks.map((c) => c.run),
    [true, true, true]
  )
})

test("fail open: a git error runs every item of an item check", () => {
  const config = { checks: { ui: { items: ["comp/*"], perJob: 2 } } }
  const files = { "comp/a/x": "1", "comp/b/x": "1", "comp/c/x": "1" }
  const { clone, env } = setup(config, "d".repeat(40), { files })
  const result = decideRun(readRun(env, clone))
  assert.match(result.plan.reason ?? "", /skipwise error/)
  assert.equal(
    outputs(result).split("\n")[0],
    `ui=${JSON.stringify(["comp/a comp/b", "comp/c"])}`
  )
  assert.match(
    summary(result),
    /Every item runs: Skipwise could not tell which files changed\./
  )
})

test("fail open: an unreadable event runs every check", () => {
  const { clone, env } = setup()
  const result = decideRun(
    readRun({ ...env, GITHUB_EVENT_PATH: "/nope" }, clone)
  )
  assert.equal(result.plan.runAll, true)
  assert.equal(result.plan.checks.length, 3)
})

test("summary lists each check, its decision and reason", () => {
  const text = summary({
    why: "pull request",
    final: false,
    plan: {
      runAll: false,
      checks: [
        { name: "docs", run: true, reason: "a|b.md changed" },
        { name: "build", run: false, reason: "no matching files changed" },
      ],
    },
  })
  assert.equal(
    text,
    [
      "### Skipwise: pull request",
      "",
      "| Check | Decision | Reason |",
      "| --- | --- | --- |",
      "| docs | run | a\\|b.md changed |",
      "| build | skip | no matching files changed |",
      "",
    ].join("\n")
  )
})

test("a check with no output line in the plan job fails the plan, with the line to add", () => {
  const { clone, env } = setup()
  mkdirSync(join(clone, ".github/workflows"), { recursive: true })
  const ci = (outputs: string) => `jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
${outputs}    steps:
      - id: check
        uses: skipwise/skipwise@v1
  style:
    needs: plan
`
  const full = {
    ...env,
    GITHUB_WORKFLOW_REF: WORKFLOW_REF,
    GITHUB_JOB: "plan",
    GITHUB_ACTION: "check",
  }
  const check = (text: string, extra = {}) => {
    writeFileSync(join(clone, ".github/workflows/ci.yml"), text)
    const run = readRun({ ...full, ...extra }, clone)
    return unreachable(run, decideRun(run))
  }
  const line = (n: string) => `      ${n}: \${{ steps.check.outputs.${n} }}\n`
  const all = ["plan", "style", "docs", "build"].map(line).join("")
  assert.deepEqual(check(ci(all)), { errors: [] })
  assert.deepEqual(check(ci(line("plan") + line("style"))).errors, [
    'The plan job has no output "docs": add `docs: ${{ steps.check.outputs.docs }}` under its outputs.',
    'The plan job has no output "build": add `build: ${{ steps.check.outputs.build }}` under its outputs.',
  ])
  // A step without an id: the message suggests one.
  assert.match(
    check(ci(line("plan")), { GITHUB_ACTION: "__skipwise_skipwise" })
      .errors[0] ?? "",
    /steps\.skipwise\.outputs\.style/
  )
  // Can't tell (no such job, unreadable file): a warning, nothing fails.
  for (const [text, extra] of [
    [ci(""), { GITHUB_JOB: "other" }],
    ["jobs:\n  plan:\n    outputs: { plan: x }\n", {}],
  ] as const) {
    const { errors, warning } = check(text, extra)
    assert.deepEqual(errors, [])
    assert.match(warning ?? "", /could not read the plan job's outputs/)
  }
})

test("no config, or a check that can't be an output, fails the plan job", () => {
  const missing = setup(null)
  const run = readRun(missing.env, missing.clone)
  assert.match(
    unreachable(run, decideRun(run)).errors[0] ?? "",
    /^No check to plan \(\.skipwise\.json could not be read/
  )
  const config = { checks: { plan: { always: true }, "a b": { always: true } } }
  const named = setup(config)
  const bad = readRun(named.env, named.clone)
  assert.equal(unreachable(bad, decideRun(bad)).errors.length, 2)
})

const VARS = {
  ...CONFIG,
  vars: { runner: { default: "ubuntu-latest", allow: ["big"] } },
}

// A push to a side branch; main on origin holds VARS as the base config.
function withVars(message: string) {
  const files = { ".skipwise.json": JSON.stringify(VARS) }
  return setup(VARS, undefined, {
    event: push("fix"),
    message,
    name: "push",
    files,
  })
}

test("a hint var becomes an output; a disallowed one is ignored with a warning", () => {
  const { clone, env } = withVars("second\n\nSkipwise-Run: docs runner=big")
  const quick = decideRun(readRun(env, clone))
  assert.match(outputs(quick), /^build=true\nrunner=big\nplan=/m)
  assert.match(summary(quick), /Vars: runner=big \(from the hint\)/)
  const bad = withVars("second\n\nSkipwise-Run: docs runner=gpu os=mac")
  const ignored = decideRun(readRun(bad.env, bad.clone))
  assert.match(outputs(ignored), /^runner=ubuntu-latest$/m)
  assert.match(
    summary(ignored),
    /Warning:\*\* Skipwise-Run vars ignored: runner=gpu \("gpu" is not allowed for runner\), os=mac \("os" is not a var in \.skipwise\.json\)/
  )
  // A final run, or an error, uses the defaults.
  const final = withVars("second")
  assert.match(
    outputs(decideRun(readRun(final.env, final.clone))),
    /^runner=ubuntu-latest$/m
  )
})

test("a declared var with no output line fails the plan job like a check", () => {
  const { clone, env } = setup(VARS)
  mkdirSync(join(clone, ".github/workflows"), { recursive: true })
  const names = ["plan", "style", "docs", "build"]
  const lines = names.map((n) => `      ${n}: x\n`).join("")
  const ci = `jobs:\n  plan:\n    outputs:\n${lines}    steps: []\n`
  writeFileSync(join(clone, ".github/workflows/ci.yml"), ci)
  const full = {
    ...env,
    GITHUB_WORKFLOW_REF: WORKFLOW_REF,
    GITHUB_JOB: "plan",
    GITHUB_ACTION: "skipwise",
  }
  const run = readRun(full, clone)
  assert.deepEqual(unreachable(run, decideRun(run)).errors, [
    'The plan job has no output "runner": add `runner: ${{ steps.skipwise.outputs.runner }}` under its outputs.',
  ])
})
