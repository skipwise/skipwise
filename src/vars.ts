import { CONFIG_FILE, parseConfig, type Var } from "./config.ts"
import type { Range } from "./event.ts"
import { git } from "./git.ts"

// from: whether the Skipwise-Run line picked the value or it is the default.
type VarValue = { name: string; value: string; from: "hint" | "default" }

// ignored: each key=value word of the line that was not used, with why.
export type PickedVars = { values: VarValue[]; ignored: string[] }

// The vars of .skipwise.json on the base side of the change, so a pull
// request cannot widen its own allow list; undefined when unreadable.
export function baseVars(cwd: string, range: Range): Var[] | undefined {
  try {
    let ref = range.configFrom
    if (ref.startsWith("refs/heads/")) {
      git(cwd, ["fetch", "--no-tags", "--quiet", "--depth=1", "origin", ref])
      ref = "FETCH_HEAD"
    }
    const text = git(cwd, ["show", `${ref}:${CONFIG_FILE}`])
    const config = parseConfig(JSON.parse(text))
    return config.ok ? config.vars : undefined
  } catch {
    return undefined
  }
}

// Each var's value: the line's key=value word when the base config declares
// the key and allows the value (its default counts as allowed), else the
// default from this commit's config. The last word for a key wins.
export function pickVars(
  vars: Var[],
  words: string[],
  base: Var[] | undefined
): PickedVars {
  const values: VarValue[] = vars.map((v) => ({
    name: v.name,
    value: v.default,
    from: "default",
  }))
  const ignored: string[] = []
  for (const word of words) {
    const key = word.slice(0, word.indexOf("="))
    const value = word.slice(word.indexOf("=") + 1)
    const own = values.find((v) => v.name === key)
    const allowed = base?.find((v) => v.name === key)
    if (base === undefined) {
      ignored.push(
        `${word} (the base branch's ${CONFIG_FILE} could not be read)`
      )
    } else if (own === undefined || allowed === undefined) {
      ignored.push(`${word} ("${key}" is not a var in ${CONFIG_FILE})`)
    } else if (value !== allowed.default && !allowed.allow.includes(value)) {
      ignored.push(`${word} ("${value}" is not allowed for ${key})`)
    } else {
      own.value = value
      own.from = "hint"
    }
  }
  return { values, ignored }
}
