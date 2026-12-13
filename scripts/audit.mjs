// npm audit that fails on high/critical advisories, minus ALLOWED.
// Extra args pass through to npm audit (e.g. --package-lock-only);
// --critical fails on critical advisories only.
import { spawnSync } from "node:child_process"

export const ALLOWED = {}

export function blocking(report, severities = ["high", "critical"]) {
  const found = new Set()
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vuln.via) {
      if (typeof via !== "object") continue
      if (!severities.includes(via.severity)) continue
      const id = via.url.split("/").pop()
      if (!(id in ALLOWED)) found.add(`${via.severity} ${via.name} ${via.url}`)
    }
  }
  return [...found]
}

if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2)
  const severities = args.includes("--critical")
    ? ["critical"]
    : ["high", "critical"]
  const npmArgs = args.filter((arg) => arg !== "--critical")
  const npm = spawnSync("npm", ["audit", "--json", ...npmArgs], {
    encoding: "utf8",
  })
  const report = JSON.parse(npm.stdout)
  if (report.error) {
    console.error(report.error.summary ?? report.error)
    process.exit(1)
  }
  const bad = blocking(report, severities)
  const level = severities.join("/")
  for (const line of bad) console.error(line)
  console.log(
    bad.length
      ? `${bad.length} ${level} advisories`
      : `no ${level} advisories (allowed: ${Object.keys(ALLOWED).join(", ")})`
  )
  process.exit(bad.length ? 1 : 0)
}
