import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { text } from "node:stream/consumers"

import { type Plan, plan, runAll } from "./planner.ts"

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

async function planRequest(req: IncomingMessage): Promise<Plan> {
  let body: unknown
  try {
    body = JSON.parse(await text(req))
  } catch {
    return runAll([], "request body is not valid JSON")
  }
  return plan(body)
}

export function handle(req: IncomingMessage, res: ServerResponse): void {
  if (req.method === "GET" && req.url === "/health") {
    send(res, 200, { ok: true })
    return
  }
  if (req.method === "POST" && req.url === "/plan") {
    planRequest(req).then(
      (result) => send(res, 200, result),
      (error: unknown) =>
        send(res, 200, {
          runAll: true,
          reason: `planner error: ${String(error)}`,
          checks: [],
        })
    )
    return
  }
  send(res, 404, { error: "not found" })
}

if (process.argv[1] === import.meta.filename) {
  const port = Number(process.env.PORT ?? 3300)
  createServer(handle).listen(port, () => {
    console.log(`skipwise planner on :${port}`)
  })
}
