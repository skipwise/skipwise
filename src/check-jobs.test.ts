import assert from "node:assert/strict"
import { test } from "node:test"

import { apiJobs, checkJob } from "./check-jobs.ts"
import { jobsByOutput } from "./job-graph.ts"

const job = (name: string, conclusion: string, start: number, end: number) => ({
  name,
  conclusion,
  created_at: `2026-12-15T10:00:0${start}Z`,
  started_at: `2026-12-15T10:00:0${start}Z`,
  completed_at: `2026-12-15T10:00:0${end}Z`,
})

const JOBS = apiJobs({
  jobs: [
    job("types", "success", 0, 2),
    job("style", "failure", 1, 9),
    job("page-check (a, b)", "success", 0, 4),
    job("page-check (c)", "failure", 2, 5),
  ],
})

const WORKFLOW = `jobs:
  types:
    if: needs.plan.outputs.types != 'false'
  style:
    if: \${{ !cancelled() && (needs.plan.outputs.format != 'false' || needs.plan.outputs.tests != 'false') }}
    steps:
      - if: needs.plan.outputs.format != 'false'
        run: npm run format
  e2e:
    if: needs.plan.outputs.tests != 'false'
  deploy:
    if: needs.build.outputs.types == 'ready'
  gate:
    if: always()
`

test("a job's if names the plan outputs that start it; other jobs' outputs do not count", () => {
  assert.deepEqual(
    [...jobsByOutput(WORKFLOW, "plan")],
    [
      ["types", ["types"]],
      ["format", ["style"]],
      ["tests", ["style", "e2e"]],
    ]
  )
})

test("own job, matrix jobs merged, shared job, or none", () => {
  const byOutput = jobsByOutput(WORKFLOW, "plan")
  assert.deepEqual(checkJob("types", true, JOBS, byOutput), {
    conclusion: "success",
    createdAt: "2026-12-15T10:00:00Z",
    startedAt: "2026-12-15T10:00:00Z",
    completedAt: "2026-12-15T10:00:02Z",
  })
  assert.deepEqual(checkJob("page-check", true, JOBS, byOutput), {
    conclusion: "failure",
    createdAt: "2026-12-15T10:00:00Z",
    startedAt: "2026-12-15T10:00:00Z",
    completedAt: "2026-12-15T10:00:05Z",
    count: 2,
    runnerMs: 7000,
  })
  assert.deepEqual(checkJob("format", true, JOBS, byOutput), {
    conclusion: "failure",
    createdAt: "2026-12-15T10:00:01Z",
    startedAt: "2026-12-15T10:00:01Z",
    completedAt: "2026-12-15T10:00:09Z",
    in: "style",
  })
  // Skipped: only the job it would run in.
  assert.deepEqual(checkJob("format", false, JOBS, byOutput), {
    conclusion: null,
    createdAt: null,
    startedAt: null,
    completedAt: null,
    in: "style",
  })
  // Two jobs read tests: which one ran it can't be told.
  assert.equal(checkJob("tests", true, JOBS, byOutput), undefined)
  assert.equal(checkJob("format", true, JOBS, undefined), undefined)
  assert.equal(checkJob("e2e", true, JOBS, byOutput), undefined)
})
