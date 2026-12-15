import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { decideRun, outputs, summary } from "./action.ts"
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
  { event = pr(true), message = LINE, name = "pull_request" } = {}
) {
  const repo = shallowRepo(message)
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
  const result = decideRun(env, clone)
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
    const result = decideRun(env, clone)
    assert.equal(result.final, final, `${name} ${message}`)
    assert.equal(result.plan.runAll, final)
  }
})

test("outputs end with final, and a check named final makes all run", () => {
  const repo = setup()
  const quick = decideRun(repo.env, repo.clone)
  assert.equal(
    outputs(quick),
    "style=false\ndocs=true\nbuild=false\nfinal=false\n"
  )
  const config = { checks: { ...CONFIG.checks, final: { paths: ["*.txt"] } } }
  const { clone, env } = setup(config)
  const result = decideRun(env, clone)
  assert.equal(result.final, true)
  assert.match(result.why, /"final" is reserved/)
  assert.equal(
    outputs(result),
    "style=true\ndocs=true\nbuild=true\nfinal=true\n"
  )
})

test("fail open: a missing config runs every job", () => {
  const { clone, env } = setup(null)
  const result = decideRun(env, clone)
  assert.equal(result.plan.runAll, true)
  assert.deepEqual(result.plan.checks, [])
  assert.equal(result.final, true)
  assert.match(result.why, /\.skipwise\.json could not be read/)
})

test("fail open: a git error runs every check", () => {
  const { clone, env } = setup(CONFIG, "d".repeat(40))
  const result = decideRun(env, clone)
  assert.equal(result.plan.runAll, true)
  assert.match(result.plan.reason ?? "", /skipwise error/)
  assert.equal(result.final, true)
  assert.deepEqual(
    result.plan.checks.map((c) => c.run),
    [true, true, true]
  )
})

test("fail open: an unreadable event runs every check", () => {
  const { clone, env } = setup()
  const result = decideRun({ ...env, GITHUB_EVENT_PATH: "/nope" }, clone)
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
