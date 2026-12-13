import assert from "node:assert/strict"
import { test } from "node:test"

import { newVersions, securityFixes, tooNew } from "./release-age.mjs"

const npm = (name: string, version: string) =>
  `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`
const entry = (name: string, version: string) => ({
  version,
  resolved: npm(name, version),
})

const mainLock = {
  packages: {
    "": { name: "app", version: "0.1.0" },
    "node_modules/next": entry("next", "16.1.0"),
    "node_modules/react": entry("react", "19.3.0"),
    "node_modules/next/node_modules/semver": entry("semver", "7.7.1"),
  },
}

test("only versions the branch adds are new, transitive ones too", () => {
  const lock = {
    packages: {
      ...mainLock.packages,
      "node_modules/next": entry("next", "16.1.1"),
      "node_modules/next/node_modules/semver": entry("semver", "7.7.2"),
      "node_modules/@types/node": entry("@types/node", "24.1.0"),
    },
  }
  assert.deepEqual(newVersions(lock, mainLock), [
    "next@16.1.1",
    "semver@7.7.2",
    "@types/node@24.1.0",
  ])
})

test("a lockfile new on the branch is all new; links, git and file are skipped", () => {
  const lock = {
    packages: {
      ...mainLock.packages,
      "node_modules/kit": { resolved: "../kit", link: true },
      "node_modules/fork": {
        version: "1.0.0",
        resolved: "git+ssh://git@github.com/a/fork.git#abc",
      },
      "node_modules/local": { version: "1.0.0", resolved: "file:../local" },
    },
  }
  assert.deepEqual(newVersions(lock, null), [
    "next@16.1.0",
    "react@19.3.0",
    "semver@7.7.1",
  ])
})

test("a new version must be 7+ days old; only new ones are looked up", () => {
  const now = Date.parse("2026-11-20T00:00:00Z")
  const published: Record<string, string> = {
    "next@16.1.1": "2026-11-17T00:00:00Z",
    "@types/node@24.1.0": "2026-10-01T00:00:00Z",
  }
  const looked: string[] = []
  const publishedAt = (name: string, version: string) => {
    looked.push(`${name}@${version}`)
    return Date.parse(published[`${name}@${version}`] ?? "")
  }
  const added = { "package-lock.json": ["next@16.1.1", "@types/node@24.1.0"] }
  assert.deepEqual(tooNew(added, publishedAt, now), [
    "package-lock.json: next 16.1.1 is 3.0 days old, needs 7+",
  ])
  assert.deepEqual(looked, ["next@16.1.1", "@types/node@24.1.0"])
  assert.deepEqual(tooNew({}, publishedAt, now), [])
})

test("a young version passes only when it fixes a high or critical advisory", async () => {
  const advisories: Record<string, { url: string; severity: string }[]> = {
    "cross-spawn@7.0.6": [{ url: "GHSA-crit", severity: "critical" }],
    "semver@7.7.1": [{ url: "GHSA-low", severity: "low" }],
    "next@16.1.0": [{ url: "GHSA-high", severity: "high" }],
    "next@16.1.1": [{ url: "GHSA-high", severity: "high" }],
  }
  const advisoriesFor = async (name: string, versions: string[]) =>
    versions.flatMap((v) => advisories[`${name}@${v}`] ?? [])
  const fixes = await securityFixes(
    ["cross-spawn@7.1.2", "semver@7.7.2", "next@16.1.1", "knip@6.48.0"],
    ["cross-spawn@7.0.6", "semver@7.7.1", "next@16.1.0"],
    advisoriesFor
  )
  assert.deepEqual([...fixes], [["cross-spawn@7.1.2", "GHSA-crit"]])
})

test("a young version is only a fix for main's copies on its own major version", async () => {
  const advisories: Record<string, { url: string; severity: string }[]> = {
    "ws@7.5.9": [{ url: "GHSA-ws7", severity: "high" }],
    "esbuild@0.24.0": [{ url: "GHSA-esb", severity: "high" }],
  }
  const advisoriesFor = async (name: string, versions: string[]) =>
    versions.flatMap((v) => advisories[`${name}@${v}`] ?? [])
  const fixes = await securityFixes(
    ["ws@8.19.0", "esbuild@0.25.1", "esbuild@0.24.1"],
    ["ws@7.5.9", "ws@8.18.0", "esbuild@0.24.0"],
    advisoriesFor
  )
  assert.deepEqual([...fixes], [["esbuild@0.24.1", "GHSA-esb"]])
})
