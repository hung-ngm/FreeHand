import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient"
import * as BunPath from "@effect/platform-bun/BunPath"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunStdio from "@effect/platform-bun/BunStdio"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { Base64 } from "effect/encoding"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as Pull from "effect/Pull"
import * as Random from "effect/Random"
import * as Result from "effect/Result"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Runtime from "effect/Runtime"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import { version } from "../../../package.json"
import * as _auth from "./auth.ts"
import * as _trace from "./calltrace.ts"
import * as _compaction from "./compaction.ts"
import * as _progress from "./progress.ts"
import * as _providers from "./providers.ts"
import {
  b64decode,
  type Dict,
  dict_of,
  dict_set,
  dict_update,
  dumps,
  environ,
  exception_text,
  field,
  float_,
  format_fixed,
  format_g,
  getenv,
  getpwuid,
  group_thousands,
  int_from_bytes,
  is_number,
  isDict,
  json_error,
  json_prefix,
  loads,
  loads_utf8,
  path_join,
  pure_path,
  py_eq,
  py_error,
  py_float,
  py_head,
  py_in,
  py_int,
  py_iter,
  py_len,
  py_or,
  py_repr,
  py_str,
  py_strip,
  py_tail,
  read_text,
  round_,
  rstrip,
  signal_number,
  truthy,
  type_name,
  urlparse_hostname,
  urlsplit,
  utf8_decode,
  utf8_encode,
  which
} from "./pycompat.ts"
import * as _shellenv from "./shellenv.ts"
import * as _wsclient from "./wsclient.ts"

export const StreamFailure = _providers.StreamFailure
export const StreamInterrupted = _providers.StreamInterrupted
export const iter_sse = _providers.iter_sse
export const image_mime = _providers.image_mime

export const VERSION: string = version
export const RETRY_DELAY_S = 0.2
export const CONNECTION_RETRY_DELAY_S = 5.0
export const NON_RETRYABLE_CODES: ReadonlySet<unknown> = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
  "insufficient_quota",
  "quota_exceeded",
  "usage_limit_reached",
  "billing_hard_limit_reached",
  "invalid_api_key",
  "authentication_error",
  "permission_error",
  "invalid_request_error",
  "context_length_exceeded",
  "model_not_found",
  "content_policy_violation"
])
export const USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"
export const H: Effect.Effect<string> = Effect.map(
  getenv("FREEHAND_SESSION"),
  (value) => pure_path(value ?? "/freehand")
)

const _per_million = (inp: number, cached: number, write: number, out: number): Dict => ({
  input: inp / 1e6,
  cached_input: cached / 1e6,
  cache_write: write / 1e6,
  output: out / 1e6
})

export const LONG_CONTEXT_ABOVE = 272_000
export const PRICING: Record<string, Dict> = {
  "gpt-6.2-astra": { ..._per_million(8, 0.40, 10, 40), long: _per_million(16, 0.80, 20, 60) },
  "gpt-6.2-sol": { ..._per_million(2, 0.10, 2.50, 10), long: _per_million(4, 0.20, 5, 15) },
  "gpt-6.1-sol": { ..._per_million(2, 0.10, 2.50, 10), long: _per_million(4, 0.20, 5, 15) },
  "gpt-6.1-terra": { ..._per_million(1, 0.05, 1.25, 5), long: _per_million(2, 0.10, 2.50, 7.50) },
  "gpt-6-astra": { ..._per_million(10, 1, 12.50, 50), long: _per_million(20, 2, 25, 75) },
  "gpt-6-sol": { ..._per_million(2, 0.20, 2.50, 10), long: _per_million(4, 0.40, 5, 15) },
  "gpt-6-luna": { ..._per_million(0.10, 0.01, 0.125, 0.50), long: _per_million(0.20, 0.02, 0.25, 0.75) },
  "gpt-5.6-sol": { ..._per_million(4, 0.40, 5, 20), long: _per_million(8, 0.80, 10, 30) },
  "gpt-5.6-terra": { ..._per_million(2, 0.20, 2.50, 12), long: _per_million(4, 0.40, 5, 18) },
  "gpt-5.6-luna": { ..._per_million(0.20, 0.02, 0.25, 1.20), long: _per_million(0.40, 0.04, 0.50, 1.80) },
  "claude-fable-5-2": _per_million(8, 0.20, 10, 40),
  "claude-fable-5-1": _per_million(10, 0.25, 12.50, 50),
  "claude-fable-5": _per_million(10, 1, 12.50, 50),
  "claude-opus-5-5": _per_million(4, 0.20, 5, 20),
  "claude-opus-5": _per_million(5, 0.50, 6.25, 25),
  "claude-opus-4-8": _per_million(5, 0.50, 6.25, 25),
  "claude-opus-4-7": _per_million(5, 0.50, 6.25, 25),
  "claude-opus-4-6": _per_million(5, 0.50, 6.25, 25),
  "claude-sonnet-4-6": _per_million(3, 0.30, 3.75, 15),
  "claude-sonnet-5-5": _per_million(2, 0.20, 2.50, 10),
  "claude-sonnet-5": _per_million(2, 0.20, 2.50, 10),
  "claude-haiku-5-5": { ..._per_million(0.10, 0.01, 0.125, 0.50), long: _per_million(0.50, 0.05, 0.625, 2.50),
    long_above: 100_000 },
  "claude-haiku-4-5": _per_million(1, 0.10, 1.25, 5),
  "claude-sonnet-4-5": _per_million(3, 0.30, 3.75, 15),
  "claude-opus-4-5": _per_million(5, 0.50, 6.25, 25),
  "gemini-4-neon": _per_million(3.00, 0.15, 3.00, 15.00),
  "gemini-4-hydrogen": _per_million(1.50, 0.075, 1.50, 7.50),
  "gemini-4-carbon": _per_million(2.00, 0.10, 2.00, 10.00),
  "gemini-4-argon": _per_million(2.00, 0.10, 2.00, 10.00),
  "gemini-2.5-pro": { ..._per_million(1.25, 0.125, 1.25, 10), long: _per_million(2.50, 0.25, 2.50, 15),
    long_above: 200_000 },
  "gemini-2.5-flash": _per_million(0.30, 0.03, 0.30, 2.50),
  "gemini-2.5-flash-lite": _per_million(0.10, 0.01, 0.10, 0.40),
  "deepseek-v4-pro": _per_million(0.66, 0.022, 0.66, 1.98),
  "deepseek-v4.1-flash": _per_million(0.15, 0.003, 0.15, 0.60),
  "deepseek-v4-flash": _per_million(0.15, 0.003, 0.15, 0.60),
  "deepseek-chat": _per_million(0.28, 0.028, 0.28, 0.42),
  "deepseek-reasoner": _per_million(0.28, 0.028, 0.28, 0.42),
  "kimi-k3.1-pro": _per_million(2.00, 0.20, 2.00, 10.00),
  "kimi-k3": _per_million(2.00, 0.20, 3.00, 10.00),
  "kimi-k2.7-code": _per_million(0.60, 0.10, 0.60, 3.50),
  "kimi-k2.6": _per_million(0.60, 0.10, 0.60, 3.00),
  "qwen3.8-max": _per_million(2.00, 0.25, 2.50, 6.00),
  "qwen3.8-flash": _per_million(0.15, 0.016, 0.20, 0.47),
  "glm-5.3": _per_million(1.40, 0.26, 1.40, 4.40),
  "glm-5": _per_million(1.00, 0.20, 1.00, 3.20),
  "glm-4.7": _per_million(0.60, 0.11, 0.60, 2.20),
  "minimax-m3": { ..._per_million(0.30, 0.06, 0.30, 1.20), long: _per_million(0.60, 0.12, 0.60, 2.40),
    long_above: 512_000 },
  "minimax-m3.1-flash": _per_million(0.15, 0.015, 0.15, 0.60),
  "mistral-large-4": _per_million(0.70, 0.07, 0.70, 2.10),
  "gpt-oss-120b": _per_million(0.15, 0.075, 0.15, 0.60),
  "grok-4.7": { ..._per_million(2.00, 0.50, 2.00, 6.00), long: _per_million(4.00, 1.00, 4.00, 12.00),
    long_above: 200_000 },
  "grok-4": _per_million(3.00, 0.75, 3.00, 15.00),

}

export const cached_pricing = (model: string): Effect.Effect<Dict | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* fs.readFile(path_join(yield* _auth.home, "models.json")).pipe(Effect.option)
    if (Option.isNone(raw)) return null
    let data: unknown
    try {
      data = loads(read_text(raw.value))
    } catch {
      return null
    }
    const models = isDict(data) ? field(data, "models") : null
    if (!isDict(models)) return null
    const bm = base_model(model)
    for (const key of [model, bm, bm.toLowerCase()]) {
      const entry = field(models, key)
      if (isDict(entry) && isDict(field(entry, "pricing"))) return entry.pricing as Dict
    }
    return null
  })

const FAMILIES = ["claude-", "gemini-", "deepseek-", "kimi-", "qwen", "glm-", "minimax-", "grok-"]

export const base_model = (model: unknown): string => {
  const name = py_str(py_or(model, "")).split("@", 1)[0]!
  const slug = name.slice(name.lastIndexOf("/") + 1).split(":", 1)[0]!
  const low = slug.toLowerCase()
  if (Object.hasOwn(PRICING, low)) return low
  for (const fam of FAMILIES) {
    const i = low.indexOf(fam)
    if (i >= 0) return low.slice(i)
  }
  let best: string | null = null
  for (const key of Object.keys(PRICING)) {
    if (low.endsWith(`-${key}`) && (best === null || key.length > best.length)) best = key
  }
  return best ?? slug
}

export const DEFAULT_CONFIG: Dict = {
  model: "gpt-6-astra",
  api_base: "https://api.openai.com/v1",
  provider: "openai-responses",
  api_key_env: "OPENAI_API_KEY",
  auth: "auto",
  stream: true,
  prompt_cache_key: true,
  reasoning_effort: "high",
  reasoning_summary: null,
  service_tier: null,
  progress_updates: false,
  max_output_tokens: null,
  parallel_tool_calls: true,
  keep_reasoning_items: true,
  compaction: { ..._compaction.DEFAULTS },
  workdir: "/app",
  bash_timeout_s: 120,
  tool_output_max_chars: 40000,
  image_max_bytes: 4000000,
  status_line: true,
  max_turns: 1000,
  max_cost_usd: null,
  pricing_per_token: null,
  context_window: null,
  shell_environment_policy: null,
  send_reasoning: "auto",
  request_extra: null,
  accounts: null,
  retry_budget_s: null,
  request_max_retries: 4,
  stream_max_retries: 5,
  unbounded_connection_retries: true,
  stream_idle_timeout_ms: 300000,
  _doc: {
    model: "logical model name sent to the API (the proxy at api_base maps it to deployments)",
    api_base: "OpenAI-compatible Responses API base URL including the version; POST {api_base}/responses",
    provider: "openai-responses | anthropic | openai-chat: the API, and the native format of transcript.json",
    api_key_env: "environment variable holding the API key; unset = no key (e.g. behind a proxy)",
    auth:
      "auto | chatgpt | api_key | google | none: auto uses the ChatGPT sign-in (`freehand login`) when there is " +
      "one, otherwise the API key from api_key_env, otherwise no Authorization header; google sends an access " +
      "token from the Google Cloud sign-in (Vertex AI)",
    stream: "stream responses as server-sent events; always on with a ChatGPT sign-in, which requires it",
    prompt_cache_key:
      "send the session ID as prompt_cache_key and as the session_id header, so the provider routes every turn of " +
      "the session to the same prompt cache",
    reasoning_effort: "low | medium | high: reasoning effort of every model call",
    reasoning_summary: "auto | concise | detailed: ask for reasoning summaries to show the person; null = none",
    service_tier: "openai-responses: processing tier sent unchanged, e.g. priority; null = omit the field",
    progress_updates: "progress instructions and bounded silence reminders; interactive sessions default to true",
    max_output_tokens: "cap on output tokens per model call; null = no cap",
    parallel_tool_calls: "whether the model may emit several tool calls in one turn (they run in order)",
    keep_reasoning_items: "keep encrypted reasoning items in the transcript (continuity of reasoning across turns)",
    workdir: "cwd of bash and the base for relative paths",
    bash_timeout_s: "default seconds before a bash command is killed (bash may pass timeout_s per call)",
    tool_output_max_chars:
      "a tool result longer than this is truncated in the middle in the transcript; the full text is saved under " +
      "log/outputs/",
    image_max_bytes: "largest image file attached from the person's message (pasted, dropped or named)",
    status_line: "append a one-line status (turn, context size, tokens, cost, elapsed) after every turn",
    max_turns: "maximum loop iterations per run or user message; null = unlimited",
    max_cost_usd: "the loop stops when the accumulated cost exceeds this; null = unlimited",
    pricing_per_token:
      "USD per token used for the cost shown to you: input, cached_input, output and optionally cache_write " +
      "(default: the input rate); null = the built-in price of the model (a gateway prefix such as gw- is " +
      "ignored), or no cost shown when the model is unknown",
    context_window: "the model's context window in tokens, shown to you in the status line; null = not shown",
    shell_environment_policy:
      "Subprocess env filter: inherit (all|core|none), ignore_default_excludes, exclude, include_only, set",
    send_reasoning: "openai-chat: auto | true | false: send earlier reasoning back where the model expects it",
    request_extra: "openai-chat: extra request fields for the service, e.g. {\"reasoning\": {\"effort\": \"high\"}}",
    retry_budget_s:
      "optional cap on accumulated retry waits per model call, excluding request time; null = use retry counts and " +
      "keep waiting for a lost network",
    request_max_retries: "HTTP request retries (0-100, default 4)",
    stream_max_retries: "stream reconnection retries per transport (0-100, default 5)",
    unbounded_connection_retries: "keep waiting for failed remote connections until cancelled",
    stream_idle_timeout_ms: "milliseconds without response data before reconnecting (default 300000)",
    accounts:
      "gateway prefix -> one account behind it, e.g. {\"gw-\": \"team-a\"}: gw-gpt-6-astra is requested as " +
      "gw/gpt-6-astra@team-a (LiteLLM deployment names); null = the gateway picks"
  }
}

export const tool_specs = (user = "root"): Array<Dict> => {
  const specs = _tool_specs(user)
  const params = specs[0]!.parameters as Dict
  const properties = params.properties as Dict
  properties.description = {
    type: "string",
    description:
      "Required: a clear, concise description of what this command does, in active voice and in the person's " +
      "language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not " +
      "internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this " +
      "description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief " +
      "(about 5–10 English words, or similarly concise in the person's language): ls → 'List files in current " +
      "directory'; git status → 'Show working tree status'; npm install → 'Install package dependencies'. For " +
      "commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they " +
      "do: find . -name '*.tmp' -delete → 'Find and delete temporary files recursively'; git reset --hard " +
      "origin/main → 'Discard all local changes and match remote main'; curl -s url | jq '.data[]' → 'Fetch JSON " +
      "from URL and extract data array elements'."
  }
  const required = params.required as Array<string>
  required.push("description")
  return specs
}

const _tool_specs = (user: string): Array<Dict> => [
  {
    type: "function",
    name: "bash",
    description:
      `Run a bash command (bash -lc) as ${user} in the workdir from config.json. Returns combined stdout+stderr and ` +
      "the exit code; the process group is killed after timeout_s seconds (default from config.json). For a job " +
      "that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_s: { type: "integer", description: "seconds before the command is killed" }
      },
      required: ["command"],
      additionalProperties: false
    }
  }
]

export const TOOLS: Array<Dict> = tool_specs("root")

export const now: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000)

export const sha = (data: Uint8Array): Effect.Effect<string, never, Digest.Digest> =>
  Effect.gen(function*() {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, data)
  })

const read_optional = (path: string): Effect.Effect<Uint8Array | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFile(path).pipe(
      Effect.catch((error) => error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.die(error))
    )
  })

export const read_json = (path: string, fallback: unknown): Effect.Effect<unknown, never, FileSystem.FileSystem> =>
  Effect.map(read_optional(path), (raw) => (raw === null ? fallback : loads_utf8(raw)))

const saved_items = (raw: Uint8Array): unknown => {
  const data = loads_utf8(raw)
  if (!isDict(data)) throw new TypeError(`'${type_name(data)}' object is not subscriptable`)
  if (!Object.hasOwn(data, "items")) throw py_error("KeyError", "'items'")
  return data.items
}

export const write_json = (path: string, data: unknown): Effect.Effect<Uint8Array, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = utf8_encode(dumps(data, { indent: 1, ensure_ascii: false }) + "\n")
    const tmp = `${path}.tmp`
    yield* fs.writeFile(tmp, raw).pipe(Effect.orDie)
    yield* fs.rename(tmp, path).pipe(Effect.orDie)
    return raw
  })

const RUNTIME_DIR = import.meta.dirname

const exception_str = (exc: unknown): string => (exc instanceof Error ? exc.message : py_str(exc))

const by_parts = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1
  }
  return a.length - b.length
}

export const src_hash = (src: string): Effect.Effect<string, never, FileSystem.FileSystem | Digest.Digest> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(src, { recursive: true }).pipe(Effect.orDie)
    const chunks: Array<Uint8Array> = []
    for (const parts of names.map((name) => name.split("/")).sort(by_parts)) {
      const name = parts.join("/")
      const p = path_join(src, name)
      const info = yield* Effect.option(fs.stat(p))
      if (parts.includes("__pycache__") || Option.getOrUndefined(info)?.type !== "File") continue
      chunks.push(utf8_encode(name), yield* fs.readFile(p).pipe(Effect.orDie))
    }
    return yield* sha(_providers.concat(chunks))
  })

const append = (path: string, text: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFile(path, utf8_encode(text), { flag: "a" }).pipe(Effect.orDie)
  })

const clock_text = (millis: number): string => {
  const date = new Date(millis)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":")
}

export const getuser: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  for (const name of ["LOGNAME", "USER", "LNAME", "USERNAME"]) {
    const value = yield* getenv(name)
    if (value) return value
  }
  const uid = process.getuid?.()
  const entry = uid === undefined ? null : yield* getpwuid(uid)
  return entry === null ? "the current user" : entry[0]!
})

export const plan_signs = (cfg: Dict): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (py_str(py_or(field(cfg, "provider"), _providers.RESPONSES)) !== _providers.RESPONSES) return false
    const mode = py_str(py_or(field(cfg, "auth"), "auto"))
    if (mode !== "auto") return mode === "chatgpt"
    const fallback = _providers.get(_providers.RESPONSES)
    const api_base = py_str(py_or(field(cfg, "api_base"), fallback.api_base))
    if (rstrip(api_base, "/") !== rstrip(fallback.api_base, "/")) return false
    const env = field(cfg, "api_key_env")
    if (truthy(env) && !py_eq(env, fallback.api_key_env) && (yield* _providers.api_key(py_str(env)))) return false
    return yield* Effect.orDie((yield* _auth.Store.make()).has_login())
  })

export const image_part = (data: Uint8Array): Dict | null => {
  const mime = image_mime(data)
  if (!mime) return null
  return { type: "input_image", image_url: `data:${mime};base64,${Base64.encode(data)}`, detail: "auto" }
}

export const REQUIRED_ARGS: Record<string, ReadonlyArray<string>> = { bash: ["command"] }
const CONTEXT_FULL = new RegExp(
  "context (length|window)|maximum context|prompt is too long|input token count.*exceeds|" +
    "exceeded the model's context size",
  "i"
)
export const NO_RESULT =
  "[harness] this tool call has no result: the agent process stopped before it returned"
export const UNPAIRED = new RegExp(
  "`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|" +
    "must be followed by tool messages responding to each|number of function response parts|" +
    "not the same number of function calls and responses",
  "i"
)

export const invalid_arguments = (name: unknown, args: unknown): string | null => {
  if (!isDict(args)) return `${py_str(name)}: arguments must be a JSON object; nothing was run`
  const required = Object.hasOwn(REQUIRED_ARGS, py_str(name)) ? REQUIRED_ARGS[py_str(name)]! : []
  const missing = required.filter((k) => typeof field(args, k) !== "string")
  if (missing.length > 0) {
    return `${py_str(name)}: missing or invalid argument(s) ${missing.join(", ")}; nothing was run. ` +
      `Received: ${py_head(dumps(args), 500)}`
  }
  const t = name === "bash" ? field(args, "timeout_s") : null
  if (t !== null && !(is_number(t) || (typeof t === "string" && /^\p{Nd}+$/u.test(py_strip(t))))) {
    return "bash: timeout_s must be a number of seconds; nothing was run"
  }
  return null
}

export const IMAGE_TOKENS_EST = 1500

const IMAGE_TYPES: ReadonlyArray<unknown> = ["input_image", "image", "image_url"]
const TEXT_TYPES: ReadonlyArray<unknown> = [null, "text", "input_text", "output_text"]
const VIEW_LABEL_CHARS = 400

export const text_size = (value: unknown): readonly [number, number] => {
  let images = 0
  const strip = (v: unknown): unknown => {
    if (isDict(v)) {
      if (py_in(field(v, "type"), IMAGE_TYPES)) {
        images += 1
        return { type: field(v, "type") }
      }
      const out: Dict = {}
      for (const [k, x] of Object.entries(v)) dict_set(out, k, strip(x))
      return out
    }
    if (Array.isArray(v)) return v.map(strip)
    return v
  }
  return [py_len(dumps(strip(value), { ensure_ascii: false })), images] as const
}

export const estimate_tokens = (
  t0: number,
  before: ReadonlyArray<unknown>,
  after: ReadonlyArray<unknown>
): readonly [number | null, number, number] => {
  const [b, bi] = text_size(before)
  const [a, ai] = text_size(after)
  if (!t0 || !b) return [null, bi, ai] as const
  const text = Math.max(t0 - bi * IMAGE_TOKENS_EST, 0)
  return [round_(text * a / b + ai * IMAGE_TOKENS_EST, 0), bi, ai] as const
}

export const image_payload = (part: Dict): string => {
  if (field(part, "type") === "image") {
    const src = dict_of(py_or(field(part, "source"), {}))
    return py_str(py_or(py_or(field(src, "data"), field(src, "url")), ""))
  }
  const url = field(part, "image_url")
  return py_str(py_or(isDict(url) ? field(url, "url") : url, ""))
}

export const image_size = (payload: string): Dict => {
  let b64 = payload
  if (payload.startsWith("data:")) {
    const at = payload.indexOf("base64,")
    if (at < 0) throw py_error("IndexError", "list index out of range")
    b64 = payload.slice(at + "base64,".length)
  }
  const out: Dict = { kb: Math.floor(Math.floor(py_len(b64) * 3 / 4) / 1024) }
  const prefix = py_head(b64, 87_384)
  const head = b64decode(prefix + "=".repeat((4 - (py_len(prefix) % 4)) % 4))
  if (head === null) return out
  const starts = (magic: ReadonlyArray<number>) => magic.every((byte, i) => head[i] === byte)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && head.length >= 24) {
    out.w = int_from_bytes(head.subarray(16, 20), "big")
    out.h = int_from_bytes(head.subarray(20, 24), "big")
  } else if (starts([...utf8_encode("GIF87a")]) || starts([...utf8_encode("GIF89a")])) {
    out.w = int_from_bytes(head.subarray(6, 8), "little")
    out.h = int_from_bytes(head.subarray(8, 10), "little")
  } else if (starts([0xff, 0xd8, 0xff])) {
    let i = 2
    while (i + 9 < head.length && head[i] === 0xff) {
      const marker = head[i + 1]!
      const length = int_from_bytes(head.subarray(i + 2, i + 4), "big")
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        out.h = int_from_bytes(head.subarray(i + 5, i + 7), "big")
        out.w = int_from_bytes(head.subarray(i + 7, i + 9), "big")
        break
      }
      i += 2 + length
    }
  }
  return out
}

type EditToken = readonly [string, string]

const _edit_tokens = (value: unknown, out: Array<EditToken>): void => {
  if (typeof value === "string") {
    out.push(["t", value])
  } else if (Array.isArray(value)) {
    for (const v of value) _edit_tokens(v, out)
  } else if (isDict(value)) {
    if (py_in(field(value, "type"), IMAGE_TYPES)) {
      out.push(["i", image_payload(value)])
    } else if (
      py_in(field(value, "type"), TEXT_TYPES) && typeof field(value, "text") === "string" &&
      !Object.hasOwn(value, "content")
    ) {
      out.push(["t", value.text as string])
    } else {
      const own: Dict = {}
      for (const [k, v] of Object.entries(value)) if (k !== "content") dict_set(own, k, v)
      const user = field(own, "role") === "user" && py_in(field(own, "type"), [null, "message"])
      out.push([user ? "u" : "o", dumps(own, { sort_keys: true, ensure_ascii: false })])
      _edit_tokens(field(value, "content"), out)
    }
  } else if (value !== null && value !== undefined) {
    out.push(["o", dumps(value)])
  }
}

export const viewed_images = (before: ReadonlyArray<unknown>, after: ReadonlyArray<unknown>): Array<Dict> | null => {
  const a: Array<EditToken> = []
  const b: Array<EditToken> = []
  _edit_tokens(before, a)
  _edit_tokens(after, b)
  const had = new Set(a.filter(([k]) => k === "i").map(([, d]) => d))
  const added = b.filter(([k, d]) => k === "i" && !had.has(d)).map(([, d]) => d)
  if (added.length === 0) return null
  const rest_a = a.filter(([k]) => k !== "i")
  const rest_b = b.filter(([k]) => k !== "i")
  let i = 0
  let label = 0
  for (const t of rest_b) {
    if (i < rest_a.length && t[0] === rest_a[i]![0] && t[1] === rest_a[i]![1]) {
      i += 1
    } else if (t[0] === "t") {
      label += py_len(t[1])
    } else if (t[0] !== "u") {
      return null
    }
  }
  if (i < rest_a.length || label > VIEW_LABEL_CHARS) return null
  return added.map(image_size)
}

export const truncate_middle = (text: string, limit: number, full_path: string | null): string => {
  const size = py_len(text)
  if (limit <= 0 || size <= limit) return text
  const head = Math.floor(limit / 2)
  const tail = limit - head
  const removed = size - head - tail
  const where = full_path ? `; full output: ${full_path}` : ""
  return py_head(text, head) + `\n…[${removed} chars truncated${where}]…\n` + py_tail(text, tail)
}

export class ModelError extends Data.TaggedError("ModelError")<{ readonly status: number; readonly body: string }> {
  readonly code: unknown = _auth.error_code(this.body)
  retried_s = 0

  override get message(): string {
    return this.status ? `HTTP ${this.status}: ${py_head(this.body, 2000)}` : py_head(this.body, 2000)
  }

  rejects_transcript_edit(): boolean {
    if (this.status === 400) return true
    if (this.status === 422) {
      const message = error_detail(this.body)
      return /\b(?:messages|input)(?:\[\d+\]|\.\d+)(?:\.content)?(?=\s|:|$)/i.test(message) &&
        /\b(?:missing field|invalid type|unknown variant|unknown field)\b/i.test(message)
    }
    if (this.status !== 200 || !(this.code === "validation_error" || this.code === "invalid_request_error")) {
      return false
    }
    const message = error_detail(this.body)
    return message.toLowerCase().includes("no tool call found for function call output") || UNPAIRED.test(message)
  }
}

export const image_input_error = (body: string): boolean =>
  new RegExp(
    "input_image image_url normalization error|\\binvalid_image(?:_[a-z]+)?\\b|" +
      "\\binvalid image\\b|\\bimage data\\b.*\\b(?:invalid|valid image|decode)\\b",
    "i"
  ).test(body)

export const _connection_problem = (
  exc: _providers.NetworkError | _providers.StreamInterrupted | _auth.AuthError | null
): string => {
  if (exc === null) return "no answer"
  return Match.valueTags(exc, {
    AuthError: (error) => error.message,
    StreamInterrupted: () => "the connection was cut before the reply was finished",
    NetworkError: (error) => {
      switch (error.kind) {
        case "timeout":
          return "the service did not answer in time"
        case "stalled":
          return `the service did not answer in time (${error.text})`
        case "refused":
          return "the connection was refused (is the service running at that address?)"
        case "dns":
          return "the service's address could not be found (DNS); check the network or api_base"
        case "closed":
          return `the connection failed (RemoteDisconnected: ${error.text})`
        case "reset":
          return `the connection failed (ConnectionResetError: ${error.text})`
        case "connection":
          return `the connection failed (ConnectionError: ${error.text})`
        default:
          return `could not reach the service: ${error.text}`
      }
    }
  })
}

const NETWORK_ERROR_TYPES: Record<_providers.NetworkError["kind"], string> = {
  refused: "URLError",
  dns: "URLError",
  unreachable: "URLError",
  certificate: "URLError",
  other: "URLError",
  timeout: "TimeoutError",
  stalled: "StreamStalled",
  closed: "RemoteDisconnected",
  reset: "ConnectionResetError",
  connection: "ConnectionError"
}

const outcome = (error_type: string, error: string, status: number | null = null, code: string | null = null) => ({
  error_type,
  status,
  code,
  error
})

const failed = (cause: Cause.Cause<_providers.SendError>, interruption: string): Dict => {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error)) {
    return Match.valueTags(error.value, {
      HTTPStatusError: (exc) => outcome(exc._tag, exc.body || exc.message, exc.status),
      StreamFailure: (exc) => outcome(exc._tag, exc.body || exc.message, null, exc.code),
      StreamInterrupted: (exc) => outcome(exc._tag, exc.message),
      JSONDecodeError: (exc) => outcome(exc._tag, exc.message),
      NetworkError: (exc) => {
        const type = NETWORK_ERROR_TYPES[exc.kind]
        return outcome(type, type === "URLError" ? `<urlopen error ${exc.text}>` : exc.text)
      }
    })
  }
  const defect = Cause.findDefect(cause)
  if (Result.isFailure(defect)) return outcome(interruption, "")
  return outcome(defect.success instanceof Error ? defect.success.name : "Exception", exception_str(defect.success))
}

export const LOCAL_REFUSED_TRIES = 3

export const refused_here = (exc: _providers.NetworkError, api_base: unknown): boolean => {
  const refused = exc.kind === "refused" || /connection refused|errno 61|errno 111/.test(exc.text.toLowerCase())
  const host = (urlparse_hostname(py_str(py_or(api_base, ""))) ?? "").toLowerCase()
  return refused && (["localhost", "::1", "0.0.0.0"].includes(host) || host.startsWith("127."))
}

export const error_detail = (body: string): string => {
  const text = py_strip(body || "")
  let data: unknown
  try {
    data = loads(text)
  } catch {
    data = null
  }
  if (Array.isArray(data) && data.length > 0) data = data[0]
  if (isDict(data)) {
    const inner = field(data, "error", data)
    if (typeof inner === "string") return _innermost(inner)
    if (isDict(inner)) {
      for (const key of ["message", "detail", "error_description"]) {
        const value = field(inner, key)
        if (typeof value === "string" && py_strip(value)) return _innermost(value)
      }
    }
    const detail = field(data, "detail")
    if (typeof detail === "string") return _innermost(detail)
  }
  const title = /<title>(.*?)<\/title>/is.exec(text)
  if (title) return py_head(py_strip(title[1]!), 200)
  return py_head(py_strip(text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")), 400) || "no details"
}

const _innermost = (message: string): string => {
  const start = message.indexOf("{")
  if (start >= 0) {
    let inner: unknown
    try {
      inner = json_prefix(message.slice(start))
    } catch {
      inner = null
    }
    if (isDict(inner) || Array.isArray(inner)) {
      const deeper = error_detail(dumps(inner))
      if (deeper !== "no details" && !deeper.startsWith("{")) return deeper
    }
  }
  return py_head(py_strip(message.replace(/\s+/g, " ")), 400)
}

export const retry_delay = (attempt: number): Effect.Effect<number> =>
  Effect.map(Random.nextBetween(0.9, 1.1), (jitter) => RETRY_DELAY_S * 2 ** Math.min(attempt, 32) * jitter)

export const connection_failure = (exc: _providers.NetworkError): boolean =>
  ["refused", "dns", "unreachable", "closed", "reset", "connection"].includes(exc.kind)

export class SessionBusy extends Data.TaggedError("SessionBusy")<{ readonly message: string }> {}

export class SwitchRefused extends Data.TaggedError("SwitchRefused")<{ readonly message: string }> {}

class SummaryFailed extends Data.TaggedError("SummaryFailed")<{ readonly message: string }> {}

const REQUEST_EXTRA_OWNED = [
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "messages",
  "input",
  "system",
  "instructions",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "response_format",
  "text"
]

interface Retry {
  readonly attempt: number
  readonly wait: number
}

const counted = <In>(
  wait: (attempt: number, input: In) => Effect.Effect<number>,
  limit: number | null = null
): Schedule.Schedule<Retry, In> =>
  Schedule.fromStepWithMetadata(Effect.succeed(
    (meta: Schedule.InputMetadata<In>): Pull.Pull<[Retry, Duration.Duration], never, Retry> => {
      const attempt = meta.attempt - 1
      if (limit !== null && attempt >= limit) return Cause.done({ attempt, wait: 0 })
      return Effect.map(wait(attempt, meta.input), (seconds) => [{ attempt, wait: seconds }, Duration.zero])
    }
  ))

const retry_budget = (limit: number): Schedule.Schedule<Retry, number | null> =>
  counted((attempt, advice) => advice !== null ? Effect.succeed(advice) : retry_delay(attempt), limit)

const connection_backoff: Schedule.Schedule<Retry, unknown> = counted((attempt) =>
  Effect.succeed(Math.min(CONNECTION_RETRY_DELAY_S * 2 ** Math.min(attempt, 4), 60.0))
)

const one_unreadable_reply: Schedule.Schedule<number> = Schedule.recurs(1)

const next_retry = <Out, In>(
  step: (input: In) => Pull.Pull<Schedule.Metadata<Out, In>, never, Out>,
  input: In
): Effect.Effect<Out | null> =>
  step(input).pipe(Effect.map((meta) => meta.output), Pull.catchDone(() => Effect.succeed(null)))

const interrupts_first = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.catchCauseIf(
    effect,
    (cause) => Cause.hasInterrupts(cause) && Cause.hasFails(cause),
    (cause) => Effect.failCause(Cause.fromReasons(cause.reasons.filter(Cause.isInterruptReason)))
  )

export const exit_code = (status: ChildProcessSpawner.ExitStatus): number =>
  status._tag === "Exited" ? status.code : -signal_number(status.signal)

const read_range = (
  file: FileSystem.File,
  position: number,
  size: number
): Effect.Effect<Uint8Array, PlatformError.PlatformError> =>
  Effect.gen(function*() {
    const chunks: Array<Uint8Array> = []
    let done = 0
    while (done < size) {
      const chunk = yield* file.readAlloc(size - done, { position: BigInt(position + done) })
      if (Option.isNone(chunk) || chunk.value.length === 0) break
      chunks.push(chunk.value)
      done += chunk.value.length
    }
    const out = new Uint8Array(done)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  })

const read_output = (outfile: string): Effect.Effect<Uint8Array, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* fs.open(outfile, { flag: "r" })
    const size = Number((yield* file.stat).size)
    if (size <= 4_000_000) return yield* read_range(file, 0, size)
    const head = yield* read_range(file, 0, 2_000_000)
    const marker = utf8_encode(`\n…[${size - 4_000_000} bytes omitted here; full output: ${outfile}]…\n`)
    const tail = yield* read_range(file, size - 2_000_000, 2_000_000)
    const out = new Uint8Array(head.length + marker.length + tail.length)
    out.set(head, 0)
    out.set(marker, head.length)
    out.set(tail, head.length + marker.length)
    return out
  }))

export const descriptor = (file: FileSystem.File): Effect.Effect<number> =>
  Predicate.hasProperty(file, "fd") && typeof file.fd === "number"
    ? Effect.succeed(file.fd)
    : Effect.die(new Error("the file system gives no descriptor for the command's output file"))

export type ToolServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

type Gave = ModelError | _providers.NetworkError | _providers.StreamInterrupted | _auth.AuthError | null
type CallError = _providers.SendError | ModelError | _auth.AuthError | _auth.NeedLogin

interface SignIn {
  force_refresh: boolean
  refreshed: boolean
}

type Listener = (kind: string, data: Dict) => void

export class Agent implements _providers.SendAgent, _compaction.CompactionAgent {
  readonly user_agent: string = `freehand/${VERSION}`
  readonly h: string
  readonly log_dir: string
  readonly state_dir: string
  readonly out_dir: string
  cfg: Dict = { ...DEFAULT_CONFIG }
  prompt = ""
  items: Array<Dict> = []
  transcript_sha = ""
  saved_len = 0
  saved_bytes = 0
  edited_pending = false
  context_est: number | null = null
  notes: Array<string> = []
  state_loaded = false
  meta: Dict
  stream_listener: Listener | null = null
  _pending_summaries: Array<string> = []
  _inbox: Array<readonly [string, Array<Dict>]> = []
  _cancel = false
  readonly trace: _trace.Trace
  _req: number | null = null
  _summary = ""
  _compacting = false
  _summary_request: _compaction.SummaryRequest | null = null
  request_ends: Array<number> = []
  observer: Listener | null = null
  tools_gate: Deferred.Deferred<void> | null = null
  pre_bash_hook: ((command: string) => Effect.Effect<string | null, never, ToolServices>) | null = null
  post_bash_hook:
    | ((command: string, exit_code: number, duration_s: number) => Effect.Effect<void, never, ToolServices>)
    | null = null
  log_to_stderr = true
  interruption = "Cancelled"
  readonly user: string
  provider: _providers.Provider = _providers.get(null)
  _no_stream_options = false
  _response_started = false
  _retry_waited = 0
  _steer: _providers.Steer | null = null
  steerable = false
  _ws_off = false
  _last_transport: string | null = null
  login_hint = "`freehand login`"

  constructor(root: string, t0: number, session_id: string, user: string, trace: _trace.Trace) {
    this.h = root
    this.log_dir = path_join(root, "log")
    this.state_dir = path_join(root, ".state")
    this.out_dir = path_join(this.log_dir, "outputs")
    this.meta = {
      turn: 0,
      t0: float_(t0),
      status: "running",
      finish_summary: null,
      model_calls: 0,
      input_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cost_usd: float_(0),
      last_context_tokens: 0,
      model_latency_s: float_(0),
      throttle_waits: 0,
      throttle_wait_s: float_(0),
      tool_calls: 0,
      bash_calls: 0,
      patches: 0,
      images: 0,
      restarts: 0,
      crashes: 0,
      transcript_edits: 0,
      config_reloads: 0,
      prompt_reloads: 0,
      src_hash: "",
      transcript_sha: "",
      version: VERSION,
      cost_known: true,
      session_id,
      auth: null
    }
    this.trace = trace
    this.user = user
  }

  out_path(k: number): string {
    return path_join(this.out_dir, `t${String(this.meta.turn).padStart(3, "0")}_c${k}.txt`)
  }

  tool_bash(args: Dict, k: number): Effect.Effect<string, PlatformError.PlatformError, ToolServices> {
    return Effect.gen({ self: this }, function*() {
      if (this.tools_gate !== null) yield* Deferred.await(this.tools_gate)
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const cmd = py_str(py_or(field(args, "command"), ""))
      const given = field(args, "timeout_s")
      const raw_timeout = given !== null ? given : py_or(field(this.cfg, "bash_timeout_s"), 120)
      let seconds: number
      try {
        seconds = py_float(raw_timeout)
      } catch {
        seconds = Number.NaN
      }
      if (Number.isNaN(seconds)) {
        return `bash: timeout_s must be a number of seconds, got ${py_head(dumps(raw_timeout), 200)}; ` +
          "the command was not run"
      }
      if (!Number.isFinite(seconds)) throw py_error("OverflowError", "cannot convert float infinity to integer")
      const timeout = py_int(seconds)
      if (timeout < 1 || timeout > 86400) {
        return `bash: timeout_s must be between 1 and 86400 seconds, got ${timeout}; the command was not run`
      }
      const cwd = py_str(py_or(field(this.cfg, "workdir"), "/app"))
      yield* fs.makeDirectory(cwd, { recursive: true })
      const outfile = this.out_path(k)
      const env = _shellenv.filter_env(yield* environ, field(this.cfg, "shell_environment_policy"))
      env.FREEHAND_SESSION = this.h
      if (this.pre_bash_hook) {
        const blocked = yield* this.pre_bash_hook(cmd)
        if (blocked) return `bash: blocked by hook: ${blocked}`
      }
      const t1 = yield* now
      const shell = (yield* which("bash")) ?? (yield* which("sh")) ?? "bash"
      const prefix = `$ ${cmd}\n`
      yield* fs.writeFile(outfile, utf8_encode(prefix))
      const [rc, killed] = yield* Effect.scoped(Effect.gen(function*() {
        const fd = yield* descriptor(yield* fs.open(outfile, { flag: "a" }))
        const handle = yield* spawner.spawn(
          ChildProcess.make(shell, ["-lc", cmd], { cwd, env, stdin: "ignore", stdout: fd, stderr: fd })
        )
        yield* handle.unref
        const kill = Effect.ignore(Effect.try(() => globalThis.process.kill(-handle.pid, "SIGKILL")))
        const status = yield* handle.exitStatus.pipe(
          Effect.timeoutOption(Duration.seconds(timeout)),
          Effect.onInterrupt(() => Effect.andThen(kill, Effect.ignore(handle.exitStatus)))
        )
        if (Option.isSome(status)) return [exit_code(status.value), false] as const
        yield* kill
        return [exit_code(yield* handle.exitStatus), true] as const
      }))
      const dur = (yield* now) - t1
      if (this.post_bash_hook) {
        yield* Effect.ignore(Effect.catchDefect(this.post_bash_hook(cmd, rc, dur), () => Effect.void))
      }
      let text = utf8_decode(yield* read_output(outfile), "replace")
      if (text.startsWith(prefix)) text = text.slice(prefix.length)
      this.meta.bash_calls = (this.meta.bash_calls as number) + 1
      yield* this.journal("tool_result", {
        tool: "bash",
        exit_code: rc,
        killed,
        duration_s: float_(round_(dur, 1)),
        chars: py_len(text),
        output: outfile
      })
      const shown = truncate_middle(text, py_int(py_or(field(this.cfg, "tool_output_max_chars"), 40000)), outfile)
      const tail = killed ? `[killed after ${timeout}s timeout]` : `[exit ${rc}, ${format_fixed(dur, 1)}s]`
      return (py_strip(shown) ? rstrip(shown, "\n") + "\n" : "") + tail
    })
  }

  static make(root?: string): Effect.Effect<Agent, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const h = root ?? (yield* H)
      const fs = yield* FileSystem.FileSystem
      for (const d of [path_join(h, "log"), path_join(h, ".state"), path_join(h, "log/outputs")]) {
        yield* fs.makeDirectory(d, { recursive: true }).pipe(Effect.orDie)
      }
      const user = yield* getuser
      const trace = yield* _trace.Trace.open(_trace.trace_dir(h))
      return new Agent(h, yield* now, crypto.randomUUID().replaceAll("-", ""), user, trace)
    })
  }

  get tools(): Array<Dict> {
    return tool_specs(this.user)
  }

  log(msg: string): Effect.Effect<void, never, FileSystem.FileSystem | Stdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      const line = `${clock_text(yield* Clock.currentTimeMillis)} ${msg}`
      yield* append(path_join(this.log_dir, "harness.log"), line + "\n")
      if (this.log_to_stderr) {
        const stdio = yield* Stdio.Stdio
        yield* Stream.run(Stream.make(line + "\n"), stdio.stderr()).pipe(Effect.orDie)
      }
      this.observe("log", { message: msg })
    })
  }

  observe(kind: string, data: Dict): void {
    if (this.observer) {
      try {
        this.observer(kind, data)
      } catch {
        return
      }
    }
  }

  reset_cancel(): void {
    this._cancel = false
  }

  cancel(): void {
    this._cancel = true
  }

  queue_message(text: string, images: ReadonlyArray<Dict> = []): Effect.Effect<void> {
    return Effect.suspend(() => {
      this._inbox.push([text, [...images]])
      const steer = this._inbox.some(([, parts]) => parts.length > 0) ? null : this._steer
      return steer === null ? Effect.void : Effect.asVoid(steer(text))
    })
  }

  steered(texts: ReadonlyArray<string>): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      for (const text of texts) {
        const at = this._inbox.findIndex(([queued, images]) => queued === text && images.length === 0)
        if (at >= 0) this._inbox.splice(at, 1)
      }
      for (const text of texts) {
        yield* this.journal("user", { text, queued: true, steered: true })
        this.observe("delivered", { text, steered: true })
      }
    })
  }

  unqueue(text: string): boolean {
    for (let i = this._inbox.length - 1; i >= 0; i--) {
      const [queued, images] = this._inbox[i]!
      if (queued === text) {
        if (this._steer !== null && images.length === 0) return false
        this._inbox.splice(i, 1)
        return true
      }
    }
    return false
  }

  take_pending(limit: number | null = null): Array<readonly [string, Array<Dict>]> {
    return this._inbox.splice(0, limit ?? this._inbox.length)
  }

  take_inbox(): Array<string> {
    return this.take_pending().map(([text]) => text)
  }

  _on_stream(kind: string, data: Dict): void {
    if (this._compacting) return
    if (kind === "response.reasoning_summary_text.delta") {
      this._summary += py_str(py_or(field(data, "delta"), ""))
    } else if (kind === "response.reasoning_summary_part.done" && this._summary) {
      this.trace.queue_note(this._req, "summary", { text: this._summary })
      this._pending_summaries.push(py_head(this._summary, 20000))
      this._summary = ""
    }
    if (this.stream_listener) this.stream_listener(kind, data)
    this.observe("stream", { event: kind, data })
  }

  journal(kind: string, fields: Dict = {}): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const rec: Dict = { ts: float_(round_(yield* now, 3)), turn: this.meta.turn, kind }
      dict_update(rec, fields)
      yield* append(path_join(this.log_dir, "journal.jsonl"), dumps(rec, { ensure_ascii: false }) + "\n")
    })
  }

  load_config(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const p = path_join(this.h, "config.json")
      const raw = (yield* read_optional(p)) ?? (yield* write_json(p, DEFAULT_CONFIG))
      let data: Dict
      try {
        const parsed = loads_utf8(raw)
        if (!isDict(parsed)) throw new Error("config.json must be a JSON object")
        _compaction.validate(field(parsed, "compaction"))
        if (Object.hasOwn(parsed, "progress_updates") && typeof parsed.progress_updates !== "boolean") {
          throw new Error("progress_updates must be true or false")
        }
        data = parsed
      } catch (exc) {
        this.notes.push(
          `[harness] config.json is not valid JSON (${exception_str(exc)}); the previous settings stay in effect.`
        )
        return
      }
      const cfg: Dict = { ...DEFAULT_CONFIG }
      dict_update(cfg, data)
      if (!truthy(field(data, "api_key_env"))) cfg.api_key_env = null
      this.cfg = cfg
    })
  }

  load_prompt(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const p = path_join(this.h, "prompt.md")
      let raw = yield* read_optional(p)
      if (raw === null) {
        raw = utf8_encode("You are a coding agent.\n")
        yield* fs.writeFile(p, raw).pipe(Effect.orDie)
      }
      const transcript = path_join(this.h, "transcript.json")
      this.prompt = utf8_decode(raw)
        .replaceAll("{transcript_path}", () => transcript)
        .replaceAll("{image_part}", () => this.provider.image_part)
      if (field(this.cfg, "progress_updates") === true) this.prompt += _progress.PROMPT
    })
  }

  switch_api(
    model: string,
    provider: string,
    settings: Dict = {}
  ): Effect.Effect<void, SwitchRefused, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      yield* this.load_transcript_if_edited("between turns")
      const old = this.provider.name
      const items = _providers.convert(this.items, old, provider)
      if (items === null) {
        return yield* new SwitchRefused({
          message: `a session cannot move from ${old} to ${provider}; start a new one with /new`
        })
      }
      const before = this.items.length
      const previous = field(this.cfg, "model")
      this.items = items
      dict_set(this.cfg, "model", model)
      dict_set(this.cfg, "provider", provider)
      dict_update(this.cfg, settings)
      if (this.provider.close) yield* this.provider.close
      this.provider = _providers.get(provider)
      yield* this.load_prompt()
      this.request_ends = []
      this.edited_pending = false
      if (before) {
        const format = Object.hasOwn(_providers.FORMAT_NAMES, provider) ? _providers.FORMAT_NAMES[provider] : provider
        this.notes.push(
          `[harness] the person switched the model from ${py_str(previous)} to ${model}. ` +
            `${path_join(this.h, "transcript.json")} was converted to the ` +
            `${format} API format; earlier reasoning could ` +
            "not be carried over."
        )
        yield* this.journal("api_switch", {
          model,
          before: old,
          after: provider,
          items_before: before,
          items_after: items.length
        })
        yield* this.save_transcript()
        yield* this.save_meta()
      }
    })
  }

  append_note(text: string): void {
    this.provider.add_note(this, text)
  }

  flush_notes(): void {
    if (this.notes.length > 0) {
      this.append_note(this.notes.join("\n"))
      this.notes = []
    }
  }

  repair_tool_pairs(): Effect.Effect<number, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const added = this.provider.pair_calls(this.items, NO_RESULT)
      if (added) {
        this.notes.push(
          `[harness] ${added} tool call(s) had no result because the agent process stopped ` +
            "before they returned; each got an error result. Re-run them if still needed."
        )
        yield* this.journal("tool_result_repair", { added })
        yield* this.save_transcript()
        yield* this.save_meta()
      }
      return added
    })
  }

  handle_refusal(resp: Dict): Effect.Effect<string | null, never, FileSystem.FileSystem | Stdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      let details = field(resp, "refusal")
      const output = field(resp, "output")
      if (details === null && Array.isArray(output)) {
        for (const item of output) {
          const entry = dict_of(item)
          if (
            field(entry, "type") === "message" &&
            py_iter(py_or(field(entry, "content"), [])).some((part) => field(dict_of(part), "type") === "refusal")
          ) {
            details = { type: "refusal" }
            break
          }
        }
      }
      if (details === null) return null
      const category = isDict(details) ? field(details, "category") : null
      const discarded_blocks = py_iter(py_or(output, [])).length
      yield* this.journal("refusal", { details, discarded_blocks })
      yield* this.trace.note(this._req, "refusal", { category, discarded_blocks })
      yield* this.log(
        `classifier refusal [${py_str(py_or(category, "unknown"))}] on ${py_str(field(this.cfg, "model"))}: stopped`
      )
      return "the model's safety classifier declined this turn" + (truthy(category) ? ` (${py_str(category)})` : "") +
        "; nothing from that response was kept or run"
    })
  }

  save_transcript(good = true): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      this.meta.transcript_edit_pending = this.edited_pending
      const transcript = path_join(this.h, "transcript.json")
      const raw = yield* write_json(transcript, { items: this.items })
      this.saved_bytes = raw.length
      this.transcript_sha = yield* sha(raw)
      this.saved_len = this.items.length
      this.meta.transcript_sha = this.transcript_sha
      if (good && !this.edited_pending) {
        yield* fs.copyFile(transcript, path_join(this.state_dir, "transcript.last_good.json")).pipe(Effect.orDie)
      }
    })
  }

  load_transcript_if_edited(
    when = "before the call"
  ): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const raw = yield* read_optional(path_join(this.h, "transcript.json"))
      if (raw === null) return
      const digest = yield* sha(raw)
      if (digest === this.transcript_sha) return
      const tail = this.items.slice(this.saved_len)
      let items: Array<Dict>
      try {
        const data = loads_utf8(raw)
        if (isDict(data) && !Object.hasOwn(data, "items")) throw py_error("KeyError", py_repr("items"))
        const loaded = isDict(data) ? data.items : data
        if (!Array.isArray(loaded) || !loaded.every(isDict)) throw new Error("expected {\"items\": [ {...}, ... ]}")
        items = loaded
      } catch (exc) {
        this.notes.push(
          `[harness] transcript.json was edited but could not be loaded (${exception_str(exc)}); ` +
            "the previous transcript is used."
        )
        this.transcript_sha = digest
        return
      }
      const before = this.saved_len
      const old = this.items.slice(0, before)
      yield* this.trace.edit(this.meta.turn as number, when, old, items)
      this.items = [...items, ...tail]
      this.transcript_sha = digest
      this.edited_pending = true
      this.meta.transcript_edits = (this.meta.transcript_edits as number) + 1
      const kept = tail.length > 0 ? `; the ${tail.length} items of the current turn were appended after them` : ""
      this.notes.push(`[harness] loaded your edited transcript.json (${before} -> ${items.length} items${kept}).`)
      const t0 = this.context_est || py_int(py_or(field(this.meta, "last_context_tokens"), 0))
      const [t1, i0, i1] = estimate_tokens(t0, old, items)
      this.context_est = t1
      const viewed = when !== "between turns" ? viewed_images(old, items) : null
      const tokens_before = t0 || null
      yield* this.journal("transcript_edit", {
        when,
        items_before: before,
        items_after: items.length,
        tail: tail.length,
        bytes_before: this.saved_bytes,
        bytes_after: raw.length,
        tokens_before,
        tokens_after_est: t1,
        images_before: i0,
        images_after: i1,
        viewed
      })
      this.observe("transcript_edit", {
        when,
        before,
        after: items.length,
        bytes_before: this.saved_bytes,
        bytes_after: raw.length,
        tokens_before,
        tokens_after_est: t1,
        images_before: i0,
        images_after: i1,
        viewed
      })
    })
  }

  sync(): Effect.Effect<boolean, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const disk = yield* read_json(path_join(this.state_dir, "meta.json"), null)
      const theirs = isDict(disk) ? field(disk, "transcript_sha") : null
      if (!truthy(theirs) || theirs === this.transcript_sha) return false
      const raw = yield* read_optional(path_join(this.h, "transcript.json"))
      if (raw === null || (yield* sha(raw)) !== theirs) return false
      yield* this.load_state()
      this.context_est = null
      return true
    })
  }

  save_meta(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      this.meta.elapsed_s = float_(round_((yield* now) - py_float(this.meta.t0), 1))
      yield* write_json(path_join(this.state_dir, "meta.json"), this.meta)
    })
  }

  load_state(): Effect.Effect<boolean, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const meta = yield* read_json(path_join(this.state_dir, "meta.json"), null)
      if (!truthy(meta)) return false
      dict_update(this.meta, meta)
      this.edited_pending = truthy(field(this.meta, "transcript_edit_pending"))
      const raw = yield* read_optional(path_join(this.h, "transcript.json"))
      if (raw !== null) {
        let items: unknown
        try {
          items = saved_items(raw)
          this.transcript_sha = yield* sha(raw)
        } catch {
          const fs = yield* FileSystem.FileSystem
          const good = yield* fs.readFile(path_join(this.state_dir, "transcript.last_good.json")).pipe(Effect.orDie)
          items = saved_items(good)
          this.transcript_sha = ""
        }
        if (!Array.isArray(items)) throw new TypeError(`object of type '${type_name(items)}' has no len()`)
        this.items = items
        this.saved_len = items.length
      }
      return true
    })
  }

  credentials(
    force_refresh = false
  ): Effect.Effect<
    readonly [string | null, string],
    _auth.NeedLogin | _auth.AuthError,
    FileSystem.FileSystem | HttpClient.HttpClient
  > {
    return Effect.gen({ self: this }, function*() {
      if (this.provider.name === _providers.COPILOT) return [null, "copilot"] as const
      const mode = py_str(py_or(field(this.cfg, "auth"), "auto"))
      if (mode === "google") return [yield* _auth.google_token(force_refresh), "google"] as const
      if (yield* plan_signs(this.cfg)) {
        return [yield* (yield* _auth.Store.make()).access_token(force_refresh), "chatgpt"] as const
      }
      if (mode === "auto" || mode === "api_key") {
        const key = yield* _providers.api_key(_providers.key_env(this.cfg, this.provider))
        if (key) return [key, "api_key"] as const
      }
      return [null, "none"] as const
    })
  }

  fallback_http(detail: string): Effect.Effect<void, never, FileSystem.FileSystem | Stdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      this._ws_off = true
      const message = "Falling back from WebSockets to HTTPS transport."
      yield* this.log(`${message} ${detail}`)
      this.observe("transport_fallback", { message, detail: py_head(detail, 2000) })
    })
  }

  _send_once(
    token: string | null,
    kind: string
  ): Effect.Effect<Dict, _providers.SendError, _providers.SendServices> {
    return Effect.gen({ self: this }, function*() {
      const t1 = yield* now
      this._req = null
      this._summary = ""
      this._pending_summaries = []
      this._response_started = false
      this._last_transport = "http"
      const out = yield* this.provider.send(this._summary_request ?? this, token, kind).pipe(
        Effect.onError((cause) =>
          Effect.flatMap(now, (t2) =>
            this._outcome(false, { latency_s: float_(round_(t2 - t1, 3)), ...failed(cause, this.interruption) })
          )
        )
      )
      out._latency_s = (yield* now) - t1
      const extra: Dict = {}
      for (const k of ["incomplete_details", "refusal", "stop_reason"]) {
        if (truthy(field(out, k))) extra[k] = out[k]
      }
      yield* this._outcome(true, {
        latency_s: float_(round_(out._latency_s as number, 3)),
        status: field(out, "status"),
        output: field(out, "output"),
        usage: field(out, "usage"),
        ...extra
      })
      for (const summary of this._pending_summaries) yield* this.journal("reasoning", { text: summary })
      this._pending_summaries = []
      return out
    })
  }

  _retry_limit(key: string): number {
    const value = field(this.cfg, key)
    return Math.min(100, Math.max(0, py_int(value === null ? DEFAULT_CONFIG[key] : value)))
  }

  _backoff(
    wait: number,
    reason: string,
    attempt: number,
    status: number | null = null,
    detail = "",
    { layer = "stream", max_retries = null }: { readonly layer?: string; readonly max_retries?: number | null } = {}
  ): Effect.Effect<boolean, never, FileSystem.FileSystem | Stdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      const budget = field(this.cfg, "retry_budget_s")
      if (budget !== null && this._retry_waited + wait > py_float(budget)) return false
      yield* this.log(`model call failed (${reason}); retrying in ${format_g(wait)}s (${layer} retry ${attempt + 1})`)
      this.observe("retry", {
        reason,
        status,
        wait_s: float_(wait),
        attempt: attempt + 1,
        detail: py_head(detail, 2000),
        layer,
        max_retries,
        retry_at: float_((yield* now) + wait),
        waiting_for_network: layer === "connection"
      })
      yield* Effect.sleep(Duration.seconds(wait))
      this._retry_waited += wait
      if (status === 429 || (status !== null && status >= 500)) {
        this.meta.throttle_waits = (this.meta.throttle_waits as number) + 1
        this.meta.throttle_wait_s = float_(py_float(this.meta.throttle_wait_s) + wait)
      }
      return true
    })
  }

  _request_policy(): Schedule.Schedule<
    void,
    _providers.SendError,
    ModelError | _providers.StreamInterrupted,
    FileSystem.FileSystem | Stdio.Stdio
  > {
    return Schedule.fromStepWithMetadata(Effect.gen({ self: this }, function*() {
      const limit = this._retry_limit("request_max_retries")
      const budget = yield* Schedule.toStepWithMetadata(retry_budget(limit))
      const again = Effect.succeed<[void, Duration.Duration]>([undefined, Duration.zero])
      return (meta: Schedule.InputMetadata<_providers.SendError>) =>
        Match.valueTags(meta.input, {
          HTTPStatusError: (exc) =>
            Effect.gen({ self: this }, function*() {
              const err = new ModelError({ status: exc.status, body: exc.body })
              if (exc.status < 500 || NON_RETRYABLE_CODES.has(err.code) || _compaction.overflow(err)) {
                return yield* Cause.done()
              }
              const retry = yield* next_retry(budget, exc.retry_after)
              if (retry === null) return yield* Cause.done()
              const reason = `HTTP ${exc.status}`
              const detail = error_detail(exc.body)
              const options = { layer: "request", max_retries: limit }
              if (!(yield* this._backoff(retry.wait, reason, retry.attempt, exc.status, detail, options))) {
                return yield* Effect.flatMap(this._gave_up(err), Effect.fail)
              }
              return yield* again
            }),
          NetworkError: (exc) =>
            Effect.gen({ self: this }, function*() {
              const problem = _connection_problem(exc)
              if (exc.kind === "certificate") return yield* new ModelError({ status: 0, body: problem })
              if (this._response_started) return yield* new _providers.StreamInterrupted({ message: problem })
              const local = refused_here(exc, field(this.cfg, "api_base"))
              if (local && meta.attempt - 1 >= LOCAL_REFUSED_TRIES - 1) {
                return yield* Effect.flatMap(this._gave_up(exc, true), Effect.fail)
              }
              const retry = yield* next_retry(budget, null)
              if (retry === null) return yield* Cause.done()
              const options = { layer: "request", max_retries: local ? Math.min(limit, 2) : limit }
              if (!(yield* this._backoff(retry.wait, problem, retry.attempt, null, "", options))) {
                return yield* Effect.flatMap(this._gave_up(exc), Effect.fail)
              }
              return yield* again
            }),
          StreamFailure: () => Cause.done(),
          StreamInterrupted: () => Cause.done(),
          JSONDecodeError: () => Cause.done()
        })
    }))
  }

  _send_request(
    token: string | null,
    kind: string
  ): Effect.Effect<Dict, _providers.SendError | ModelError, _providers.SendServices> {
    return Effect.retry(interrupts_first(this._send_once(token, kind)), this._request_policy())
  }

  _gave_up(last: Gave, local = false): Effect.Effect<ModelError, never, FileSystem.FileSystem | Stdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      const waited = `after retrying for ${format_fixed(this._retry_waited, 0)}s`
      let err: ModelError
      if (Predicate.isTagged(last, "ModelError")) {
        err = new ModelError({ status: last.status, body: last.body })
      } else if (local) {
        const where = urlsplit(py_str(py_or(field(this.cfg, "api_base"), "")))
        err = new ModelError({
          status: 0,
          body: `nothing is listening at ${where.netloc || where.path} (the connection was refused). ` +
            "That address is on this machine: start the server there (a gateway such as LiteLLM, " +
            "or Ollama), or point api_base at the right port. Not retried for longer, because " +
            "waiting does not start a server"
        })
      } else {
        err = new ModelError({ status: 0, body: _connection_problem(last) })
      }
      err.retried_s = this._retry_waited
      yield* this.log(`model call failed ${waited}: ${err.message}`)
      return err
    })
  }

  failure_text(exc: ModelError): string {
    const host = urlparse_hostname(py_str(py_or(field(this.cfg, "api_base"), ""))) ?? "the service"
    let detail = exc.status ? error_detail(exc.body) : exc.body
    if (!(/[.!?]$/.test(detail) || /https?:\/\/\S+$/.test(detail))) detail += "."
    const chatgpt = field(this.meta, "auth") === "chatgpt"
    const env = _providers.key_env(this.cfg, this.provider)
    const retried = exc.retried_s ? `, still after retrying for ${format_fixed(exc.retried_s, 0)}s` : ""
    const status = exc.status
    if (status === 0) return `No answer from ${host}${retried}: ${detail}`
    if (status === 401 && this.provider.name === _providers.COPILOT) {
      return "GitHub Copilot sign-in was not accepted. Run `freehand login copilot` to sign in again."
    }
    if (status === 401) {
      if (!chatgpt && !env) {
        return `${host} asked for an API key and none was sent (HTTP 401): ${detail} Name the variable that ` +
          "holds the key for this address with --api-key-env (or \"api_key_env\" in config.json)."
      }
      const fix = chatgpt
        ? `Run ${this.login_hint} to sign in again.`
        : `Check the key in $${env}, or save a new one with ${this.login_hint}.`
      return `${host} did not accept the ${chatgpt ? "ChatGPT sign-in" : "API key"} (HTTP 401): ${detail} ${fix}`
    }
    if (status === 402 || exc.code === "insufficient_quota") {
      return `${host} says the account has no credit or quota left (HTTP ${status}): ${detail}`
    }
    if (status === 403) return `${host} refused the request (HTTP 403): ${detail}`
    if (status === 404) {
      return `${host} does not know the model ${py_str(field(this.cfg, "model"))} or the address (HTTP 404): ` +
        `${detail} Pick another model with /model, or check api_base.`
    }
    if (status === 413) return `The request is too large for ${host} (HTTP 413): ${detail}`
    if (status === 429) return `${host} is limiting requests from this account (HTTP 429)${retried}: ${detail}`
    if (status >= 500) return `${host} is failing (HTTP ${status})${retried}: ${detail}`
    if (status === 200) return `${host} sent a reply that could not be read${retried}: ${detail}`
    return `${host} answered HTTP ${status}: ${detail}`
  }

  _call_policy(
    sign_in: SignIn
  ): Schedule.Schedule<Gave, CallError, ModelError | _auth.NeedLogin, FileSystem.FileSystem | Stdio.Stdio> {
    return Schedule.fromStepWithMetadata(Effect.gen({ self: this }, function*() {
      const limit = this._retry_limit("stream_max_retries")
      let stream = yield* Schedule.toStepWithMetadata(retry_budget(limit))
      const connection = yield* Schedule.toStepWithMetadata(connection_backoff)
      const unreadable = yield* Schedule.toStepWithMetadata(one_unreadable_reply)
      let last: Gave = null
      const again = (): Pull.Pull<[Gave, Duration.Duration], never, Gave> => Effect.succeed([last, Duration.zero])
      const retry = (advice: number | null, reason: string, status: number | null, detail: string) =>
        Effect.gen({ self: this }, function*() {
          const next = yield* next_retry(stream, advice)
          if (next === null && this._last_transport === "websocket" && !this._ws_off) {
            const options = { max_retries: limit }
            if (advice !== null && !(yield* this._backoff(advice, reason, limit, status, detail, options))) {
              return yield* Cause.done(last)
            }
            yield* this.fallback_http(detail || reason)
            stream = yield* Schedule.toStepWithMetadata(retry_budget(limit))
            return yield* again()
          }
          if (next === null) return yield* Cause.done(last)
          if (!(yield* this._backoff(next.wait, reason, next.attempt, status, detail, { max_retries: limit }))) {
            return yield* Cause.done(last)
          }
          return yield* again()
        })
      return (meta: Schedule.InputMetadata<CallError>) =>
        Match.valueTags(meta.input, {
          ModelError: (exc) => Effect.fail(exc),
          NeedLogin: (exc) => Effect.fail(exc),
          AuthError: (exc) =>
            Effect.gen({ self: this }, function*() {
              last = exc
              const next = yield* next_retry(stream, null)
              const reason = `sign-in refresh: ${exc.message}`
              const options = { max_retries: limit }
              if (next === null || !(yield* this._backoff(next.wait, reason, next.attempt, null, "", options))) {
                return yield* Cause.done(last)
              }
              return yield* again()
            }),
          JSONDecodeError: (exc) =>
            Effect.gen({ self: this }, function*() {
              const err = new ModelError({
                status: 200,
                body: `the API returned a response that could not be parsed (${exc.message})`
              })
              last = err
              if ((yield* next_retry(unreadable, exc)) === null) return yield* err
              return yield* retry(null, "the response could not be read", 200, "")
            }),
          HTTPStatusError: (exc) =>
            Effect.gen({ self: this }, function*() {
              const err = new ModelError({ status: exc.status, body: exc.body })
              last = err
              const kind = field(this.meta, "auth")
              if (exc.status === 401 && (kind === "chatgpt" || kind === "google") && !sign_in.refreshed) {
                sign_in.refreshed = sign_in.force_refresh = true
                return yield* again()
              }
              if (NON_RETRYABLE_CODES.has(err.code)) return yield* err
              const rate_limit = err.code === "rate_limit_exceeded" || err.code === "rate_limit_error"
              const advised = (exc.status === 429 || exc.status >= 500) && exc.retry_after !== null
              if (!(exc.status === 408 || exc.status === 409 || (exc.status === 429 && rate_limit) || advised)) {
                return yield* Effect.flatMap(this._gave_up(err), Effect.fail)
              }
              return yield* retry(exc.retry_after, `HTTP ${exc.status}`, exc.status, error_detail(exc.body))
            }),
          StreamFailure: (exc) =>
            Effect.gen({ self: this }, function*() {
              const err = new ModelError({ status: exc.code === USAGE_LIMIT_CODE ? 429 : 200, body: exc.body })
              last = err
              if (
                NON_RETRYABLE_CODES.has(exc.code) || image_input_error(exc.body) || _compaction.overflow(err) ||
                (this.edited_pending && err.rejects_transcript_edit())
              ) {
                return yield* err
              }
              const overloaded = exc.code === "server_overloaded" || exc.code === "policy_capacity_unavailable"
              if (overloaded && exc.retry_after === null) return yield* err
              const reason = `the stream failed (${py_str(exc.code)})`
              return yield* retry(exc.retry_after, reason, err.status, error_detail(exc.body))
            }),
          StreamInterrupted: (exc) => {
            last = exc
            return retry(null, _connection_problem(exc), null, exc.message)
          },
          NetworkError: (exc) =>
            Effect.gen({ self: this }, function*() {
              last = exc
              const reason = _connection_problem(exc)
              if (refused_here(exc, field(this.cfg, "api_base"))) {
                return yield* Effect.flatMap(this._gave_up(exc, true), Effect.fail)
              }
              if (!(connection_failure(exc) && truthy(field(this.cfg, "unbounded_connection_retries", true)))) {
                return yield* retry(null, reason, null, "")
              }
              const next = yield* next_retry(connection, exc)
              const options = { layer: "connection" }
              if (next === null || !(yield* this._backoff(next.wait, reason, next.attempt, null, reason, options))) {
                return yield* Cause.done(last)
              }
              return yield* again()
            })
        })
    }))
  }

  call_model(): Effect.Effect<Dict, ModelError | _auth.NeedLogin, _providers.SendServices> {
    return Effect.gen({ self: this }, function*() {
      this._retry_waited = 0
      const sign_in: SignIn = { force_refresh: false, refreshed: false }
      const attempt = Effect.gen({ self: this }, function*() {
        const [token, kind] = yield* this.credentials(sign_in.force_refresh)
        sign_in.force_refresh = false
        this.meta.auth = kind
        return yield* this._send_request(token, kind)
      })
      return yield* Effect.retryOrElse(
        attempt,
        this._call_policy(sign_in),
        (_, last) => Effect.flatMap(this._gave_up(last), Effect.fail)
      )
    })
  }

  sending(
    body: Dict,
    key: string,
    cache_points: ReadonlyArray<number> | null = null
  ): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.map(this.trace.request(body, key, this.meta.turn as number, cache_points), (n) => {
      this._req = n
    })
  }

  _outcome(ok: boolean, fields: Dict): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.suspend(() => this._req === null ? Effect.void : this.trace.response(this._req, ok, fields))
  }

  account(resp: Dict): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const u = dict_of(py_or(field(resp, "usage"), {}))
      const input_details = dict_of(py_or(field(u, "input_tokens_details"), {}))
      const inp = py_int(py_or(field(u, "input_tokens"), 0))
      const cached = py_int(py_or(field(input_details, "cached_tokens"), 0))
      const written = py_int(py_or(field(input_details, "cache_write_tokens"), 0))
      const out = py_int(py_or(field(u, "output_tokens"), 0))
      const output_details = dict_of(py_or(field(u, "output_tokens_details"), {}))
      const reasoning = py_int(py_or(field(output_details, "reasoning_tokens"), 0))
      const priced = py_str(field(this.cfg, "model"))
      let pr = field(this.cfg, "pricing_per_token")
      if (!truthy(pr)) pr = field(PRICING, base_model(priced))
      if (!truthy(pr)) pr = yield* cached_pricing(priced)
      const m = this.meta
      const reported_cost = field(u, "cost_usd")
      let cost: number
      let has_cost: boolean
      if (truthy(pr)) {
        const p = dict_of(pr)
        const long_above = py_int(py_or(field(p, "long_above"), LONG_CONTEXT_ABOVE))
        const rate = dict_of(truthy(field(p, "long")) && inp > long_above ? p.long : p)
        const plain = Math.max(inp - cached - written, 0)
        cost = plain * py_float(field(rate, "input", 0)) + cached * py_float(field(rate, "cached_input", 0)) +
          written * py_float(field(rate, "cache_write", field(rate, "input", 0))) +
          out * py_float(field(rate, "output", 0))
        has_cost = true
      } else if (is_number(reported_cost)) {
        cost = py_float(reported_cost)
        has_cost = true
      } else {
        cost = 0
        has_cost = false
        m.cost_known = false
      }
      m.model_calls = (m.model_calls as number) + 1
      m.input_tokens = (m.input_tokens as number) + inp
      m.cached_tokens = (m.cached_tokens as number) + cached
      m.cache_write_tokens = (field(m, "cache_write_tokens", 0) as number) + written
      m.output_tokens = (m.output_tokens as number) + out
      m.reasoning_tokens = (m.reasoning_tokens as number) + reasoning
      m.cost_usd = float_(round_(py_float(m.cost_usd) + cost, 6))
      m.last_context_tokens = inp
      this.context_est = null
      const latency = py_float(py_or(field(resp, "_latency_s"), 0))
      m.model_latency_s = float_(round_(py_float(m.model_latency_s) + latency, 1))
      yield* this.journal("model_call", {
        request: this._req,
        model: field(resp, "model"),
        request_model: priced,
        ...(this._compacting ? { purpose: "compaction" } : {}),
        status: field(resp, "status"),
        input_tokens: inp,
        cached_tokens: cached,
        cache_write_tokens: written,
        output_tokens: out,
        reasoning_tokens: reasoning,
        cost_usd: has_cost ? float_(round_(cost, 6)) : null,
        latency_s: float_(round_(latency, 1)),
        incomplete: field(resp, "incomplete_details")
      })
    })
  }

  compaction_event(kind: string, fields: Dict): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.andThen(this.journal(kind, fields), Effect.sync(() => this.observe(kind, fields)))
  }

  compact_context(force = false): Effect.Effect<boolean, never, _providers.SendServices> {
    return Effect.gen({ self: this }, function*() {
      const opts = _compaction.settings(this.cfg)
      const before = _compaction.context_tokens(this)
      const limit = _compaction.threshold(this.cfg, truthy(opts.enabled) ? opts : { ...opts, threshold_tokens: null })
      if (!force && (limit === null || before <= limit)) return false
      const prepared = _compaction.prepare(this.items, opts.keep_recent_tokens as number)
      if (prepared === null) return false
      const original = this.items
      const original_cfg = this.cfg
      const last_context = this.meta.last_context_tokens
      const context_est = this.context_est
      const original_sha = this.transcript_sha
      const reason = force ? "overflow" : truthy(opts.enabled) ? "threshold" : "fallback"
      this.observe("compaction_start", { tokens_before: before, reason })
      const failed = (error: string) => Effect.as(this.compaction_event("compaction_failed", { error }), null)
      const summarize = Effect.gen({ self: this }, function*() {
        this._compacting = true
        const request = new _compaction.SummaryRequest(this)
        this._summary_request = request
        const parts: Array<string> = []
        const tasks: Array<readonly [Array<Dict>, string, boolean]> = [[prepared.history, prepared.previous, false]]
        if (prepared.prefix.length > 0) tasks.push([prepared.prefix, "", true])
        for (const [messages, previous, split] of tasks) {
          if (messages.length === 0 && !previous) continue
          const content = _compaction.prompt(messages, this.provider, previous, split)
          request.items = [this.provider.user([{ type: "input_text", text: content }])]
          let cap = py_int(py_or(field(original_cfg, "max_output_tokens"), 16384))
          const window = field(original_cfg, "context_window")
          if (truthy(window)) {
            cap = Math.min(
              cap,
              py_int(window) - _compaction.estimate(request.items) - _compaction.estimate(request.prompt) - 1024
            )
          }
          if (cap < 256) return yield* new SummaryFailed({ message: "not enough context space to generate a summary" })
          const extra: Dict = { ...dict_of(py_or(field(original_cfg, "request_extra"), {})) }
          for (const key of REQUEST_EXTRA_OWNED) delete extra[key]
          request.cfg = {
            ...original_cfg,
            max_output_tokens: cap,
            mid_turn_steering: "off",
            parallel_tool_calls: true,
            request_extra: extra
          }
          const resp = yield* this.call_model()
          yield* this.account(resp)
          this.meta.last_context_tokens = last_context
          this.context_est = context_est
          const [, calls, reply] = this.provider.digest(resp, false)
          const refused_part = py_iter(py_or(field(resp, "output"), [])).some((item) =>
            isDict(item) &&
            py_iter(py_or(field(item, "content"), [])).some((part) => isDict(part) && field(part, "type") === "refusal")
          )
          if (
            field(resp, "status") !== "completed" || calls.length > 0 || !py_strip(reply) ||
            truthy(field(resp, "refusal")) || field(resp, "stop_reason") === "refusal" || refused_part
          ) {
            return yield* new SummaryFailed({
              message: "the summary was empty, incomplete, refused, or contained tool calls"
            })
          }
          parts.push((split ? "## Current Task (Early Messages)\n" : "") + py_strip(reply))
        }
        return parts.join("\n\n")
      })
      const summary = yield* summarize.pipe(
        Effect.catchTags({
          ModelError: (exc) => failed(this.failure_text(exc)),
          NeedLogin: (exc) => failed(exc.message),
          SummaryFailed: (exc) => failed(exc.message)
        }),
        Effect.ensuring(Effect.suspend(() => {
          this._compacting = false
          this._summary_request = null
          this.meta.last_context_tokens = last_context
          this.context_est = context_est
          return this.save_meta()
        }))
      )
      if (summary === null) return false
      const replacement = [
        this.provider.user([{ type: "input_text", text: _compaction.PREFIX + summary + _compaction.SUFFIX }]),
        ...prepared.kept
      ]
      if (!summary || _compaction.estimate(replacement) >= _compaction.estimate(original)) {
        yield* this.compaction_event("compaction_failed", { error: "the summary would not reduce the context" })
        return false
      }
      yield* this.load_transcript_if_edited()
      if (this.transcript_sha !== original_sha) {
        yield* this.compaction_event("compaction_failed", {
          error: "the transcript changed while summarizing; kept the edit"
        })
        return false
      }
      const turn = this.meta.turn as number
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8)
      const archive = path_join(this.out_dir, `compaction-${String(turn).padStart(4, "0")}-${id}.json`)
      yield* write_json(archive, { items: original })
      yield* this.trace.edit(turn, "compaction", original, replacement)
      this.items = replacement
      this.request_ends = []
      delete this.meta.compaction_usage
      this.context_est = _compaction.context_tokens(this)
      this.edited_pending = true
      yield* this.save_transcript()
      yield* this.save_meta()
      yield* this.compaction_event("compaction", {
        tokens_before: before,
        estimated_tokens_after: this.context_est,
        old_items: original.length,
        new_items: replacement.length,
        archive,
        reason,
        fallback: !truthy(opts.enabled)
      })
      return true
    })
  }

  _session_lock(): Effect.Effect<void, SessionBusy, FileSystem.FileSystem | Scope.Scope> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(this.state_dir, { recursive: true }).pipe(Effect.orDie)
      yield* fs.writeFile(path_join(this.state_dir, "session.lock"), new Uint8Array(), { flag: "a" }).pipe(Effect.orDie)
      const name = (pure_path(this.h).split("/").at(-1) ?? "").replace(/^\.$/, "")
      const busy = new SessionBusy({ message: `session ${name} is already running in another Freehand process` })
      yield* _auth._take_lock(fs, path_join(this.state_dir, "session.pid"), Effect.fail(busy), false)
    })
  }

  status_line(): Effect.Effect<string> {
    return Effect.map(now, (t) => {
      const m = this.meta
      const cost = truthy(field(m, "cost_known", true)) ? ` | $${format_fixed(py_float(m.cost_usd), 2)}` : ""
      const context_window = field(this.cfg, "context_window")
      const window = truthy(context_window) ? ` / ${group_thousands(py_int(context_window))}` : ""
      const count = (key: string) => group_thousands(m[key] as number)
      return `[harness] turn ${py_str(m.turn)} | context ${count("last_context_tokens")}${window} tokens | ` +
        `total in ${count("input_tokens")} (cached ${count("cached_tokens")}) out ${count("output_tokens")}${cost} | ` +
        `${format_fixed((t - py_float(m.t0)) / 60, 1)} min elapsed`
    })
  }

  finish(
    status: string,
    summary: string
  ): Effect.Effect<void, never, FileSystem.FileSystem | Stdio.Stdio | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      this.meta.status = status
      this.meta.finish_summary = summary
      yield* fs.writeFileString(path_join(this.log_dir, "result.md"), `# ${status}\n\n${summary}\n`).pipe(Effect.orDie)
      yield* this.journal("finish", { status, summary: py_head(summary, 2000) })
      yield* this.save_transcript()
      yield* this.save_meta()
      const cost = truthy(field(this.meta, "cost_known", true))
        ? `$${format_fixed(py_float(this.meta.cost_usd), 2)}`
        : "cost unknown"
      yield* this.log(`finished: ${status} after ${py_str(this.meta.turn)} turns, ${cost}`)
    })
  }

  start(): Effect.Effect<boolean, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const resumed = yield* this.load_state()
      this.state_loaded = true
      yield* this.load_config()
      if (this.provider.close) yield* this.provider.close
      this.provider = _providers.get(field(this.cfg, "provider"))
      yield* this.load_prompt()
      const fs = yield* FileSystem.FileSystem
      this.meta.src_hash = yield* Bun.isStandaloneExecutable
        ? Effect.flatMap(fs.readFile(process.execPath).pipe(Effect.orDie), sha)
        : src_hash(RUNTIME_DIR)
      if (resumed) yield* this.repair_tool_pairs()
      return resumed
    })
  }

  run(): Effect.Effect<number, SessionBusy, AgentServices> {
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      yield* this._session_lock()
      const resumed = yield* this.start()
      if (!resumed) {
        const raw = yield* read_optional(path_join(this.h, "task.md"))
        const task = raw === null ? "No task given." : read_text(raw)
        this.items = [this.provider.user([{ type: "input_text", text: task }])]
        yield* this.save_transcript()
        const cfg = this.cfg
        yield* this.log(
          `start: model=${py_str(cfg.model)} effort=${py_str(cfg.reasoning_effort)} api=${py_str(cfg.api_base)}`
        )
      } else {
        yield* this.log(`resumed at turn ${py_str(this.meta.turn)} (${this.items.length} items)`)
      }
      const [status, summary] = yield* this.run_turn(false)
      yield* this.finish(status, summary)
      return status === "error" || status === "stopped_usage_limit" ? 1 : 0
    }))
  }

  add_user_context(text: string): Effect.Effect<void, SessionBusy, FileSystem.FileSystem | Digest.Digest> {
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      yield* this._session_lock()
      yield* this.sync()
      yield* this.load_transcript_if_edited("between turns")
      this.items.push(this.provider.user([{ type: "input_text", text }]))
      yield* this.journal("user", { text, context_only: true })
      yield* this.save_transcript()
    }))
  }

  submit(
    text: string,
    images: ReadonlyArray<Dict> = [],
    on_cancel: Effect.Effect<void, never, AgentServices> | null = null,
    clear_cancel = true
  ): Effect.Effect<readonly [string, string], SessionBusy, AgentServices> {
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      yield* this._session_lock()
      return yield* Effect.gen({ self: this }, function*() {
        yield* this.sync()
        if (clear_cancel) this.reset_cancel()
        if (this._cancel) return yield* Effect.interrupt
        yield* this.load_transcript_if_edited("between turns")
        this.flush_notes()
        this.items.push(this.provider.user([{ type: "input_text", text }, ...images]))
        yield* this.journal("user", { text, images: images.length })
        this.meta.status = "running"
        yield* this.save_transcript()
        const [status, summary] = yield* this.run_turn(true)
        const ended = status === "replied" || status === "done"
        this.meta.status = ended ? "idle" : status
        this.meta.finish_summary = ended ? null : summary
        if (status === "error") yield* this.journal("turn_end", { status, summary })
        yield* this.save_meta()
        return [status, summary] as const
      }).pipe(Effect.onInterrupt(() => on_cancel ?? this.interrupted()))
    }))
  }

  interrupted(): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      for (const call_id of this.provider.open_calls(this.items)) {
        this.items.push(this.provider.tool_result(call_id, "[interrupted by the user before this finished]"))
      }
      this.notes.push("[harness] the user interrupted your previous turn.")
      yield* this.journal("interrupt")
      this.meta.status = "idle"
      this._cancel = false
      yield* this.save_transcript()
      yield* this.save_meta()
    })
  }

  model_failed(
    exc: ModelError,
    overflow_compacted: boolean
  ): Effect.Effect<readonly [string, string] | "compacted" | null, never, _providers.SendServices> {
    return Effect.gen({ self: this }, function*() {
      if (exc.status === 400 && /\beffort\b|\breasoning_effort\b/i.test(exc.body)) {
        return ["error", this.failure_text(exc)] as const
      }
      const context_full = (): readonly [string, string] => {
        const context_window = field(this.cfg, "context_window")
        const window = truthy(context_window) ? ` of ${group_thousands(py_int(context_window))}` : ""
        return [
          "context_full",
          `the context no longer fits the model's window${window} tokens ` +
          `(last request: ${group_thousands(this.meta.last_context_tokens as number)} tokens before this turn)`
        ] as const
      }
      if (_compaction.overflow(exc)) {
        if (!overflow_compacted && (yield* this.compact_context(true))) return "compacted"
        return context_full()
      }
      const fs = yield* FileSystem.FileSystem
      const last_good = path_join(this.state_dir, "transcript.last_good.json")
      if (
        this.edited_pending && exc.rejects_transcript_edit() &&
        Option.getOrUndefined(yield* Effect.option(fs.stat(last_good)))?.type === "File"
      ) {
        const raw = yield* fs.readFile(last_good).pipe(Effect.orDie)
        this.items = dict_of(loads(read_text(raw))).items as Array<Dict>
        const reason = exc.status === 400 || exc.status === 422 ? `HTTP ${exc.status}` : "stream validation"
        this.append_note(
          `[harness] the API rejected your edited transcript (${reason}); ` +
            `the last accepted transcript was restored. Error: ${py_head(exc.body, 1500)}`
        )
        yield* this.journal("transcript_revert", { error: py_head(exc.body, 1500) })
        this.edited_pending = false
        yield* this.save_transcript()
        yield* this.save_meta()
        return null
      }
      if (exc.status === 400 && UNPAIRED.test(exc.body) && (yield* this.repair_tool_pairs())) return null
      const image_rejected = (
        (exc.status === 400 || exc.status === 422) &&
        (/\b(?:image|vision|multimodal)\b/i.test(exc.body) || image_input_error(exc.body))
      ) || (exc.status === 200 && image_input_error(exc.body))
      if (image_rejected && this.provider.strip_images(this.items)) {
        if (exc.status === 400 || exc.status === 422) {
          this.append_note(
            `[harness] the API rejected an attached image (HTTP ${exc.status}), ` +
              "so every image attached so far was removed from your transcript. " +
              "Inspect such files with bash before viewing them. Error: " + py_head(exc.body, 1000)
          )
        }
        yield* this.journal("image_strip", { error: py_head(exc.body, 1000) })
        yield* this.save_transcript()
        yield* this.save_meta()
        return null
      }
      if (
        exc.status === 400 && /reasoning|encrypted|thinking|signature|thought/i.test(exc.body) &&
        this.provider.strip_reasoning(this.items)
      ) {
        this.append_note(
          "[harness] the API rejected earlier reasoning items (HTTP 400), so " +
            "they were removed from your transcript. Error: " + py_head(exc.body, 1000)
        )
        yield* this.journal("reasoning_strip", { error: py_head(exc.body, 1000) })
        yield* this.save_transcript()
        yield* this.save_meta()
        return null
      }
      if (exc.code === USAGE_LIMIT_CODE) {
        return [
          "stopped_usage_limit",
          `Usage limit reached on your ChatGPT plan (or on Freehand's share of it). Manage usage: ${_auth.USAGE_URL}`
        ] as const
      }
      if (exc.code === "context_length_exceeded" || CONTEXT_FULL.test(exc.body)) return context_full()
      return ["error", this.failure_text(exc)] as const
    })
  }

  run_turn(interactive = false): Effect.Effect<readonly [string, string], never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const start_turn = this.meta.turn as number
      let empty_replies = 0
      const clock = yield* Clock.Clock
      const progress = field(this.cfg, "progress_updates") === true
        ? new _progress.Reminder(() => Number(clock.monotonicTimeNanosUnsafe()) / 1e9)
        : null
      let overflow_compacted = false
      while (true) {
        const m = this.meta
        const max_turns = field(this.cfg, "max_turns")
        if ((m.turn as number) - start_turn >= py_int(py_or(max_turns, 10 ** 9))) {
          return ["stopped_max_turns", `max_turns=${py_str(max_turns)} reached`] as const
        }
        const max_cost = field(this.cfg, "max_cost_usd")
        if (truthy(max_cost) && py_float(m.cost_usd) >= py_float(max_cost)) {
          return ["stopped_max_cost", `max_cost_usd=${py_str(max_cost)} reached`] as const
        }
        yield* this.load_transcript_if_edited()
        this.flush_notes()
        for (const [text, images] of this.take_pending()) {
          this.items.push(this.provider.user([{ type: "input_text", text }, ...images]))
          yield* this.journal("user", { text, queued: true, images: images.length })
          this.observe("delivered", { text, images })
        }
        m.turn = (m.turn as number) + 1
        if (!overflow_compacted) yield* this.compact_context()
        if (truthy(max_cost) && py_float(m.cost_usd) >= py_float(max_cost)) {
          return ["stopped_max_cost", `max_cost_usd=${py_str(max_cost)} reached`] as const
        }
        if (progress !== null) {
          const note = progress.note()
          if (note) {
            this.append_note(note)
            yield* this.journal("progress_reminder", { count: progress.sent })
            yield* this.save_transcript()
          }
        }
        this.observe("model_call", { turn: m.turn })
        const checkpoint = truthy(_compaction.settings(this.cfg).enabled) ? _compaction.usage_checkpoint(this) : null
        const called = yield* Effect.result(this.call_model())
        if (Result.isFailure(called)) {
          if (Predicate.isTagged(called.failure, "NeedLogin")) return ["error", called.failure.message] as const
          const ended = yield* this.model_failed(called.failure, overflow_compacted)
          if (ended === "compacted") overflow_compacted = true
          else if (ended !== null) return ended
          continue
        }
        const resp = called.success
        this.edited_pending = false
        if (truthy(field(resp, "_steered"))) yield* this.steered([...(resp._steered as ReadonlyArray<string>)])
        yield* this.account(resp)
        overflow_compacted = false
        if (checkpoint !== null) this.meta.compaction_usage = { ...checkpoint, tokens: m.last_context_tokens }
        const refused = yield* this.handle_refusal(resp)
        if (refused) {
          yield* this.save_transcript()
          yield* this.save_meta()
          return ["stopped_refusal", refused] as const
        }
        const keep_reasoning = truthy(field(this.cfg, "keep_reasoning_items", true))
        const [new_items, calls, reply] = this.provider.digest(resp, keep_reasoning)
        if (calls.length === 0 && !py_strip(reply) && field(resp, "status") !== "incomplete") {
          empty_replies += 1
          this.items.push(...new_items.filter((item) => field(item, "role") === "user"))
          yield* this.save_transcript()
          yield* this.save_meta()
          if (empty_replies >= 3) {
            return [
              "error",
              "the model returned no assistant text or tool calls in 3 consecutive responses; " +
              "no final answer was received"
            ] as const
          }
          yield* this.log(
            `model returned no assistant text or tool calls; retrying in ${format_g(RETRY_DELAY_S)}s ` +
              `(${empty_replies}/2)`
          )
          this.observe("retry", {
            reason: "the model sent an empty reply",
            status: null,
            wait_s: float_(RETRY_DELAY_S),
            attempt: empty_replies,
            max_retries: 2,
            layer: "empty"
          })
          yield* Effect.sleep(Duration.seconds(RETRY_DELAY_S))
          continue
        }
        empty_replies = 0
        if (progress !== null) progress.observe(reply)
        this.items.push(...new_items)
        if (field(resp, "status") === "incomplete") {
          this.notes.push(`[harness] the model response was cut off: ${dumps(field(resp, "incomplete_details"))}`)
        }
        if (reply) yield* this.journal("assistant", { text: reply })
        if (truthy(field(resp, "input_transformations"))) {
          yield* this.journal("input_transformations", { entries: resp.input_transformations })
        }
        for (const [index, call] of calls.entries()) {
          const k = index + 1
          const name = field(call, "name")
          const raw = py_str(py_or(field(call, "arguments"), "{}"))
          let args: unknown
          let result: string | null
          try {
            args = loads(raw)
            const invalid = field(call, "invalid")
            result = truthy(invalid) ? py_str(invalid) : invalid_arguments(name, args)
          } catch (error) {
            args = {}
            const reason = json_error(raw) ?? (error instanceof Error ? error.message : py_str(error))
            result = `${py_str(name)}: arguments are not valid JSON (${reason})`
          }
          m.tool_calls = (m.tool_calls as number) + 1
          yield* this.journal("tool_call", { tool: name, args: dumps(args, { ensure_ascii: false }) })
          this.observe("tool_start", {
            name,
            args,
            output: name === "bash" && result === null ? this.out_path(k) : null
          })
          if (result === null) {
            const run = name === "bash"
              ? this.tool_bash(args as Dict, k)
              : Effect.succeed(`unknown tool ${py_str(name)}`)
            result = yield* run.pipe(
              Effect.orDie,
              Effect.catchDefect((defect) => {
                const text = `${py_str(name)}: the tool call failed (${exception_text(defect)})`
                return Effect.as(this.journal("tool_error", { tool: name, error: py_head(text, 3000) }), text)
              })
            )
          }
          this.items.push(this.provider.tool_result(field(call, "call_id"), result))
          this.observe("tool_end", { name, args, result })
        }
        yield* this.load_transcript_if_edited("mid-turn")
        this.flush_notes()
        if (truthy(field(this.cfg, "status_line", true))) this.append_note(yield* this.status_line())
        yield* this.save_transcript()
        yield* this.save_meta()
        const line = yield* this.status_line()
        yield* this.log(`${line.slice(10)} | ${calls.length} tool calls | ${this.items.length} items`)
        if (calls.length === 0 && field(resp, "status") !== "incomplete") {
          return [interactive ? "replied" : "done", reply] as const
        }
      }
    })
  }
}

export type AgentServices =
  | FileSystem.FileSystem
  | Stdio.Stdio
  | Digest.Digest
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | _wsclient.Dialer

const format_exc = (error: unknown): string => {
  const stack = error instanceof Error ? error.stack ?? "" : ""
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line)).reverse()
  return ["Traceback (most recent call last):", ...frames, exception_text(error)].join("\n") + "\n"
}

const KEYBOARD_INTERRUPT = "Traceback (most recent call last):\nKeyboardInterrupt\n"

const crashed = (agent: Agent, tb: string): Effect.Effect<void, never, AgentServices> =>
  Effect.gen(function*() {
    yield* agent.log("crash:\n" + tb)
    agent.meta.status = "error"
    agent.meta.crashes = (agent.meta.crashes as number) + 1
    agent.meta.finish_summary = "harness process crashed; see .state/last_error.txt"
    if (agent.state_loaded) {
      yield* agent.save_transcript(false).pipe(Effect.andThen(agent.save_meta()), Effect.catchDefect(() => Effect.void))
    }
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(path_join(agent.state_dir, "last_error.txt"), tb).pipe(Effect.orDie)
  })

export const main: Effect.Effect<number, never, AgentServices> = Effect.gen(function*() {
  const agent = yield* Agent.make()
  return yield* agent.run().pipe(
    Effect.catchTag("SessionBusy", (exc) => Effect.as(agent.log(`not started: ${exc.message}`), 2)),
    Effect.catchDefect((defect) => Effect.as(crashed(agent, format_exc(defect)), 1)),
    Effect.onInterrupt(() => crashed(agent, KEYBOARD_INTERRUPT))
  )
})

export const layer = Layer.mergeAll(
  BunFileSystem.layer,
  BunChildProcessSpawner.layer.pipe(Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))),
  BunStdio.layer,
  BunHttpClient.layer,
  Digest.layerWebCrypto,
  _wsclient.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))
)

if (import.meta.main) {
  BunRuntime.runMain(
    main.pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false), Effect.provide(layer)),
    {
      teardown: (exit, onExit) =>
        Exit.isSuccess(exit) && typeof exit.value === "number"
          ? onExit(exit.value)
          : Exit.hasInterrupts(exit)
          ? onExit(1)
          : Runtime.defaultTeardown(exit, onExit)
    }
  )
}
