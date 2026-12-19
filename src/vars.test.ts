import assert from "node:assert/strict"
import { test } from "node:test"

import { parseConfig } from "./config.ts"
import { shallowRepo } from "./test-repo.ts"
import { baseVars, pickVars } from "./vars.ts"

const RUNNER = { name: "runner", default: "ubuntu-latest", allow: ["big"] }

test("a hint value is used only when the base config declares and allows it", () => {
  const words = ["runner=huge", "shards=4", "runner=big"]
  assert.deepEqual(pickVars([RUNNER], words, [RUNNER]), {
    values: [{ name: "runner", value: "big", from: "hint" }],
    ignored: [
      'runner=huge ("huge" is not allowed for runner)',
      'shards=4 ("shards" is not a var in .skipwise.json)',
    ],
  })
  // The base default counts as allowed; no words keep the default.
  const back = pickVars([RUNNER], ["runner=ubuntu-latest"], [RUNNER])
  assert.equal(back.values[0]?.from, "hint")
  assert.deepEqual(pickVars([RUNNER], [], undefined), {
    values: [{ name: "runner", value: "ubuntu-latest", from: "default" }],
    ignored: [],
  })
})

test("a pull request cannot widen its own allow list or add a var", () => {
  const wider = { ...RUNNER, allow: ["big", "gpu"] }
  const shards = { name: "shards", default: "1", allow: ["4"] }
  const picked = pickVars([wider, shards], ["runner=gpu", "shards=4"], [RUNNER])
  assert.deepEqual(
    picked.values.map((v) => v.value),
    ["ubuntu-latest", "1"]
  )
  assert.equal(picked.ignored.length, 2)
  const unread = pickVars([RUNNER], ["runner=big"], undefined)
  assert.equal(unread.values[0]?.value, "ubuntu-latest")
  assert.match(unread.ignored[0] ?? "", /could not be read/)
})

test("the base config is read at a commit or fetched from a branch", () => {
  const config = {
    checks: { docs: { always: true } },
    vars: { runner: { default: "ubuntu-latest", allow: ["big"] } },
  }
  const files = { ".skipwise.json": JSON.stringify(config) }
  const { clone, first, second } = shallowRepo("second", files)
  const range = {
    fetch: [second],
    depth: 1,
    base: first,
    head: second,
    hintCommit: second,
  }
  assert.deepEqual(baseVars(clone, { ...range, configFrom: second }), [RUNNER])
  assert.deepEqual(
    baseVars(clone, { ...range, configFrom: "refs/heads/main" }),
    [RUNNER]
  )
  assert.equal(
    baseVars(clone, { ...range, configFrom: "refs/heads/nope" }),
    undefined
  )
})

test("vars config: declared keys only, output-safe names and values", () => {
  const checks = { test: { always: true } }
  const parse = (vars: unknown) => parseConfig({ checks, vars })
  const ok = parse({
    runner: { default: "a", allow: ["b"] },
    os: { default: "x" },
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.deepEqual(ok.vars, [
      { name: "runner", default: "a", allow: ["b"] },
      { name: "os", default: "x", allow: [] },
    ])
  }
  const bad: [unknown, RegExp][] = [
    [[], /vars must be an object/],
    [{ test: { default: "a" } }, /not be "plan" or a check name/],
    [{ plan: { default: "a" } }, /not be "plan"/],
    [{ "a b": { default: "a" } }, /letters, digits/],
    [{ runner: "a" }, /is not an object/],
    [{ runner: { allow: ["a"] } }, /needs a default/],
    [{ runner: { default: "a b" } }, /needs a default/],
    [{ runner: { default: "a", allow: ["x=y"] } }, /allow must be a list/],
    [{ runner: { default: "a", values: [] } }, /unknown key "values"/],
  ]
  for (const [vars, reason] of bad) {
    const result = parse(vars)
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.reason, reason)
  }
})
