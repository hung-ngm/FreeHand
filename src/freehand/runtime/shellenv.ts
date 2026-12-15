import { dict_set, field, isDict, py_error, py_iter, py_or, py_str, type_name } from "./pycompat.ts"

export const CORE_ENV = new Set([
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
  "USER",
  "TZ",
  "FREEHAND_HOME",
  "FREEHAND_SESSION"
])
export const DEFAULT_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"]

const STAR = Symbol("star")
const SPECIAL = /[.*+?^${}()|[\]\\/-]/g

const translate = (pat: string): RegExp => {
  const res: Array<string | typeof STAR> = []
  let i = 0
  const n = pat.length
  while (i < n) {
    const c = pat[i]!
    i += 1
    if (c === "*") {
      if (res.at(-1) !== STAR) res.push(STAR)
    } else if (c === "?") {
      res.push(".")
    } else if (c === "[") {
      let j = i
      if (j < n && pat[j] === "!") j += 1
      if (j < n && pat[j] === "]") j += 1
      while (j < n && pat[j] !== "]") j += 1
      if (j >= n) {
        res.push("\\[")
        continue
      }
      let stuff: string
      if (!pat.slice(i, j).includes("-")) {
        stuff = pat.slice(i, j).replaceAll("\\", "\\\\")
      } else {
        const chunks: Array<string> = []
        let k = pat[i] === "!" ? i + 2 : i + 1
        while (true) {
          k = pat.indexOf("-", k)
          if (k < 0 || k >= j) break
          chunks.push(pat.slice(i, k))
          i = k + 1
          k = k + 3
        }
        const chunk = pat.slice(i, j)
        if (chunk) chunks.push(chunk)
        else chunks[chunks.length - 1] += "-"
        for (let m = chunks.length - 1; m > 0; m--) {
          if (chunks[m - 1]!.at(-1)! > chunks[m]![0]!) {
            chunks[m - 1] = chunks[m - 1]!.slice(0, -1) + chunks[m]!.slice(1)
            chunks.splice(m, 1)
          }
        }
        stuff = chunks.map((s) => s.replaceAll("\\", "\\\\").replaceAll("-", "\\-")).join("-")
      }
      stuff = stuff.replace(/([&~|])/g, "\\$1").replaceAll("]", "\\]")
      i = j + 1
      if (!stuff) res.push("(?!)")
      else if (stuff === "!") res.push(".")
      else if (stuff[0] === "!") res.push(`[^${stuff.slice(1)}]`)
      else if (stuff[0] === "^" || stuff[0] === "[") res.push(`[\\${stuff}]`)
      else res.push(`[${stuff}]`)
    } else {
      res.push(c.replace(SPECIAL, "\\$&"))
    }
  }
  return new RegExp(`^(?:${res.map((part) => (part === STAR ? ".*" : part)).join("")})$`, "s")
}

const fnmatchcase = (name: string, pat: string): boolean => translate(pat).test(name)

const strings = (value: unknown): Array<string> => py_iter(py_or(value, [])).filter((p) => typeof p === "string")

export const filter_env = (env: Record<string, string>, env_policy: unknown = null): Record<string, string> => {
  if (!isDict(env_policy) || Object.keys(env_policy).length === 0) return { ...env }
  const inherit = py_str(py_or(field(env_policy, "inherit"), "all")).toLowerCase()
  let out: Record<string, string> = {}
  if (inherit === "core") {
    for (const [k, v] of Object.entries(env)) if (CORE_ENV.has(k)) dict_set(out, k, v)
  } else if (inherit !== "none") {
    out = { ...env }
  }
  const excludes = field(env_policy, "ignore_default_excludes", true) === false ? [...DEFAULT_ENV_EXCLUDES] : []
  excludes.push(...strings(field(env_policy, "exclude")))
  const keep = (patterns: Array<string>, matching: boolean) => {
    const kept: Record<string, string> = {}
    for (const [k, v] of Object.entries(out)) {
      if (patterns.some((p) => fnmatchcase(k.toUpperCase(), p)) === matching) dict_set(kept, k, v)
    }
    out = kept
  }
  if (excludes.length > 0) keep(excludes.map((p) => p.toUpperCase()), false)
  const only = strings(field(env_policy, "include_only")).map((p) => p.toUpperCase())
  if (only.length > 0) keep(only, true)
  const set = py_or(field(env_policy, "set"), {})
  if (!isDict(set)) throw py_error("AttributeError", `'${type_name(set)}' object has no attribute 'items'`)
  for (const [k, v] of Object.entries(set)) {
    if (v !== null) dict_set(out, k, py_str(v))
  }
  return out
}
