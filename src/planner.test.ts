import assert from "node:assert/strict"
import { test } from "node:test"

import { parseConfig } from "./config.ts"
import { type Plan, plan as planWith } from "./planner.ts"

// The action parses .skipwise.json once; these tests hand it in raw.
const plan = (input: Record<string, unknown>) =>
  planWith(parseConfig(input.config), input)

const CONFIG = {
  checks: {
    style: { paths: ["src/**/*.ts", "*.md"] },
    types: { paths: ["src/**/*.ts"] },
    docs: { paths: ["docs/**"] },
    security: { always: true },
  },
}

function quick(changedFiles: unknown, hint?: unknown) {
  return { config: CONFIG, changedFiles, hint, stage: "quick" }
}

function runs(result: Plan): string[] {
  return result.checks.filter((c) => c.run).map((c) => c.name)
}

function assertAllRun(result: Plan, reason: RegExp): void {
  assert.equal(result.runAll, true)
  assert.match(result.reason ?? "", reason)
  assert.deepEqual(runs(result), ["style", "types", "docs", "security"])
  for (const c of result.checks) assert.match(c.reason, reason)
}

test("typo in one file runs only that file's checks", () => {
  const result = plan(quick(["docs/intro.md"]))
  assert.equal(result.runAll, false)
  assert.deepEqual(runs(result), ["docs", "security"])
  assert.deepEqual(result.checks[2], {
    name: "docs",
    run: true,
    reason: "docs/intro.md changed",
  })
})

test("every skip carries a written reason", () => {
  const result = plan(quick(["README.md"], ["style"]))
  const skips = result.checks.filter((c) => !c.run)
  assert.deepEqual(
    skips.map((c) => [c.name, c.reason]),
    [
      ["types", "no matching files changed"],
      ["docs", "no matching files changed"],
    ]
  )
  for (const c of result.checks) assert.ok(c.reason.length > 0)
})

test("fail open: bad or missing config runs everything", () => {
  for (const config of [undefined, null, "x", {}, { checks: {} }]) {
    const result = plan({ config, changedFiles: ["a.ts"], stage: "quick" })
    assert.equal(result.runAll, true)
    assert.match(result.reason ?? "", /no checks/)
  }
  const typo = {
    checks: { style: { path: ["*.ts"] }, types: { paths: ["*.ts"] } },
  }
  const result = plan({ config: typo, changedFiles: ["a.ts"], stage: "quick" })
  assert.equal(result.runAll, true)
  assert.match(result.reason ?? "", /unknown key "path"/)
  assert.deepEqual(runs(result), ["style", "types"])
})

test("fail open: check with neither paths nor always runs everything", () => {
  const config = { checks: { style: {}, types: { paths: ["*.ts"] } } }
  const result = plan({ config, changedFiles: ["a.ts"], stage: "quick" })
  assert.equal(result.runAll, true)
  assert.match(result.reason ?? "", /needs paths, items or always/)
})

test("unknown hint names are ignored and listed; known ones still narrow", () => {
  const result = plan(quick(["src/a.ts"], ["stlye", "types"]))
  assert.equal(result.runAll, false)
  assert.deepEqual(result.ignored, ["stlye"])
  assert.deepEqual(runs(result), ["types", "security"])
  const none = plan(quick(["src/a.ts"], ["stlye"]))
  assert.deepEqual(none.ignored, ["stlye"])
  assert.deepEqual(runs(none), ["style", "types", "security"])
  assert.equal(plan(quick(["src/a.ts"], ["types"])).ignored, undefined)
})

test("fail open: bad inputs run everything", () => {
  assertAllRun(plan(quick([])), /changed files missing/)
  assertAllRun(plan(quick("src/a.ts")), /changed files missing/)
  assertAllRun(plan(quick(["src/a.ts"], "style")), /hint is not a list/)
  assertAllRun(
    plan({ config: CONFIG, changedFiles: ["a"], stage: "fast" }),
    /unknown stage "fast"/
  )
})

test("fail open: an error while planning runs everything", () => {
  const config = { checks: { style: { paths: ["src/**"] } } }
  const files = ["src/a.ts"]
  Object.defineProperty(files, "map", {
    value: () => {
      throw new Error("boom")
    },
  })
  const result = plan({ config, changedFiles: files, stage: "quick" })
  assert.equal(result.runAll, true)
  assert.match(result.reason ?? "", /planner error: Error: boom/)
})

test("final stage runs everything, hint or not", () => {
  for (const hint of [undefined, ["style"]]) {
    const input = { ...quick(["docs/a.md"], hint), stage: "final" }
    assertAllRun(plan(input), /final stage runs every check/)
  }
})

function final(changedFiles: unknown, skipOnFinal: unknown, hint?: unknown) {
  const config = { ...CONFIG, skipOnFinal }
  return { ...quick(changedFiles, hint), config, stage: "final" }
}

test("skipOnFinal: the final stage skips by paths, never by hint", () => {
  for (const hint of [undefined, ["style"]]) {
    const result = plan(final(["docs/a.md"], true, hint))
    assert.equal(result.runAll, false)
    assert.deepEqual(runs(result), ["docs", "security"])
    assert.equal(result.checks[0]?.reason, "no matching files changed")
  }
})

test("skipOnFinal: off, no files, rule files or bad files run everything", () => {
  const cases: [unknown, unknown, RegExp][] = [
    [["docs/a.md"], false, /final stage runs every check/],
    [["docs/a.md"], undefined, /final stage runs every check/],
    [undefined, true, /final stage runs every check/],
    [[], true, /changed files missing/],
    [["docs/a.md", ".skipwise.json"], true, /CI or Skipwise/],
    [["docs/a.md", ".github/workflows/ci.yml"], true, /CI or Skipwise/],
    [["docs/a.md"], "yes", /skipOnFinal must be true or false/],
  ]
  for (const [files, skipOnFinal, reason] of cases) {
    assertAllRun(plan(final(files, skipOnFinal)), reason)
  }
})

test("changes to CI files or the Skipwise config run everything", () => {
  for (const file of [
    ".github/workflows/ci.yml",
    ".github/actions/setup/action.yml",
    ".skipwise.json",
    "./.skipwise.json",
  ]) {
    assertAllRun(plan(quick(["docs/a.md", file], ["docs"])), /CI or Skipwise/)
  }
})

test("only the workflow running Skipwise, the ones it calls and ruleFiles are rule files", () => {
  const workflowFiles = [
    ".github/workflows/ci.yml",
    "./.github/workflows/b.yml",
  ]
  const input = {
    ...quick(["docs/a.md", ".github/workflows/batch.yml"]),
    workflowFiles,
  }
  assert.deepEqual(runs(plan(input)), ["docs", "security"])
  for (const file of [".github/workflows/ci.yml", ".github/workflows/b.yml"]) {
    const changed = { ...input, changedFiles: ["docs/a.md", file] }
    assertAllRun(plan(changed), /CI or Skipwise/)
  }
  const ruleFiles = [".github/workflows/batch*.yml", "./scripts/ci/**"]
  for (const file of [".github/workflows/batch.yml", "scripts/ci/run.sh"]) {
    const changed = {
      ...input,
      config: { ...CONFIG, ruleFiles },
      changedFiles: ["docs/a.md", file],
    }
    assertAllRun(plan(changed), /CI or Skipwise/)
  }
})

test("fail open: unknown workflow files make every workflow a rule file", () => {
  for (const workflowFiles of [undefined, [], "ci.yml", [1]]) {
    const input = {
      ...quick(["docs/a.md", ".github/workflows/batch.yml"]),
      workflowFiles,
    }
    assertAllRun(plan(input), /CI or Skipwise/)
  }
  for (const ruleFiles of ["x/**", [""], [1]]) {
    assertAllRun(
      plan({ ...quick(["docs/a.md"]), config: { ...CONFIG, ruleFiles } }),
      /ruleFiles must be a list of file patterns/
    )
  }
})

test("hint narrows quick runs among checks whose files changed", () => {
  const result = plan(quick(["src/a.ts"], ["types"]))
  assert.deepEqual(runs(result), ["types", "security"])
  assert.equal(result.checks[0]?.reason, "not in the agent hint")
})

test("hint never adds a check whose files did not change", () => {
  const result = plan(quick(["src/a.ts"], ["docs"]))
  assert.deepEqual(runs(result), ["security"])
  assert.equal(result.checks[2]?.reason, "no matching files changed")
})

test("hint never turns off an always check", () => {
  const result = plan(quick(["src/a.ts"], ["style"]))
  assert.deepEqual(runs(result), ["style", "security"])
  assert.equal(result.checks[3]?.reason, "marked always")
})

test("empty hint means no hint", () => {
  assert.deepEqual(runs(plan(quick(["src/a.ts"], []))), [
    "style",
    "types",
    "security",
  ])
})

test("dotfiles and dot folders match patterns like any other file", () => {
  assert.deepEqual(runs(plan(quick(["src/.generated/a.ts"]))), [
    "style",
    "types",
    "security",
  ])
  assert.deepEqual(runs(plan(quick([".notes.md"]))), ["style", "security"])
  assert.deepEqual(runs(plan(quick(["docs/.hidden"]))), ["docs", "security"])
})

test("a backslash is part of a file name, not a folder separator", () => {
  assert.deepEqual(runs(plan(quick(["docs\\a.md"]))), ["style", "security"])
})

const NEEDS = {
  checks: {
    build: { paths: ["build/**"] },
    test: { paths: ["test/**"], needs: ["build"] },
    e2e: { paths: ["e2e/**"], needs: ["test"] },
    docs: { paths: ["docs/**"] },
  },
}

test("a running check runs what it needs, all the way down", () => {
  const input = { config: NEEDS, changedFiles: ["e2e/a.ts"], stage: "quick" }
  const result = plan(input)
  assert.deepEqual(runs(result), ["build", "test", "e2e"])
  assert.equal(result.checks[0]?.reason, "needed by test")
  assert.equal(result.checks[1]?.reason, "needed by e2e")
})

test("needs pulls in a check the hint left out", () => {
  const input = {
    config: NEEDS,
    changedFiles: ["build/a.ts", "test/a.ts"],
    hint: ["test"],
    stage: "quick",
  }
  assert.deepEqual(runs(plan(input)), ["build", "test"])
})

test("needs adds nothing when the check itself skips", () => {
  const input = { config: NEEDS, changedFiles: ["docs/a.md"], stage: "quick" }
  assert.deepEqual(runs(plan(input)), ["docs"])
})

test("needs loops do not hang", () => {
  const config = {
    checks: {
      a: { paths: ["a/**"], needs: ["b"] },
      b: { paths: ["b/**"], needs: ["a"] },
    },
  }
  const result = plan({ config, changedFiles: ["a/x"], stage: "quick" })
  assert.deepEqual(runs(result), ["a", "b"])
})

test("fail open: bad needs runs everything", () => {
  for (const [needs, reason] of [
    [["biuld"], /needs unknown check "biuld"/],
    ["build", /needs must be a list/],
  ] as const) {
    const config = {
      checks: { build: { paths: ["*"] }, test: { paths: ["*"], needs } },
    }
    const result = plan({ config, changedFiles: ["a"], stage: "quick" })
    assert.equal(result.runAll, true)
    assert.match(result.reason ?? "", reason)
  }
})

const REUSE = { ...NEEDS, reusePassed: true }
const SHA = "abc1234def567890abc1234def567890abc12345"

function reuseFinal(passed: unknown, changedFiles: unknown = ["test/a.ts"]) {
  return { config: REUSE, changedFiles, passed, stage: "final" }
}

test("reusePassed: a pass with no matching changes since is skipped", () => {
  const passed = {
    build: { commit: SHA, files: ["test/a.ts"] },
    test: { commit: SHA, files: ["test/a.ts"] },
    e2e: { commit: SHA, files: ["test/a.ts"] },
    docs: { commit: SHA, files: ["test/a.ts"] },
  }
  const result = plan(reuseFinal(passed))
  assert.equal(result.runAll, false)
  // test changed, so it reruns, and so does build, which it needs.
  assert.deepEqual(runs(result), ["build", "test"])
  assert.equal(result.checks[0]?.reason, "needed by test")
  assert.deepEqual(result.checks[2], {
    name: "e2e",
    run: false,
    reason: "passed on abc1234, no matching files changed since",
  })
})

test("reusePassed: works on quick runs, after the hint", () => {
  const passed = { test: { commit: SHA, files: ["docs/a.md"] } }
  const input = {
    config: REUSE,
    changedFiles: ["test/a.ts", "docs/a.md"],
    hint: ["test", "docs"],
    passed,
    stage: "quick",
  }
  assert.deepEqual(runs(plan(input)), ["docs"])
})

test("reusePassed: off, rule files, always checks or bad input reuse nothing", () => {
  const pass = { commit: SHA, files: ["docs/a.md"] }
  const all = ["build", "test", "e2e", "docs"]
  const cases: [unknown, unknown, unknown][] = [
    [NEEDS, { test: pass }, ["test/a.ts"]],
    [{ ...NEEDS, reusePassed: false }, { test: pass }, ["test/a.ts"]],
    [REUSE, { test: { ...pass, files: [".skipwise.json"] } }, ["test/a.ts"]],
    [REUSE, { test: pass }, ["test/a.ts", ".github/workflows/ci.yml"]],
    [REUSE, { test: pass }, undefined],
    [REUSE, { test: { commit: SHA } }, ["test/a.ts"]],
    [REUSE, [pass], ["test/a.ts"]],
  ]
  for (const [config, passed, changedFiles] of cases) {
    const result = plan({ config, changedFiles, passed, stage: "final" })
    assert.deepEqual(runs(result), all)
    assert.equal(result.runAll, true)
  }
  const always = {
    reusePassed: true,
    checks: { audit: { always: true, paths: ["x/**"] } },
  }
  const input = { config: always, passed: { audit: pass }, stage: "final" }
  assert.deepEqual(runs(plan({ ...input, changedFiles: ["test/a.ts"] })), [
    "audit",
  ])
  assertAllRun(
    plan({ ...quick(["docs/a.md"]), config: { ...CONFIG, reusePassed: 1 } }),
    /reusePassed must be true or false/
  )
})

test("stopOnFinal: a bad value makes the config invalid", () => {
  assertAllRun(
    plan({
      ...quick(["docs/a.md"]),
      config: { ...CONFIG, stopOnFinal: "yes" },
    }),
    /stopOnFinal must be true or false/
  )
})
