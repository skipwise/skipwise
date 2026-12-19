import { readFileSync } from "node:fs"
import { join } from "node:path"

export const CONFIG_FILE = ".skipwise.json"

// A check name GitHub can take as a step output.
export const OUTPUT_NAME = /^[A-Za-z0-9_-]+$/

// items: folder patterns, each matching folder one item of the check (none:
// not an item check); perJob: items per matrix job.
export type Check = {
  name: string
  paths: string[]
  always: boolean
  needs: string[]
  items: string[]
  perJob: number
}

// A setting the Skipwise-Run line may pick, such as runner=big; default when
// the line does not.
export type Var = { name: string; default: string; allow: string[] }

export type ConfigResult =
  | {
      ok: true
      checks: Check[]
      vars: Var[]
      skipOnFinal: boolean
      reusePassed: boolean
      stopOnFinal: boolean
      retryOnce: boolean
      ruleFiles: string[]
    }
  | { ok: false; reason: string; names: string[] }

const CHECK_KEYS = new Set(["paths", "always", "needs", "items", "perJob"])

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
  const { paths = [], always = false, needs = [], items = [], perJob } = raw
  if (!isNameList(paths)) {
    return `check "${name}" paths must be a list of file patterns`
  }
  if (typeof always !== "boolean") {
    return `check "${name}" always must be true or false`
  }
  if (!isNameList(items)) {
    return `check "${name}" items must be a list of folder patterns`
  }
  if (paths.length === 0 && !always && items.length === 0) {
    return `check "${name}" needs paths, items or always: true`
  }
  if (!isNameList(needs)) {
    return `check "${name}" needs must be a list of check names`
  }
  if (
    perJob !== undefined &&
    (items.length === 0 || !Number.isSafeInteger(perJob) || Number(perJob) < 1)
  ) {
    return `check "${name}" perJob must be a whole number from 1, with items`
  }
  const folders = items.map((p) => p.replace(/\/+$/, ""))
  return {
    name,
    paths,
    always,
    needs,
    items: folders,
    perJob: Number(perJob ?? 1),
  }
}

const VALUE = /^[^\s,=]+$/

function isValue(value: unknown): value is string {
  return typeof value === "string" && VALUE.test(value)
}

// A var is an output like a check, so it follows the same name rule; its
// values have no spaces, commas or "=" (the hint splits on those).
function parseVars(raw: unknown, checks: string[]): Var[] | string {
  if (raw === undefined) return []
  if (!isRecord(raw)) return "vars must be an object"
  const vars: Var[] = []
  for (const [name, entry] of Object.entries(raw)) {
    if (!OUTPUT_NAME.test(name) || name === "plan" || checks.includes(name)) {
      return `var "${name}" must use letters, digits, _ and -, and not be "plan" or a check name`
    }
    if (!isRecord(entry)) return `var "${name}" is not an object`
    const extra = Object.keys(entry).find(
      (k) => k !== "default" && k !== "allow"
    )
    if (extra !== undefined) return `var "${name}" has unknown key "${extra}"`
    const { default: value, allow = [] } = entry
    if (!isValue(value)) {
      return `var "${name}" needs a default without spaces, commas or "="`
    }
    if (!Array.isArray(allow) || !allow.every(isValue)) {
      return `var "${name}" allow must be a list of values without spaces, commas or "="`
    }
    vars.push({ name, default: value, allow })
  }
  return vars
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
  const vars = parseVars(isRecord(raw) ? raw.vars : undefined, names)
  if (typeof vars === "string") return { ok: false, reason: vars, names }
  return {
    ok: true,
    checks,
    vars,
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
