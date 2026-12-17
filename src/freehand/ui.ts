import { closeSync, openSync, readSync, statSync } from "node:fs"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Result from "effect/Result"
import type * as Scope from "effect/Scope"
import * as brand from "./brand.ts"
import * as connections from "./connections.ts"
import * as hooks from "./hooks.ts"
import * as mcp from "./mcp.ts"
import * as meter from "./meter.ts"
import * as attachments from "./attachments.ts"
import * as exporter from "./export.ts"
import * as inputs from "./inputs.ts"
import { Agent, type AgentServices, image_part, plan_signs, SessionBusy, VERSION } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import { USAGE_URL } from "./runtime/auth.ts"
import * as copilot from "./runtime/copilot.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dict_of,
  dumps,
  field,
  float_,
  getenv,
  format_fixed,
  group_thousands,
  isDict,
  loads,
  path_join,
  py_float,
  py_int,
  py_head,
  py_or,
  py_repr,
  py_str,
  py_strip,
  round_,
  rstrip,
  sha256_hex,
  truthy,
  urlsplit,
  utf8_decode,
  utf8_encode,
  which
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import { Snapshots } from "./snapshots.ts"
import * as style from "./style.ts"
import * as tui from "./tui.ts"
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

export const fit = tui.fit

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

type Block = tui.Block
const Block = tui.Block
type Console = tui.Console
export const TextConsole = tui.TextConsole
type LogMarks = tui.LogMarks

const wrapped = (style: string, value: string): Block => new Block(tui.text(style, value))
const line_block = (line: tui.Line): Block => new Block((width) => tui.wrap(line, width))

export const DOT = "●"
export const CLOSE = " ╰─ "
export const FAILED_LINES = 8
export const FAILED_SHOWN = 3
export const TAIL_LINES = 4
export const WAIT_NOTE_S = 5.0

export const KINDS: Record<string, readonly [string, string, string, string]> = {
  search: ["Searching for", "Searched for", "pattern", "patterns"],
  read: ["Reading", "Read", "file", "files"],
  list: ["Listing", "Listed", "directory", "directories"],
  run: ["Running", "Ran", "shell command", "shell commands"]
}
const SEARCH = new Set(["grep", "rg", "ag", "ack", "find", "fd", "git grep"])
const READ = new Set(["cat", "head", "tail", "less", "more", "nl", "wc", "bat"])
const LIST = new Set(["ls", "tree", "du", "exa", "eza"])
const WRITES = /(?<![0-9&])>>?\s*(?!\/dev\/null\b|&)\S|\btee\b|\bsed\s+(?:-\w+\s+)*-i|\s-(?:delete|exec)\b/

export const command_kind = (command: string): string => {
  if (WRITES.test(command)) return "run"
  for (const seg of py_strip(command).split(/\s*(?:&&|\|\||;|\||\n)\s*/)) {
    const words = seg.split(/\s+/).filter(Boolean)
    if (!words.length || ["cd", "export", "set", "source", ".", "pushd", "popd"].includes(words[0]!)) continue
    const first = words[0] === "git" && words[1] === "grep" ? "git grep" : words[0]!
    return SEARCH.has(first) ? "search" : READ.has(first) ? "read" : LIST.has(first) ? "list" : "run"
  }
  return "run"
}

export const summary_text = (commands: ReadonlyArray<string>, active: boolean): Array<tui.Span> => {
  const counts = new Map<string, number>()
  for (const c of commands) counts.set(command_kind(c), (counts.get(command_kind(c)) ?? 0) + 1)
  const out: Array<tui.Span> = []
  Object.keys(KINDS).filter((k) => counts.has(k)).forEach((kind, i) => {
    const [doing, did, one, many] = KINDS[kind]!
    const verb = active ? doing : did
    const n = counts.get(kind)!
    out.push(["", (i === 0 ? verb : ", " + verb[0]!.toLowerCase() + verb.slice(1)) + " "])
    out.push(["bold", String(n)])
    out.push(["", " " + (n === 1 ? one : many)])
  })
  if (active) out.push(["", "…"])
  return out
}

export const plain_line = (line: string): string => clean(line.replace(/\t/g, "    "))

export const paste_lines = (data: string): number => (data.replace(/\n+$/, "").match(/\n/g)?.length ?? 0) + 1

export const tail_lines = (body: string, limit: number, hint = ""): Array<string> => {
  const lines = session.splitlines(body.replace(/\n+$/, ""))
  if (lines.length <= limit) return lines
  return [`… +${lines.length - limit + 1} earlier lines${hint}`, ...lines.slice(-(limit - 1))]
}

interface Call {
  readonly command: string
  readonly args: Dict
  result: string | null
}

export class Commands {
  readonly calls: Array<Call> = []
  done = false
  block: Block | null = null
  printed = false
}

const restyle = (line: tui.Line, style: string): tui.Line =>
  line.map(([s, t]) => [[style, s].filter(Boolean).join(" "), t] as const)


const wall_s = (): number => Date.now() / 1000

export class Renderer {
  static readonly THINKING = ["titles", "full", "off"]
  static readonly TITLE = /^\s*\*\*(.+?)\*\*\s*/s
  readonly c: Console
  readonly live: boolean
  workdir: string
  open: string | null = null
  partial = ""
  md: Array<string> = []
  fence = false
  in_reply = false
  thinking: string
  summary = ""
  summary_shown = 0
  printed = false
  in_turn = false
  last_kind: string | null = null
  phase: string | null = null
  phase_t0 = 0
  tool: readonly [string, Dict] | null = null
  title: string | null = null
  last_output: readonly [Block, string] | null = null
  group: Commands | null = null
  live_blocks = false
  expanded = false
  stream_chars = 0
  retrying: string | null = null
  retry_until = 0
  heard = false
  server = "the server"
  tool_file: string | null = null
  _tail: readonly [string | null, Array<string>] = [null, []]
  logc: LogMarks | null = null
  call_state: readonly [number, boolean, string | null, boolean, number] | null = null
  theme = "dark"
  p: style.Palette = style.PALETTES.dark!

  constructor(
    console: Console,
    options: {
      readonly thinking?: string
      readonly live?: boolean
      readonly workdir?: string
      readonly theme?: string
    } = {}
  ) {
    this.c = console
    this.live = options.live ?? false
    this.workdir = options.workdir ?? process.cwd()
    this.thinking = Renderer.THINKING.includes(options.thinking ?? "") ? options.thinking! : "titles"
    this.set_theme(options.theme ?? "dark")
  }

  doing(): string {
    if (this.tool && this.tool[0] === "bash") return "Running"
    if (this.retrying) {
      const left = Math.ceil(this.retry_until - wall_s())
      return left > 0 ? `Retrying in ${left}s · ${this.retrying}` : `Retrying now · ${this.retrying}`
    }
    if (this.phase === "thinking" && !this.heard && wall_s() - this.phase_t0 > WAIT_NOTE_S) {
      return `Waiting for ${this.server} to answer`
    }
    return this.title ?? (this.phase === "writing" ? "Writing" : "Thinking")
  }

  live_tail(limit: number): Array<string> {
    const path = this.tool_file
    if (!path || limit <= 0) return []
    let size: number
    try {
      size = statSync(path).size
    } catch {
      return []
    }
    const key = `${path}\u0000${size}\u0000${Math.trunc(wall_s() * 5)}`
    if (this._tail[0] !== key) {
      const start = Math.max(size - 16384, 0)
      const buffer = Buffer.alloc(size - start)
      const fd = openSync(path, "r")
      try {
        readSync(fd, buffer, 0, buffer.length, start)
      } finally {
        closeSync(fd)
      }
      let text = utf8_decode(buffer)
      if (size <= 16384 && this.tool) {
        const prefix = `$ ${py_str(field(this.tool[1], "command", ""))}\n`
        if (text.startsWith(prefix)) text = text.slice(prefix.length)
      }
      const lines = text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n").map((l) => l.split("\r").at(-1)!)
      this._tail = [key, py_strip(text) ? lines.filter((l) => py_strip(l)) : []]
    }
    return this._tail[1].slice(-limit)
  }

  set_theme(name: string): void {
    this.theme = Object.hasOwn(style.PALETTES, name) ? name : "dark"
    this.p = style.PALETTES[this.theme]!
  }

  gap(kind: string, aside = false): void {
    if (!(aside && this.group && this.group.calls.some((c) => c.result === null))) this.end_group()
    if (kind !== "reply") this.in_reply = false
    if (this.printed) this.c.print(this.in_turn ? wrapped("rule", PIPE) : wrapped("", ""))
    this.printed = true
    this.last_kind = kind
  }

  close_turn(text: tui.Line): void {
    this.close_line()
    this.gap("done")
    this.c.print(new Block((w) => tui.gutter(w, [["rule", CLOSE]], (x) => tui.wrap(text, x))))
    this.in_turn = false
  }

  lead(): tui.Line {
    return this.in_turn ? [["rule", PIPE + "  "]] : [["", "  "]]
  }

  threaded(text: tui.Line, lead?: tui.Line): Block {
    const mark = lead ?? this.lead()
    return new Block((w) => tui.gutter(w, mark, (x) => tui.wrap(text, x), mark))
  }

  fit(text: string, margin = 7): string {
    return tui.fit(text, Math.max(this.c.width - margin, 20))
  }

  elbow(lines: ReadonlyArray<string>, style_ = "dim", indent = INDENT): tui.Lines {
    return lines.map((line) => [["rule", indent], [style_, this.fit(clean(line), INDENT.length + 1)]])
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

  reply(text: string, mark_style = ""): void {
    const rest: tui.Line = [["rule", PIPE + "  "]]
    let mark: tui.Line
    if (this.in_reply) {
      this.c.print(wrapped("rule", PIPE))
      mark = rest
    } else {
      this.gap("reply")
      this.in_reply = true
      mark = mark_style ? [["rule", BRANCH], [mark_style, "✓ "]] : [["rule", BRANCH]]
    }
    const body = tui.markdown(clean(text))
    this.c.print(new Block((w) => tui.gutter(w, mark, body, rest)))
    this.last_kind = "reply"
  }

  write(text: string, kind: string): void {
    if (this.open !== kind) {
      this.close_line()
      this.open = kind
    }
    if (kind === "text") this.phase = "writing"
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
      if (py_strip(line)) this.c.print(this.threaded([["dim italic", clean(line)]], [["rule", PIPE + " "]]))
      return
    }
    const stripped = py_strip(line)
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

  retry(data: Dict, fallback = false): void {
    let streamed = Boolean(this.partial || this.md.length || this.open)
    this.partial = ""
    this.open = null
    this.md = []
    this.fence = false
    this.summary = ""
    this.summary_shown = 0
    this.title = null
    if (this.call_state !== null) {
      const [mark, printed, last_kind, in_reply, stream_chars] = this.call_state
      this.printed = printed
      this.last_kind = last_kind
      this.in_reply = in_reply
      this.stream_chars = stream_chars
      if (this.logc !== null) {
        this.logc.drop_from(mark)
        streamed = false
      }
    }
    const reason = py_str(py_or(field(data, "reason"), ""))
    const status = truthy(field(data, "status")) ? `HTTP ${py_str(data.status)}`
      : reason.includes("cut") ? "connection cut"
      : reason.includes("refused") ? "connection refused"
      : reason.includes("answer") || reason.includes("reach") ? "no answer" : reason || "failed"
    let detail = py_str(py_or(field(data, "detail"), ""))
    if (reason.includes("refused") && !truthy(field(data, "status"))) {
      detail = `is the server running at ${this.server}?`
    }
    this.retrying = detail ? `${status}: ${detail}` : status
    const attempt = field(data, "attempt", 1)
    const maximum = field(data, "max_retries")
    if (truthy(field(data, "waiting_for_network"))) this.retrying = "Waiting for network · " + this.retrying
    if (!fallback) {
      this.retrying += maximum !== null
        ? ` · ${py_str(field(data, "layer", "stream"))} retry ${py_str(attempt)}/${py_str(maximum)}`
        : ` · attempt ${py_int(attempt) + 1}`
    }
    const retry_at = field(data, "retry_at")
    this.retry_until = truthy(retry_at) ? py_float(retry_at) : wall_s() + py_float(py_or(field(data, "wait_s"), 0))
    if (fallback) {
      this.notice(this.retrying, "warn")
    } else if (!this.live) {
      const said = truthy(field(data, "detail")) ? `: ${py_str(data.detail)}` : ""
      const count = maximum !== null ? `retry ${py_str(attempt)}/${py_str(maximum)}` : `attempt ${py_int(attempt) + 1}`
      this.notice(`⚠ ${py_str(field(data, "reason"))}${said}; retrying in ` +
        `${format_fixed(py_float(field(data, "wait_s", 0)), 1)}s (${count})`, "warn")
    }
    if (streamed) this.notice("The reply was cut off; it starts again below.", "dim")
  }

  observe(kind: string, data: Dict): void {
    if (kind === "model_call") {
      this.settle()
      this.in_reply = false
      this.retrying = null
      this.heard = false
      this.phase = "thinking"
      this.phase_t0 = wall_s()
      this.call_state = [this.logc !== null ? this.logc.mark() : 0, this.printed, this.last_kind, this.in_reply,
        this.stream_chars]
    } else if (kind === "retry") {
      this.retry(data)
    } else if (kind === "transport_fallback") {
      this.retry({ reason: data.message, detail: field(data, "detail", ""), wait_s: 0 }, true)
    } else if (kind === "stream") {
      this.retrying = null
      this.heard = true
      const event = py_str(data.event)
      const d = data.data as Dict
      if (event === "response.output_text.delta") {
        this.settle()
        const delta = py_str(field(d, "delta", ""))
        this.stream_chars += delta.length
        this.write(delta, "text")
      } else if (event === "response.reasoning_summary_part.added") {
        this.settle()
      } else if (event === "response.reasoning_summary_text.delta") {
        const delta = py_str(field(d, "delta", ""))
        this.stream_chars += delta.length
        this.summary += delta
        this.find_title(false)
      } else if (event === "response.reasoning_summary_part.done") {
        this.find_title(true)
      } else if (event === "response.output_item.done" || event === "response.completed") {
        this.settle()
        if (this.open) this.close_line()
      }
    } else if (kind === "tool_start") {
      this.settle()
      const output = field(data, "output")
      this.tool_file = output === null ? null : py_str(output)
      this._tail = [null, []]
      this.tool_start(py_str(data.name), data.args as Dict)
    } else if (kind === "tool_end") {
      this.tool_end(py_str(data.name), data.args as Dict, py_str(data.result))
    } else if (kind === "compaction" || kind === "compaction_failed") {
      this.notice(compaction_note(data), truthy(field(data, "error")) ? "warn" : "dim")
    } else if (kind === "transcript_edit") {
      if (truthy(field(data, "viewed"))) this.images_viewed(data)
      else this.context_edit(data)
    } else if (kind === "delivered") {
      this.user(py_str(field(data, "text", "")))
    }
  }

  find_title(final: boolean): void {
    if (this.title !== null) return
    const match = Renderer.TITLE.exec(this.summary)
    if (match) {
      this.title = py_strip(match[1]!)
      this.summary_shown = match[0].length
    } else if (final && py_strip(this.summary)) {
      const first = session.splitlines(py_strip(this.summary))[0]!
      this.title = first.slice(0, 100)
      this.summary_shown = this.summary.indexOf(first) + first.length
    }
  }

  settle(finished = true): void {
    this.find_title(true)
    const title = this.title
    const body = py_strip(this.summary.slice(this.summary_shown))
    this.title = null
    this.summary = ""
    this.summary_shown = 0
    if (title === null || this.thinking === "off" || (this.live && this.thinking !== "full")) return
    this.close_line()
    this.gap("reasoning")
    this.c.print(wrapped("", " ◇ " + clean(finished ? past_tense(title) : title)))
    if (this.thinking === "full") {
      for (const line of session.splitlines(body)) {
        if (py_strip(line)) this.c.print(this.threaded([["dim italic", clean(line)]], [["rule", PIPE + " "]]))
      }
    }
  }

  user(text: string, attachments: ReadonlyArray<string> = []): void {
    this.close_line()
    this.gap("user")
    let lines = session.splitlines(text)
    if (!lines.length) lines = [""]
    if (lines.length > 12) lines = [...lines.slice(0, 6), `… ${lines.length - 9} more lines`, ...lines.slice(-3)]
    const body: Array<tui.Span> = [["bold", lines.map((line) => clean(line)).join("\n")]]
    for (const label of attachments) body.push(["dim", "\n⎿  " + label])
    const band = (width: number): tui.Lines =>
      tui.gutter(width, [["accent.bold", " › "]], (x) => tui.wrap(body, x)).map((line) => {
        const padded = [...line, ["", " ".repeat(Math.max(width - tui.line_len(line), 0))] as const]
        return tui.wrap(restyle(padded, "band"), width)[0] ?? []
      })
    this.c.print(new Block(band, "user"))
    this.in_turn = true
  }

  command(text: string): void {
    this.close_line()
    this.gap("command", true)
    this.c.print(new Block((w) => tui.gutter(w, [["accent.bold", " › "]], tui.text("", clean(text)))))
  }

  shell(command: string, rc: number, output: string): void {
    this.gap("shell")
    const head = new Block((w) => tui.wrap([["shell.bold", " ! "], ["shell", clean(command)]], w))
    this.c.print(head)
    this.output_lines(output, rc === 0 ? "" : `exit ${rc}`, this.in_turn ? INDENT : " ".repeat(INDENT.length),
      this.live ? Math.max(this.c.height - 12, 20) : 40)
    this.last_output = [head, output]
  }

  info(body: tui.Renderable, kind = "info"): void {
    this.close_line()
    const lead = this.lead()
    this.c.print(new Block((w) => tui.gutter(w, lead, body, lead)))
    this.printed = true
    this.last_kind = kind
  }

  notice(text: string, style_ = "dim"): void {
    this.close_line()
    this.gap("notice", true)
    this.c.print(this.threaded([[style_, clean(text)]]))
  }

  interrupted(): void {
    const last = this.group?.calls.at(-1)
    if (last && last.result === null) last.result = STOPPED
    this.settle(false)
    this.close_turn([["err", "Interrupted"], ["dim", " · tell the model what to do instead"]])
  }

  header_parts(name: string, args: Dict, room_: number): Array<tui.Span> {
    let room = room_
    if (name === "bash") {
      const lines = session.splitlines(py_strip(clean(py_or(field(args, "command"), ""))))
      if (!lines.length) lines.push("")
      const notes: Array<tui.Span> = []
      if (lines.length > 1) notes.push(["dim", ` +${lines.length - 1} line${lines.length > 2 ? "s" : ""}`])
      const timeout = truthy(field(args, "timeout_s")) ? seconds(args.timeout_s) : null
      if (timeout !== null) notes.push(["dim", ` · timeout ${tui.duration(timeout)}`])
      room -= 2 + notes.reduce((n, [, t]) => n + t.length, 0)
      return [["shell", "$ "], ["", tui.fit(lines[0]!, Math.max(room, 12))], ...notes]
    }
    const shown = tui.fit(clean(dumps(args, { ensure_ascii: false })), Math.max(room - name.length - 2, 12))
    return [["bold", name], ["", `(${shown})`]]
  }

  header(name: string, args: Dict, meta: tui.Line | null = null, parts: tui.Line | null = null,
    lead = BRANCH): tui.Line {
    const edge = Math.min(this.c.width, 110) - 1
    const out: Array<tui.Span> = [["rule", lead]]
    const room = edge - lead.length - (meta ? tui.line_len(meta) + 2 : 0)
    out.push(...(parts ?? this.header_parts(name, args, room)))
    if (meta) {
      out.push(["", " ".repeat(Math.max(2, edge - tui.line_len(out) - tui.line_len(meta)))])
      out.push(...meta)
    }
    return out
  }

  tool_start(name: string, args: Dict): void {
    this.close_line()
    this.tool = [name, args]
    this.phase = "tool"
    this.phase_t0 = wall_s()
    if (this.live && name === "bash") {
      let g = this.group
      if (g === null) {
        this.gap("tool")
        const fresh = new Commands()
        g = this.group = fresh
        fresh.block = new Block(() => this.group_text(fresh))
        if (this.live_blocks) {
          this.c.print(fresh.block)
          fresh.printed = true
        }
      }
      g.calls.push({ command: py_str(field(args, "command", "")), args, result: null })
      g.block!.changed()
      return
    }
    if (this.live) return
    this.gap("tool")
    this.c.print(new Block(() => [this.header(name, args)]))
  }

  tool_end(name: string, args: Dict, result: string): void {
    this.tool = null
    this.phase = "thinking"
    this.phase_t0 = wall_s()
    this.tool_file = null
    this.heard = true
    if (name === "bash" && this.live && this.group) {
      const g = this.group
      const running = g.calls.find((c) => c.result === null)
      if (running) running.result = result
      const [, ok, status] = bash_parts(result)
      this.last_output = [new Block(() => [this.header(name, args, [[ok ? "dim" : "err", status]])]), result]
      g.block!.changed()
    } else if (name === "bash") {
      const [body, ok, status] = bash_parts(result)
      const head = new Block(() => [this.header(name, args, [[ok ? "dim" : "err", status]])])
      if (this.live) {
        this.gap("tool")
        this.c.print(head)
      }
      this.output_lines(body, this.live || ok ? "" : status)
      this.last_output = [head, result]
    } else {
      this.result(name, args, false, session.splitlines(result).slice(0, 3))
    }
  }

  end_group(): void {
    const g = this.group
    this.group = null
    if (g === null || g.block === null) return
    g.done = true
    if (g.printed) g.block.changed()
    else this.c.print(g.block)
  }

  group_text(g: Commands): tui.Lines {
    if (this.expanded) return this.group_detail(g)
    const running = g.calls.length > 0 && g.calls.at(-1)!.result === null
    let line: tui.Line = summary_text(g.calls.map((c) => c.command), running)
    const failed = g.calls.filter((c) => c.result !== null && c.result !== STOPPED && !bash_parts(c.result)[1])
    if (!running) line = restyle(line, "dim")
    if (failed.length) line = [...line, ["err", ` · ${failed.length} failed`]]
    if (g.calls.some((c) => c.result === STOPPED)) line = [...line, ["dim", " · stopped"]]
    const out = tui.gutter(this.c.width, [["rule", BRANCH]], (x) => tui.wrap(line, x), [["rule", PIPE + "  "]])
    for (const c of failed.slice(0, FAILED_SHOWN)) out.push(...this.failure(c))
    if (failed.length > FAILED_SHOWN) {
      const more = `… and ${failed.length - FAILED_SHOWN} more failed` +
        (this.live ? " (ctrl+o for every command)" : "")
      const lead: tui.Line = [["rule", PIPE + "    "]]
      out.push(...tui.gutter(this.c.width, lead, tui.text("dim", more), lead))
    }
    return out
  }

  failure(c: Call): tui.Lines {
    const [body, , status] = bash_parts(c.result!)
    const out: tui.Lines = [this.header("bash", c.args, [["err", status]], null, PIPE + "    ")]
    const hint = !this.live ? "" : this.c.width >= 56 ? " (ctrl+o for all of it)" : " (ctrl+o)"
    for (const line of tail_lines(body, FAILED_LINES, hint)) {
      out.push([["rule", PIPE + "      "], ["dim", this.fit(clean(line), 9)]])
    }
    return out
  }

  group_detail(g: Commands): tui.Lines {
    const out: tui.Lines = []
    g.calls.forEach((c, i) => {
      if (i) out.push([["rule", PIPE]])
      let body: string
      if (c.result === null) {
        out.push(this.header("bash", c.args, [["accent", "running"]]))
        body = ""
      } else {
        const [b, ok, status] = bash_parts(c.result)
        body = b
        out.push(this.header("bash", c.args, [[ok ? "dim" : "err", status]]))
      }
      for (const line of session.splitlines(py_strip(py_str(field(c.args, "command", "")))).slice(1)) {
        out.push([["rule", PIPE + "  "], ["", this.fit(clean("  " + line.replace(/\t/g, "    ")), 5)]])
      }
      if (c.result === null && !py_strip(body)) return
      let lines = session.splitlines(body.replace(/\n+$/, ""))
      if (!lines.length) lines = ["(no output)"]
      if (lines.length > 500) lines = [...lines.slice(0, 500), `… +${lines.length - 500} lines`]
      for (const line of lines) out.push([["rule", INDENT], ["dim", this.fit(clean(line), INDENT.length + 1)]])
    })
    return out
  }

  result(name: string, args: Dict, ok: boolean, lines: ReadonlyArray<string>): void {
    if (this.live) {
      this.gap("tool")
      this.c.print(new Block(() => [this.header(name, args, ok ? null : [["err", "failed"]])]))
    }
    this.c.print(new Block(() => this.elbow(lines, ok ? "dim" : "err")))
  }

  output_lines(body: string, status = "", indent = INDENT, keep = 6): void {
    let lines = session.splitlines(body.replace(/\n+$/, ""))
    if (lines.length > keep) {
      const head = Math.floor(keep / 2)
      const tail = keep - head - 1
      const more = `… +${lines.length - head - tail} lines` + (this.live ? " (ctrl+o for all of it)" : "")
      lines = [...lines.slice(0, head), more, ...lines.slice(-tail)]
    }
    this.c.print(new Block(() => {
      const out = this.elbow(lines.length ? lines : ["(no output)"], "dim", indent)
      if (status) out.push([["rule", indent], ["err", clean(status)]])
      return out
    }))
  }

  context_edit(data: Dict): void {
    this.close_line()
    this.gap("edit")
    this.c.print(line_block([
      ["", " ◆ "],
      ["bold", data.when === "between turns" ? "You edited the context" : "The model edited its own context"],
      ["dim", " · "],
      ["", edit_note(data)]
    ]))
  }

  images_viewed(data: Dict): void {
    this.close_line()
    this.gap("tool")
    const t0 = py_int(py_or(field(data, "tokens_before"), 0))
    const t1 = field(data, "tokens_after_est")
    const meta: tui.Line | null = t0 && t1 !== null
      ? [["dim", `≈${py_float(t1) >= t0 ? "+" : "-"}${kfmt(Math.abs(py_float(t1) - t0))} tokens`]]
      : null
    const viewed = data.viewed as ReadonlyArray<Dict>
    const parts: tui.Line = [["accent", "◉ "], ["", "Viewed " + viewed_note(viewed)]]
    this.c.print(line_block(this.header("view_image", {}, meta, parts)))
  }
}

const seconds = (value: unknown): number | null => {
  try {
    return py_float(value)
  } catch {
    return null
  }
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
    const renderer = json_out !== null
      ? new JsonEvents(json_out)
      : new Renderer(new TextConsole(options.console), { workdir })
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

export const short_path = (p: string, home: string): string =>
  home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p

export const shimmer = (value: string, now: number, p: style.Palette, theme: string): Array<tui.Span> => {
  const chars = Array.from(value)
  const colours = meter.shimmer(chars.length, now, p, theme === "dark")
  return chars.map((ch, i) => [`fg:${colours[i]!}`, ch] as const)
}

export const footer_parts = (agent: Agent): readonly [string, string] => {
  const after: Array<string> = []
  const cost = cost_text(agent, false)
  if (cost && py_float(py_or(field(agent.meta, "cost_usd"), 0)) >= 0.01) after.push(cost)
  return [`${py_str(field(agent.cfg, "model"))} · ${py_str(field(agent.cfg, "reasoning_effort"))}`, after.join(" · ")]
}

const matched_blocks = (a: string, b: string): number => {
  const find = (alo: number, ahi: number, blo: number, bhi: number): number => {
    let best_i = alo
    let best_j = blo
    let best = 0
    let lengths = new Map<number, number>()
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>()
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue
        const k = (lengths.get(j - 1) ?? 0) + 1
        next.set(j, k)
        if (k > best) {
          best_i = i - k + 1
          best_j = j - k + 1
          best = k
        }
      }
      lengths = next
    }
    if (!best) return 0
    return best + find(alo, best_i, blo, best_j) + find(best_i + best, ahi, best_j + best, bhi)
  }
  return find(0, a.length, 0, b.length)
}

export const close_match = (word: string, possibilities: ReadonlyArray<string>, cutoff = 0.6): string | null => {
  let found: readonly [number, string] | null = null
  for (const x of possibilities) {
    const score = 2 * matched_blocks(x, word) / (x.length + word.length || 1)
    if (score >= cutoff && (found === null || score > found[0] || (score === found[0] && x > found[1]))) {
      found = [score, x]
    }
  }
  return found === null ? null : found[1]
}

export const ALIASES: Record<string, string> = { "/exit": "/quit", "/clear": "/new", "/branch": "/fork" }
export const editor_command = (
  path: string,
  text: string
): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = (yield* getenv("VISUAL")) || (yield* getenv("EDITOR")) || ((yield* which("nano")) ? "nano" : "vi")
    let argv: Array<string>
    try {
      argv = session.shlex_split(raw)
    } catch {
      argv = []
    }
    if (!argv.length) argv = ["vi"]
    const lines = text.split("\n")
    const line = lines.length
    const col = lines.at(-1)!.length + 1
    const found = yield* which(argv[0]!)
    const real = found ? yield* fs.realPath(found).pipe(Effect.orElseSucceed(() => found)) : argv[0]!
    const name = real.slice(real.lastIndexOf("/") + 1).split(".")[0]!
    if (["vim", "nvim", "gvim", "mvim"].includes(name)) argv.push("+normal! G$")
    else if (["vi", "nvi", "pico"].includes(name)) argv.push(`+${line}`)
    else if (["nano", "rnano"].includes(name)) argv.push(`+${line},${col}`)
    else if (["emacs", "emacsclient", "micro"].includes(name)) argv.push(`+${line}:${col}`)
    return [...argv, path]
  })

export const NEEDS_ARG: ReadonlySet<string> = new Set(["/rename"])
export const SHELL_TAIL = 5

export const size_text = (n: number): string =>
  n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${Math.floor(n / 1024)} KB` : `${format_fixed(n / 1024 / 1024, 1)} MB`
export const UNPORTED_NOTE = "is not ported to this version yet (ticket 32c)"

const grid = (rows: ReadonlyArray<readonly [string, tui.Line]>): tui.Renderable => (width) => {
  const label_w = Math.max(...rows.map(([label]) => tui.cell_len(label)))
  const room = Math.max(width - label_w - 3, 1)
  const out: tui.Lines = []
  for (const [label, value] of rows) {
    tui.wrap(value, room).forEach((line, i) => {
      out.push([["dim", tui.pad(i ? "" : label, label_w)], ["", "   "], ...line])
    })
  }
  return out
}

export interface View {
  readonly refresh: () => void
  readonly suspend?: <A>(
    effect: Effect.Effect<A, never, InteractiveServices>
  ) => Effect.Effect<A, never, InteractiveServices>
}

export interface Composed {
  readonly text: string
  readonly images: Array<readonly [string, Uint8Array]>
  readonly labels: Array<string>
  readonly problems: Array<string>
}

export interface InteractiveOptions {
  readonly console: Console
  readonly log?: LogMarks | null
  readonly first?: string | null
  readonly overrides?: Dict
  readonly key_names?: ReadonlyArray<string>
}

export type InteractiveServices = AgentServices

export class Interactive {
  static readonly BUSY_OK = new Set(["/help", "/status", "/usage", "/thinking", "/theme", "/skills", "/diff", "/copy",
    "/quit", "/vim", "/mouse"])
  readonly cwd: string
  readonly c: Console
  readonly logc: LogMarks | null
  readonly overrides: Dict
  readonly key_names: ReadonlyArray<string>
  readonly renderer: Renderer
  readonly workers: FiberSet.FiberSet
  home = ""
  dir = ""
  agent!: Agent
  snaps!: Snapshots
  view: View | null = null
  area!: tui.InputArea
  submitted!: Queue.Queue<string | null>
  context!: Context.Context<InteractiveServices>
  fork!: (effect: Effect.Effect<unknown, unknown, InteractiveServices>) => Fiber.Fiber<unknown, unknown>
  reading = false
  images = new Map<number, readonly [string, Uint8Array]>()
  image_paths = new Map<number, string>()
  pastes = new Map<number, string>()
  shell_stop: Deferred.Deferred<void> | null = null
  shell_run: { readonly label: string; readonly chunks: Array<Uint8Array>; readonly t0: number } | null = null
  worker: Fiber.Fiber<void> | null = null
  submitting: Fiber.Fiber<unknown, unknown> | null = null
  busy = false
  stopping = false
  turns_started = 0
  turn_t0 = 0
  queued: Array<string> = []
  sent_as = new Map<string, string>()
  prefill = ""
  resumed = false
  fresh = true
  snap_warned = false
  titling = false
  setup_due = false
  first: string | null = null
  context_estimate: readonly [number, unknown] | null = null
  _said = ""
  _said_at = -1

  constructor(cwd: string, options: InteractiveOptions, renderer: Renderer, workers: FiberSet.FiberSet) {
    this.cwd = cwd
    this.c = options.console
    this.logc = options.log ?? null
    this.overrides = { ...options.overrides }
    this.key_names = options.key_names ?? []
    this.renderer = renderer
    this.workers = workers
  }

  static make(
    session_dir: string,
    cwd: string,
    options: InteractiveOptions
  ): Effect.Effect<Interactive, never, InteractiveServices | Scope.Scope> {
    return Effect.gen(function*() {
      const settings = yield* session.load_settings
      const renderer = new Renderer(options.console, {
        thinking: py_str(py_or(field(settings, "show_thinking"), "titles")),
        live: true,
        workdir: cwd,
        theme: yield* style.detect(field(settings, "theme"))
      })
      renderer.live_blocks = options.log !== undefined && options.log !== null
      renderer.logc = options.log ?? null
      const workers = yield* FiberSet.make()
      const app = new Interactive(cwd, options, renderer, workers)
      app.home = (yield* getenv("HOME")) ?? ""
      app.context = yield* Effect.context<InteractiveServices>()
      app.fork = yield* FiberSet.runtime(workers)<InteractiveServices>()
      app.submitted = yield* Queue.unbounded<string | null>()
      yield* app.open(session_dir)
      app.area = yield* app.make_prompt(settings)
      app.setup_due = (yield* session.credentials_problem(app.agent.cfg)) !== null
      const first = options.first ?? null
      app.first = app.setup_due ? null : first
      if (first && app.setup_due) app.prefill = first
      return app
    })
  }

  open(session_dir: string): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      this.dir = session_dir
      const agent = yield* Agent.make(session_dir)
      this.agent = agent
      agent.log_to_stderr = false
      agent.login_hint = "/login"
      agent.observer = (kind, data) => this.observe(kind, data)
      agent.steerable = true
      yield* hooks.attach(agent, session_dir, this.cwd)
      this.resumed = Boolean(yield* agent.start())
      this.fresh = !this.resumed || agent.items.length === 0
      const workdir = py_str(py_or(field(agent.cfg, "workdir"), this.cwd))
      this.renderer.workdir = workdir
      this.renderer.server = urlparse_host(field(agent.cfg, "api_base"))
      this.snaps = yield* Snapshots.make(session_dir, workdir)
      this.snap_warned = false
      this._said = ""
      this._said_at = -1
    })
  }

  observe(kind: string, data: Dict): void {
    if (kind === "delivered" && this.queued.length) this.queued.shift()
    if (kind === "model_call") {
      this._said = ""
      this._said_at = this.agent.items.length
    } else if (kind === "stream" && data.event === "response.output_text.delta") {
      this._said += py_str(field(isDict(data.data) ? data.data : {}, "delta", ""))
    } else if (["retry", "transport_fallback", "compaction_start", "compaction", "compaction_failed"].includes(kind)) {
      this._said = ""
    }
    if (kind === "transcript_edit") this.context_edited(data)
    this.renderer.observe(kind, data)
    this.refresh()
  }

  context_edited(data: Dict): void {
    const before = this.context_level()
    const window = field(this.agent.cfg, "context_window")
    const t1 = field(data, "tokens_after_est")
    if (before === null || !truthy(window) || t1 === null) return
    const used = field(this.agent.meta, "last_context_tokens")
    this.context_estimate = [Math.min(1, py_float(t1) / py_float(window)), used]
  }

  context_level(): number | null {
    if (this.context_estimate && this.context_estimate[1] === field(this.agent.meta, "last_context_tokens")) {
      return this.context_estimate[0]
    }
    return context_share(this.agent)
  }

  footer_parts(): readonly [string, number | null, string] {
    const [head, tail] = footer_parts(this.agent)
    return [head, this.context_level(), tail]
  }

  get palette(): style.Palette {
    return this.renderer.p
  }

  activity(now: number = Date.now() / 1000): tui.Lines {
    const r = this.renderer
    const p = r.p
    const width = this.c.width
    const pulse = 0.5 + 0.5 * Math.sin(now * 2 * Math.PI / meter.BREATH)
    const first: Array<tui.Span> = [[`fg:${meter.tint(p.dim!, p.accent!, 0.35 + 0.65 * pulse)}`, " " + DOT + " "]]
    const parts = [tui.duration(now - this.turn_t0)]
    const tokens = round_(r.stream_chars / 4, 0)
    if (tokens) parts.push(`↓ ${kfmt(tokens).toLowerCase()} tokens`)
    if (!this.stopping) parts.push("esc to interrupt")
    let doing = this.stopping ? "Stopping" : r.doing()
    while (parts.length > 1 && tui.cell_len(doing) + ("  " + parts.join(" · ")).length + 5 > width) parts.pop()
    const tail = "  " + parts.join(" · ")
    doing = tui.fit(doing, Math.max(width - tail.length - 6, 12))
    first.push(...shimmer(doing.endsWith("…") ? doing : doing + "…", now, p, r.theme), ["dim", tail])
    const out: tui.Lines = [first]
    const tool = r.tool
    if (tool && tool[0] === "bash") {
      const clock = " · " + tui.duration(now - r.phase_t0)
      const command = session.splitlines(py_strip(py_str(field(tool[1], "command", ""))))[0] ?? ""
      out.push([["rule", PIPE + "  "], ["shell", "$ "], ["", tui.fit(command, Math.max(width - 8 - clock.length, 12))],
        ["dim", clock]])
      for (const line of r.expanded && this.logc !== null ? [] : r.live_tail(TAIL_LINES)) {
        out.push([["rule", PIPE + "    "], ["dim", tui.fit(plain_line(line), Math.max(width - 8, 12))]])
      }
    }
    this.queued.forEach((text, n) => {
      const head = text ? text.split("\n")[0]! : ""
      let note = " · at the next step"
      if (n === this.queued.length - 1 && tui.cell_len(head) + note.length + 26 <= width) note += " · ↑ takes it back"
      out.push([["rule", PIPE + "  "], ["accent", "↳ "],
        ["dim", tui.fit(head, Math.max(width - 8 - note.length, 12)) + note]])
    })
    return out
  }

  get running(): boolean {
    return this.shell_stop !== null
  }

  shell_lines(now: number = Date.now() / 1000): tui.Lines {
    const run = this.shell_run
    if (!run) return []
    const secs = now - run.t0
    const width = this.c.width
    const out: tui.Lines = [[["accent", ` ${tui.SPIN[Math.trunc(secs * 8) % tui.SPIN.length]} `], ["", run.label],
      ["dim", `  ${tui.duration(secs)} · esc to stop waiting`]]]
    let lines = session.splitlines(inputs.shown_so_far(run.chunks).replace(/\n+$/, ""))
    if (lines.length > SHELL_TAIL) {
      lines = [`… +${lines.length - SHELL_TAIL + 1} lines`, ...lines.slice(-(SHELL_TAIL - 1))]
    }
    for (const line of lines) {
      out.push([["rule", "   │ "], ["dim", tui.fit(plain_line(line), Math.max(width - 6, 10))]])
    }
    return out
  }

  interrupt(): void {
    if (this.shell_stop) {
      Deferred.doneUnsafe(this.shell_stop, Exit.void)
      return
    }
    if (!this.busy) return
    this.stopping = true
    this.refresh()
    this.agent.cancel()
    this.submitting?.interruptUnsafe()
  }

  flash(text: string): void {
    this.area?.flash(text)
  }

  refresh(): void {
    this.view?.refresh()
  }

  provided<A>(effect: Effect.Effect<A, never, InteractiveServices>): Effect.Effect<A> {
    return Effect.provideContext(effect, this.context)
  }

  make_prompt(settings: Dict): Effect.Effect<tui.InputArea, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const home = yield* auth.home
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.ignore)
      const file = path_join(home, "history")
      const list = yield* inputs.load_history(file, this.cwd)
      const history: tui.History = {
        strings: () => list,
        append_string: (text) => {
          list.push(text)
          this.fork(inputs.store_history(file, this.cwd, text))
        }
      }
      const index = new inputs.FileIndex(this.cwd)
      let scanning = false
      const scan = () => {
        if (scanning || !index.stale()) return
        scanning = true
        this.fork(index.list().pipe(Effect.ensuring(Effect.sync(() => {
          scanning = false
          const area = this.area
          if (area && !area.menu.length && area.buffer.before().includes("@")) {
            area.menu = area.suggest(area.buffer.before())
            area.on_change()
          }
        }))))
      }
      scan()
      const area = new tui.InputArea(this, this.c.width, {
        commands: yield* this.menu_commands(),
        files: {
          matches: (query, limit) => {
            scan()
            return index.matches_now(query, limit)
          }
        },
        history,
        needs_arg: NEEDS_ARG,
        vim: field(settings, "editor_mode") === "vim",
        rows: this.c.height
      })
      const kind = field(settings, "context_bar")
      area.bar_kind = (meter.KINDS as ReadonlyArray<unknown>).includes(kind) ? kind as string : "wide"
      area.fork = (effect) => {
        this.fork(effect)
      }
      area.on_submit = (text) => Queue.offerUnsafe(this.submitted, text)
      area.on_change = () => this.refresh()
      return area
    })
  }

  read(prefill: string): Effect.Effect<string | null, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      this.area.commands = yield* this.menu_commands()
      this.area.prefill(prefill)
      this.reading = true
      this.refresh()
      const text = yield* Queue.take(this.submitted)
      this.reading = false
      return text
    })
  }

  add_image(data: Uint8Array, label: string): Effect.Effect<string> {
    return Effect.gen({ self: this }, function*() {
      const prepared = yield* Effect.result(attachments.prepare(data, attachments.budget(this.agent.cfg)))
      if (Result.isFailure(prepared)) {
        this.flash(`${label} was not attached (${prepared.failure.message})`)
        return ""
      }
      const n = this.images.size + 1
      this.images.set(n, [label, prepared.success])
      return `[Image #${n}]`
    })
  }

  expand_pastes(text: string): string {
    for (const [n, body] of this.pastes) text = text.replaceAll(`[Pasted text #${n} +${paste_lines(body)} lines]`, body)
    return text
  }

  for_history(text: string): string {
    text = this.expand_pastes(text)
    for (const [n, path] of this.image_paths) text = text.replaceAll(`[Image #${n}]`, session.shlex_quote(path))
    return text.replace(/\[Image #\d+\] ?/g, "")
  }

  paste_image(): Effect.Effect<string | null> {
    return this.provided(Effect.gen({ self: this }, function*() {
      const data = yield* inputs.clipboard_image
      if (!data?.length) {
        this.flash("No image on the clipboard (Cmd+V pastes text)")
        return null
      }
      const token = yield* this.add_image(data, "clipboard")
      return token ? token + " " : null
    }))
  }

  on_paste(data: string): Effect.Effect<string> {
    return this.provided(Effect.gen({ self: this }, function*() {
      const path = yield* inputs.image_path(data, this.cwd)
      if (path) {
        const read = yield* Effect.result(attachments.read(path))
        if (Result.isSuccess(read)) {
          const token = yield* this.add_image(read.success, path.slice(path.lastIndexOf("/") + 1))
          if (token) {
            this.image_paths.set(this.images.size, path)
            return token + " "
          }
        }
      }
      const lines = paste_lines(data)
      if (data.length > 1500 || lines > 20) {
        const n = this.pastes.size + 1
        this.pastes.set(n, data)
        return `[Pasted text #${n} +${lines} lines] `
      }
      return data
    }))
  }

  take_back(): string | null {
    const last = this.queued.at(-1)
    if (last === undefined || !this.agent.unqueue(this.sent_as.get(last) ?? last)) return null
    this.refresh()
    return this.queued.pop()!
  }

  edit(text: string): Effect.Effect<string | null> {
    const run = Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const expanded = this.expand_pastes(text)
      return yield* Effect.scoped(Effect.gen({ self: this }, function*() {
        const path = yield* fs.makeTempFileScoped({ prefix: "freehand-", suffix: ".md" }).pipe(Effect.orDie)
        yield* fs.writeFileString(path, expanded).pipe(Effect.orDie)
        const argv = yield* editor_command(path, expanded)
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const started = spawner.spawn(ChildProcess.make(argv[0]!, argv.slice(1), {
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit"
        }))
        const code = yield* Effect.scoped(Effect.flatMap(started, (handle) => handle.exitCode)).pipe(
          Effect.map(Number),
          Effect.orElseSucceed(() => null)
        )
        if (code === null) {
          this.flash(`Could not start the editor ${session.shlex_quote(argv[0]!)}: set $VISUAL or $EDITOR`)
          return null
        }
        if (code !== 0) return null
        const saved = yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => new Uint8Array()))
        const got = utf8_decode(saved, "replace")
        return got.endsWith("\n") ? got.slice(0, -1) : got
      }))
    })
    return this.provided(this.view?.suspend ? this.view.suspend(run) : run)
  }

  compose(text: string): Effect.Effect<Composed, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      text = this.expand_pastes(text)
      const images: Array<readonly [string, Uint8Array]> = []
      const labels: Array<string> = []
      const problems: Array<string> = []
      const budget = attachments.budget(this.agent.cfg)
      const numbers = [...new Set(Array.from(text.matchAll(/\[Image #(\d+)\]/g), (m) => Number(m[1])))]
      for (const n of numbers) {
        const found = this.images.get(n)
        if (!found) continue
        if (images.length >= attachments.IMAGES_MAX) {
          problems.push(`Only ${attachments.IMAGES_MAX} images can be attached per message.`)
          return { text, images, labels, problems }
        }
        const [label, data] = found
        const prepared = yield* Effect.result(attachments.prepare(data, budget))
        if (Result.isFailure(prepared)) {
          problems.push(`${label} was not attached (${prepared.failure.message})`)
          continue
        }
        images.push([label, prepared.success])
        labels.push(`[Image #${n}] ${label} · ${size_text(prepared.success.length)}`)
      }
      const [found, notes] = yield* inputs.find_images(text, this.cwd, budget, attachments.IMAGES_MAX - images.length)
      problems.push(...notes)
      for (const [path, data] of found) {
        images.push([path.slice(path.lastIndexOf("/") + 1), data])
        labels.push(`${short_path(path, this.home)} · ${size_text(data.length)}`)
      }
      return { text, images, labels, problems }
    })
  }

  shell(text: string): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const share = !text.startsWith("!!")
      const command = py_strip(share ? text.slice(1) : text.slice(2))
      if (!command) return
      const limit = py_int(py_or(field(this.agent.cfg, "tool_output_max_chars"), 40000))
      const first = session.splitlines(command)[0] ?? ""
      const stop = yield* Deferred.make<void>()
      const chunks: Array<Uint8Array> = []
      this.shell_stop = stop
      this.shell_run = { label: `Running ${first.slice(0, 48)}`, chunks, t0: Date.now() / 1000 }
      this.refresh()
      const got = yield* inputs.run_shell(command, this.cwd, limit, stop, chunks).pipe(
        Effect.ensuring(Effect.sync(() => {
          this.shell_stop = null
          this.shell_run = null
          this.refresh()
        }))
      )
      if (yield* Deferred.isDone(stop)) {
        this.renderer.notice(`stopped: ${first.slice(0, 60)}`, "warn")
        return
      }
      this.renderer.shell(command, got.rc, got.output)
      if (!share) return
      const shared = `I ran this command myself:\n$ ${command}\n${got.output.replace(/\s+$/, "")}\n[exit ${got.rc}]`
      const busy = this.busy
      if (busy) {
        yield* this.agent.queue_message(shared)
      } else if (Result.isFailure(yield* Effect.result(this.agent.add_user_context(shared)))) {
        this.renderer.notice("The model is working on this session in another Freehand window or terminal; this " +
          "output was not shared.", "warn")
        return
      }
      const later = busy ? "at its next step" : "with your next message"
      this.renderer.info(tui.text("dim", `The model will see this output ${later} (!! runs without sharing).`))
    })
  }

  plan(): Effect.Effect<string, never, InteractiveServices> {
    return Effect.map(plan_text(this.agent), (text) => {
      const head = text.split(" · Manage")[0]!
      return head.startsWith("Using ") ? head.slice("Using ".length) : head
    })
  }

  banner(): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      if (this.logc === null) this.c.print(new Block(() => [[]]))
      yield* this.print_banner(this.c)
      this.renderer.printed = true
      this.renderer.last_kind = "banner"
    })
  }

  print_banner(c: Console): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const cfg = this.agent.cfg
      const plan = yield* this.plan()
      const provider = py_str(py_or(field(cfg, "provider"), "openai-responses"))
      const where_full = short_path(this.cwd, this.home)
      c.print(new Block((width) => {
        const drawn = width >= brand.WIDTH + 24
        const room = width - (drawn ? brand.WIDTH + 5 : 2) - 1
        const parts = [py_str(field(cfg, "model")), py_str(field(cfg, "reasoning_effort"))]
        const extra = [...(provider !== "openai-responses" ? [provider] : []), plan]
        while (extra.length && tui.cell_len([...parts, ...extra].join(" · ")) > room) extra.pop()
        let where = where_full
        const w = tui.cell_len(where)
        if (w > room) where = "…" + tui.cells(where, w - room + 1, w)
        const lines: Array<tui.Line> = [[["dim", [...parts, ...extra].join(" · ")]], [["dim", where]]]
        return brand.banner(this.renderer.p, VERSION, lines, drawn).map((line) => tui.crop(line, width))
      }))
    })
  }

  goodbye(): string {
    const m = this.agent.meta
    const used = truthy(field(m, "input_tokens"))
      ? [`${kfmt(py_float(m.input_tokens))} in · ${kfmt(py_float(m.output_tokens))} out`]
      : []
    const cost = cost_text(this.agent, false)
    const name = this.dir.slice(this.dir.lastIndexOf("/") + 1)
    return ["Session saved", ...used, ...(cost ? [cost] : []), `freehand -c resumes it here (or --resume ${name})`]
      .join(" · ")
  }

  run(view: View): Effect.Effect<number, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      this.view = view
      yield* this.banner()
      while (true) {
        if (this.setup_due) {
          this.setup_due = false
          this.say(`The first-start sign-in ${UNPORTED_NOTE}; run \`freehand login\` and start again.`, "warn")
          continue
        }
        const prefill = this.prefill
        this.prefill = ""
        let text: string | null
        if (this.first) {
          text = this.first
          this.first = null
        } else {
          text = yield* this.read(prefill)
        }
        if (text === null) break
        if (text === tui.REWIND) {
          this.say(`Esc Esc rewind ${UNPORTED_NOTE}.`, "warn")
          continue
        }
        if (text === tui.HISTORY) {
          this.prefill = this.area.left
          this.say(`Ctrl-R search ${UNPORTED_NOTE}.`, "warn")
          continue
        }
        if (text === tui.MODEL) {
          this.prefill = this.area.left
          yield* this.handle("/model")
          continue
        }
        if (!py_strip(text)) continue
        if ((yield* this.handle(text)) === "quit") break
      }
      if (this.busy) {
        this.interrupt()
        const worker = this.worker
        if (worker) yield* Fiber.await(worker).pipe(Effect.timeoutOption(30_000))
      }
      if (this.logc === null) this.renderer.notice("Session saved · freehand -c resumes it here")
      return 0
    })
  }

  trusted(): boolean {
    return field(this.agent.cfg, "project_instructions", true) !== false
  }

  menu_commands(): Effect.Effect<Record<string, string>, never, InteractiveServices> {
    return Effect.map(usercommands.available(this.cwd, this.trusted(), Object.keys(COMMANDS)), (found) => ({
      ...COMMANDS,
      ...Object.fromEntries(found.map((c) => [
        "/" + c.name,
        c.description + (c.kind === "skill" ? " (skill)" : "")
      ]))
    }))
  }

  say(text: string, style_ = ""): void {
    this.renderer.info(tui.text(style_, text))
  }

  handle(given: string): Effect.Effect<"quit" | null, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      let stripped = py_strip(given)
      const literal = /^\s/.test(given)
      if (!literal && stripped.startsWith("!")) {
        yield* this.shell(stripped)
        return null
      }
      let cmd = stripped && !literal ? stripped.split(/\s+/)[0]! : ""
      if (Object.hasOwn(ALIASES, cmd)) {
        stripped = ALIASES[cmd]! + stripped.slice(cmd.length)
        cmd = ALIASES[cmd]!
      }
      if (stripped.startsWith("/") && Object.hasOwn(COMMANDS, cmd)) {
        this.renderer.command(stripped)
        if (this.busy && !Interactive.BUSY_OK.has(cmd)) {
          this.prefill = stripped
          this.renderer.info(tui.text("dim", `${cmd} runs once the model is done; it is back in the input (esc stops ` +
            "the model)"))
          return null
        }
        return yield* this.command(stripped)
      }
      let model_text: string | null = null
      if (/^\/[a-z0-9][a-z0-9_-]*$/.test(cmd)) {
        model_text = yield* usercommands.expand(this.cwd, stripped, this.trusted(), Object.keys(COMMANDS))
      }
      if (model_text === null && /^\/[a-z0-9_-]+$/.test(cmd)) {
        const near = close_match(cmd, Object.keys(yield* this.menu_commands()))
        this.renderer.command(stripped)
        const meant = near ? ` Did you mean ${near}?` : ""
        this.say(`No command ${cmd}.${meant} /help lists them; a space first sends it to the model.`, "warn")
        this.prefill = stripped
        return null
      }
      const composed = yield* this.compose(model_text ?? given)
      if (this.busy) {
        if (composed.images.length) {
          this.renderer.notice("Images go with a new message once the model is done (esc stops it); your message is " +
            "back in the input.", "warn")
          this.prefill = given
          return null
        }
        this.queued.push(given)
        this.sent_as.set(given, composed.text)
        yield* this.agent.queue_message(composed.text)
        this.refresh()
        return null
      }
      this.renderer.user(stripped, composed.labels)
      for (const note of composed.problems) this.renderer.info(tui.text("warn", note))
      yield* this.start_turn(composed.text, composed.images)
      return null
    })
  }

  command(text: string): Effect.Effect<"quit" | null, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const cmd = text.split(" ")[0]!
      if (cmd === "/quit") return "quit"
      if (cmd === "/status") yield* this.status()
      else this.say(`${cmd} ${UNPORTED_NOTE}.`, "warn")
      return null
    })
  }

  credentials(): Effect.Effect<Array<string>, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const store = yield* auth.Store.make()
      const acct = yield* store.active().pipe(Effect.orElseSucceed(() => null))
      const found: Array<string> = []
      const chatgpt = field(this.agent.meta, "auth") === "chatgpt" || plan_signs(this.agent.cfg)
      const env = py_str(py_or(field(this.agent.cfg, "api_key_env"), ""))
      if (acct && truthy(field(acct, "refresh_token"))) {
        found.push(`ChatGPT sign-in (${py_str(py_or(field(acct, "email"), field(acct, "subject")))})` +
          (truthy(field(acct, "plan_usage")) ? "" : ", plan usage not enabled") + (chatgpt ? " (in use)" : ""))
      }
      if (yield* copilot.ready) found.push("GitHub Copilot (official runtime)")
      const saved = yield* store.api_keys().pipe(Effect.orElseSucceed((): Record<string, string> => ({})))
      for (const name of [...new Set([...this.key_names, ...Object.keys(saved)])].sort()) {
        const used = name === env && !chatgpt ? " (in use)" : ""
        if (yield* getenv(name)) found.push(`${name} in the environment${used}`)
        else if (Object.hasOwn(saved, name)) found.push(`${name} saved${used}`)
      }
      return found
    })
  }

  status(): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const m = this.agent.meta
      const cfg = this.agent.cfg
      const window = py_int(py_or(field(cfg, "context_window"), 0))
      const used = py_int(field(m, "last_context_tokens", 0))
      const input = py_int(field(m, "input_tokens", 0))
      const pct = (x: number) => format_fixed(round_(x, 0), 0)
      const cached = input ? ` (${pct(100 * py_int(field(m, "cached_tokens", 0)) / input)}% cached)` : ""
      const credentials = (yield* this.credentials()).join(" · ")
      const cost = cost_text(this.agent)
      const settings = yield* session.load_settings
      const servers = Object.keys(mcp.servers(settings)).length
      const skills = (yield* session.skills(this.cwd, this.trusted())).length
      const plain = (value: string): tui.Line => [["", value]]
      this.renderer.info(grid([
        ["Model", plain(`${py_str(cfg.model)} · ${py_str(field(cfg, "reasoning_effort"))} · ` +
          py_str(py_or(field(cfg, "provider"), "openai-responses")))],
        ["Account", plain(yield* plan_text(this.agent))],
        ["Credentials", credentials ? plain(credentials) : [["warn", "none: /login"]]],
        ["Context", plain(`${group_thousands(used)} tokens` +
          (window ? ` of ${group_thousands(window)} (${pct(100 * used / window)}%)` : ""))],
        ["This session", plain(`model calls ${py_str(m.model_calls)} · tool calls ${py_str(m.tool_calls)} · ` +
          `context edits ${py_str(m.transcript_edits)}`)],
        ["Tokens", plain(`in ${group_thousands(input)}${cached} · out ${group_thousands(py_int(m.output_tokens))}` +
          (cost ? ` · ${cost}` : ""))],
        ["Extras", plain(`${servers} MCP server${servers !== 1 ? "s" : ""} (/mcp) · ` +
          `${skills} skill${skills !== 1 ? "s" : ""} (/skills)`)],
        ["Session", plain(short_path(this.dir, this.home))]
      ]))
    })
  }

  start_turn(
    text: string,
    images: ReadonlyArray<readonly [string, Uint8Array]> = []
  ): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      this.agent.reset_cancel()
      this.busy = true
      this.stopping = false
      this.turns_started += 1
      this.turn_t0 = Date.now() / 1000
      this.renderer.stream_chars = 0
      const work = Effect.gen({ self: this }, function*() {
        let message: string | null = text
        let attached = images
        while (message) {
          if (!(yield* this.send(message, attached))) break
          attached = []
          const leftovers = this.agent.take_inbox()
          if (leftovers.length) this.queued = []
          message = leftovers.length ? leftovers.join("\n\n") : null
          if (message) this.renderer.user(message)
        }
      }).pipe(Effect.ensuring(Effect.sync(() => {
        this.return_pending()
        this.stopping = false
        this.renderer.close_line()
        this.busy = false
        this.refresh()
      })))
      this.worker = yield* FiberSet.run(this.workers, work, { startImmediately: true })
      this.refresh()
    })
  }

  return_pending(): void {
    const pending = this.agent.take_inbox()
    const queued = [...this.queued]
    this.queued = []
    const restored: Array<string> = []
    for (const message of pending) {
      const index = queued.findIndex((t) => (this.sent_as.get(t) ?? t) === message)
      restored.push(index >= 0 ? queued.splice(index, 1)[0]! : message)
    }
    this.sent_as.clear()
    if (!restored.length) return
    this.renderer.info(tui.text("dim", "Not sent: " + restored.map((t) => t.split("\n")[0]!.slice(0, 60)).join(" / ") +
      " · back in the input"))
    if (this.area) this.area.give_back(restored.join("\n\n"))
    else this.prefill = [...restored, ...(this.prefill ? [this.prefill] : [])].join("\n\n")
  }

  messages(): Effect.Effect<Array<unknown>, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const raw = yield* Effect.option(fs.readFileString(path_join(this.dir, "messages.json")))
      if (Option.isNone(raw)) return []
      try {
        const value = loads(raw.value)
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    })
  }

  finish_snapshot(): Effect.Effect<void, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const entries = this.snaps.disabled ? [] : yield* this.snaps.entries()
      const last = entries.at(-1)
      if (!last || truthy(field(last, "end"))) return
      const commit = py_str(last.commit)
      yield* this.snaps.diff(commit, null, 0).pipe(
        Effect.flatMap((d) => this.snaps.finish(commit, py_str(d.to))),
        Effect.ignore
      )
    })
  }

  send(
    given: string,
    images: ReadonlyArray<readonly [string, Uint8Array]> = []
  ): Effect.Effect<boolean, never, InteractiveServices> {
    return Effect.gen({ self: this }, function*() {
      const agent = this.agent
      yield* agent.sync()
      const asked = given
      const at = agent.items.length
      const sent = float_(Date.now() / 1000)
      const record = (commit: string | null) =>
        Effect.gen({ self: this }, function*() {
          yield* session._atomic_write_json(path_join(this.dir, "messages.json"), [
            ...(yield* this.messages()),
            { items: at, commit, text: py_head(asked, 4000), time: sent }
          ])
        })
      const ready = yield* this.snaps.checkpoint_async(
        tui.fit(session.splitlines(py_strip(asked))[0] ?? "", 80),
        record,
        this.workers
      )
      agent.tools_gate = ready
      const parts: Array<Dict> = []
      for (const [, data] of images) {
        yield* exporter.store_image(this.dir, data).pipe(Effect.ignore)
        const part = image_part(data)
        if (part) parts.push(part)
      }
      let text = given
      if (this.fresh) {
        text = (yield* session.context_block(this.cwd, { project: this.trusted() })) + text
        this.fresh = false
      }
      const t0 = Date.now() / 1000
      const stopped = Effect.gen({ self: this }, function*() {
        const cut = agent.items.length === this._said_at ? py_strip(this._said) : ""
        const kept = cut ? said_item(agent.provider.name, cut) : null
        if (kept) yield* agent.journal("assistant", { text: cut })
        yield* agent.interrupted()
        if (kept) {
          agent.items.push(kept)
          yield* agent.save_transcript()
          yield* agent.save_meta()
        }
      })
      const submitting = yield* Effect.forkChild(agent.submit(text, parts, stopped, false), { startImmediately: true })
      this.submitting = submitting
      const exit = yield* Fiber.await(submitting)
      this.submitting = null
      agent.tools_gate = null
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          this._said = ""
          this.renderer.interrupted()
          this.return_pending()
          return false
        }
        yield* Deferred.await(ready)
        this.renderer.settle(false)
        const busy = Cause.findErrorOption(exit.cause)
        const said = Option.isSome(busy) && busy.value instanceof SessionBusy
          ? busy.value.message
          : `error: ${error_repr(Cause.squash(exit.cause))}`
        this.renderer.close_turn([["err", said]])
        return false
      }
      yield* Deferred.await(ready)
      yield* this.finish_snapshot()
      if (this.snaps.disabled && !this.snap_warned) {
        this.renderer.notice(this.snaps.disabled, "warn")
        this.snap_warned = true
      }
      this.renderer.settle()
      this.renderer.close_line()
      const [status, summary] = exit.value
      const elapsed = Date.now() / 1000 - t0
      yield* hooks.run_event("post_turn", {
        session: this.dir.slice(this.dir.lastIndexOf("/") + 1),
        cwd: this.cwd,
        status,
        elapsed_s: float_(round_(elapsed, 1))
      }, this.cwd, false)
      if (status === "context_full") {
        this.renderer.close_turn([["err", `The conversation no longer fits: ${py_str(summary)}. /context opens the ` +
          "transcript so you can cut it down (the model's own edits work the same way), /new starts a fresh session, " +
          "/model can switch to a model with a larger window."]])
      } else if (status !== "replied" && status !== "done") {
        this.renderer.close_turn([["err", `${status}: ${py_str(summary)}`]])
      } else {
        this.renderer.close_turn([["ok", "✓ "], ["dim", `Worked for ${tui.duration(elapsed)}`]])
        if (!this.titling && (yield* session.auto_titles)) {
          this.titling = true
          yield* FiberSet.run(this.workers, session.auto_title(this.dir))
        }
      }
      const window = py_float(py_or(field(agent.cfg, "context_window"), 0))
      const last = py_float(field(agent.meta, "last_context_tokens", 0))
      if (window && last >= 0.85 * window && status !== "context_full") {
        this.renderer.notice(`The context is ${format_fixed(round_(100 * last / window, 0), 0)}% full. The model ` +
          "sees this too and can trim its transcript; /context lets you do it.", "warn")
      }
      return status === "replied" || status === "done"
    })
  }
}

const error_repr = (error: unknown): string =>
  error instanceof Error ? `${error.name}(${py_repr(error.message)})` : py_repr(String(error))
