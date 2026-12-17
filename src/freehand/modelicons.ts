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

type Tally = Map<string, Map<string, number>>

const vote = (table: Tally, key: string, maker: string, weight = 1): void => {
  if (!key || !maker) return
  const counts = table.get(key) ?? new Map<string, number>()
  table.set(key, counts)
  counts.set(maker, (counts.get(maker) ?? 0) + weight)
}

const most_common = (table: Tally): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [key, counts] of table) {
    let best: string | null = null
    let top = 0
    for (const [who, n] of counts) {
      if (best === null || n > top) [best, top] = [who, n]
    }
    if (best !== null) out[key] = best
  }
  return out
}

const maker_of = (key: string): string =>
  key.includes("/") && !key.startsWith("@") ? norm(strip_tildes(key).split("/")[0]!) : ""

export const build = (catalog: Dict, icons: ReadonlyArray<string>, version: string): Dict => {
  const models: Tally = new Map()
  const families: Tally = new Map()
  const family_of: Tally = new Map()
  const listed: Array<readonly [string, Dict]> = []
  for (const [k, v] of Object.entries(catalog)) {
    if (isDict(v) && isDict(v.models)) listed.push([norm(k), v.models])
  }
  const providers = new Map(listed)
  const makers = new Map<string, number>()
  for (const prov of providers.values()) {
    for (const k of Object.keys(prov)) {
      const maker = maker_of(k)
      if (k.includes("/") && !k.startsWith("@")) makers.set(maker, (makers.get(maker) ?? 0) + 1)
    }
  }
  for (const [pid, prov] of providers) {
    for (const [key, raw] of Object.entries(prov)) {
      const info = isDict(raw) ? raw : {}
      const maker = maker_of(key)
      const own = !maker && (makers.get(pid) ?? 0) >= 2 ? pid : ""
      const name = base(key)
      const family = norm(typeof info.family === "string" ? info.family : "")
      for (const [who, weight] of [[maker, 1], [own, 3]] as const) {
        vote(models, name, who, weight)
        vote(families, family, who, weight)
      }
      if (family) vote(family_of, name, family)
    }
  }
  const heads = new Set([
    ...[...families.keys()].map((f) => f.split("-")[0]!),
    ...[...family_of.values()].flatMap((v) => [...v.keys()].map((f) => f.split("-")[0]!))
  ])
  return {
    version,
    icons: [...new Set(icons)].sort(),
    models: most_common(models),
    families: most_common(families),
    family_of: most_common(family_of),
    heads: [...heads].filter((h) => /[a-z]{3}/.test(h)).sort()
  }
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
