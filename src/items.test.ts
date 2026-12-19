import assert from "node:assert/strict"
import { test } from "node:test"

import { decideRun, outputs, unreachable } from "./action.ts"
import { summary } from "./summary.ts"
import { parseConfig } from "./config.ts"
import { readRun } from "./github.ts"
import { allGroups, cappedText, changedItems, itemErrors } from "./items.ts"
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

test("changed: every stage plans only the changed items", () => {
  const changed = { ui: ["comp/b"] }
  const touched = [".skipwise.json", "comp/b/x.ts", "docs/a.md"]
  for (const input of [
    { stage: "final", changed },
    { stage: "quick", changedFiles: touched, changed },
    { stage: "nope", changed },
  ]) {
    assert.deepEqual(picked(input), [
      ["build", true],
      ["ui", true, ["comp/b"]],
      ["docs", true],
    ])
  }
  const result = plan({ stage: "final", changed })
  assert.deepEqual(result.checks[1]?.items?.[0], {
    name: "comp/a",
    run: false,
    reason: "no matching files changed",
  })
  assert.deepEqual(picked({ stage: "final", changed: { ui: [] } }), [
    ["build", true],
    ["ui", false, []],
    ["docs", true],
  ])
  assert.deepEqual(picked({ stage: "final", changed: { ui: "x" } })[1], [
    "ui",
    true,
    ["comp/a", "comp/b", "comp/c"],
  ])
})

test("changedItems: the items under a changed file; a shared path, all", () => {
  const config = parseConfig(CONFIG)
  assert.equal(config.ok, true)
  if (!config.ok) return
  const lists = new Map([["ui", ITEMS.ui]])
  const changed = (files: string[]) =>
    changedItems(config.checks, lists, files).get("ui")
  assert.deepEqual(changed(["comp/b/x.ts", "comp/c", ".skipwise.json"]), [
    "comp/b",
  ])
  assert.deepEqual(changed(["comp/a/deep/x.ts"]), ["comp/a"])
  assert.deepEqual(changed(["shared/x.ts"]), ITEMS.ui)
  assert.deepEqual(changed(["lib/x"]), [])
})

test("cap: never more than 256 groups, and the summary says so", () => {
  const config = parseConfig({ checks: { ui: { items: ["c/*"], perJob: 4 } } })
  assert.equal(config.ok, true)
  if (!config.ok) return
  const items = (n: number) => Array.from({ length: n }, (_, i) => `c/${i}`)
  const big = allGroups(new Map([["ui", items(1200)]]), config.checks)
  assert.equal(big.ui?.length, 240)
  assert.equal(big.ui?.[0]?.split(" ").length, 5)
  assert.deepEqual(cappedText(big, config.checks), [
    "ui: 1200 items run as 240 jobs of up to 5 (perJob 4 would be 300 jobs, over GitHub's 256).",
  ])
  const all = allGroups(new Map([["ui", items(6300)]]), config.checks)
  assert.equal(all.ui?.length, 252)
  assert.equal(all.ui?.join(" ").split(" ").length, 6300)
  const fits = allGroups(new Map([["ui", items(1024)]]), config.checks)
  assert.equal(fits.ui?.length, 256)
  assert.deepEqual(cappedText(fits, config.checks), [])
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

test("action: a push to the default branch or a final run with a rule file runs only the changed items", () => {
  const files = { "comp/b/x.ts": "1", ".github/workflows/ci.yml": "x" }
  const repo = shallowRepo("second", files)
  const config = { checks: { ui: { items: ["comp/*"] } } }
  writeFileSync(join(repo.clone, ".skipwise.json"), JSON.stringify(config))
  const lists = new Map([["ui", ["comp/a", "comp/b", "comp/c"]]])
  const eventPath = join(repo.clone, "..", "event.json")
  const events: [string, unknown][] = [
    [
      "push",
      {
        ref: "refs/heads/main",
        before: repo.first,
        after: repo.second,
        repository: { default_branch: "main" },
      },
    ],
    ["pull_request", { pull_request: { head: { sha: repo.second } } }],
  ]
  for (const [name, event] of events) {
    writeFileSync(eventPath, JSON.stringify(event))
    const env = {
      GITHUB_EVENT_NAME: name,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: repo.second,
    }
    const result = decideRun(readRun(env, repo.clone), undefined, lists)
    assert.equal(result.final, true)
    assert.equal(outputs(result).split("\n")[0], 'ui=["comp/b"]')
    assert.deepEqual(result.notes, [])
  }
})

test("10,000 items: the summary and the plan output stay small", () => {
  const names = Array.from(
    { length: 10_000 },
    (_, i) => `packages/content/item-${String(i).padStart(5, "0")}`
  )
  const config = parseConfig({ checks: { ui: { items: ["packages/*/*"] } } })
  for (const ran of [4, 1200]) {
    const changed = names.slice(0, ran)
    const result = {
      why: "quick run",
      final: false,
      plan: planWith(config, {
        stage: "quick",
        changedFiles: changed.map((n) => `${n}/index.ts`),
        hint: ["ui"],
        items: { ui: names },
        changed: { ui: changed },
      }),
    }
    const text = summary(result)
    assert.ok(Buffer.byteLength(text) < 1024 * 1024)
    const skipped = (10_000 - ran).toLocaleString("en-US")
    assert.ok(
      text.includes(
        `| ui: ${skipped} items | skip | no matching files changed |`
      )
    )
    assert.equal(text.includes("| … and 1,150 more |"), ran === 1200)
    const line = outputs(result)
      .split("\n")
      .find((l) => l.startsWith("plan="))
    assert.ok(Buffer.byteLength(line ?? "") < 512 * 1024)
    const check = JSON.parse(line?.slice("plan=".length) ?? "").checks[0]
    assert.deepEqual(
      [check.items.length, check.itemsTotal, check.itemsSkipped],
      [ran, 10_000, 10_000 - ran]
    )
  }
})
