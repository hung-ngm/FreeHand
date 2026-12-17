import bundled from "./model-icons.json"
import { type Dict, isDict, utf8_encode } from "./runtime/pycompat.ts"

export const SLUG = /^[a-z0-9][a-z0-9-]{0,60}$/
const DATED = /-(\d{8}|\d{4}-\d{2}-\d{2}|\d{4}|latest|preview|free|thinking|exp)$/

const strings = (value: unknown): Record<string, string> =>
  isDict(value)
    ? Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
    )
    : {}

const names = (value: unknown): Array<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

const own = (table: Record<string, string>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined

export const index = (): Dict => bundled

export const norm = (name: string): string =>
  String(name).toLowerCase().split(/[^a-z0-9]+/).filter((word) => word).join("-")

const strip_tildes = (text: string): string => text.replace(/^~+/, "")

export const base = (name: string): string => {
  let out = norm(strip_tildes(String(name).split("/").at(-1)!.split(":")[0]!))
  while (DATED.test(out)) out = out.replace(DATED, "")
  return out
}

const _brand = (raw: string, icons: ReadonlySet<string>, loose = false): string => {
  const word = norm(raw)
  const tries = [word, word.replace(/\d+$/, ""), word.replaceAll("-", ""), word.split("-")[0]!]
  tries.push(...tries.filter((t) => t.endsWith("ai") && t.length > 4).map((t) => t.slice(0, -2)))
  for (const t of new Set(tries.filter((t) => t))) {
    if (icons.has(t + "-color")) return t + "-color"
    if (icons.has(t)) return t
  }
  if (loose && word.length >= 4) {
    const start = word.replaceAll("-", "")
    const sorted = [...icons].sort()
    return sorted.find((i) => i.startsWith(start) && i.endsWith("-color")) ?? sorted.find((i) => i.startsWith(start)) ??
      ""
  }
  return ""
}

export const icon_for = (model: string, data: Dict = index()): string => {
  const icons = new Set(names(data.icons))
  if (!icons.size || !model) return ""
  const models = strings(data.models)
  const families = strings(data.families)
  const family_of = strings(data.family_of)
  const hints = String(model).split("/").slice(0, -1).map(norm)
  const words = base(model).split("-")
  let found_at = -1
  let maker = ""
  let family = ""
  for (let i = 0; i < words.length; i++) {
    const name = words.slice(i).join("-")
    const made = own(models, name)
    if (made !== undefined) {
      found_at = i
      maker = made
      family = own(family_of, name) ?? ""
      break
    }
    let fam = ""
    for (let j = Math.min(words.length, i + 3); j > i; j--) {
      const candidate = words.slice(i, j).join("-")
      if (Object.hasOwn(families, candidate)) {
        fam = candidate
        break
      }
    }
    if (fam) {
      found_at = i
      maker = own(families, fam)!
      family = fam
      break
    }
  }
  const heads = new Set(names(data.heads))
  const named = words.filter((w) => heads.has(w.replace(/\d+$/, "")))
  if (found_at < 0) {
    for (const w of [...named, ...words]) {
      const got = /[a-z]{3}/.test(w) ? _brand(w, icons) : ""
      if (got) return got
    }
    for (const h of hints) {
      const got = _brand(h, icons)
      if (got) return got
    }
    return ""
  }
  const tries: Array<readonly [string, boolean]> = [
    [words[found_at]!, false],
    ...named.map((w) => [w, false] as const),
    [family.split("-")[0]!, false],
    [own(families, family) ?? "", true],
    [maker, true],
    ...hints.map((h) => [h, true] as const)
  ]
  for (const [word, loose] of tries) {
    const got = word && /[a-z]{2}/.test(word) ? _brand(word, icons, loose) : ""
    if (got) return got
  }
  return ""
}

export const icons_for = (models: ReadonlyArray<string>): Record<string, string> => {
  const data = index()
  return Object.fromEntries(models.map((name) => [name, icon_for(name, data)]))
}

export const svg = (slug: string): Uint8Array | null => {
  const body = SLUG.test(slug) ? own(strings(index().svg), slug) : undefined
  return body === undefined ? null : utf8_encode(body)
}
