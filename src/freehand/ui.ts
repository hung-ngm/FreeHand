import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import * as connections from "./connections.ts"
import * as hooks from "./hooks.ts"
import { Agent, type AgentServices, plan_signs, type SessionBusy, VERSION } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import { USAGE_URL } from "./runtime/auth.ts"
import * as copilot from "./runtime/copilot.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dict_of,
  dumps,
  field,
  getenv,
  format_fixed,
  group_thousands,
  isDict,
  loads,
  path_join,
  py_float,
  py_int,
  py_or,
  py_str,
  rstrip,
  sha256_hex,
  truthy,
  urlsplit,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import * as usercommands from "./usercommands.ts"

export type Writer = (text: string) => void

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export const COMMAND_GROUPS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ["Conversation", {
    "/diff": "file changes since your last message (/diff all: since the first; /diff PATH: one file)",
    "/undo": "put the files back as they were before your last message",
    "/copy": "copy the model's last reply (/copy 2: the one before it; /copy code: a code block in it)",
    "/fork": "copy this conversation into a new session and go on there (also /branch)",
    "/context": "open the model's editable transcript in $EDITOR",
    "/thinking": "show the model's reasoning summaries (full) or leave them out",
    "/export": "save this session as a web page (or Markdown: /export notes.md)"
  }],
  ["Session", {
    "/new": "start a new session in this directory",
    "/resume": "switch to an earlier session (ctrl+a: every folder's; ctrl+r renames, ctrl+d deletes)",
    "/rename": "give this session a title",
    "/status": "model, credentials, context and cost of this session",
    "/quit": "leave (Ctrl-D also works)"
  }],
  ["Model", {
    "/model": "switch the model",
    "/effort": "reasoning effort, among those the model takes",
    "/usage": "this session's tokens and cost (and your ChatGPT plan's page)"
  }],
  ["Setup", {
    "/login": "sign in with ChatGPT, or save an OpenAI or Anthropic API key",
    "/logout": "remove the ChatGPT sign-in or a saved API key",
    "/mcp": "your MCP servers and their tools",
    "/skills": "the skills a new session here is told about",
    "/theme": "dark or light colours, or auto (the terminal's)",
    "/vim": "vim keys in the input, or back to the usual ones",
    "/mouse": "turn mouse capture off (the terminal selects) or back on (wheel scrolls, drag copies)",
    "/help": "commands and keys"
  }]
]
export const COMMANDS: Record<string, string> = Object.assign({}, ...COMMAND_GROUPS.map(([, group]) => group))
export const PIPE = " │"
export const BRANCH = " ├─ "
export const INDENT = " │    "
export const JSON_SCHEMA = 1
export const STOPPED = "[stopped]"

export const Sigint = Context.Reference<Effect.Effect<void>>("freehand/ui/Sigint", {
  defaultValue: () => Effect.never
})

const ESCAPES = new RegExp(
  "\\u001b\\[[0-9;?<>=]*[ -/]*[@-~]|\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|\\u001b[()][A-Z0-9]" +
    "|[\\u0000-\\u0008\\u000b-\\u001f\\u007f]",
  "g"
)

export const clean = (text: unknown): string => py_str(text).replace(ESCAPES, "")

export const fit = (text: string, width: number): string => {
  if (Bun.stringWidth(text) <= width) return text
  let out = ""
  let used = 0
  for (const ch of text) {
    const w = Bun.stringWidth(ch)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return out + "…"
}

export const compaction_note = (data: Dict): string => {
  if (truthy(field(data, "error"))) return "Context compaction skipped: " + py_str(data.error)
  const head = truthy(field(data, "fallback")) ? "Context nearly full, compacted as a fallback" : "Context compacted"
  return `${head}: ${group_thousands(py_int(py_or(field(data, "tokens_before"), 0)))} → ` +
    `~${group_thousands(py_int(py_or(field(data, "estimated_tokens_after"), 0)))} tokens; original transcript archived`
}

export const kfmt = (n: number): string =>
  n >= 1e6 ? `${format_fixed(n / 1e6, 1)}M` : n >= 1e3 ? `${format_fixed(n / 1e3, 1)}K` : `${Math.trunc(n)}`

export const edit_note = (data: Dict): string => {
  const t0 = py_int(py_or(field(data, "tokens_before"), 0))
  const t1 = field(data, "tokens_after_est")
  let note = t0 && t1 !== null
    ? `${kfmt(t0)} → ≈${kfmt(py_float(t1))} tokens (${(100 * (py_float(t1) - t0) / t0 >= 0 ? "+" : "")}` +
      `${format_fixed(100 * (py_float(t1) - t0) / t0, 0)}%)`
    : `${py_str(data.before)} → ${py_str(data.after)} items`
  const images = py_int(py_or(field(data, "images_after"), 0)) - py_int(py_or(field(data, "images_before"), 0))
  if (images) note += ` · ${images > 0 ? "+" : ""}${images} image${Math.abs(images) !== 1 ? "s" : ""}`
  return note
}

export const cost_text = (agent: Agent, long = true): string => {
  const m = agent.meta
  if (!truthy(field(m, "cost_known", true)) || !truthy(m.input_tokens)) return ""
  const cost = format_fixed(py_float(m.cost_usd), 2)
  if (m.auth === "chatgpt") return `≈$${cost}` + (long ? " at API prices" : "")
  return `$${cost}`
}

export const viewed_note = (viewed: ReadonlyArray<Dict>): string => {
  const sizes = viewed.map((v) =>
    truthy(field(v, "w")) ? `${py_str(v.w)}×${py_str(v.h)}` : `${py_str(field(v, "kb", 0))} KB`
  )
  const shown = sizes.slice(0, 3).join(", ") + (sizes.length > 3 ? `, +${sizes.length - 3}` : "")
  return `${viewed.length} image${viewed.length !== 1 ? "s" : ""} · ${shown}`
}

export const context_share = (agent: Agent): number | null => {
  const window = field(agent.cfg, "context_window")
  const used = py_or(field(agent.meta, "last_context_tokens"), 0)
  return truthy(window) && truthy(used) ? Math.min(1.0, py_float(used) / py_float(window)) : null
}

export const PLAN_SERVICES = ["ChatGPT plan", "GitHub Copilot"] as const
export const NAME_A_KEY = "--api-key-env names one"

export const urlparse_host = (api_base: unknown): string => urlsplit(py_str(py_or(api_base, ""))).netloc || "the server"

const own_base = (provider: string): string => {
  try {
    return rstrip(py_str(py_or(providers.get(provider).api_base, "")), "/")
  } catch {
    return ""
  }
}

export const key_text = (env: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (env && (yield* getenv(env))) return `${env} in the environment`
    return env && (yield* providers.api_key(env)) ? `${env} saved` : ""
  })

export const service_text = (cfg: Dict, kind = ""): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const provider = py_str(py_or(field(cfg, "provider"), "openai-responses"))
    const base = rstrip(py_str(py_or(field(cfg, "api_base"), "")), "/")
    const own = own_base(provider)
    if (provider === providers.COPILOT) return "GitHub Copilot"
    if (base && own && base !== own) return urlparse_host(base)
    if (provider === "anthropic") return "Anthropic API"
    if (provider === "openai-chat") {
      for (const spec of Object.values(session.SERVICES)) {
        if (spec.provider === provider && rstrip(py_str(py_or(field(spec, "api_base"), "")), "/") === base) {
          return `${py_str(spec.label)} API`
        }
      }
      return base ? urlparse_host(base) : "No service set"
    }
    if (kind === "chatgpt" || (!kind && (yield* plan_signs(cfg)))) return "ChatGPT plan"
    return "OpenAI API"
  })

export const plan_text = (agent: Agent): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const provider = py_str(py_or(field(agent.cfg, "provider"), "openai-responses"))
    const env = py_str(py_or(field(agent.cfg, "api_key_env"), ""))
    const base = rstrip(py_str(py_or(field(agent.cfg, "api_base"), "")), "/")
    const own = rstrip(py_str(py_or(providers.get(provider).api_base, "")), "/")
    const via = base && own && base !== own ? ` via ${urlparse_host(base)}` : ""
    const unnamed = via && !env ? `no API key${via}: ${NAME_A_KEY}` : ""
    const key = yield* key_text(env)
    if (provider === "anthropic") {
      return key ? `Anthropic API${via} · ${key}` : unnamed ? `Anthropic API · ${unnamed}`
        : "Anthropic API · no key: freehand login anthropic"
    }
    if (provider === providers.COPILOT) return "Using GitHub Copilot subscription (official SDK)"
    if (provider === "openai-chat") {
      return `${py_str(py_or(field(agent.cfg, "api_base"), "set api_base"))} · ${key || "no API key"}`
    }
    const kind = py_str(py_or(field(agent.meta, "auth"), ""))
    if (kind === "chatgpt" || (!kind && (yield* plan_signs(agent.cfg)))) {
      return `Using ChatGPT plan · Manage usage: ${USAGE_URL}`
    }
    if (key) return `Using ${key}${via}`
    if (kind === "api_key") return `Using an API key${via}`
    return unnamed ? unnamed[0]!.toUpperCase() + unnamed.slice(1) : "Not signed in: /login, or set OPENAI_API_KEY"
  })

export const models_key = (cfg: Dict): Array<string> => {
  const gw = field(cfg, "gateway")
  if (truthy(gw) && isDict(gw)) {
    return ["gateway", py_str(py_or(field(gw, "api_base"), "")), py_str(py_or(field(gw, "api_key_env"), "")),
      dumps(gw, { sort_keys: true })]
  }
  return [py_str(py_or(field(cfg, "provider"), "openai-responses")), py_str(py_or(field(cfg, "api_base"), "")),
    py_str(py_or(field(cfg, "api_key_env"), "")), py_str(py_or(field(cfg, "auth"), "auto"))]
}

export const models_scope = (cfg: Dict): string =>
  sha256_hex(utf8_encode(dumps([py_or(field(cfg, "connection_id"), "current"), models_key(cfg)])))

export const MODELS_FRESH_S = 600
export const warming = { on: true }
export const _models_seen = new Map<string, readonly [number, Array<string>]>()
const _models_warming = new Set<string>()

export type ModelServices = FileSystem.FileSystem | HttpClient.HttpClient | session.Services

export type ModelsFailure =
  | connections.DiscoveryGuidance
  | auth.HTTPError
  | auth.RequestFailed
  | auth.NeedLogin
  | auth.AuthError
  | copilot.CopilotError

const slugs = (models: ReadonlyArray<Dict>): Array<string> => models.map((m) => m.slug as string)

export const copilot_models: Effect.Effect<Array<Dict>, copilot.CopilotError, copilot.BridgeServices> = Effect.gen(
  function*() {
    const result = dict_of(yield* copilot.invoke("models"))
    yield* copilot.remember(dict_of(result.status))
    return (Array.isArray(result.models) ? result.models : []).map(dict_of)
  }
)

export const _fetch_models = (cfg: Dict): Effect.Effect<Array<string>, ModelsFailure, ModelServices> =>
  Effect.gen(function*() {
    const provider = py_str(py_or(field(cfg, "provider"), "openai-responses"))
    if (provider === providers.COPILOT) return slugs(yield* copilot_models)
    const gw = field(cfg, "gateway")
    if (truthy(gw) && isDict(gw)) {
      const key = yield* providers.api_key(py_str(py_or(field(gw, "api_key_env"), "")) || null)
      return slugs(yield* auth.list_models(key ?? "", py_str(gw.api_base)))
    }
    if (field(cfg, "auth") === "google") {
      return yield* new connections.DiscoveryGuidance({
        message: (yield* auth.google_problem) ??
          "Vertex AI does not list its models here; enter a model ID, like google/gemini-4-neon or claude-opus-5-5."
      })
    }
    const official = rstrip(py_str(py_or(field(cfg, "api_base"), "")), "/") ===
      providers.get(providers.RESPONSES).api_base
    if (provider === "openai-responses" && official && (yield* plan_signs(cfg))) {
      const store = yield* auth.Store.make()
      const token = yield* store.access_token()
      const models = yield* session.refresh_models(token, py_str(cfg.api_base), providers.RESPONSES, 5)
      return models.filter((m) => py_or(field(m, "visibility"), "list") === "list" && truthy(field(m, "slug")))
        .map((m) => m.slug as string)
    }
    const key = field(cfg, "auth") === "none"
      ? null
      : yield* providers.api_key(py_str(py_or(field(cfg, "api_key_env"), "")) || null)
    if (provider === "anthropic") {
      if (!key) {
        return yield* new connections.DiscoveryGuidance({
          message: "No Anthropic API key: `freehand login anthropic` saves one " +
            `(or set $${py_str(field(cfg, "api_key_env"))}).`
        })
      }
      return slugs(yield* session.refresh_models(key, py_str(cfg.api_base), provider, 5))
    }
    const can_list = key || provider === "openai-chat" || field(cfg, "auth") === "none"
    return can_list ? slugs(yield* auth.list_models(key ?? "", py_str(cfg.api_base))) : []
  })

const now_s = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000)

export const list_models = (cfg: Dict): Effect.Effect<Array<string>, ModelsFailure, ModelServices> =>
  Effect.gen(function*() {
    const got = yield* _fetch_models(cfg)
    _models_seen.set(dumps(models_key(cfg)), [yield* now_s, [...got]])
    return got
  })

export const warm_models = (cfg: Dict): Effect.Effect<void, never, ModelServices> =>
  Effect.gen(function*() {
    const key = dumps(models_key(cfg))
    const hit = _models_seen.get(key)
    if (!warming.on || _models_warming.has(key) || (hit && (yield* now_s) - hit[0] < MODELS_FRESH_S)) return
    _models_warming.add(key)
    yield* Effect.forkDetach(list_models(cfg).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => {
        _models_warming.delete(key)
      }))
    ))
  })

export const models_now = (cfg: Dict): Effect.Effect<Array<string>, ModelsFailure, ModelServices> =>
  Effect.gen(function*() {
    const hit = _models_seen.get(dumps(models_key(cfg)))
    if (hit === undefined) return yield* list_models(cfg)
    yield* warm_models(cfg)
    return [...hit[1]]
  })

export const offered_models = (cfg: Dict): Effect.Effect<Array<string>, ModelsFailure, ModelServices> =>
  Effect.gen(function*() {
    const saved = yield* connections.saved_models(cfg)
    return saved !== null ? [...saved] : yield* models_now(cfg)
  })

export const said_item = (provider: string, text: string): Dict | null => {
  if (provider === providers.RESPONSES) {
    return { type: "message", role: "assistant", content: [{ type: "output_text", text }] }
  }
  if (provider === providers.CHAT) return { role: "assistant", content: text }
  if (provider === providers.ANTHROPIC) return { role: "assistant", content: [{ type: "text", text }] }
  return null
}

export const effort_label = (effort: unknown, offered: ReadonlyArray<string>): string => {
  if (effort === "none") return "off"
  return offered.length === 2 && offered[0] === "none" && offered[1] === "high" && effort === "high"
    ? "on"
    : py_str(effort)
}

export const efforts_text = (offered: ReadonlyArray<string>): string => {
  const names = offered.map((e) => effort_label(e, offered))
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} or ${names.at(-1)!}`
}

export const models_reply = (cfg: Dict): Effect.Effect<Dict, ModelsFailure, ModelServices> =>
  Effect.gen(function*() {
    const models = yield* offered_models(cfg)
    const efforts: Dict = {}
    for (const name of models) efforts[name] = yield* session.model_efforts(cfg, name)
    return { models, current: field(cfg, "model"), models_scope: models_scope(cfg), efforts }
  })

export const status_text = (agent: Agent): string => {
  const m = agent.meta
  const cfg = agent.cfg
  const input = py_float(m.input_tokens)
  const cached = input ? ` (${format_fixed(100 * py_float(m.cached_tokens) / input, 0)}% cached)` : ""
  const cost = cost_text(agent) ? ` · ${cost_text(agent)}` : ""
  const window = field(cfg, "context_window")
  const last = py_float(m.last_context_tokens)
  const used = truthy(window)
    ? `${kfmt(last)}/${kfmt(py_float(window))} (${format_fixed(100 * last / py_float(window), 0)}%)`
    : kfmt(last)
  return `${py_str(cfg.model)} · ${py_str(field(cfg, "reasoning_effort"))} · context ${used} · ` +
    `session in ${kfmt(input)}${cached} out ${kfmt(py_float(m.output_tokens))}${cost}`
}

export const bash_parts = (result: string): readonly [string, boolean, string] => {
  const cut = result.lastIndexOf("\n")
  let body = cut < 0 ? "" : result.slice(0, cut)
  let tail = cut < 0 ? result : result.slice(cut + 1)
  if (!tail.startsWith("[")) {
    body = result
    tail = ""
  }
  const ok = tail.startsWith("[exit 0")
  const parts = tail ? tail.replace(/^[[\]]+|[[\]]+$/g, "").split(", ") : ["not run"]
  return [body, ok, (ok ? parts.slice(1) : parts).join(" · ")]
}

const IRREGULAR: Record<string, string> = {
  being: "was", beginning: "began", breaking: "broke", bringing: "brought", building: "built",
  buying: "bought", catching: "caught", choosing: "chose", coming: "came", cutting: "cut",
  dealing: "dealt", digging: "dug", doing: "did", drawing: "drew", feeling: "felt", finding: "found",
  getting: "got", giving: "gave", going: "went", having: "had", hitting: "hit", holding: "held",
  keeping: "kept", knowing: "knew", laying: "laid", leading: "led", leaving: "left", letting: "let",
  losing: "lost", making: "made", meaning: "meant", meeting: "met", paying: "paid", putting: "put",
  reading: "read", running: "ran", saying: "said", seeing: "saw", seeking: "sought", selling: "sold",
  sending: "sent", setting: "set", shooting: "shot", showing: "showed", sitting: "sat",
  speaking: "spoke", spending: "spent", splitting: "split", standing: "stood", sticking: "stuck",
  taking: "took", teaching: "taught", telling: "told", thinking: "thought", understanding: "understood",
  winning: "won", writing: "wrote"
}
const NOT_VERBS = new Set([
  "anything", "billing", "ceiling", "evening", "everything", "morning", "nothing", "pricing", "something",
  "spring", "string", "thing", "things"
])

export const past_tense = (title: string): string => {
  const words = title.split(" ")
  const past = (word: string): string | null => {
    const low = word.toLowerCase()
    if (!low.endsWith("ing") || low.length < 5 || !/^\p{L}+$/u.test(low) || NOT_VERBS.has(low)) return null
    let done: string | null = null
    for (const prefix of ["", "re", "un", "over", "out", "mis", "under"]) {
      if (low.startsWith(prefix) && Object.hasOwn(IRREGULAR, low.slice(prefix.length))) {
        done = prefix + IRREGULAR[low.slice(prefix.length)]
        break
      }
    }
    if (done === null) {
      const stem = low.slice(0, -3)
      done = stem.endsWith("y") && !"aeiou".includes(stem.slice(-2, -1)) ? stem.slice(0, -1) + "ied"
        : stem.endsWith("e") ? stem + "d" : stem + "ed"
    }
    return word[0] !== word[0]!.toLowerCase() ? done[0]!.toUpperCase() + done.slice(1) : done
  }
  const first = words.length ? past(words[0]!) : null
  if (first === null) return title
  words[0] = first
  for (let i = 1; i < words.length - 1; i++) {
    if (words[i] === "and" || words[i] === "or") {
      const joined = past(words[i + 1]!)
      if (joined) words[i + 1] = joined
    }
  }
  return words.join(" ")
}

export class JsonEvents {
  static readonly STREAM: Record<string, string> = {
    "response.output_text.delta": "text",
    "response.reasoning_summary_text.delta": "reasoning"
  }
  readonly out: Writer

  constructor(out: Writer) {
    this.out = out
  }

  emit(obj: Dict): void {
    this.out(dumps(obj, { ensure_ascii: false }) + "\n")
  }

  observe(kind: string, data: Dict): void {
    if (kind === "stream") {
      const name = JsonEvents.STREAM[py_str(data.event)]
      if (name) this.emit({ type: name, delta: field(data.data as Dict, "delta", "") })
    } else if (kind === "model_call") {
      this.emit({ type: "model_call", turn: field(data, "turn") })
    } else if (kind === "tool_start") {
      this.emit({ type: "tool_start", name: data.name, args: data.args })
    } else if (kind === "tool_end") {
      this.emit({ type: "tool_end", name: data.name, result: py_str(data.result) })
    } else if (kind === "transcript_edit") {
      this.emit({ type: "context_edit", ...data })
    } else if (["retry", "transport_fallback", "compaction_start", "compaction", "compaction_failed"].includes(kind)) {
      this.emit({ type: kind, ...data })
    }
  }

  close_line(): void {}

  settle(_finished = true): void {}
}

export class Renderer {
  static readonly TITLE = /^\s*\*\*(.+?)\*\*\s*/s
  readonly out: Writer
  readonly width: number
  open: string | null = null
  partial = ""
  md: Array<string> = []
  fence = false
  in_reply = false
  summary = ""
  summary_shown = 0
  printed = false
  title: string | null = null

  constructor(out: Writer, width = 80) {
    this.out = out
    this.width = width
  }

  print(text: string): void {
    this.out(text + "\n")
  }

  gap(kind: string): void {
    if (kind !== "reply") this.in_reply = false
    if (this.printed) this.print("")
    this.printed = true
  }

  close_line(): void {
    if (this.open) {
      if (this.partial) this.emit(this.partial, this.open)
      this.partial = ""
      this.open = null
    }
    this.flush_md()
  }

  flush_md(): void {
    if (!this.md.length) return
    const text = this.md.join("\n")
    this.md = []
    this.fence = false
    this.reply(text)
  }

  reply(text: string): void {
    let mark = PIPE + "  "
    if (this.in_reply) {
      this.print(PIPE)
    } else {
      this.gap("reply")
      this.in_reply = true
      mark = BRANCH
    }
    session.splitlines(text).forEach((line, i) => this.print((i ? PIPE + "  " : mark) + line))
  }

  write(text: string, kind: string): void {
    if (this.open !== kind) {
      this.close_line()
      this.open = kind
    }
    this.partial += text
    while (this.partial.includes("\n")) {
      const cut = this.partial.indexOf("\n")
      const line = this.partial.slice(0, cut)
      this.partial = this.partial.slice(cut + 1)
      this.emit(line, kind)
    }
  }

  emit(line: string, kind: string): void {
    if (kind === "reasoning") {
      this.flush_md()
      if (line.trim()) this.print(PIPE + " " + clean(line))
      return
    }
    const stripped = line.trim()
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      this.md.push(line)
      this.fence = !this.fence
      if (!this.fence) this.flush_md()
    } else if (this.fence) {
      this.md.push(line)
    } else if (!stripped) {
      this.flush_md()
    } else {
      this.md.push(line)
    }
  }

  notice(text: string): void {
    this.close_line()
    this.gap("notice")
    this.print("  " + clean(text))
  }

  retry(data: Dict, fallback = false): void {
    const streamed = this.partial || this.md.length || this.open
    this.partial = ""
    this.open = null
    this.md = []
    this.fence = false
    this.summary = ""
    this.summary_shown = 0
    this.title = null
    const reason = py_str(py_or(field(data, "reason"), ""))
    const status = truthy(field(data, "status")) ? `HTTP ${py_str(data.status)}`
      : reason.includes("cut") ? "connection cut"
      : reason.includes("refused") ? "connection refused"
      : reason.includes("answer") || reason.includes("reach") ? "no answer" : reason || "failed"
    const detail = py_str(py_or(field(data, "detail"), ""))
    const attempt = field(data, "attempt", 1)
    const maximum = field(data, "max_retries")
    if (fallback) {
      this.notice(detail ? `${status}: ${detail}` : status)
    } else {
      const said = truthy(field(data, "detail")) ? `: ${py_str(data.detail)}` : ""
      const count = maximum !== null ? `retry ${py_str(attempt)}/${py_str(maximum)}` : `attempt ${py_int(attempt) + 1}`
      this.notice(`⚠ ${py_str(field(data, "reason"))}${said}; retrying in ` +
        `${format_fixed(py_float(field(data, "wait_s", 0)), 1)}s (${count})`)
    }
    if (streamed) this.notice("The reply was cut off; it starts again below.")
  }

  observe(kind: string, data: Dict): void {
    if (kind === "model_call") {
      this.settle()
      this.in_reply = false
    } else if (kind === "retry") {
      this.retry(data)
    } else if (kind === "transport_fallback") {
      this.retry({ reason: data.message, detail: field(data, "detail", ""), wait_s: 0 }, true)
    } else if (kind === "stream") {
      const event = py_str(data.event)
      const d = data.data as Dict
      if (event === "response.output_text.delta") {
        this.settle()
        this.write(py_str(field(d, "delta", "")), "text")
      } else if (event === "response.reasoning_summary_part.added") {
        this.settle()
      } else if (event === "response.reasoning_summary_text.delta") {
        this.summary += py_str(field(d, "delta", ""))
        this.find_title(false)
      } else if (event === "response.reasoning_summary_part.done") {
        this.find_title(true)
      } else if (event === "response.output_item.done" || event === "response.completed") {
        this.settle()
        if (this.open) this.close_line()
      }
    } else if (kind === "tool_start") {
      this.settle()
      this.tool_start(py_str(data.name), data.args as Dict)
    } else if (kind === "tool_end") {
      this.tool_end(py_str(data.name), py_str(data.result))
    } else if (kind === "compaction" || kind === "compaction_failed") {
      this.notice(compaction_note(data))
    } else if (kind === "transcript_edit") {
      this.close_line()
      this.gap("edit")
      const who = data.when === "between turns" ? "You edited the context" : "The model edited its own context"
      this.print(` ◆ ${who} · ${edit_note(data)}`)
    } else if (kind === "delivered") {
      this.close_line()
      this.gap("user")
      this.print(" › " + clean(py_str(field(data, "text", ""))))
    }
  }

  find_title(final: boolean): void {
    if (this.title !== null) return
    const match = Renderer.TITLE.exec(this.summary)
    if (match) {
      this.title = match[1]!.trim()
      this.summary_shown = match[0].length
    } else if (final && this.summary.trim()) {
      const first = session.splitlines(this.summary.trim())[0]!
      this.title = first.slice(0, 100)
      this.summary_shown = this.summary.indexOf(first) + first.length
    }
  }

  settle(finished = true): void {
    this.find_title(true)
    const title = this.title
    this.title = null
    this.summary = ""
    this.summary_shown = 0
    if (title === null) return
    this.close_line()
    this.gap("reasoning")
    this.print(" ◇ " + clean(finished ? past_tense(title) : title))
  }

  header(name: string, args: Dict): string {
    const edge = Math.min(this.width, 110) - 1
    let room = edge - BRANCH.length
    if (name === "bash") {
      const lines = session.splitlines(clean(py_or(field(args, "command"), "")).trim())
      if (!lines.length) lines.push("")
      const notes: Array<string> = []
      if (lines.length > 1) notes.push(` +${lines.length - 1} line${lines.length > 2 ? "s" : ""}`)
      const timeout = truthy(field(args, "timeout_s")) ? seconds(args.timeout_s) : null
      if (timeout !== null) notes.push(` · timeout ${duration(timeout)}`)
      room -= 2 + notes.reduce((n, note) => n + note.length, 0)
      return BRANCH + "$ " + fit(lines[0]!, Math.max(room, 12)) + notes.join("")
    }
    const shown = fit(clean(dumps(args, { ensure_ascii: false })), Math.max(room - name.length - 2, 12))
    return `${BRANCH}${name}(${shown})`
  }

  tool_start(name: string, args: Dict): void {
    this.close_line()
    this.gap("tool")
    this.print(this.header(name, args))
  }

  tool_end(name: string, result: string): void {
    if (name === "bash") {
      const [body, ok, status] = bash_parts(result)
      this.output_lines(body, ok ? "" : status)
    } else {
      this.elbow(session.splitlines(result).slice(0, 3))
    }
  }

  elbow(lines: ReadonlyArray<string>): void {
    for (const line of lines) this.print(INDENT + fit(clean(line), Math.max(this.width - INDENT.length - 1, 20)))
  }

  output_lines(body: string, status = "", keep = 6): void {
    let lines = session.splitlines(body.replace(/\n+$/, ""))
    if (lines.length > keep) {
      const head = Math.floor(keep / 2)
      const tail = keep - head - 1
      lines = [...lines.slice(0, head), `… +${lines.length - head - tail} lines`, ...lines.slice(-tail)]
    }
    this.elbow(lines.length ? lines : ["(no output)"])
    if (status) this.print(INDENT + clean(status))
  }
}

const seconds = (value: unknown): number | null => {
  try {
    return py_float(value)
  } catch {
    return null
  }
}

const duration = (seconds: number): string => {
  const s = Math.trunc(seconds)
  const two = (n: number) => String(n).padStart(2, "0")
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`
}

export type HeadlessServices = AgentServices | session.Services

export const run_headless = (
  session_dir: string,
  options: {
    readonly console: Writer
    readonly json_out?: Writer | null
    readonly message?: string | null
    readonly overrides?: Dict | null
  }
): Effect.Effect<readonly [number, string], SessionBusy, HeadlessServices> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const json_out = options.json_out ?? null
    const message = options.message ?? null
    const agent = yield* Agent.make(session_dir)
    agent.log_to_stderr = false
    agent.interruption = "KeyboardInterrupt"
    const raw = yield* Effect.option(fs.readFile(path_join(session_dir, "config.json")))
    let saved_cfg: unknown = {}
    try {
      saved_cfg = Option.isSome(raw) ? loads(utf8_decode(raw.value)) : {}
    } catch {
      saved_cfg = {}
    }
    const workdir = py_str(py_or(isDict(saved_cfg) ? field(saved_cfg, "workdir") : null, yield* session.Cwd))
    yield* hooks.attach(agent, session_dir, workdir)
    const renderer = json_out !== null ? new JsonEvents(json_out) : new Renderer(options.console)
    agent.observer = (kind, data) => renderer.observe(kind, data)
    const emit = (obj: Dict) => (renderer as JsonEvents).emit(obj)
    if (json_out !== null) {
      emit({
        type: "session",
        schema: JSON_SCHEMA,
        id: session_dir.slice(session_dir.lastIndexOf("/") + 1),
        path: session_dir,
        version: VERSION,
        resumed: message !== null
      })
    }
    const tidied: Array<boolean> = []
    const stopped = Effect.gen(function*() {
      tidied.push(true)
      renderer.settle(false)
      renderer.close_line()
      yield* agent.interrupted()
      yield* agent.finish("interrupted", "interrupted by the user")
    })
    const work: Effect.Effect<readonly [number, string, string | null] | null, SessionBusy, HeadlessServices> =
      Effect.gen(function*() {
        if (message === null) {
          const rc = yield* agent.run()
          const summary = field(agent.meta, "finish_summary")
          return [rc, py_str(agent.meta.status), summary === null ? null : py_str(summary)] as const
        }
        yield* agent.start()
        Object.assign(agent.cfg, options.overrides ?? {})
        const problem = yield* session.credentials_problem(agent.cfg)
        if (problem) {
          options.console(problem + "\n")
          if (json_out !== null) emit({ type: "result", status: "error", summary: problem, session: session_dir })
          return null
        }
        const trusted = field(agent.cfg, "project_instructions", true) !== false
        const text = (yield* usercommands.expand(workdir, message, trusted, Object.keys(COMMANDS))) ?? message
        const [status, summary] = yield* agent.submit(text, [], stopped)
        return [status === "error" || status === "stopped_usage_limit" ? 1 : 0, status, summary] as const
      }).pipe(Effect.onInterrupt(() => (tidied.length ? Effect.void : stopped)))
    const outcome = yield* Effect.raceFirst(
      Effect.map(work, Option.some),
      Effect.as(yield* Sigint, Option.none())
    )
    if (Option.isNone(outcome)) return [130, ""] as const
    if (outcome.value === null) return [2, ""] as const
    const [rc, status, summary] = outcome.value
    renderer.settle()
    renderer.close_line()
    const meta = agent.meta
    if (json_out !== null) {
      emit({
        type: "result",
        status,
        summary,
        session: session_dir,
        model: field(agent.cfg, "model"),
        usage: Object.fromEntries(
          ["model_calls", "tool_calls", "input_tokens", "cached_tokens", "cache_write_tokens", "output_tokens",
            "cost_usd"].map((k) => [k, field(meta, k)])
        )
      })
      return [rc, ""] as const
    }
    ;(renderer as Renderer).gap("done")
    options.console(`${status_text(agent)} · ${status} · session ${session_dir}\n`)
    return [rc, summary ?? ""] as const
  })

export const user_item_text = (item: unknown): string => {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return ""
  const dict = item as Record<string, unknown>
  if (dict.role !== "user") return ""
  const content = dict.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((b): b is Record<string, unknown> => b !== null && typeof b === "object" && !Array.isArray(b))
    .map((b) => py_str("text" in b ? b.text : ""))
    .join(" ")
}
