import { type Dict, dumps, field, isDict, py_len, py_str, sha256_hex, truthy, utf8_encode } from "./pycompat.ts"

export const DEFAULTS: Dict = {
  enabled: false,
  threshold_tokens: null,
  reserve_tokens: 16384,
  keep_recent_tokens: 20000
}

const BUDGETS = ["threshold_tokens", "reserve_tokens", "keep_recent_tokens"]

const budgets = (obj: Dict): void => {
  for (const key of BUDGETS) {
    if (!Object.hasOwn(obj, key) || (key === "threshold_tokens" && obj[key] === null)) continue
    const n = obj[key]
    const low = key === "threshold_tokens" ? 1 : 0
    if (typeof n !== "number" || !Number.isInteger(n) || !(low <= n && n <= Number.MAX_SAFE_INTEGER)) {
      const label = key === "threshold_tokens" ? "positive" : "non-negative"
      throw new Error(`compaction.${key} must be a ${label} safe integer`)
    }
  }
}

export const validate = (value: unknown): Dict => {
  if (value === null || value === undefined) return {}
  if (!isDict(value)) throw new Error("compaction must be a JSON object")
  const known = [...Object.keys(DEFAULTS), "model_overrides"]
  if (Object.keys(value).some((key) => !known.includes(key))) throw new Error("unknown compaction setting")
  if (Object.hasOwn(value, "enabled") && typeof value.enabled !== "boolean") {
    throw new Error("compaction.enabled must be true or false")
  }
  budgets(value)
  const overrides = field(value, "model_overrides", {})
  if (!isDict(overrides)) throw new Error("compaction.model_overrides must be an object")
  for (const [key, entry] of Object.entries(overrides)) {
    if (!key.includes("/") || !isDict(entry)) {
      throw new Error("compaction.model_overrides uses provider/model keys and object values")
    }
    if (Object.keys(entry).some((name) => !BUDGETS.includes(name))) {
      throw new Error("model compaction overrides only accept token budgets")
    }
    budgets(entry)
  }
  return value
}

export const settings = (cfg: Dict): Dict => {
  const value = validate(field(cfg, "compaction"))
  const result: Dict = {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(value).filter(([key]) => key !== "model_overrides"))
  }
  const key = `${py_str(field(cfg, "provider", "openai-responses"))}/${py_str(field(cfg, "model", ""))}`
  const override = field(field(value, "model_overrides", {}) as Dict, key, {})
  return { ...result, ...(override as Dict) }
}

export const threshold = (cfg: Dict, resolved: Dict): number | null => {
  const fixed = resolved.threshold_tokens as number | null
  const raw = field(cfg, "context_window")
  const window = typeof raw === "boolean" ? Number(raw) : raw
  if (typeof window === "number" && Number.isInteger(window) && window > 0) {
    const limit = Math.max(1, window - (resolved.reserve_tokens as number))
    return fixed !== null ? Math.min(fixed, limit) : limit
  }
  return fixed
}

const IMAGE_TYPES = ["image", "input_image", "image_url"]
const UNCOUNTED = ["id", "signature", "encrypted_content", "thought_signature"]

export const estimate = (value: unknown): number => {
  const chars = (v: unknown): number => {
    if (typeof v === "string") return py_len(v)
    if (Array.isArray(v)) return v.reduce((total: number, x) => total + chars(x), 0)
    if (isDict(v)) {
      if (IMAGE_TYPES.includes(field(v, "type") as string)) return 4800
      return Object.entries(v).reduce((total, [k, x]) => (UNCOUNTED.includes(k) ? total : total + chars(x)), 0)
    }
    return 0
  }
  return Math.floor((chars(value) + 3) / 4)
}

export const fingerprint = (value: unknown): string =>
  sha256_hex(utf8_encode(dumps(value, { ensure_ascii: false, sort_keys: true })))

export interface CompactionAgent {
  readonly cfg: Dict
  readonly items: ReadonlyArray<Dict>
  readonly meta: Dict
  readonly prompt: string
  readonly tools: ReadonlyArray<Dict>
  readonly provider: { readonly name: string }
}

const request_fingerprint = (agent: CompactionAgent) =>
  fingerprint([field(agent.cfg, "model"), agent.provider.name, agent.prompt, agent.tools])

export const usage_checkpoint = (agent: CompactionAgent): Dict => ({
  count: agent.items.length,
  prefix: fingerprint(agent.items),
  request: request_fingerprint(agent)
})

export const context_tokens = (agent: CompactionAgent): number => {
  const stored = field(agent.meta, "compaction_usage")
  const baseline = truthy(stored) ? (stored as Dict) : {}
  const count = field(baseline, "count", 0) as number
  if (
    (field(baseline, "tokens", 0) as number) > 0 && count <= agent.items.length &&
    field(baseline, "prefix") === fingerprint(agent.items.slice(0, count)) &&
    field(baseline, "request") === request_fingerprint(agent)
  ) {
    return (baseline.tokens as number) + estimate(agent.items.slice(count))
  }
  return estimate(agent.prompt) + estimate(agent.tools) + estimate(agent.items)
}

const OVERFLOW = new RegExp(
  "context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|" +
    "maximum context|prompt (?:is )?too long|input token count.*exceeds|" +
    "maximum prompt length|exceeded model token limit|context window exceeds|" +
    "reduce the length of the messages|exceeds the available context size|" +
    "exceeded the model's context size",
  "i"
)

export interface Failure {
  readonly status: number
  readonly body: string
  readonly code: unknown
}

export const overflow = (exc: Failure): boolean => {
  const body = exc.body
  if (/rate limit|too many requests|throttl/i.test(body)) return false
  return exc.status === 413 || exc.code === "context_length_exceeded" || OVERFLOW.test(body)
}
