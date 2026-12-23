import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { gate } from "./gate.ts"
import { readNeeds } from "./gate-needs.ts"
import { itemLine, itemStates, readItemLines } from "./item-results.ts"
import { runGroup, runItems } from "./item-step.ts"

const stamp = (line: string) => `2026-12-19T00:00:00.0Z ${line}`

test("each item runs on its own with ITEM set, past a failed one, and is logged at once", () => {
  const lines: string[] = []
  const failed = runItems(
    { PATH: process.env.PATH },
    ["comp/a", "comp/b", "comp/c"],
    'test "$ITEM" != comp/b',
    (l) => lines.push(l)
  )
  assert.deepEqual(failed, ["comp/b"])
  const logged = readItemLines(lines.map(stamp).join("\n"))
  assert.deepEqual(
    [...logged],
    [
      ["comp/a", true],
      ["comp/b", false],
      ["comp/c", true],
    ]
  )
  assert.equal(lines[0], "::group::comp/a")
})

test("a group runs once with ITEMS; the results file decides, the command's result fills in", () => {
  const run = (command: string) => {
    const lines: string[] = []
    const out = runGroup(
      { PATH: process.env.PATH },
      ["comp/a", "comp/b", "comp/c"],
      command,
      (l) => lines.push(l)
    )
    return { ...out, logged: [...readItemLines(lines.map(stamp).join("\n"))] }
  }
  const reported = run(
    'test "$ITEMS" = "comp/a comp/b comp/c" && echo "comp/b failed" > "$SKIPWISE_RESULTS" && exit 1'
  )
  assert.deepEqual(reported.failed, ["comp/a", "comp/b", "comp/c"])
  const partial = run(
    'printf "comp/a passed\\ncomp/x passed\\nbad line\\n" > "$SKIPWISE_RESULTS"; exit 1'
  )
  assert.deepEqual(partial.failed, ["comp/b", "comp/c"])
  assert.equal(partial.ok, false)
  const fine = run('echo "comp/c failed" > "$SKIPWISE_RESULTS"')
  assert.deepEqual([fine.failed, fine.ok], [["comp/c"], true])
  assert.deepEqual(fine.logged[0], ["comp/a", true])
})

test("item lines: the last one per item counts; other text is ignored", () => {
  const log = [
    stamp(itemLine("a", false)),
    stamp("Skipwise-Item: not json"),
    'Skipwise-Item: {"item":"b","passed":true}',
    stamp(itemLine("a", true)),
  ].join("\n")
  assert.deepEqual([...readItemLines(log)], [["a", true]])
})

test("verdicts: a fail in any job wins, a running job keeps missing items waiting", async () => {
  const logs: Record<string, string> = {
    "/actions/jobs/1/logs": stamp(itemLine("a", true)),
    "/actions/jobs/2/logs": [stamp(itemLine("b", false))].join("\n"),
  }
  const get = async (path: string) => new Response(logs[path] ?? "")
  const jobs = [
    { id: 1, name: "ui (a b)", status: "completed" },
    { id: 2, name: "ui (c b)", status: "completed" },
    { id: 3, name: "other (a)", status: "completed" },
  ]
  const states = async (j: Record<string, unknown>[], items: string[]) =>
    (await itemStates(get, j, new Map([["ui", items]]))).map((s) => [
      s.item,
      s.is,
    ])
  assert.deepEqual(await states(jobs, ["a", "b", "c"]), [
    ["a", "passed"],
    ["b", "failed"],
    ["c", "missing"],
  ])
  const going = [...jobs, { id: 4, name: "ui (d)", status: "in_progress" }]
  assert.deepEqual(await states(going, ["a", "d"]), [
    ["a", "passed"],
    ["d", "running"],
  ])
})

test("logs: a few downloads at a time, a failed one is asked again, one never given is unread", async () => {
  const jobs = Array.from({ length: 160 }, (_, i) => ({
    id: i,
    name: `ui (${i})`,
    status: "completed",
  }))
  const items = jobs.map((j) => String(j.id))
  let open = 0
  let most = 0
  const asked = new Map<string, number>()
  const get = async (path: string) => {
    const id = /jobs\/(\d+)\/logs/.exec(path)?.[1] ?? ""
    open += 1
    most = Math.max(most, open)
    await new Promise((resolve) => setImmediate(resolve))
    open -= 1
    const tries = (asked.get(id) ?? 0) + 1
    asked.set(id, tries)
    if (id === "159" || (Number(id) % 3 === 0 && tries < 3)) {
      throw new Error("502")
    }
    return new Response(stamp(itemLine(id, true)))
  }
  const states = await itemStates(get, jobs, new Map([["ui", items]]), 1)
  assert.ok(most <= 8, `${most} downloads at once`)
  assert.deepEqual(
    states.filter((s) => s.is !== "passed").map((s) => [s.item, s.is]),
    [["159", "unread"]]
  )
})

// A local GitHub API: this run's (10) and run 11's jobs, 100 a page, and
// every job's log.
async function fakeGitHub(
  own: unknown[],
  older: unknown[],
  logs: Record<string, string>
) {
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1)
    const jobs = (all: unknown[]) =>
      JSON.stringify({ jobs: all.slice((page - 1) * 100, page * 100) })
    const log = /\/actions\/jobs\/(\d+)\/logs/.exec(url)?.[1]
    if (log !== undefined) res.end(logs[log] ?? "")
    else if (url.includes("/runs/10/jobs")) res.end(jobs(own))
    else if (url.includes("/runs/11/jobs")) res.end(jobs(older))
    else res.end("")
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
  return { env, close: () => server.close() }
}

const planText = (items: { decision: string }[]) =>
  JSON.stringify({
    stage: "final",
    hint: [],
    checks: [
      {
        name: "ui",
        decision: items.some((i) => i.decision === "run") ? "run" : "skip",
        reason: "final",
        items,
      },
    ],
  })

const run = (name: string) => ({ name, decision: "run", reason: "final" })

async function verdict(
  items: { decision: string }[],
  uiResult: string,
  own: unknown[],
  older: unknown[],
  logs: Record<string, string>
) {
  const fake = await fakeGitHub(own, older, logs)
  const said: string[] = []
  try {
    const needs = readNeeds(
      JSON.stringify({
        plan: { result: "success", outputs: { plan: planText(items) } },
        ui: { result: uiResult, outputs: {} },
      })
    )
    const green = await gate(fake.env, needs, (t) => said.push(t), 1, 1)
    return { green, said }
  } finally {
    fake.close()
  }
}

const UI_JOBS = [
  { id: 1, name: "ui (a b)", status: "completed", conclusion: "failure" },
  { id: 2, name: "ui (c)", status: "completed", conclusion: "success" },
]

test("the gate names a failed item, and an item without a result when no job failed", async () => {
  const logs = {
    "1": stamp(itemLine("a", true)) + "\n" + stamp(itemLine("b", false)),
  }
  const items = [run("a"), run("b"), run("c")]
  const noResult = (said: string[]) =>
    said.some((s) => s.startsWith("ui: c was planned but has no result"))
  const failed = await verdict(items, "failure", UI_JOBS, [], logs)
  assert.equal(failed.green, false)
  assert.ok(failed.said.includes("ui: b failed."), failed.said.join("\n"))
  assert.equal(noResult(failed.said), false)
  const passed = await verdict(items, "success", UI_JOBS, [], {
    "1": stamp(itemLine("a", true)) + "\n" + stamp(itemLine("b", true)),
  })
  assert.equal(passed.green, false)
  assert.ok(noResult(passed.said), passed.said.join("\n"))
})

test("the gate is green when every item passed here or in the older run it waited for", async () => {
  const passed = (id: number, item: string) => ({
    [String(id)]: stamp(itemLine(item, true)),
  })
  const adopted = { ...run("b"), decision: "skip", adopt: 11 }
  const { green, said } = await verdict(
    [run("a"), adopted],
    "success",
    [{ id: 1, name: "ui (a)", status: "completed", conclusion: "success" }],
    [{ id: 5, name: "ui (b c)", status: "completed", conclusion: "failure" }],
    {
      ...passed(1, "a"),
      "5": stamp(itemLine("b", true)) + "\n" + stamp(itemLine("c", false)),
    }
  )
  assert.equal(green, true, said.join("\n"))
  assert.ok(said.includes("ui: b passed in run 11."))
})

test("an adopted item that failed in the older run turns the gate red, named", async () => {
  const adopted = { ...run("c"), decision: "skip", adopt: 11 }
  const { green, said } = await verdict(
    [adopted],
    "skipped",
    [],
    [{ id: 5, name: "ui (b c)", status: "completed", conclusion: "failure" }],
    { "5": stamp(itemLine("c", false)) }
  )
  assert.equal(green, false)
  assert.ok(said.some((s) => s.startsWith("ui: c failed in run 11")))
})

test("the gate reads items from jobs past the first page of 100", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: 1000 + i,
    name: `other ${i}`,
    status: "completed",
    conclusion: "success",
  }))
  const { green, said } = await verdict(
    [run("a"), run("b")],
    "success",
    [
      ...filler,
      { id: 1, name: "ui (a b)", status: "completed", conclusion: "success" },
    ],
    [],
    { "1": stamp(itemLine("a", true)) + "\n" + stamp(itemLine("b", true)) }
  )
  assert.equal(green, true, said.join("\n"))
  assert.equal(
    said.some((s) => s.includes("planned but has no result")),
    false
  )
})

test("the gate reads a job's log again when it is not there yet just after the job ends", async () => {
  let reads = 0
  const lines = stamp(itemLine("a", true)) + "\n" + stamp(itemLine("b", true))
  const { green, said } = await verdict(
    [run("a"), run("b")],
    "success",
    [{ id: 1, name: "ui (a b)", status: "completed", conclusion: "success" }],
    [],
    {
      get "1"() {
        reads += 1
        return reads === 1 ? "" : lines
      },
    }
  )
  assert.equal(green, true, said.join("\n"))
  assert.equal(reads, 2)
})

test("the gate reads an adopted item's log again when the older run's job just ended", async () => {
  let reads = 0
  const adopted = { ...run("b"), decision: "skip", adopt: 11 }
  const { green, said } = await verdict(
    [adopted],
    "skipped",
    [],
    [{ id: 5, name: "ui (b)", status: "completed", conclusion: "success" }],
    {
      get "5"() {
        reads += 1
        return reads === 1 ? "" : stamp(itemLine("b", true))
      },
    }
  )
  assert.equal(green, true, said.join("\n"))
  assert.equal(reads, 2)
})
