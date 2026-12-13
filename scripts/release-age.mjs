// Every package version a branch adds to any package-lock.json in the repo,
// transitive ones too, must have been public on npm for 7+ days. Runs in CI
// before any install, so it uses only Node built-ins and reads publish times
// straight from the registry.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "..")
const REGISTRY = "https://registry.npmjs.org/"
const DAY = 24 * 60 * 60 * 1000
const MIN_AGE_DAYS = 7

// name@version of every registry package in a lockfile; links, git and file
// entries have no registry publish time.
function registryVersions(lock) {
  const found = new Set()
  for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
    if (!key || entry.link || !entry.resolved?.startsWith(REGISTRY)) continue
    const name = entry.name ?? key.slice(key.lastIndexOf("node_modules/") + 13)
    found.add(`${name}@${entry.version}`)
  }
  return found
}

// mainLock is null when the lockfile is new on this branch.
export function newVersions(lock, mainLock) {
  const before = registryVersions(mainLock)
  return [...registryVersions(lock)].filter((id) => !before.has(id))
}

const split = (id) => {
  const at = id.lastIndexOf("@")
  return [id.slice(0, at), id.slice(at + 1)]
}

const ageDays = (id, publishedAt, now = Date.now()) =>
  (now - publishedAt(...split(id))) / DAY

// added maps each lockfile to the name@version ids it adds.
export function tooNew(added, publishedAt, now = Date.now()) {
  const found = []
  for (const [lockfile, ids] of Object.entries(added)) {
    for (const id of ids) {
      const [name, version] = split(id)
      const days = ageDays(id, publishedAt, now)
      if (!(days >= MIN_AGE_DAYS)) {
        found.push(
          `${lockfile}: ${name} ${version} is ${days.toFixed(1)} days old, needs ${MIN_AGE_DAYS}+`
        )
      }
    }
  }
  return found
}

const serious = (list) =>
  list.filter((a) => a.severity === "high" || a.severity === "critical")

// A version under 7 days old is still allowed when it fixes a high or
// critical advisory that main's copy of the package on the same major
// version (same major.minor for 0.x) has (owner 2026-12-01). Maps each such
// name@version to the advisory's link.
const sameLine = (a, b) => {
  const [majorA, minorA] = a.split(".")
  const [majorB, minorB] = b.split(".")
  return majorA === majorB && (majorA !== "0" || minorA === minorB)
}

export async function securityFixes(ids, mainIds, advisoriesFor) {
  const fixes = new Map()
  for (const id of ids) {
    const [name, version] = split(id)
    const before = mainIds.filter((old) => {
      const [oldName, oldVersion] = split(old)
      return oldName === name && sameLine(oldVersion, version)
    })
    if (!before.length) continue
    const onMain = serious(
      await advisoriesFor(
        name,
        before.map((old) => split(old)[1])
      )
    )
    const still = new Set(
      serious(await advisoriesFor(name, [version])).map((a) => a.url)
    )
    const fixed = onMain.find((a) => !still.has(a.url))
    if (fixed) fixes.set(id, fixed.url)
  }
  return fixes
}

// npm's bulk advisory endpoint: every advisory affecting any of the versions.
async function fetchAdvisories(name, versions) {
  const res = await fetch(REGISTRY + "-/npm/v1/security/advisories/bulk", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ [name]: versions }),
  })
  if (!res.ok) throw new Error(`npm advisories: ${name} ${res.status}`)
  return (await res.json())[name] ?? []
}

const times = new Map()

async function fetchTimes(name) {
  const res = await fetch(REGISTRY + name.replace("/", "%2F"))
  if (!res.ok) throw new Error(`npm registry: ${name} ${res.status}`)
  times.set(name, (await res.json()).time ?? {})
}

function publishedAt(name, version) {
  const time = times.get(name)?.[version]
  if (!time) throw new Error(`npm has no publish time for ${name} ${version}`)
  return Date.parse(time)
}

const git = (...args) =>
  execFileSync("git", args, {
    cwd: REPO,
    encoding: "utf8",
    stdio: "pipe",
    maxBuffer: 64 * 1024 * 1024,
  })

function mainLockfile(file) {
  const inMain = git("ls-tree", "--name-only", "origin/main", "--", file)
  return inMain.trim() ? JSON.parse(git("show", `origin/main:${file}`)) : null
}

if (process.argv[1] === import.meta.filename) {
  const added = {}
  const mainIds = {}
  try {
    for (const file of git("ls-files", "*package-lock.json")
      .split("\n")
      .filter(Boolean)) {
      const lock = JSON.parse(readFileSync(path.join(REPO, file), "utf8"))
      const mainLock = mainLockfile(file)
      const ids = newVersions(lock, mainLock)
      if (!ids.length) continue
      added[file] = ids
      mainIds[file] = [...registryVersions(mainLock)]
    }
  } catch (error) {
    console.error(
      `can't compare the lockfiles with origin/main: ${error.message}`
    )
    process.exit(1)
  }
  const ids = Object.values(added).flat()
  const queue = [...new Set(ids.map((id) => split(id)[0]))]
  const worker = async () => {
    while (queue.length) await fetchTimes(queue.pop())
  }
  await Promise.all(Array.from({ length: 8 }, worker))
  for (const [file, fileIds] of Object.entries(added)) {
    const young = fileIds.filter(
      (id) => !(ageDays(id, publishedAt) >= MIN_AGE_DAYS)
    )
    const fixes = await securityFixes(young, mainIds[file], fetchAdvisories)
    for (const [id, fix] of fixes) {
      console.log(
        `${file}: ${id} is under ${MIN_AGE_DAYS} days old, allowed: fixes ${fix}`
      )
    }
    added[file] = fileIds.filter((id) => !fixes.has(id))
  }
  const bad = tooNew(added, publishedAt)
  for (const line of bad) console.error(line)
  console.log(
    bad.length
      ? `${bad.length} package versions are under ${MIN_AGE_DAYS} days old`
      : `${ids.length} new package versions, all ${MIN_AGE_DAYS}+ days old or security fixes`
  )
  process.exit(bad.length ? 1 : 0)
}
