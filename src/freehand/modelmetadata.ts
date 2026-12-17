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

export const bundled = (): Record<string, Dict> => {
  if (_bundled === null) {
    const models = (metadata as Dict).models
    _bundled = isDict(models) ? Object.fromEntries(Object.entries(models).map(([k, v]) => [k, clean(v)])) : {}
  }
  return _bundled
}

export const lookup = (model: string): Dict => clean(Object.hasOwn(bundled(), model) ? bundled()[model] : undefined)
