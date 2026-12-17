import { machine, release, type } from "node:os"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Clock from "effect/Clock"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as mcp from "./mcp.ts"
import * as modelmetadata from "./modelmetadata.ts"
import PROMPT_TEXT from "./prompt.md" with { type: "text" }
import * as connections from "./connections.ts"
import * as ui from "./ui.ts"
import type * as workbench from "./workbench.ts"
import * as exporter from "./export.ts"
import { Agent, type AgentServices, base_model, DEFAULT_CONFIG, descriptor } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import { validate } from "./runtime/compaction.ts"
import * as copilot from "./runtime/copilot.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dumps,
  environ,
  exception_str,
  field,
  float_,
  format_fixed,
  getenv,
  group_thousands,
  isDict,
  json_error,
  loads,
  path_join,
  pure_path,
  py_eq,
  py_equal,
  py_float,
  py_head,
  py_int,
  py_len,
  py_or,
  round_,
  py_repr,
  py_split,
  py_str,
  py_strip,
  rstrip,
  truthy,
  type_name,
  utf8_decode,
  utf8_error,
  which
} from "./runtime/pycompat.ts"

export const PROMPT = PROMPT_TEXT
export const DEFAULT_MODEL = "gpt-6.1-sol"
export const DEFAULT_MODELS: Record<string, string | null> = {
  [providers.RESPONSES]: DEFAULT_MODEL,
  [providers.ANTHROPIC]: "claude-opus-5-5",
  [providers.CHAT]: null,
  [providers.COPILOT]: "auto"
}
export const DEFAULT_CATALOG_URL = "https://models.dev/api.json"
export const TRASHED_AT = ".trashed-at"
export const DISPLAY_NOTE = "\n## Displaying images\n\n" +
  "In the web and desktop interfaces, show a local image in your reply with " +
  "`![description](path/to/image.png)`.\n" +
  "Paths can be absolute or relative to the working directory. Images must be in the working directory, " +
  "session directory,\n" +
  "or system temporary directory. Adding an image to your transcript lets you inspect it; it does not " +
  "display it in your\nreply.\n"
export const INTERACTIVE_NOTE = "\nThis is an interactive session with a person. A reply without a tool call ends " +
  "your turn and is shown to them; their next message continues the session.\n"
export const USER_SETTINGS = [
  "model", "reasoning_effort", "api_base", "auth", "api_key_env", "bash_timeout_s", "request_extra",
  "shell_environment_policy", "retry_budget_s", "request_max_retries", "stream_max_retries",
  "unbounded_connection_retries", "stream_idle_timeout_ms", "compaction", "progress_updates",
  "next_question", "send_reasoning", "image_max_bytes",
  "context_window", "max_output_tokens", "model_options", "service_tier"
]
export const RETRY_BUDGET_S = null
export const PROVIDER_SETTINGS = [
  "model", "api_base", "auth", "api_key_env", "request_extra", "context_window",
  "max_output_tokens", "image_max_bytes", "model_options", "service_tier"
]
export const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"]
export const SERVICES: Record<string, Dict> = {
  openai: { label: "OpenAI", provider: "openai-responses", api_key_env: "OPENAI_API_KEY" },
  anthropic: { label: "Anthropic", provider: "anthropic", api_key_env: "ANTHROPIC_API_KEY" },
  openrouter: {
    label: "OpenRouter", provider: "openai-chat", api_key_env: "OPENROUTER_API_KEY",
    api_base: "https://openrouter.ai/api/v1", model: "anthropic/claude-opus-5.5"
  },
  gemini: {
    label: "Google Gemini", provider: "openai-chat", api_key_env: "GEMINI_API_KEY",
    api_base: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-4-neon"
  },
  deepseek: {
    label: "DeepSeek", provider: "openai-chat", api_key_env: "DEEPSEEK_API_KEY",
    api_base: "https://api.deepseek.com/v1", model: "deepseek-v4-pro"
  },
  kimi: {
    label: "Moonshot Kimi", provider: "openai-chat", api_key_env: "MOONSHOT_API_KEY",
    api_base: "https://api.moonshot.ai/v1", model: "kimi-k3.1-pro"
  },
  "kimi-cn": {
    label: "Moonshot Kimi (CN)", provider: "openai-chat", api_key_env: "MOONSHOT_API_KEY",
    api_base: "https://api.moonshot.cn/v1", model: "kimi-k3.1-pro"
  },
  qwen: {
    label: "Alibaba Qwen", provider: "openai-chat", api_key_env: "DASHSCOPE_API_KEY",
    api_base: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen3.8-max"
  },
  "qwen-cn": {
    label: "Alibaba Qwen (CN)", provider: "openai-chat", api_key_env: "DASHSCOPE_API_KEY",
    api_base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3.8-max"
  },
  zai: {
    label: "Z.ai GLM", provider: "openai-chat", api_key_env: "ZAI_API_KEY", api_base: "https://api.z.ai/api/paas/v4",
    model: "glm-5.3"
  },
  zhipu: {
    label: "Zhipu GLM (CN)", provider: "openai-chat", api_key_env: "ZHIPU_API_KEY",
    api_base: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3"
  },
  minimax: {
    label: "MiniMax", provider: "openai-chat", api_key_env: "MINIMAX_API_KEY", api_base: "https://api.minimax.io/v1",
    model: "MiniMax-M3"
  },
  "minimax-cn": {
    label: "MiniMax (CN)", provider: "openai-chat", api_key_env: "MINIMAX_API_KEY",
    api_base: "https://api.minimax.cn/v1", model: "MiniMax-M3"
  },
  xai: {
    label: "xAI", provider: "openai-chat", api_key_env: "XAI_API_KEY", api_base: "https://api.x.ai/v1",
    model: "grok-4.7"
  },
  groq: {
    label: "Groq", provider: "openai-chat", api_key_env: "GROQ_API_KEY", api_base: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-120b"
  },
  mistral: {
    label: "Mistral", provider: "openai-chat", api_key_env: "MISTRAL_API_KEY", api_base: "https://api.mistral.ai/v1",
    model: "mistral-large-4"
  },
  bedrock: {
    label: "Amazon Bedrock", provider: "anthropic", api_key_env: "AWS_BEARER_TOKEN_BEDROCK",
    api_base: "https://bedrock-runtime.{region}.amazonaws.com/anthropic", region: "us-east-1",
    model: "global.anthropic.claude-opus-5-5"
  },
  "bedrock-openai": {
    label: "Bedrock (OpenAI API)", provider: "openai-chat", api_key_env: "AWS_BEARER_TOKEN_BEDROCK",
    api_base: "https://bedrock-runtime.{region}.amazonaws.com/openai/v1", region: "us-east-1",
    model: "openai.gpt-oss-120b-1:0"
  },
  azure: {
    label: "Azure OpenAI", provider: "openai-responses", api_key_env: "AZURE_OPENAI_API_KEY",
    api_base: "https://{resource}.openai.azure.com/openai/v1", model: "gpt-6.1-sol", deployment: true
  },
  "azure-claude": {
    label: "Azure Foundry Claude", provider: "anthropic", api_key_env: "ANTHROPIC_FOUNDRY_API_KEY",
    api_base: "https://{resource}.services.ai.azure.com/anthropic", model: "claude-opus-5-5", deployment: true
  },
  vertex: {
    label: "Google Vertex AI", provider: "openai-chat", auth: "google",
    api_base: "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global/endpoints/openapi",
    model: "google/gemini-4-neon"
  },
  "vertex-claude": {
    label: "Vertex AI Claude", provider: "anthropic", auth: "google",
    api_base: "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global", model: "claude-opus-5-5"
  }
}
export const PLACES: Record<string, readonly [RegExp, string]> = {
  region: [/[a-z]{2}(?:-[a-z]+)+-\d{1,2}/, "a region name like us-east-1"],
  resource: [/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?/, "a resource name like my-resource"],
  project: [/[a-z][a-z0-9-]{4,28}[a-z0-9]/, "a Google Cloud project ID like my-project"]
}

const regex_escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")

export const service_of = (provider: string, api_base: unknown): string | null => {
  const base = rstrip(py_str(py_or(api_base, "")), "/")
  for (const [name, spec] of Object.entries(SERVICES)) {
    const own = rstrip(py_str(py_or(spec.api_base, providers.get(spec.provider).api_base)), "/")
    let pattern = regex_escape(own)
    for (const [place, [allowed]] of Object.entries(PLACES)) {
      pattern = pattern.replaceAll(regex_escape("{" + place + "}"), allowed.source)
    }
    if (spec.provider === provider && new RegExp(`^(?:${pattern})$`).test(base)) return name
  }
  return null
}

export const CONTEXT_WINDOWS: Record<string, number> = {
  "gpt-6.2-astra": 1050000, "gpt-6.2-sol": 1050000, "gpt-6.1-terra": 1050000,
  "gpt-6.1-sol": 500000, "gpt-6-astra": 272000, "gpt-6-sol": 272000, "gpt-6-luna": 272000,
  "gpt-5.6-sol": 272000, "gpt-5.6-terra": 272000, "gpt-5.6-luna": 272000,
  "claude-fable-5-2": 1000000, "claude-fable-5-1": 1000000, "claude-fable-5": 1000000,
  "claude-opus-5-5": 1000000,
  "claude-opus-5": 1000000, "claude-opus-4-8": 1000000, "claude-opus-4-7": 1000000,
  "claude-opus-4-6": 1000000, "claude-sonnet-4-6": 1000000, "claude-sonnet-5-5": 1000000,
  "claude-sonnet-5": 1000000, "claude-haiku-5-5": 1000000, "claude-haiku-4-5": 200000,
  "claude-sonnet-4-5": 200000, "claude-opus-4-5": 200000,
  "gemini-4-neon": 1048576, "gemini-4-hydrogen": 1048576, "gemini-4-carbon": 1048576,
  "gemini-4-argon": 1048576, "gemini-3.8-flash": 1048576, "gemini-3.1-pro-preview": 1048576,
  "gemini-2.5-pro": 1048576, "gemini-2.5-flash": 1048576,
  "deepseek-v4-pro": 1048576, "deepseek-v4.1-flash": 1048576, "deepseek-v4-flash": 1048576,
  "deepseek-chat": 128000, "deepseek-reasoner": 128000,
  "kimi-k3.1-pro": 1048576, "kimi-k3": 1048576, "kimi-k2.7-code": 262144, "kimi-k2.6": 262144,
  "qwen4-max": 1000000, "qwen3.8-max": 1000000, "qwen3.8-flash": 1000000,
  "glm-5.3": 1048576, "glm-5.3-flash": 1048576, "glm-5": 200000, "glm-4.7": 200000,
  "MiniMax-M3": 1000000, "MiniMax-M3.1-Flash": 1048576, "minimax-m3": 1000000,
  "minimax-m3.1-flash": 1048576, "mistral-large-4": 1048576, "mistral-large-4-0": 1048576,
  "devstral-2512": 262144, "gpt-oss-120b": 131072,
  "grok-4.7": 500000, "grok-4.6": 500000, "grok-4.5": 500000, "grok-4": 256000
}
export const MODELS_TTL_S = 24 * 3600
export const CONNECTION_SETTINGS = ["provider", "gateway", "reasoning_effort", ...PROVIDER_SETTINGS]
export const GIT = ["git", "-c", "core.fsmonitor=false"] as const

export const Cwd = Context.Reference<string>("freehand/session/Cwd", { defaultValue: () => process.cwd() })

export type Services = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

export class SettingsError extends Data.TaggedError("SettingsError")<{ readonly message: string }> {}

const parent_of = (path: string): string => {
  const cut = path.lastIndexOf("/")
  return cut <= 0 ? "/" : path.slice(0, cut)
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const read_optional = (path: string): Effect.Effect<Uint8Array | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => null))
  })

const read_json = (path: string): Effect.Effect<unknown, never, FileSystem.FileSystem> =>
  Effect.map(read_optional(path), (raw) => {
    if (raw === null) return undefined
    try {
      return loads(utf8_decode(raw))
    } catch {
      return undefined
    }
  })

const LINE_BREAKS = new Set(["\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"])

export const splitlines = (text: string): Array<string> => {
  const lines: Array<string> = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (!LINE_BREAKS.has(text[i]!)) continue
    lines.push(text.slice(start, i))
    if (text[i] === "\r" && text[i + 1] === "\n") i++
    start = i + 1
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0")

export const strftime = (format: string, millis: number): string => {
  const d = new Date(millis)
  const offset = -d.getTimezoneOffset()
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`
  const parts: Record<string, string> = {
    Y: String(d.getFullYear()),
    m: pad(d.getMonth() + 1),
    d: pad(d.getDate()),
    H: pad(d.getHours()),
    M: pad(d.getMinutes()),
    S: pad(d.getSeconds()),
    z: zone
  }
  return format.replace(/%([YmdHMSz])/g, (_, key: string) => parts[key]!)
}

const SHLEX_SPACE = " \t\r\n"

export const shlex_split = (text: string): Array<string> => {
  const chars = Array.from(text)
  const out: Array<string> = []
  let token = ""
  let started = false
  let i = 0
  while (i < chars.length) {
    const c = chars[i]!
    if (SHLEX_SPACE.includes(c)) {
      if (started) out.push(token)
      token = ""
      started = false
      i += 1
    } else if (c === "\\") {
      if (i + 1 >= chars.length) throw new Error("No escaped character")
      token += chars[i + 1]
      started = true
      i += 2
    } else if (c === "'") {
      const close = chars.indexOf("'", i + 1)
      if (close < 0) throw new Error("No closing quotation")
      token += chars.slice(i + 1, close).join("")
      started = true
      i = close + 1
    } else if (c === "\"") {
      started = true
      i += 1
      while (true) {
        if (i >= chars.length) throw new Error("No closing quotation")
        const d = chars[i]!
        if (d === "\"") {
          i += 1
          break
        }
        if (d === "\\") {
          if (i + 1 >= chars.length) throw new Error("No escaped character")
          const next = chars[i + 1]!
          token += next === "\"" || next === "\\" ? next : d + next
          i += 2
          continue
        }
        token += d
        i += 1
      }
    } else {
      token += c
      started = true
      i += 1
    }
  }
  if (started) out.push(token)
  return out
}

export const shlex_quote = (text: string): string => {
  if (!text) return "''"
  if (/^[\w@%+=:,./-]+$/.test(text)) return text
  return "'" + text.replaceAll("'", "'\"'\"'") + "'"
}

export const resolve = (path: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const absolute = pure_path(path.startsWith("/") ? path : path_join(yield* Cwd, path))
    const real = yield* Effect.option(fs.realPath(absolute))
    if (Option.isSome(real)) return real.value
    const parent = parent_of(absolute)
    if (parent === absolute) return absolute
    return path_join(yield* resolve(parent), name_of(absolute))
  })

export const sessions_dir: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  auth.home,
  (home) => path_join(home, "sessions")
)

export const settings_path: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  auth.home,
  (home) => path_join(home, "config.json")
)

export const read_settings: Effect.Effect<Dict, SettingsError, FileSystem.FileSystem> = Effect.gen(function*() {
  const path = yield* settings_path
  const fs = yield* FileSystem.FileSystem
  const read = yield* Effect.result(fs.readFile(path))
  if (read._tag === "Failure") {
    if (read.failure.reason._tag === "NotFound") return {}
    return yield* new SettingsError({ message: `${path} cannot be read (${exception_str(read.failure)}).` })
  }
  const undecodable = utf8_error(read.success)
  if (undecodable !== null) return yield* new SettingsError({ message: `${path} cannot be read (${undecodable}).` })
  const text = utf8_decode(read.success)
  let data: unknown
  try {
    data = loads(text)
  } catch {
    const found = /^(.*): line (\d+) column (\d+) \(char \d+\)$/s.exec(json_error(text) ?? "")
    const where = found ? `line ${found[2]}, column ${found[3]}: ${found[1]}` : "line 1, column 1: Expecting value"
    return yield* new SettingsError({
      message: `${path} is not valid JSON (${where}). Fix it, or move the file away to start from the defaults.`
    })
  }
  if (!isDict(data)) {
    return yield* new SettingsError({
      message: `${path} must hold a JSON object ({...}), not ${type_name(data)}. Fix it, or move ` +
        "the file away to start from the defaults."
    })
  }
  try {
    validate(field(data, "compaction"))
  } catch (error) {
    return yield* new SettingsError({ message: `${path}: ${exception_str(error)}` })
  }
  return data
})

export const load_settings: Effect.Effect<Dict, never, FileSystem.FileSystem> = read_settings.pipe(
  Effect.catchTag("SettingsError", () => Effect.succeed<Dict>({}))
)

export const gateway: Effect.Effect<Dict | null, never, FileSystem.FileSystem> = Effect.map(load_settings, (s) => {
  const gw = s.gateway
  return isDict(gw) && truthy(gw.api_base) ? gw : null
})

export const gateway_route = (model: string, gw: Dict): Dict => {
  const base = rstrip(py_str(gw.api_base), "/")
  const route = { api_key_env: field(gw, "api_key_env"), auth: "api_key", accounts: field(gw, "accounts") }
  if (model.includes("claude-")) {
    return {
      provider: providers.ANTHROPIC,
      ...route,
      api_base: py_or(field(gw, "anthropic_api_base"), base.endsWith("/v1") ? base.slice(0, -3) : base)
    }
  }
  if (model.includes("gemini-")) return { provider: providers.CHAT, api_base: base, ...route }
  return { provider: providers.RESPONSES, api_base: base, ...route }
}

const LOCK_POLL = Duration.millis(50)

export const _settings_lock: Effect.Effect<void, never, FileSystem.FileSystem | Scope.Scope> = Effect.gen(
  function*() {
    const home = yield* auth.home
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.orDie)
    yield* auth._take_lock(fs, path_join(home, "config.lock"), Effect.sleep(LOCK_POLL), true)
  }
)

export const _atomic_write_json = (path: string, data: unknown): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(parent_of(path), { recursive: true }).pipe(Effect.orDie)
    const tag = crypto.randomUUID().replaceAll("-", "").slice(0, 6)
    const tmp = path_join(parent_of(path), `.${name_of(path)}.${process.pid}.${tag}.tmp`)
    yield* fs.writeFileString(tmp, dumps(data, { indent: 1, ensure_ascii: false }) + "\n").pipe(Effect.orDie)
    yield* fs.rename(tmp, path).pipe(Effect.orDie)
  })

export const write_settings = (data: Dict): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.flatMap(settings_path, (path) => _atomic_write_json(path, data))

export const sync_connection = (data: Dict): void => {
  const cid = data.active_connection
  const profiles = field(data, "connections", {})
  if (truthy(cid) && isDict(profiles) && typeof cid === "string" && isDict(profiles[cid])) {
    profiles[cid].config = Object.fromEntries(
      CONNECTION_SETTINGS.filter((k) => Object.hasOwn(data, k)).map((k) => [k, data[k]])
    )
  }
}

export const models_cache: Effect.Effect<Dict, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const data = yield* read_json(path_join(yield* auth.home, "models.json"))
  return isDict(data) ? data : {}
})

export const model_efforts = (
  config: Dict,
  model: string | null = null
): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.map(models_cache, (cache) => {
    const name = py_str(model !== null ? model : py_or(field(config, "model"), ""))
    const cached = modelmetadata.clean_efforts(cache.efforts)
    const found = modelmetadata.efforts([cached, modelmetadata.bundled_efforts()], field(config, "api_base"), name)
    return found === null ? [...modelmetadata.DEFAULT_EFFORTS] : found
  })

export const fit_effort = (effort: unknown, efforts: ReadonlyArray<string>): unknown => {
  if (!efforts.length || efforts.includes(effort as string)) return effort
  const levels: ReadonlyArray<unknown> = modelmetadata.LEVELS
  const at = levels.includes(effort) ? levels.indexOf(effort) : levels.indexOf(DEFAULT_CONFIG.reasoning_effort)
  const kept = efforts.filter((e) => e !== "none")
  const choices = kept.length ? kept : efforts
  let best = choices[0]!
  const key = (e: string) => [Math.abs(levels.indexOf(e) - at), -levels.indexOf(e)] as const
  for (const e of choices.slice(1)) {
    const [a, b] = key(e)
    const [c, d] = key(best)
    if (a < c || (a === c && b < d)) best = e
  }
  return best
}

export const context_window = (
  model: string,
  cache: Dict | null = null
): Effect.Effect<number | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const known = cache ?? dict_or_empty((yield* models_cache).models)
    const cached = modelmetadata.clean(Object.hasOwn(known, model) ? known[model] : undefined)
    const bm = base_model(model)
    const table = (name: string) => Object.hasOwn(CONTEXT_WINDOWS, name) ? CONTEXT_WINDOWS[name] : undefined
    return (cached.context_window as number | undefined) || table(model) || table(bm) || table(bm.toLowerCase()) ||
      (modelmetadata.lookup(model).context_window as number | undefined) ||
      (modelmetadata.lookup(bm).context_window as number | undefined) || null
  })

const dict_or_empty = (value: unknown): Dict => (isDict(value) ? value : {})

export const model_changes = (config: Dict, model: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const options = py_or(field(config, "model_options"), {})
    let changed: Dict
    if (!truthy(options)) {
      const window = field(dict_or_empty(py_or(field(config, "model_defaults"), {})), "context_window")
      changed = { context_window: py_or(window, yield* context_window(model)) }
    } else {
      const defaults = dict_or_empty(py_or(field(config, "model_defaults"), {}))
      changed = Object.fromEntries(
        ["context_window", "max_output_tokens", "image_max_bytes", "request_extra", "service_tier"].map((k) => [
          k,
          field(defaults, k)
        ])
      )
      changed.reasoning_effort = Object.hasOwn(defaults, "reasoning_effort")
        ? defaults.reasoning_effort
        : DEFAULT_CONFIG.reasoning_effort
      const own = isDict(options) ? dict_or_empty(py_or(field(options, model), {})) : {}
      for (const [k, v] of Object.entries(own)) if (v !== null) changed[k] = v
      if (!truthy(field(changed, "context_window"))) changed.context_window = yield* context_window(model)
    }
    const effort = Object.hasOwn(changed, "reasoning_effort")
      ? changed.reasoning_effort
      : field(config, "reasoning_effort")
    const fitted = fit_effort(effort, yield* model_efforts({ ...config, ...changed }, model))
    if (!py_eq(fitted, effort)) changed.reasoning_effort = fitted
    return changed
  })

export const save_setting = (key: string, value: unknown): Effect.Effect<void, SettingsError, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    yield* _settings_lock
    const data = yield* read_settings
    data[key] = value
    sync_connection(data)
    yield* write_settings(data)
  }))

export const credentials_problem = (cfg: Dict): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const name = py_str(py_or(field(cfg, "provider"), providers.RESPONSES))
    const prov = providers.get(name)
    if (name === providers.COPILOT) {
      if (!(yield* copilot.available)) return copilot.INSTALL
      return (yield* copilot.ready) ? null : "Not signed in with GitHub Copilot. Run `freehand login copilot`."
    }
    const mode = py_str(py_or(field(cfg, "auth"), "auto"))
    const env = py_str(py_or(providers.key_env(cfg, prov), ""))
    if (mode === "google") return yield* auth.google_problem
    if (mode === "none" || name === providers.CHAT) return null
    if (rstrip(py_str(py_or(field(cfg, "api_base"), prov.api_base)), "/") !== rstrip(prov.api_base, "/")) return null
    if (name === providers.RESPONSES && (mode === "auto" || mode === "chatgpt")) {
      const store = yield* auth.Store.make()
      if (yield* Effect.orDie(store.has_login())) return null
    }
    if ((mode === "auto" || mode === "api_key") && (yield* providers.api_key(env || null))) return null
    if (name === providers.ANTHROPIC) {
      return `No Anthropic API key. Save one with \`freehand login anthropic\`, or set ${env}.\n` +
        "(Claude subscriptions cannot be used; Claude models need an API key.)"
    }
    if (mode === "chatgpt") return "Not signed in with ChatGPT. Run `freehand login`."
    return "Not signed in. One of these sets Freehand up:\n" +
      "  freehand login             sign in with ChatGPT (uses your Plus or Pro plan)\n" +
      `  freehand login openai      save an OpenAI API key (or set ${env})\n` +
      "  freehand login anthropic   save an Anthropic API key and use Claude models"
  })

export const refresh_models = (
  token: string,
  api_base: string,
  provider: string = providers.RESPONSES,
  timeout = 60
): Effect.Effect<Array<Dict>, auth.HTTPError | auth.RequestFailed, FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    let models: Array<Dict>
    if (provider === providers.ANTHROPIC) {
      models = yield* anthropic_models(token, api_base, timeout)
    } else {
    const data = dict_or_empty(yield* auth.get_json(`${rstrip(api_base, "/")}/models`, token, timeout))
    const listed = field(data, "models")
    models = truthy(listed) && Array.isArray(listed)
      ? listed.filter(isDict)
      : (Array.isArray(data.data) ? data.data : []).filter(isDict).map((m) => ({
        slug: field(m, "id"),
        display_name: py_or(field(m, "name"), field(m, "display_name")),
        context_window: [
          field(m, "context_window"),
          field(m, "context_length"),
          field(m, "max_model_len"),
          field(m, "input_token_limit"),
          field(dict_or_empty(py_or(field(m, "top_provider"), {})), "context_length")
        ].find(truthy) ?? field(dict_or_empty(py_or(field(m, "top_provider"), {})), "context_length")
      }))
    }
    const home = yield* auth.home
    yield* Effect.scoped(Effect.gen(function*() {
      yield* _settings_lock
      const previous = yield* models_cache
      const known = dict_or_empty(py_or(field(previous, "models"), {}))
      for (const m of models) {
        if (!truthy(field(m, "slug"))) continue
        const slug = py_str(m.slug)
        const prev = dict_or_empty(known[slug])
        const merged: Dict = { ...prev }
        for (const k of ["display_name", "context_window", "visibility", "input_modalities"]) {
          if (field(m, k) !== null) merged[k] = m[k]
        }
        known[slug] = merged
      }
      const cache: Dict = { fetched: float_((yield* Clock.currentTimeMillis) / 1000), models: known }
      if (truthy(field(previous, "efforts"))) cache.efforts = previous.efforts
      yield* _atomic_write_json(path_join(home, "models.json"), cache)
    }))
    return models
  })

const anthropic_models = (
  token: string,
  api_base: string,
  timeout: number
): Effect.Effect<Array<Dict>, auth.HTTPError | auth.RequestFailed, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* providers.anthropic_client(token, api_base, auth.USER_AGENT)
    const base = api_base.endsWith("/") ? api_base : `${api_base}/`
    const http = yield* HttpClient.HttpClient
    const response = yield* http.execute(
      HttpClientRequest.get(`${base}v1/models?limit=1000`).pipe(HttpClientRequest.setHeaders(client.headers))
    ).pipe(Effect.mapError(() => new auth.RequestFailed({ exception: "APIConnectionError" })))
    const raw = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
    if (response.status < 200 || response.status >= 300) {
      return yield* new auth.HTTPError({ code: response.status, body: raw })
    }
    let data: unknown
    try {
      data = loads(raw)
    } catch {
      return yield* new auth.RequestFailed({ exception: "APIResponseValidationError" })
    }
    const listed = isDict(data) && Array.isArray(data.data) ? data.data : []
    return listed.filter(isDict).map((m) => ({
      slug: field(m, "id"),
      display_name: field(m, "display_name"),
      context_window: field(m, "max_input_tokens"),
      visibility: "list"
    }))
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(timeout),
      orElse: () => Effect.fail(new auth.RequestFailed({ exception: "APITimeoutError" }))
    })
  )

export const service_places = (service: string): Effect.Effect<Record<string, string>> =>
  Effect.gen(function*() {
    const preset = Object.hasOwn(SERVICES, service) ? SERVICES[service]! : {}
    const places: Record<string, string> = {}
    const vendor: Record<string, ReadonlyArray<string>> = {
      region: ["AWS_REGION", "AWS_DEFAULT_REGION"],
      project: ["GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GCLOUD_PROJECT"]
    }
    for (const [, place] of py_str(py_or(field(preset, "api_base"), "")).matchAll(/\{(\w+)\}/g)) {
      let value = ""
      for (const name of vendor[place!] ?? []) {
        const set = py_strip((yield* getenv(name)) ?? "")
        if (fullmatch(PLACES[place!]![0], set)) {
          value = set
          break
        }
      }
      places[place!] = value || py_str(py_or(field(preset, place!), ""))
    }
    return places
  })

const fullmatch = (pattern: RegExp, text: string): boolean => new RegExp(`^(?:${pattern.source})$`).test(text)

export const place_problem = (place: string, value: string): string | null => {
  const [pattern, what] = PLACES[place]!
  if (!value) return `Enter ${what}.`
  return fullmatch(pattern, value) ? null : `${py_repr(value)} is not ${what}.`
}

export class PlaceError extends Data.TaggedError("PlaceError")<{ readonly message: string }> {}

export const service_settings = (
  service: string,
  places: Record<string, string> | null = null,
  model: string | null = null
): Effect.Effect<Dict, PlaceError> =>
  Effect.gen(function*() {
    const preset = Object.hasOwn(SERVICES, service) ? SERVICES[service]! : {}
    if (!truthy(field(preset, "api_base"))) return {}
    let base = py_str(preset.api_base)
    for (const [place, offered] of Object.entries(yield* service_places(service))) {
      const value = py_strip(py_str(py_or(places?.[place], offered)))
      const problem = place_problem(place, value)
      if (problem) return yield* new PlaceError({ message: problem })
      base = base.replaceAll("{" + place + "}", value)
    }
    const out: Dict = { api_base: base }
    for (const k of ["api_key_env", "model", "auth"]) if (Object.hasOwn(preset, k)) out[k] = preset[k]
    if (model) out.model = model
    return out
  })

export const set_default_provider = (
  name: string,
  extra: Dict | null = null
): Effect.Effect<Array<string>, SettingsError | workbench.WorkbenchError, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    yield* _settings_lock
    const data = yield* read_settings
    const [updated, dropped] = yield* connections.switch_provider(data, name, extra ?? {})
    yield* write_settings(updated)
    return dropped
  }))

const is_num = (value: unknown): value is number => typeof value === "number"

export const sync_catalog = (
  url: string | null = null,
  timeout = 15.0
): Effect.Effect<number, auth.HTTPError | auth.RequestFailed, FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const settings = yield* load_settings
    const target = url !== null
      ? url
      : Object.hasOwn(settings, "model_catalog_url") ? settings.model_catalog_url : DEFAULT_CATALOG_URL
    if (!truthy(target)) return 0
    const raw = yield* auth.get_json(py_str(target), null, timeout)
    if (!isDict(raw)) return 0
    const updates: Record<string, Dict> = modelmetadata.build(raw)
    const efforts = modelmetadata.build_efforts(raw)
    for (const prov of Object.values(raw)) {
      const models = isDict(prov) ? prov.models : undefined
      if (!isDict(models)) continue
      for (const [slug, info] of Object.entries(models)) {
        if (!isDict(info)) continue
        const entry: Dict = {}
        if (truthy(field(info, "name"))) entry.display_name = py_str(info.name)
        const cost = isDict(info.cost) ? info.cost : null
        if (cost && is_num(cost.input) && is_num(cost.output)) {
          const inp = float_(cost.input / 1e6)
          const out = float_(cost.output / 1e6)
          const cr = float_((is_num(cost.cache_read) ? cost.cache_read : 0.0) / 1e6)
          const cw = is_num(cost.cache_write) ? float_(cost.cache_write / 1e6) : inp
          entry.pricing = { input: inp, cached_input: cr, cache_write: cw, output: out }
        }
        if (Object.keys(entry).length) {
          for (const key of new Set([slug, slug.slice(slug.lastIndexOf("/") + 1)])) {
            updates[key] = { ...updates[key], ...entry }
          }
        }
      }
    }
    if (!Object.keys(updates).length) return 0
    const home = yield* auth.home
    yield* Effect.scoped(Effect.gen(function*() {
      yield* _settings_lock
      const cache = yield* models_cache
      const known = isDict(cache.models) ? cache.models : {}
      for (const [slug, entry] of Object.entries(updates)) {
        const prev = isDict(known[slug]) ? known[slug] as Dict : {}
        known[slug] = { ...prev, ...entry }
      }
      const now = float_((yield* Clock.currentTimeMillis) / 1000)
      yield* _atomic_write_json(path_join(home, "models.json"), {
        fetched: now,
        catalog_synced: now,
        models: known,
        efforts: Object.keys(efforts).length ? efforts : py_or(field(cache, "efforts"), {})
      })
    }))
    return Object.keys(updates).length
  })

export const models_stale: Effect.Effect<boolean, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fetched = py_float(py_or(field(yield* models_cache, "fetched"), 0))
  return (yield* Clock.currentTimeMillis) / 1000 - fetched > MODELS_TTL_S
})

export const model_metadata = (
  model: string,
  cache: Dict | null = null
): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const known = cache ?? dict_or_empty(py_or(field(yield* models_cache, "models"), {}))
    const own = modelmetadata.lookup(model)
    const metadata = Object.keys(own).length ? own : modelmetadata.lookup(base_model(model))
    Object.assign(metadata, modelmetadata.clean(Object.hasOwn(known, model) ? known[model] : undefined))
    const window = yield* context_window(model, known)
    if (window) metadata.context_window = window
    return modelmetadata.clean(metadata)
  })

export const fork = (
  d: string,
  given: ReadonlyArray<Dict> | null = null,
  given_messages: ReadonlyArray<unknown> | null = null,
  rewind_users: number | null = null
): Effect.Effect<string, never, AgentServices | Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const is = (path: string, type: string) =>
      Effect.map(Effect.option(fs.stat(path)), (info) => Option.isSome(info) && info.value.type === type)
    const items = given ?? (yield* _transcript_items(d))
    const src = yield* info(d)
    const fresh = yield* create(py_str(py_or(field(src, "cwd"), yield* Cwd)), {
      interactive: truthy(field(src, "interactive", true)),
      project: project_path(src) !== null
    })
    for (const name of ["config.json", "prompt.md", "snapshots.json"]) {
      if (yield* is(path_join(d, name), "File")) {
        yield* fs.copyFile(path_join(d, name), path_join(fresh, name)).pipe(Effect.orDie)
      }
    }
    for (const name of ["images", "snapshots.git"]) {
      if (yield* is(path_join(d, name), "Directory")) {
        yield* fs.copy(path_join(d, name), path_join(fresh, name)).pipe(Effect.orDie)
      }
    }
    yield* fs.makeDirectory(path_join(fresh, "log"), { recursive: true }).pipe(Effect.orDie)
    const journal = path_join(d, "log/journal.jsonl")
    if (yield* is(journal, "File")) {
      yield* fs.copyFile(journal, path_join(fresh, "log/journal.jsonl")).pipe(Effect.orDie)
    }
    const saved = yield* read_json(path_join(d, ".state/meta.json"))
    const meta = isDict(saved) ? saved : {}
    if (rewind_users !== null) {
      const line = dumps({
        ts: float_(round_((yield* Clock.currentTimeMillis) / 1000, 3)),
        turn: field(meta, "turn", 0),
        kind: "rewind",
        users: rewind_users
      }) + "\n"
      yield* fs.writeFileString(path_join(fresh, "log/journal.jsonl"), line, { flag: "a" }).pipe(Effect.orDie)
    }
    let messages = given_messages
    if (messages === null) {
      const found = yield* read_json(path_join(d, "messages.json"))
      messages = Array.isArray(found) ? found : []
    }
    yield* _atomic_write_json(path_join(fresh, "messages.json"), messages)
    yield* fs.makeDirectory(path_join(fresh, ".state"), { recursive: true }).pipe(Effect.orDie)
    yield* _atomic_write_json(path_join(fresh, ".state/meta.json"), { ...meta, status: "idle", finish_summary: null })
    const copy = yield* Agent.make(fresh)
    copy.log_to_stderr = false
    yield* copy.start()
    copy.items = [...items]
    yield* copy.save_transcript()
    yield* copy.save_meta()
    const title = py_str(py_or(field(src, "title"), "Untitled"))
    yield* set_title(fresh, title.endsWith("(branch)") ? title : `${title} (branch)`)
    return fresh
  })

export class TrashRefused extends Data.TaggedError("TrashRefused")<{ readonly message: string }> {}

export const trash = (d: string): Effect.Effect<string, TrashRefused, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(path_join(d, ".state"), { recursive: true }).pipe(Effect.orDie)
    yield* auth._take_lock(fs, path_join(d, ".state/session.pid"), Effect.fail(new TrashRefused({
      message: "the model is working in that session in another Freehand; stop it there first"
    })), false)
    return yield* _move_to_trash(d)
  }))

export const _move_to_trash = (d: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const name = d.slice(d.lastIndexOf("/") + 1)
    const parent = path_join(yield* auth.home, "trash")
    let target = path_join(parent, name)
    yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.orDie)
    if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) {
      target = path_join(parent, `${name}-${Math.floor((yield* Clock.currentTimeMillis) / 1000)}`)
    }
    const marker = path_join(d, TRASHED_AT)
    yield* fs.writeFile(marker, new Uint8Array(), { flag: "a" }).pipe(Effect.orDie)
    const now = new Date(yield* Clock.currentTimeMillis)
    yield* fs.utimes(marker, now, now).pipe(Effect.ignore)
    yield* fs.rename(d, target).pipe(Effect.orDie)
    return target
  })

export const export_markdown = (
  d: string,
  max_output_lines = 60
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const s = yield* info(d)
    const meta = isDict(s.meta) && truthy(s.meta) ? s.meta : {}
    let cfg: Dict = {}
    const config_text = yield* fs.readFileString(path_join(d, "config.json")).pipe(Effect.orElseSucceed(() => null))
    try {
      const parsed = config_text === null ? {} : loads(config_text)
      if (isDict(parsed)) cfg = parsed
    } catch {
      cfg = {}
    }
    const name = d.slice(d.lastIndexOf("/") + 1)
    const out = [
      `# ${py_str(py_or(field(s, "title"), name))}`,
      "",
      `Freehand session \`${name}\` · ${py_str(field(s, "cwd"))} · ` +
        `${py_str(Object.hasOwn(cfg, "provider") ? cfg.provider : "openai-responses")} ` +
        `${py_str(field(cfg, "model"))} · ` +
        `started ${py_str(field(s, "created"))}`,
      ""
    ]
    const fence = "````"
    let open_console = false
    const known = yield* exporter._known_calls(d)
    const calls = new Map<string, Dict>()
    for (const [key, value] of known) if (isDict(value)) calls.set(key, value)
    const text = yield* fs.readFileString(path_join(d, "log/journal.jsonl")).pipe(Effect.orElseSucceed(() => ""))
    for (const raw of splitlines(text)) {
      let ev: unknown
      try {
        ev = loads(raw)
      } catch {
        continue
      }
      if (!isDict(ev)) continue
      const kind = field(ev, "kind")
      if (open_console && ["user", "assistant", "tool_call", "transcript_edit", "interrupt"].includes(kind as string)) {
        out.push(fence, "")
        open_console = false
      }
      if (kind === "user" && !truthy(field(ev, "context_only"))) {
        const said = exporter.user_text(py_str(field(ev, "text", "")))
        out.push("## You" + (truthy(field(ev, "queued")) ? " (queued while the model worked)" : ""), "", said, "")
      } else if (kind === "user") {
        out.push("## You (shared)", "", `${fence}text`, py_str(field(ev, "text", "")), fence, "")
      } else if (kind === "assistant" && truthy(field(ev, "text"))) {
        out.push("## Model", "", py_str(ev.text), "")
      } else if (kind === "tool_call") {
        const args = exporter._args(py_str(py_or(field(ev, "args"), "")), calls)
        if (field(ev, "tool") === "bash") {
          out.push(`${fence}console`, `$ ${py_str(field(args, "command", ""))}`)
          open_console = true
        } else if (field(ev, "tool") === "apply_patch") {
          out.push(`${fence}diff`, py_strip(py_str(field(args, "patch", ""))), fence, "")
        } else if (field(ev, "tool") === "finish") {
          out.push(`**Finished:** ${py_str(field(args, "summary", ""))}`, "")
        } else {
          out.push(`\`${py_str(field(ev, "tool"))}\` ${dumps(args)}`, "")
        }
      } else if (kind === "tool_result" && field(ev, "tool") === "bash") {
        if (!open_console) out.push(`${fence}console`)
        let output = ""
        const read = yield* fs.readFile(py_str(field(ev, "output"))).pipe(Effect.orElseSucceed(() => null))
        if (read !== null) {
          const whole = utf8_decode(read, "replace")
          const cut = whole.indexOf("\n")
          output = cut >= 0 ? whole.slice(cut + 1) : whole
        }
        let body = splitlines(output.replace(/\n+$/, ""))
        if (body.length > max_output_lines) {
          const half = Math.floor(max_output_lines / 2)
          body = [...body.slice(0, half), `… ${body.length - max_output_lines} lines …`,
            ...body.slice(body.length - (Math.floor(-max_output_lines / 2) * -1))]
        }
        const status = truthy(field(ev, "killed")) ? "killed (timeout)" : `exit ${py_str(field(ev, "exit_code"))}`
        out.push(...body, `[${status}, ${py_str(field(ev, "duration_s"))}s]`, fence, "")
        open_console = false
      } else if (kind === "transcript_edit" && truthy(field(ev, "viewed"))) {
        out.push(`> ◉ The model viewed ${ui.viewed_note(ev.viewed as Array<Dict>)}`, "")
      } else if (kind === "transcript_edit") {
        const who = field(ev, "when") === "between turns" ? "You edited" : "The model edited"
        const note = ui.edit_note({ ...ev, before: field(ev, "items_before"), after: field(ev, "items_after") })
        out.push(`> ↺ ${who} the context: ${note}`, "")
      } else if (kind === "interrupt") {
        out.push("> ⏹ interrupted", "")
      }
    }
    if (open_console) out.push(fence, "")
    if (truthy(meta)) {
      const m = meta
      const get = (k: string) => Object.hasOwn(m, k) ? m[k] : 0
      const cached = truthy(field(m, "input_tokens"))
        ? 100 * py_float(get("cached_tokens")) / py_float(m.input_tokens)
        : 0
      const cost = (Object.hasOwn(m, "cost_known") ? truthy(m.cost_known) : true)
        ? `$${format_fixed(py_float(get("cost_usd")), 2)} at API prices`
        : "cost unknown"
      out.push("---", "", `${py_str(get("model_calls"))} model calls · ` +
        `${py_str(get("tool_calls"))} tool calls · input ` +
        `${group_thousands(py_int(get("input_tokens")))} tokens (${format_fixed(cached, 0)}% cached) · output ` +
        `${group_thousands(py_int(get("output_tokens")))} · ` + cost, "")
    }
    return out.join("\n")
  })

export const new_config = (
  cwd: string,
  options: { readonly interactive: boolean; readonly overrides?: Dict | null }
): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const overrides = options.overrides ?? {}
    const settings = yield* load_settings
    let gw = settings.gateway
    gw = isDict(gw) && truthy(gw.api_base) ? gw : null
    if (truthy(field(overrides, "provider"))) gw = null
    let route: Dict | null = null
    if (gw !== null) {
      const model = py_str(py_or(field(overrides, "model"), py_or(field(settings, "model"), DEFAULT_MODEL)))
      route = { model, ...gateway_route(model, gw as Dict) }
    }
    const name = py_str(
      py_or(field(route ?? {}, "provider"), py_or(field(overrides, "provider"), py_or(field(settings, "provider"),
        providers.RESPONSES)))
    )
    const prov = providers.get(name)
    const config: Dict = {
      provider: name,
      model: Object.hasOwn(DEFAULT_MODELS, name) ? DEFAULT_MODELS[name] : null,
      reasoning_effort: DEFAULT_CONFIG.reasoning_effort,
      workdir: cwd,
      auth: "auto",
      api_key_env: null,
      retry_budget_s: RETRY_BUDGET_S
    }
    if (prov.api_base) config.api_base = prov.api_base
    const same = route !== null || py_eq(py_or(field(settings, "provider"), providers.RESPONSES), name)
    for (const [k, v] of Object.entries(settings)) {
      if (USER_SETTINGS.includes(k) && (same || !PROVIDER_SETTINGS.includes(k))) config[k] = v
    }
    Object.assign(config, route ?? {})
    if (options.interactive) {
      config.max_turns = null
      config.reasoning_summary = "auto"
      if (!Object.hasOwn(config, "progress_updates")) config.progress_updates = true
    }
    config.gateway = gw
    config.connection_id = py_or(field(settings, "active_connection"), "current")
    config.model_defaults = Object.fromEntries(
      ["reasoning_effort", "context_window", "max_output_tokens", "image_max_bytes", "request_extra", "service_tier"]
        .map((k) => [k, Object.hasOwn(overrides, k) ? overrides[k] : field(config, k)])
    )
    const model = py_str(py_or(field(overrides, "model"), py_or(field(config, "model"), "")))
    Object.assign(config, yield* model_changes(config, model))
    Object.assign(config, overrides)
    if (!Object.hasOwn(config, "context_window")) {
      config.context_window = truthy(field(config, "model")) ? yield* context_window(py_str(config.model)) : null
    }
    config.reasoning_effort = fit_effort(field(config, "reasoning_effort"), yield* model_efforts(config))
    config.api_key_env = providers.key_env(config, providers.get(field(config, "provider")))
    return config
  })

export const create = (
  cwd: string | null,
  options: {
    readonly interactive: boolean
    readonly overrides?: Dict | null
    readonly project?: boolean
    readonly worktree?: Dict | null
    readonly web?: boolean
  }
): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    let project = options.project ?? true
    const millis = yield* Clock.currentTimeMillis
    const sid = strftime("%Y%m%d-%H%M%S", millis) + "-" + crypto.randomUUID().replaceAll("-", "").slice(0, 6)
    const d = path_join(yield* sessions_dir, sid)
    yield* fs.makeDirectory(parent_of(d), { recursive: true }).pipe(Effect.orDie)
    yield* fs.makeDirectory(d).pipe(Effect.orDie)
    let folder: string
    if (cwd === null) {
      project = false
      folder = yield* resolve(path_join(path_join(yield* auth.home, "workspaces"), sid))
      yield* fs.makeDirectory(folder, { recursive: true }).pipe(Effect.orDie)
    } else {
      folder = cwd
    }
    const prompt = PROMPT + (options.web ? DISPLAY_NOTE : "")
    yield* fs.writeFileString(path_join(d, "prompt.md"), prompt + (options.interactive ? INTERACTIVE_NOTE : ""))
      .pipe(Effect.orDie)
    const config = yield* new_config(folder, { interactive: options.interactive, overrides: options.overrides ?? null })
    const worktree = options.worktree ?? null
    const trusted_in = worktree !== null ? py_str(worktree.project) : folder
    if (!Object.hasOwn(config, "project_instructions")) {
      config.project_instructions = project ? (yield* trust(trusted_in)) === true : false
    }
    if (!project) {
      config.workdir = folder
      config.project_instructions = false
    }
    yield* fs.writeFileString(path_join(d, "config.json"), dumps(config, { indent: 1 }) + "\n").pipe(Effect.orDie)
    const info: Dict = {
      id: sid,
      cwd: folder,
      project: project ? folder : null,
      created: strftime("%Y-%m-%dT%H:%M:%S%z", millis),
      interactive: options.interactive
    }
    if (worktree !== null && project) {
      info.project = py_str(worktree.project)
      info.worktree = Object.fromEntries(["branch", "base"].map((k) => [k, py_str(py_or(field(worktree, k), ""))]))
    }
    yield* fs.writeFileString(path_join(d, "session.json"), dumps(info, { indent: 1 }) + "\n").pipe(Effect.orDie)
    return d
  })

const mtime = (path: string): Effect.Effect<number, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(path).pipe(Effect.orDie)
    return (Option.getOrUndefined(info.mtime)?.getTime() ?? 0) / 1000
  })

export const project_path = (info: Dict): string | null => {
  const value = Object.hasOwn(info, "project") ? info.project : field(info, "cwd")
  return value === null || value === undefined ? null : py_str(value)
}

export const info = (d: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const data = yield* read_json(path_join(d, "session.json"))
    if (!isDict(data)) return {}
    const raw_meta = yield* read_json(path_join(d, ".state/meta.json"))
    const meta = isDict(raw_meta) ? raw_meta : {}
    data.turns = field(meta, "turn", 0)
    data.updated = Object.keys(meta).length
      ? yield* mtime(path_join(d, ".state/meta.json"))
      : yield* mtime(path_join(d, "session.json"))
    const records = yield* read_json(path_join(d, "messages.json"))
    let asked = 0.0
    let has_messages = false
    if (Array.isArray(records)) {
      const last = records.at(-1)
      if (records.length === 0) {
        has_messages = false
      } else if (isDict(last) && Object.hasOwn(last, "time")) {
        try {
          asked = py_float(last.time)
          has_messages = true
        } catch {
          asked = 0.0
        }
      }
    }
    data.asked = asked || data.updated
    data.has_messages = has_messages
    data.title = py_or(field(data, "title"), yield* first_user_text(d))
    data.path = d
    data.meta = meta
    return data
  })

export const _transcript_items = (d: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(read_json(path_join(d, "transcript.json")), (data) => {
    const items = isDict(data) ? data.items : data
    return Array.isArray(items) ? items.filter(isDict) : []
  })

export const first_user_text = (d: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.map(_transcript_items(d), (items) => {
    for (const it of items) {
      if (it.role !== "user") continue
      const content = py_or(field(it, "content"), [])
      let text = ""
      if (typeof content === "string") text = content
      else if (Array.isArray(content)) {
        text = content.filter((c) => isDict(c) && typeof c.text === "string").map((c) => (c as Dict).text).join("")
      }
      const cut = text.lastIndexOf("</context>")
      text = py_strip(cut >= 0 ? text.slice(cut + "</context>".length) : text)
      return text ? clip_title(splitlines(text)[0]!) : ""
    }
    return ""
  })

export const clip_title = (line: string, limit = 80): string => {
  const chars = Array.from(line)
  if (chars.length <= limit) return line
  let cut = chars.slice(0, limit - 1)
  const space = cut.lastIndexOf(" ")
  if (space > Math.floor(limit / 2)) cut = cut.slice(0, space)
  return cut.join("").replace(/[ ,;:-]+$/, "") + "…"
}

const children = (root: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))
    const out: Array<string> = []
    for (const name of names) {
      const stat = yield* Effect.option(fs.stat(path_join(root, name)))
      if (Option.isSome(stat) && stat.value.type === "Directory") out.push(path_join(root, name))
    }
    return out
  })

export const all_sessions: Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const found: Array<Dict> = []
  for (const d of yield* Effect.flatMap(sessions_dir, children)) {
    if (yield* fs.exists(path_join(d, "session.json")).pipe(Effect.orElseSucceed(() => false))) {
      found.push(yield* info(d))
    }
  }
  return found.filter((s) => truthy(field(s, "turns")) || truthy(field(s, "has_messages")))
    .map((s, i) => [s, i] as const).sort(([a, i], [b, j]) => (b.asked as number) - (a.asked as number) || i - j)
    .map(([s]) => s)
})

export const set_title = (d: string, title: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = path_join(d, "session.json")
    const data = loads(utf8_decode(yield* fs.readFile(path).pipe(Effect.orDie)))
    if (!isDict(data)) throw new TypeError("'list' object does not support item assignment")
    data.title = title
    yield* _atomic_write_json(path, data)
  })

export const TITLE_PROMPT = "You name conversations. Given the start of one, reply with a title for it and nothing " +
  "else: at most six words, in the language the person writes in, without quotes, Markdown or a full stop. Do not " +
  "call a tool."

export const auto_titles: Effect.Effect<boolean, never, FileSystem.FileSystem> = Effect.map(
  load_settings,
  (settings) => field(settings, "session_titles", "auto") !== "off"
)

const titled = (d: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.map(read_json(path_join(d, "session.json")), (data) => isDict(data) && truthy(field(data, "title")))

const strip_chars = (text: string, chars: string): string => {
  let start = 0
  while (start < text.length && chars.includes(text[start]!)) start++
  return rstrip(text.slice(start), chars)
}

export const clean_title = (reply: string): string => {
  let line = splitlines(py_strip(reply ?? "")).find((x) => py_strip(x)) ?? ""
  for (let i = 0; i < 2; i++) {
    line = py_strip(strip_chars(py_strip(strip_chars(py_strip(line), "#")), "*_`\"'“”‘’「」『』"))
    line = line.replace(/^(title|标题)\s*[:：]\s*/i, "")
  }
  return Array.from(py_strip(rstrip(line, ".。!！"))).slice(0, 80).join("")
}

export const auto_title = (d: string): Effect.Effect<string | null, never, AgentServices> =>
  Effect.gen(function*() {
    if (yield* titled(d)) return null
    const entries = yield* exporter.timeline(d)
    const asked = py_strip(py_str(entries.find((e) => e.kind === "user" && !truthy(field(e, "queued")))?.text ?? ""))
    const said = py_strip(py_str(entries.find((e) => e.kind === "assistant")?.text ?? ""))
    if (!asked) return null
    const fs = yield* FileSystem.FileSystem
    const config = loads(utf8_decode(yield* fs.readFile(path_join(d, "config.json")).pipe(Effect.orDie)))
    const cfg: Dict = isDict(config) ? config : {}
    const answer = yield* Effect.scoped(Effect.gen(function*() {
      const td = yield* fs.makeTempDirectoryScoped({ prefix: "freehand-title-" })
      const h = path_join(td, "title")
      yield* fs.makeDirectory(h)
      Object.assign(cfg, { workdir: td, reasoning_effort: "low", max_turns: 1, status_line: false,
        progress_updates: false })
      yield* fs.writeFileString(path_join(h, "config.json"), dumps(cfg))
      yield* fs.writeFileString(path_join(h, "prompt.md"), TITLE_PROMPT)
      const agent = yield* Agent.make(h)
      agent.log_to_stderr = false
      yield* agent.start()
      const text = `The person wrote:\n${py_head(asked, 2000)}` +
        (said ? `\n\nThe reply began:\n${py_head(said, 1000)}` : "")
      agent.items = [agent.provider.user([{ type: "input_text", text }])]
      const [, calls, reply] = agent.provider.digest(yield* agent.call_model(), false)
      return [calls, reply] as const
    })).pipe(Effect.catchCause(() => Effect.succeed(null)))
    if (answer === null) return null
    const title = clean_title(answer[1])
    if (!title || answer[0].length || (yield* titled(d))) return null
    yield* set_title(d, title)
    return title
  })

export const save_session_setting = (
  config: Dict,
  key: string,
  value: unknown
): Effect.Effect<void, SettingsError, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    yield* _settings_lock
    const data = yield* read_settings
    if (truthy(field(data, "active_connection")) && !py_eq(field(config, "connection_id"), data.active_connection)) {
      return
    }
    if (!py_equal(field(config, "gateway"), field(data, "gateway"))) return
    if (!truthy(field(config, "gateway")) && !py_equal(connections.identity(config), connections.identity(data))) return
    data[key] = value
    sync_connection(data)
    yield* write_settings(data)
  }))

export const find = (prefix: string): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.map(Effect.flatMap(sessions_dir, children), (dirs) => {
    const matches = dirs.filter((d) => name_of(d).startsWith(prefix))
    return matches.length === 1 ? matches[0]! : null
  })

export const for_cwd = (
  cwd: string,
  interactive_only = true
): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const found: Array<Dict> = []
    for (const d of yield* Effect.flatMap(sessions_dir, children)) found.push(yield* info(d))
    return found.filter((s) =>
      py_eq(field(s, "cwd"), cwd) && (truthy(field(s, "turns")) || truthy(field(s, "has_messages"))) &&
      (truthy(field(s, "interactive")) || !interactive_only)
    ).map((s, i) => [s, i] as const).sort(([a, i], [b, j]) => (b.asked as number) - (a.asked as number) || i - j)
      .map(([s]) => s)
  })

export const git_root = (cwd: string): Effect.Effect<string | null, never, Services> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(GIT[0], [...GIT.slice(1), "rev-parse", "--show-toplevel"], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe"
      })
    )
    const [out, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Effect.andThen(Stream.runDrain(handle.stderr), handle.exitCode)
    ], { concurrency: "unbounded" })
    const text = py_strip(out)
    return code === 0 && text ? pure_path(text) : null
  })).pipe(
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.map(Option.getOrNull),
    Effect.catch(() => Effect.succeed(null))
  )

export const project_key = (cwd: string): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const resolved = yield* resolve(cwd)
    return (yield* git_root(resolved)) ?? resolved
  })

export const trust = (cwd: string): Effect.Effect<boolean | null, never, Services> =>
  Effect.gen(function*() {
    const projects = (yield* load_settings).projects
    const level = isDict(projects) ? field(projects, yield* project_key(cwd)) : null
    if (typeof level !== "string") return null
    return level === "trusted" ? true : level === "untrusted" ? false : null
  })

export const set_trust = (cwd: string, trusted: boolean): Effect.Effect<void, SettingsError, Services> =>
  Effect.scoped(Effect.gen(function*() {
    yield* _settings_lock
    const data = yield* read_settings
    const projects: Dict = isDict(data.projects) ? { ...data.projects } : {}
    projects[yield* project_key(cwd)] = trusted ? "trusted" : "untrusted"
    data.projects = projects
    yield* write_settings(data)
  }))

const is_file = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    return Option.isSome(info) && info.value.type === "File"
  })

export const project_files = (cwd: string): Effect.Effect<Array<string>, never, Services> =>
  Effect.gen(function*() {
    const here = yield* resolve(cwd)
    const root = (yield* git_root(here)) ?? here
    const dirs = [here]
    for (let p = here; p !== "/";) {
      p = parent_of(p)
      if (root === p || p.startsWith(root === "/" ? "/" : root + "/")) dirs.push(p)
    }
    const found: Array<string> = []
    for (const d of dirs.reverse()) {
      for (const name of PROJECT_FILES) {
        if (yield* is_file(path_join(d, name))) {
          found.push(path_join(d, name))
          break
        }
      }
    }
    return found
  })

const mac_version: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  read_optional("/System/Library/CoreServices/SystemVersion.plist"),
  (raw) => /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(raw ? utf8_decode(raw) : "")?.[1] ?? ""
)

export const environment = (cwd: string): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const system = type()
    const os_name = system === "Darwin" ? `macOS ${yield* mac_version}` : `${system} ${release()}`
    const shell = name_of(pure_path(py_or(yield* getenv("SHELL"), "sh") as string))
    const lines = [
      `cwd: ${cwd}`,
      `os: ${os_name} (${machine()})`,
      `shell: ${shell} (commands run in bash -lc)`,
      `date: ${strftime("%Y-%m-%d", yield* Clock.currentTimeMillis)}`
    ]
    const root = yield* git_root(cwd)
    if (root !== null) lines.push(`git repository: ${root}`)
    return lines.join("\n")
  })

export const user_file: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const f = path_join(yield* auth.home, "AGENTS.md")
  return (yield* is_file(f)) ? f : null
})

export const front_matter = (text: string): Record<string, string> => {
  const lines = splitlines(text)
  if (!lines.length || py_strip(lines[0]!) !== "---") return {}
  const out: Record<string, string> = {}
  let key: string | null = null
  for (const line of lines.slice(1)) {
    if (py_strip(line) === "---") break
    if (key !== null && (line.startsWith(" ") || line.startsWith("\t"))) {
      out[key] = py_strip(out[key] + " " + py_strip(line))
      continue
    }
    const sep = line.indexOf(":")
    if (sep < 0) continue
    const name = line.slice(0, sep)
    if (!py_strip(name) || name.replace(/^\s+/, "").startsWith("#")) continue
    key = py_strip(name)
    const value = py_strip(line.slice(sep + 1))
    out[key] = [">", "|", ">-", "|-"].includes(value) ? "" : value.replace(/^["']+|["']+$/g, "")
  }
  return out
}

export const skill_dirs = (cwd: string, project = true): Effect.Effect<Array<string>, never, Services> =>
  Effect.gen(function*() {
    const dirs = [path_join(yield* auth.home, "skills")]
    if (project) {
      const here = yield* resolve(cwd)
      const bases = [...new Set([(yield* git_root(here)) ?? here, here])]
      for (const base of bases) dirs.push(path_join(base, ".agents/skills"), path_join(base, ".freehand/skills"))
    }
    return dirs
  })

const code_point_order = (a: string, b: string): number => {
  const x = Array.from(a)
  const y = Array.from(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!
    if (d !== 0) return d
  }
  return x.length - y.length
}

export const skills = (cwd: string, project = true): Effect.Effect<Array<Dict>, never, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const found = new Map<string, Dict>()
    for (const root of yield* skill_dirs(cwd, project)) {
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))
      const files: Array<string> = []
      for (const name of names) {
        const f = path_join(path_join(root, name), "SKILL.md")
        if (yield* fs.exists(f).pipe(Effect.orElseSucceed(() => false))) files.push(f)
      }
      for (const f of files.sort(code_point_order)) {
        const raw = yield* Effect.option(fs.readFile(f))
        if (Option.isNone(raw)) continue
        const meta = front_matter(py_head(utf8_decode(raw.value, "replace"), 8000))
        const name = meta.name || name_of(parent_of(f))
        found.set(name, {
          name,
          description: py_head(py_split(meta.description ?? "").join(" "), 500),
          path: f,
          model_invocation: _model_invocation(meta["disable-model-invocation"] ?? null)
        })
      }
    }
    return [...found.values()]
  })

export const _model_invocation = (value: string | null): boolean =>
  !["true", "yes", "1"].includes(py_strip(value ?? "").toLowerCase())

export const own_command: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const found = yield* which("freehand")
  if (found !== null) {
    const real = yield* fs.realPath(found).pipe(Effect.orElseSucceed(() => found))
    if (parent_of(real) === parent_of(process.execPath)) return "freehand"
  }
  if (Bun.isStandaloneExecutable) return shlex_quote(process.execPath)
  return `${shlex_quote(process.execPath)} ${shlex_quote(path_join(import.meta.dirname, "cli.ts"))}`
})

export const own_argv = (): Array<string> =>
  Bun.isStandaloneExecutable ? [process.execPath] : [process.execPath, path_join(import.meta.dirname, "cli.ts")]

export type Launch = (
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string; readonly log?: string }
) => Effect.Effect<void, unknown, Services>

const launch_own: Launch = (args, options = {}) =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const output = options.log === undefined
      ? "ignore"
      : yield* descriptor(yield* fs.open(options.log, { flag: "a", mode: 0o600 }))
    const [command, ...prefix] = own_argv()
    const handle = yield* spawner.spawn(ChildProcess.make(command!, [...prefix, ...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: yield* environ,
      extendEnv: false,
      detached: true,
      stdin: "ignore",
      stdout: output,
      stderr: output
    }))
    yield* handle.unref
  }))

export const Launcher = Context.Reference<Launch>("freehand/session/Launcher", { defaultValue: () => launch_own })

export const context_block = (
  cwd: string,
  options: { readonly max_chars?: number; readonly project?: boolean; readonly mcp_names?: Array<string> | null } =
    {}
): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const max_chars = options.max_chars ?? 40000
    const project = options.project ?? true
    const parts = [`<environment>\n${yield* environment(cwd)}\n</environment>`]
    const mine = yield* user_file
    const files: Array<readonly [string, string]> = [
      ...(mine !== null ? [[mine, "user_instructions"] as const] : []),
      ...(project ? yield* project_files(cwd) : []).map((f) => [f, "project_instructions"] as const)
    ]
    for (const [f, tag] of files) {
      let text = utf8_decode(yield* fs.readFile(f).pipe(Effect.orDie), "replace")
      if (py_len(text) > max_chars) text = py_head(text, max_chars) + `\n…[truncated; full file: ${f}]`
      parts.push(`<${tag} path="${f}">\n${py_strip(text)}\n</${tag}>`)
    }
    const listed = (yield* skills(cwd, project)).filter((s) => s.model_invocation)
    if (listed.length) {
      const rows = listed.map((s) => `- ${py_str(s.name)}: ${py_str(s.description)} (${py_str(s.path)})`).join("\n")
      parts.push("<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a " +
        `file when your task matches its description.\n${rows}\n</skills>`)
    }
    const names = options.mcp_names ?? Object.keys(mcp.servers(yield* load_settings))
    if (names.length) parts.push(mcp.note(names, (yield* own_command) + " mcp"))
    return "<context>\n" + parts.join("\n") + "\n</context>\n\n"
  })
