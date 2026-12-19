import assert from "node:assert/strict"
import { test } from "node:test"

import { decideRun, outputs, unreachable } from "./action.ts"
import { summary } from "./summary.ts"
import { parseConfig } from "./config.ts"
import { readRun } from "./github.ts"
import { itemErrors } from "./items.ts"
import { plan as planWith } from "./planner.ts"
import { shallowRepo } from "./test-repo.ts"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const CONFIG = {
  checks: {
    build: { paths: ["lib/**"] },
    ui: { items: ["comp/*/"], paths: ["shared/**"], needs: ["build"] },
    docs: { paths: ["docs/**"], needs: ["ui"] },
  },
}
const ITEMS = { ui: ["comp/a", "comp/b", "comp/c"] }

const plan = (input: Record<string, unknown>, config: unknown = CONFIG) =>
  planWith(parseConfig(config), { items: ITEMS, ...input })

// Per check, run or skip; for ui, the items that run.
function picked(input: Record<string, unknown>, config?: unknown) {
  const result = plan(input, config)
  return result.checks.map((c) =>
    c.items === undefined
      ? [c.name, c.run]
      : [c.name, c.run, c.items.filter((i) => i.run).map((i) => i.name)]
  )
}

test("config: items are folder patterns, perJob a whole number with items", () => {
  const check = (raw: unknown) => parseConfig({ checks: { ui: raw } })
  const ok = check({ items: ["comp/*/"], perJob: 4 })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.deepEqual(ok.checks[0], {
      name: "ui",
      paths: [],
      always: false,
      needs: [],
      items: ["comp/*"],
      perJob: 4,
    })
  }
  for (const bad of [
    { items: "comp/*" },
    { items: [""] },
    { items: ["comp/*"], perJob: 0 },
    { items: ["comp/*"], perJob: 1.5 },
    { paths: ["a"], perJob: 2 },
    { items: [] },
  ]) {
    assert.equal(check(bad).ok, false, JSON.stringify(bad))
  }
})

test("quick: only the item whose folder changed runs, with its needs", () => {
  assert.deepEqual(picked({ stage: "quick", changedFiles: ["comp/b/x.ts"] }), [
    ["build", true],
    ["ui", true, ["comp/b"]],
    ["docs", false],
  ])
  const result = plan({ stage: "quick", changedFiles: ["comp/b/x.ts"] })
  assert.equal(result.checks[0]?.reason, "needed by ui")
  assert.deepEqual(result.checks[1]?.items?.[0], {
    name: "comp/a",
    run: false,
    reason: "no matching files changed",
  })
})

test("quick: a shared path runs every item; nothing matching skips the check", () => {
  assert.deepEqual(
    picked({ stage: "quick", changedFiles: ["shared/x.ts"] })[1],
    ["ui", true, ["comp/a", "comp/b", "comp/c"]]
  )
  const none = plan({ stage: "quick", changedFiles: ["README.md"] })
  assert.deepEqual(
    [none.checks[1]?.run, none.checks[1]?.reason],
    [false, "no matching files changed"]
  )
})

test("the hint narrows by check name; a check that needs an item check runs every item", () => {
  const files = ["comp/a/x.ts", "docs/a.md"]
  assert.deepEqual(
    picked({ stage: "quick", changedFiles: files, hint: ["docs"] }),
    [
      ["build", true],
      ["ui", true, ["comp/a", "comp/b", "comp/c"]],
      ["docs", true],
    ]
  )
  assert.deepEqual(
    picked({ stage: "quick", changedFiles: files, hint: ["build"] })[1],
    ["ui", false, []]
  )
})

test("final runs every item; a rule file runs every item", () => {
  assert.deepEqual(picked({ stage: "final" })[1], [
    "ui",
    true,
    ["comp/a", "comp/b", "comp/c"],
  ])
  const rule = plan({ stage: "quick", changedFiles: [".skipwise.json"] })
  assert.equal(rule.runAll, true)
  assert.equal(rule.checks[1]?.items?.length, 3)
})

test("reusePassed: an item that passed earlier is skipped until its files or a shared path change", () => {
  const config = {
    reusePassed: true,
    checks: { ui: CONFIG.checks.ui, build: CONFIG.checks.build },
  }
  const passed = {
    "ui comp/a": { commit: "a".repeat(40), files: ["comp/b/x.ts"] },
    "ui comp/c": { commit: "a".repeat(40), files: ["comp/b/x.ts"], run: 11 },
  }
  const result = plan({ stage: "final", changedFiles: [], passed }, config)
  const ui = result.checks[0]
  assert.deepEqual(
    ui?.items?.map((i) => [i.name, i.run, i.adopt]),
    [
      ["comp/a", false, undefined],
      ["comp/b", true, undefined],
      ["comp/c", false, 11],
    ]
  )
  assert.match(ui?.items?.[0]?.reason ?? "", /^passed on aaaaaaa/)
  const shared = {
    "ui comp/a": { commit: "a".repeat(40), files: ["shared/x.ts"] },
  }
  const again = plan(
    { stage: "final", changedFiles: [], passed: shared },
    config
  )
  assert.equal(again.checks[0]?.items?.[0]?.run, true)
})

test("an item check with no items skips with a reason, and the plan job fails", () => {
  const result = planWith(parseConfig(CONFIG), {
    stage: "final",
    items: { ui: [] },
  })
  assert.deepEqual(
    [result.checks[1]?.run, result.checks[1]?.reason],
    [false, "no folder matches its items"]
  )
  assert.deepEqual(
    itemErrors(
      new Map([
        ["ui", []],
        ["web", ["apps/my app"]],
      ])
    ),
    [
      'Check "ui" has no items: no folder matches its items patterns.',
      'Check "web" has item "apps/my app", whose name has a space or comma; rename the folder.',
    ]
  )
})

test("action: lists items from git, outputs the groups to run and the items in the plan", () => {
  const files = {
    "comp/a/x.ts": "1",
    "comp/b/x.ts": "1",
    "comp/c/deep/x.ts": "1",
    "comp/README.md": "1",
  }
  const repo = shallowRepo("second\n\nSkipwise-Run: ui", files)
  const config = { checks: { ui: { items: ["comp/*"], perJob: 2 } } }
  writeFileSync(join(repo.clone, ".skipwise.json"), JSON.stringify(config))
  const eventPath = join(repo.clone, "..", "event.json")
  writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { head: { sha: repo.second } } })
  )
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: repo.second,
  }
  const run = readRun(env, repo.clone)
  const result = decideRun(run)
  const lines = outputs(result).split("\n")
  assert.equal(lines[0], `ui=${JSON.stringify(["comp/a comp/b", "comp/c"])}`)
  const out = JSON.parse(lines[1]?.slice("plan=".length) ?? "")
  assert.deepEqual(
    out.checks[0].items.map((i: { name: string }) => i.name),
    ["comp/a", "comp/b", "comp/c"]
  )
  assert.match(
    summary(result),
    /\| ui: comp\/b \| run \| comp\/b\/x\.ts changed \|/
  )
  assert.deepEqual(unreachable(run, result).errors, [])
})

test("fail open: an item check whose items were not given runs", () => {
  const result = planWith(parseConfig(CONFIG), { stage: "final" })
  assert.deepEqual(
    [result.checks[1]?.run, result.checks[1]?.reason],
    [true, "its items were not given"]
  )
})
