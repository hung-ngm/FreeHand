import metadata from "./model-metadata.json"
import { type Dict, isDict, py_or, py_str, urlparse_hostname } from "./runtime/pycompat.ts"

export const LIMITS = ["context_window", "max_output_tokens"] as const
export const LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const
export const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export const HOST_PROVIDERS: ReadonlyArray<readonly [string, string]> = [
  ["api.openai.com", "openai"],
  ["chatgpt.com", "openai"],
  ["api.anthropic.com", "anthropic"],
  ["generativelanguage.googleapis.com", "google"],
  ["api.x.ai", "xai"],
  ["api.groq.com", "groq"],
  ["api.mistral.ai", "mistral"],
  ["amazonaws.com", "amazon-bedrock"],
  ["openai.azure.com", "azure"],
  ["services.ai.azure.com", "azure-cognitive-services"],
  ["services.ai.azure.com", "azure"],
  ["aiplatform.googleapis.com", "google-vertex"],
  ["aiplatform.googleapis.com", "google-vertex-anthropic"]
]

export type Efforts = Record<string, Record<string, string>>

const is_int = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value)

const is_level = (value: unknown): boolean => (LEVELS as ReadonlyArray<unknown>).includes(value)

export const clean = (value: unknown): Dict => {
  if (!isDict(value)) return {}
  const result: Dict = {}
  for (const key of LIMITS) {
    const n = value[key]
    if (is_int(n) && n > 0 && n <= 100_000_000) result[key] = n
  }
  const modalities = value.input_modalities
  if (Array.isArray(modalities) && modalities.length && modalities.every((m) => typeof m === "string" && m)) {
    result.input_modalities = [...new Set(modalities as Array<string>)].sort()
  }
  if (typeof value.reasoning === "boolean") result.reasoning = value.reasoning
  return result
}

export const effort_levels = (options: unknown): string | null => {
  if (!Array.isArray(options)) return null
  if (!options.length) return ""
  const levels = new Set<string>()
  let toggle = false
  let known = false
  for (const option of options) {
    if (isDict(option) && option.type === "effort" && Array.isArray(option.values)) {
      known = true
      for (const v of option.values) if (is_level(v)) levels.add(v as string)
    } else if (isDict(option) && option.type === "toggle") {
      known = toggle = true
    }
  }
  if (!known) return null
  if (toggle) {
    levels.add("none")
    if (levels.size === 1) levels.add("high")
  }
  return LEVELS.filter((level) => levels.has(level)).join(" ")
}

export const clean_efforts = (value: unknown): Efforts => {
  if (!isDict(value)) return {}
  const result: Efforts = {}
  for (const [service, models] of Object.entries(value)) {
    if (!isDict(models)) continue
    const kept: Record<string, string> = {}
    for (const [name, levels] of Object.entries(models)) {
      if (typeof levels === "string" && levels.split(/\s+/).filter(Boolean).every(is_level)) kept[name] = levels
    }
    result[service] = kept
  }
  return result
}

export const efforts = (tables: ReadonlyArray<Efforts>, api_base: unknown, model: string): Array<string> | null => {
  const host = (urlparse_hostname(py_str(py_or(api_base, ""))) ?? "").toLowerCase()
  if (!host || !model) return null
  const services = [
    ...HOST_PROVIDERS.filter(([suffix]) => host === suffix || host.endsWith("." + suffix)).map(([, name]) => name),
    host
  ]
  const plain = model.split("@", 1)[0]!
  const names = [...new Set([model, plain, plain.slice(plain.lastIndexOf("/") + 1), plain + "@default"])]
  for (const table of tables) {
    for (const service of services) {
      const found = Object.hasOwn(table, service) ? table[service]! : {}
      for (const name of names) {
        if (Object.hasOwn(found, name)) return found[name]!.split(/\s+/).filter(Boolean)
      }
    }
  }
  return null
}

let _bundled_efforts: Efforts | null = null
let _bundled: Record<string, Dict> | null = null

export const bundled_efforts = (): Efforts => (_bundled_efforts ??= clean_efforts((metadata as Dict).efforts))

const read_bundled = (): Record<string, Dict> => {
  if (_bundled === null) {
    const models = (metadata as Dict).models
    _bundled = isDict(models) ? Object.fromEntries(Object.entries(models).map(([k, v]) => [k, clean(v)])) : {}
  }
  return _bundled
}

export const tools = { bundled: read_bundled }

export const bundled = (): Record<string, Dict> => tools.bundled()

export const lookup = (model: string): Dict => clean(Object.hasOwn(bundled(), model) ? bundled()[model] : undefined)

const dict = (value: unknown): Dict => isDict(value) ? value : {}

export const capabilities = (info: Dict): Dict => {
  const limits = dict(info.limit)
  const modalities = dict(info.modalities)
  return clean({
    context_window: limits.context,
    max_output_tokens: limits.output,
    input_modalities: modalities.input,
    reasoning: info.reasoning
  })
}

const sorted_keys = (record: Record<string, unknown>): Array<string> =>
  Object.keys(record).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)

export const build = (catalog: Dict): Record<string, Dict> => {
  const groups = new Map<string, Array<Dict>>()
  for (const provider of Object.values(catalog)) {
    const models = isDict(provider) ? provider.models : undefined
    if (!isDict(models)) continue
    for (const [name, info] of Object.entries(models)) {
      if (name && isDict(info)) {
        const entry = capabilities(info)
        if (Object.keys(entry).length) groups.set(name, [...(groups.get(name) ?? []), entry])
      }
    }
  }
  const aliases = new Map<string, Array<Dict>>()
  for (const [name, entries] of groups) {
    const bare = name.slice(name.lastIndexOf("/") + 1)
    if (bare && !groups.has(bare)) aliases.set(bare, [...(aliases.get(bare) ?? []), ...entries])
  }
  const all: Record<string, Array<Dict>> = Object.fromEntries([...groups, ...aliases])
  const result: Record<string, Dict> = {}
  for (const name of sorted_keys(all)) {
    const entries = all[name]!
    const merged: Dict = {}
    for (const key of LIMITS) {
      const values = entries.filter((e) => Object.hasOwn(e, key)).map((e) => e[key] as number)
      if (values.length) merged[key] = Math.min(...values)
    }
    const inputs = entries.filter((e) => Object.hasOwn(e, "input_modalities"))
      .map((e) => new Set(e.input_modalities as Array<string>))
    if (inputs.length) merged.input_modalities = [...inputs[0]!].filter((m) => inputs.every((s) => s.has(m))).sort()
    const reasoning = entries.filter((e) => Object.hasOwn(e, "reasoning")).map((e) => e.reasoning)
    if (reasoning.length) merged.reasoning = reasoning.every(Boolean)
    result[name] = clean(merged)
  }
  return result
}

export const build_efforts = (catalog: Dict): Efforts => {
  const result: Efforts = {}
  for (const name of sorted_keys(catalog)) {
    const provider = catalog[name]
    const models = isDict(provider) ? provider.models : undefined
    if (!isDict(models)) continue
    const api = (provider as Dict).api
    const host = typeof api === "string" ? urlparse_hostname(api) : null
    const key = host || name
    const service = (result[key] ??= {})
    for (const [model, info] of Object.entries(models)) {
      let levels = isDict(info) ? effort_levels(info.reasoning_options) : null
      if (levels !== null) {
        if (Object.hasOwn(service, model)) {
          const both = levels.split(/\s+/)
          levels = service[model]!.split(/\s+/).filter((v) => v && both.includes(v)).join(" ")
        }
        service[model] = levels
      }
    }
  }
  return Object.fromEntries(Object.entries(result).filter(([, models]) => Object.keys(models).length))
}
