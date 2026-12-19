import { readFileSync } from "node:fs"
import { join } from "node:path"

export const CONFIG_FILE = ".skipwise.json"

// A check name GitHub can take as a step output.
export const OUTPUT_NAME = /^[A-Za-z0-9_-]+$/

export type Check = {
  name: string
  paths: string[]
  always: boolean
  needs: string[]
}

export type ConfigResult =
  | {
      ok: true
      checks: Check[]
      skipOnFinal: boolean
      reusePassed: boolean
      stopOnFinal: boolean
      retryOnce: boolean
      ruleFiles: string[]
    }
  | { ok: false; reason: string; names: string[] }

const CHECK_KEYS = new Set(["paths", "always", "needs"])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function isNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((v) => typeof v === "string" && v !== "")
  )
}

function parseCheck(name: string, raw: unknown): Check | string {
  if (!isRecord(raw)) return `check "${name}" is not an object`
  const extra = Object.keys(raw).find((key) => !CHECK_KEYS.has(key))
  if (extra !== undefined) return `check "${name}" has unknown key "${extra}"`
  const { paths = [], always = false, needs = [] } = raw
  if (!isNameList(paths)) {
    return `check "${name}" paths must be a list of file patterns`
  }
  if (typeof always !== "boolean") {
    return `check "${name}" always must be true or false`
  }
  if (paths.length === 0 && !always) {
    return `check "${name}" needs paths or always: true`
  }
  if (!isNameList(needs)) {
    return `check "${name}" needs must be a list of check names`
  }
  return { name, paths, always, needs }
}

export function parseConfig(raw: unknown): ConfigResult {
  const checksRaw = isRecord(raw) ? raw.checks : undefined
  const names = isRecord(checksRaw) ? Object.keys(checksRaw) : []
  if (!isRecord(checksRaw) || names.length === 0) {
    return { ok: false, reason: `${CONFIG_FILE} has no checks`, names }
  }
  const {
    skipOnFinal = false,
    reusePassed = false,
    stopOnFinal = false,
    retryOnce = false,
    ruleFiles = [],
  } = isRecord(raw) ? raw : {}
  if (typeof skipOnFinal !== "boolean") {
    return { ok: false, reason: "skipOnFinal must be true or false", names }
  }
  if (typeof reusePassed !== "boolean") {
    return { ok: false, reason: "reusePassed must be true or false", names }
  }
  if (typeof stopOnFinal !== "boolean") {
    return { ok: false, reason: "stopOnFinal must be true or false", names }
  }
  if (typeof retryOnce !== "boolean") {
    return { ok: false, reason: "retryOnce must be true or false", names }
  }
  if (!isNameList(ruleFiles)) {
    return {
      ok: false,
      reason: "ruleFiles must be a list of file patterns",
      names,
    }
  }
  const checks: Check[] = []
  for (const name of names) {
    const check = parseCheck(name, checksRaw[name])
    if (typeof check === "string") return { ok: false, reason: check, names }
    checks.push(check)
  }
  for (const check of checks) {
    const unknown = check.needs.find((n) => !names.includes(n))
    if (unknown !== undefined) {
      return {
        ok: false,
        reason: `check "${check.name}" needs unknown check "${unknown}"`,
        names,
      }
    }
  }
  return {
    ok: true,
    checks,
    skipOnFinal,
    reusePassed,
    stopOnFinal,
    retryOnce,
    ruleFiles,
  }
}

// .skipwise.json in the checkout, parsed; a file that cannot be read is an
// invalid config, so every check runs.
export function readConfig(cwd: string): ConfigResult {
  try {
    return parseConfig(JSON.parse(readFileSync(join(cwd, CONFIG_FILE), "utf8")))
  } catch (error) {
    const reason = `${CONFIG_FILE} could not be read: ${String(error)}`
    return { ok: false, reason, names: [] }
  }
}
