import assert from "node:assert/strict"
import { test } from "node:test"

import { apiJobs, baseName, checkJob } from "./check-jobs.ts"

const at = (s: number) => `2026-12-15T10:00:0${s}Z`

const step = (
  name: string,
  conclusion: string,
  start: number,
  end: number
) => ({
  name,
  conclusion,
  started_at: at(start),
  completed_at: at(end),
})

const job = (
  name: string,
  conclusion: string,
  start: number,
  end: number,
  steps: unknown[] = []
) => ({
  name,
  conclusion,
  created_at: at(start),
  started_at: at(start),
  completed_at: at(end),
  steps,
})

const JOBS = apiJobs({
  jobs: [
    job("types", "success", 0, 2),
    job("style", "failure", 1, 9, [
      step("Set up job", "success", 1, 1),
      step("format", "success", 2, 4),
      step("tests", "failure", 4, 8),
      step("languages", "skipped", 8, 8),
    ]),
    job("page-check (a, b)", "success", 0, 4),
    job("page-check (c)", "failure", 2, 5),
    job("e2e (1)", "success", 0, 6, [step("smoke", "success", 1, 3)]),
    job("e2e (2)", "success", 0, 6, [step("smoke", "success", 2, 5)]),
    job("deploy", "success", 0, 6, [step("tests", "success", 1, 2)]),
  ],
})

test("own job, matrix jobs merged, or none", () => {
  assert.deepEqual(checkJob("types", JOBS), {
    conclusion: "success",
    createdAt: at(0),
    startedAt: at(0),
    completedAt: at(2),
  })
  assert.deepEqual(checkJob("page-check", JOBS), {
    conclusion: "failure",
    createdAt: at(0),
    startedAt: at(0),
    completedAt: at(5),
    count: 2,
    runnerMs: 7000,
  })
  assert.equal(checkJob("docs", JOBS), undefined)
  // A check whose own name ends in parentheses still finds its job.
  assert.equal(checkJob("page-check (c)", JOBS)?.conclusion, "failure")
})

test("a check run as a step reports the step, in its job", () => {
  assert.deepEqual(checkJob("format", JOBS), {
    conclusion: "success",
    createdAt: at(2),
    startedAt: at(2),
    completedAt: at(4),
    in: "style",
  })
  assert.deepEqual(checkJob("languages", JOBS)?.conclusion, "skipped")
  // Each leg of a matrix runs the step: merged, in the matrix job's name.
  assert.deepEqual(checkJob("smoke", JOBS), {
    conclusion: "success",
    createdAt: at(1),
    startedAt: at(1),
    completedAt: at(5),
    count: 2,
    runnerMs: 5000,
    in: "e2e",
  })
  // Steps named tests in two jobs: which one is the check can't be told.
  assert.equal(checkJob("tests", JOBS), undefined)
})

test("a matrix job's name, whole or cut short by GitHub", () => {
  assert.equal(baseName("test (24)"), "test")
  assert.equal(
    baseName("idle-cpu (components/a components/b compo..."),
    "idle-cpu"
  )
  assert.equal(baseName("lint"), "lint")
  assert.equal(baseName("build (x) extra"), "build (x) extra")
})
