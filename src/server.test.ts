import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"

import { handle } from "./server.ts"

test("GET /health answers ok, anything else 404", async () => {
  const server = createServer(handle).listen(0)
  const { port } = server.address() as AddressInfo
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true })
    const other = await fetch(`http://127.0.0.1:${port}/nope`)
    assert.equal(other.status, 404)
  } finally {
    server.close()
  }
})

test("POST /plan answers a plan, and runs everything on a bad body", async () => {
  const server = createServer(handle).listen(0)
  const { port } = server.address() as AddressInfo
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${port}/plan`, { method: "POST", body })
  try {
    const ok = await post(
      JSON.stringify({
        config: { checks: { docs: { paths: ["docs/**"] } } },
        changedFiles: ["src/a.ts"],
        stage: "quick",
      })
    )
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), {
      runAll: false,
      checks: [
        { name: "docs", run: false, reason: "no matching files changed" },
      ],
    })
    const bad = await post("{not json")
    assert.equal(bad.status, 200)
    assert.deepEqual(await bad.json(), {
      runAll: true,
      reason: "request body is not valid JSON",
      checks: [],
    })
  } finally {
    server.close()
  }
})
