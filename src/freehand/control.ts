import { tmpdir } from "node:os"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as attachments from "./attachments.ts"
import * as exporter from "./export.ts"
import * as hooks from "./hooks.ts"
import { run_shell } from "./inputs.ts"
import { Agent, type AgentServices, image_mime, image_part, now, SessionBusy } from "./runtime/agent.ts"
import { _lock_state } from "./runtime/auth.ts"
import { validate } from "./runtime/compaction.ts"
import {
  b64decode,
  type Dict,
  expanduser,
  field,
  float_,
  group_thousands,
  isDict,
  dumps,
  loads,
  path_join,
  py_float,
  PyFloat,
  py_head,
  py_int,
  py_len,
  py_or,
  py_repr,
  py_split,
  py_str,
  py_strip,
  round_,
  truthy,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import { type Change, type SnapshotError, Snapshots } from "./snapshots.ts"
import { Suggestions } from "./suggestions.ts"
import { in_related_worktree } from "./workbench.ts"
import * as ui from "./ui.ts"

export const OUTPUT_MAX = 20000
export const IMAGES_MAX = attachments.IMAGES_MAX
export const BUFFER_MAX = 500

export const doing = (event: Dict, was: Dict | null): Dict | null => {
  const kind = field(event, "type")
  const label: Dict = was && truthy(field(was, "label")) ? { label: was.label } : {}
  if (kind === "model_call" || kind === "reasoning" || kind === "tool_end" || kind === "retry_end") {
    return kind === "reasoning" && was && was.kind === "thinking" ? was : { kind: "thinking", ...label }
  }
  if (kind === "text") return was && was.kind === "writing" ? was : { kind: "writing", ...label }
  if (kind === "tool_start") {
    const raw = field(event, "args")
    const args = isDict(raw) ? raw : {}
    const given = field(args, "description")
    const description = typeof given === "string" ? py_head(py_split(given).join(" "), 120) : ""
    const line = description ||
      (session.splitlines(py_str(py_or(field(args, "command"), ""))).map(py_strip).find((ln) => ln) ?? "")
    const labelled: Dict = description ? { label: description } : label
    return field(event, "name") === "bash"
      ? { kind: "command", text: py_head(line, 160), ...labelled }
      : { kind: "tool", text: py_str(py_or(field(event, "name"), "")), ...labelled }
  }
  if (kind === "retry") return { kind: "retrying", ...label }
  if (kind === "compaction_start") return { kind: "compacting", ...label }
  if (kind === "turn_end" || kind === "idle" || kind === "interrupt") return null
  return was
}

export class ControlError extends Data.TaggedError("ControlError")<{
  readonly message: string
  readonly detail: string
}> {}

export class ImageRefused extends Data.TaggedError("ImageRefused")<{
  readonly status: number
  readonly message: string
}> {}

const refuse = (message: string, detail = ""): ControlError => new ControlError({ message, detail })

export const clip = (text: string, limit = OUTPUT_MAX): string => {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  const half = Math.floor(limit / 2)
  return chars.slice(0, half).join("") + `\n… ${group_thousands(chars.length - limit)} characters …\n` +
    chars.slice(chars.length - half).join("")
}

export const edit_event = (data: Dict, you: boolean): Dict => {
  const viewed = field(data, "viewed")
  if (truthy(viewed) && Array.isArray(viewed)) {
    return { type: "context_edit", viewed: true, note: ui.viewed_note(viewed.filter(isDict)) }
  }
  return {
    type: "context_edit",
    you,
    note: ui.edit_note(data),
    tokens_before: field(data, "tokens_before"),
    tokens_after: field(data, "tokens_after_est")
  }
}

export const item_summary = (item: unknown): Dict => {
  const size = py_len(dumps(item, { ensure_ascii: false }))
  let kind = "note"
  const texts: Array<string> = []
  if (isDict(item)) {
    const role = field(item, "role")
    const typ = field(item, "type")
    const content = field(item, "content")
    const blocks = Array.isArray(content) ? content : []
    const types = new Set(blocks.filter(isDict).map((b) => field(b, "type")))
    const has = (...names: Array<string>) => names.some((n) => types.has(n))
    if (typ === "reasoning" || (has("thinking", "redacted_thinking") && !has("text", "tool_use"))) {
      kind = "reasoning"
    } else if (typ === "function_call" || (role === "assistant" && (truthy(field(item, "tool_calls")) || has("tool_use")))) {
      kind = "call"
    } else if (typ === "function_call_output" || role === "tool" || has("tool_result")) {
      kind = "result"
    } else if (role === "user") {
      kind = "user"
    } else if (role === "assistant") {
      kind = "assistant"
    }
    if (typeof content === "string") texts.push(content)
    for (const b of blocks) {
      if (!isDict(b)) continue
      const input = py_or(field(b, "input"), {})
      texts.push(py_str(py_or(field(b, "text"), py_or(field(b, "content"),
        py_or(isDict(input) ? field(input, "command") : null, "")))))
    }
    texts.push(py_str(py_or(field(item, "output"), "")))
    const summary = py_or(field(item, "summary"), [])
    for (const part of Array.isArray(summary) ? summary : []) {
      if (isDict(part)) texts.push(py_str(py_or(field(part, "text"), "")))
    }
    if (typ === "function_call") {
      const args = field(item, "arguments")
      try {
        const parsed = loads(py_str(py_or(args, "{}")))
        texts.push(py_str(py_or(isDict(parsed) ? field(parsed, "command") : null, args)))
      } catch {
        texts.push(py_str(args))
      }
    }
    const calls = py_or(field(item, "tool_calls"), [])
    for (const call of Array.isArray(calls) ? calls : []) {
      const fn = isDict(call) ? py_or(field(call, "function"), {}) : {}
      texts.push(py_str(py_or(isDict(fn) ? field(fn, "arguments") : null, "")))
    }
  }
  const ascii = size < 5_000_000 ? dumps(item) : ""
  const images = size < 5_000_000 ? ascii.split('"input_image"').length - 1 + ascii.split('"image"').length - 1 : 0
  const preview = Array.from(py_split(texts.filter((t) => t).join(" ")).join(" ")).slice(0, 160).join("")
  if (kind === "user" && preview.startsWith("[harness]")) kind = "note"
  return { kind, chars: size, preview, images }
}

const took = (seconds: unknown): string => `${round_(py_float(py_or(seconds, 0)), 1).toFixed(1)}s`

const moment = (ts: unknown): unknown => ts instanceof PyFloat ? ts.value : ts

export const history = (d: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const out: Array<Dict> = []
    let asked = 0
    const stored = (yield* exporter.stored_images(d))[Symbol.iterator]()
    const pictures = new Map<unknown, Array<string>>()
    for (const ev of yield* exporter.journal(d)) {
      if (ev.kind === "user" && py_int(py_or(field(ev, "images"), 0))) {
        const names: Array<string> = []
        for (let i = 0; i < py_int(ev.images); i++) {
          const next = stored.next()
          if (!next.done) names.push(next.value.slice(next.value.lastIndexOf("/") + 1))
        }
        pictures.set(moment(field(ev, "ts")), names)
      }
    }
    for (const e of yield* exporter.timeline(d)) {
      const k = e.kind
      if (k === "user") {
        const entry: Dict = {
          type: "user",
          text: e.text,
          queued: truthy(field(e, "queued")),
          images: field(e, "images", 0),
          at: field(e, "ts"),
          pictures: pictures.get(moment(field(e, "ts"))) ?? []
        }
        if (!truthy(field(e, "queued"))) {
          entry.n = asked
          asked += 1
        }
        out.push(entry)
      } else if (k === "shared") {
        out.push({ type: "shared", text: clip(py_str(e.text)) })
      } else if (k === "assistant") {
        out.push({ type: "assistant", text: e.text, at: field(e, "ts") })
      } else if (k === "reasoning") {
        out.push({ type: "thought", text: e.text, at: field(e, "ts") })
      } else if (k === "finish") {
        out.push({ type: "finish", summary: e.summary, at: field(e, "ts") })
      } else if (k === "edit") {
        const keys = ["tokens_before", "tokens_after_est", "before", "after", "viewed", "images_before", "images_after"]
        out.push(edit_event(Object.fromEntries(keys.map((key) => [key, field(e, key)])), truthy(field(e, "you"))))
      } else if (k === "compaction" || k === "compaction_failed") {
        out.push({ type: "compaction", note: ui.compaction_note(e) })
      } else if (k === "interrupt") {
        const last = out.at(-1)
        if (last && last.type === "assistant") last.cut = true
        out.push({ type: "interrupt", at: field(e, "ts") })
      } else if (k === "refusal") {
        out.push({ type: "turn_end", status: "stopped_refusal", summary: "" })
      } else if (k === "turn_end") {
        out.push({ type: "turn_end", status: e.status, summary: e.summary, at: field(e, "ts") })
      } else if (k === "changes") {
        out.push({ type: "changes", files: e.files, commit: field(e, "commit"), to: field(e, "to") })
      } else if (k === "bash" || k === "apply_patch" || k === "view_image") {
        const raw = py_or(field(e, "result"), {})
        const r = isDict(raw) ? raw : {}
        const given = isDict(e.args) ? e.args : {}
        const args = Object.hasOwn(given, "_truncated") ? { command: given._truncated } : given
        const done = Object.keys(r).length > 0
        const entry: Dict = { type: "tool", name: k, args, done, ok: true, status: "", at: field(r, "ts") }
        if (k === "bash" && done) {
          const ok = field(r, "exit_code") === 0 && !truthy(field(r, "killed"))
          const spent = took(field(r, "duration_s"))
          Object.assign(entry, {
            output: clip((yield* exporter.bash_output(e)).replace(/\n+$/, "")),
            ok,
            status: truthy(field(r, "killed")) ? `killed after ${spent}` : ok ? spent
              : `exit ${py_str(field(r, "exit_code"))} · ${spent}`
          })
        } else if (!done) {
          Object.assign(entry, { ok: false, status: truthy(field(e, "stopped")) ? "stopped" : "no result" })
        }
        out.push(entry)
      }
    }
    return out
  })

const hex_id = (): string => crypto.randomUUID().replaceAll("-", "")

const read_dict = (path: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* Effect.option(fs.readFile(path))
    if (Option.isNone(raw)) return {}
    try {
      const value = loads(utf8_decode(raw.value))
      return isDict(value) ? value : {}
    } catch {
      return {}
    }
  })

const python_repr = (error: unknown): string =>
  error instanceof Error ? `${error.name}(${py_repr(error.message)})` : py_repr(String(error))

export type Listener = (event: Dict) => void

export type Images = ReadonlyArray<readonly [string, Uint8Array]>

type Outgoing =
  | {
    readonly event: Dict | Effect.Effect<Dict, never, FileSystem.FileSystem>
    readonly live: Dict | null
    readonly cfg: Dict
  }
  | { readonly job: Effect.Effect<void, never, AgentServices>; readonly done: Deferred.Deferred<void> | null }

interface Shell {
  readonly stop: Deferred.Deferred<void>
}

export const IMAGE_FILE_MAX = 20_000_000
export const TAIL_EVERY = Duration.millis(200)
export const WATCH_EVERY = Duration.millis(500)

const image_bytes = (url: unknown): Uint8Array => b64decode(py_str(url).split(",", 2)[1] ?? "") ?? new Uint8Array()

const picture_name = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export class Controller {
  readonly listeners: Array<Listener> = []
  readonly buffer: Array<Dict> = []
  queued: Array<string> = []
  waiting: Array<Dict> = []
  deferred: Array<readonly [string, Images]> = []
  pending: Dict = {}
  readonly lock = Semaphore.makeUnsafe(1)
  busy = false
  stopping = false
  retry: Dict | null = null
  doing: Dict | null = null
  transport_notice: Dict | null = null
  seq = 0
  asked_at = 0.0
  elsewhere = false
  elsewhere_since: number | null = null
  closed = false
  titling = false
  mcp_names: Array<string> | null = null
  mcp_refresh: string | null = null
  suggestion_turn: string | null = null
  shell_running: Shell | null = null
  submitting: Fiber.Fiber<unknown, unknown> | null = null
  tail: Deferred.Deferred<void> | null = null
  journal_size = 0
  _interrupted_event: Dict | null = null
  _turn_tools = 0
  _last_snap: Deferred.Deferred<void> | null = null
  _said = ""
  _said_at = -1

  readonly dir: string
  readonly cwd: string
  readonly agent: Agent
  readonly scope: Scope.Closeable
  readonly workers: FiberSet.FiberSet
  readonly outgoing: Queue.Queue<Outgoing>
  fresh: boolean
  suggestions!: Suggestions
  snaps!: Snapshots

  constructor(
    dir: string,
    cwd: string,
    agent: Agent,
    scope: Scope.Closeable,
    workers: FiberSet.FiberSet,
    outgoing: Queue.Queue<Outgoing>,
    fresh: boolean
  ) {
    this.dir = dir
    this.cwd = cwd
    this.agent = agent
    this.scope = scope
    this.workers = workers
    this.outgoing = outgoing
    this.fresh = fresh
  }

  static make(session_dir: string, cwd: string): Effect.Effect<Controller, never, AgentServices> {
    return Effect.gen(function*() {
      const agent = yield* Agent.make(session_dir)
      agent.log_to_stderr = false
      agent.steerable = true
      yield* hooks.attach(agent, session_dir, cwd)
      const resumed = yield* agent.start()
      const scope = yield* Scope.make()
      const workers = yield* FiberSet.make().pipe(Scope.provide(scope))
      const outgoing = yield* Queue.unbounded<Outgoing>()
      const c = new Controller(session_dir, cwd, agent, scope, workers, outgoing, !resumed || agent.items.length === 0)
      c.snaps = yield* Snapshots.make(session_dir, py_str(py_or(field(agent.cfg, "workdir"), cwd)))
      agent.observer = (kind, data) => c.observe(kind, data)
      c.elsewhere = yield* c.locked_elsewhere()
      c.journal_size = yield* c._journal_size()
      c.suggestions = yield* Suggestions.make(
        path_join(session_dir, ".state/suggestion.json"),
        (result) => c.publish_suggestion(result),
        workers
      )
      const marker = yield* read_dict(path_join(session_dir, ".state/workbench.json"))
      const outcome = field(marker, "outcome")
      c.suggestion_turn = (outcome === "replied" || outcome === "done") && typeof marker.turn_id === "string"
        ? marker.turn_id
        : null
      yield* FiberSet.run(workers, Effect.forever(Effect.flatMap(Queue.take(c.outgoing), (out) => c.publish(out))))
      yield* FiberSet.run(workers, c.watch())
      return c
    })
  }

  emit(event: Dict, with_state: boolean | Dict = false): void {
    const kind = field(event, "type")
    if (kind === "turn_end") {
      const status = field(event, "status")
      this.suggestion_turn = status === "replied" || status === "done" ? hex_id() : null
    }
    if (kind === "retry") {
      this.retry = { ...event }
    } else if (
      kind === "model_call" || kind === "text" || kind === "reasoning" || kind === "tool_start" ||
      kind === "retry_end" || kind === "turn_end" || kind === "transport_fallback"
    ) {
      this.retry = null
    }
    this.doing = doing(event, this.doing)
    if (kind === "transport_fallback") this.transport_notice = { ...event }
    else if (kind === "model_call" || kind === "turn_end") this.transport_notice = null
    const marked = kind === "turn_end" ? { ...event, _turn: this.suggestion_turn } : event
    const live = with_state === true ? this.live() : with_state === false ? null : with_state
    Queue.offerUnsafe(this.outgoing, { event: marked, live, cfg: { ...this.agent.cfg } })
  }

  emit_built(event: Effect.Effect<Dict, never, FileSystem.FileSystem>): void {
    Queue.offerUnsafe(this.outgoing, { event, live: null, cfg: { ...this.agent.cfg } })
  }

  in_order(job: Effect.Effect<void, never, AgentServices>): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      const done = yield* Deferred.make<void>()
      Queue.offerUnsafe(this.outgoing, { job, done })
      yield* Deferred.await(done)
    })
  }

  start_job(job: Effect.Effect<void, never, AgentServices>): void {
    Queue.offerUnsafe(this.outgoing, { job, done: null })
  }

  get settled(): Effect.Effect<void> {
    return this.in_order(Effect.void)
  }

  publish(out: Outgoing): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      if ("job" in out) {
        if (out.done === null) yield* FiberSet.run(this.workers, out.job)
        else yield* Effect.ensuring(out.job, Deferred.done(out.done, Exit.void))
        return
      }
      let event = Effect.isEffect(out.event) ? yield* out.event : out.event
      if (out.live !== null) event = { ...event, state: yield* this.state(out.live, out.cfg) }
      if (field(event, "type") === "turn_end") {
        const { _turn, ...rest } = event
        event = rest
        yield* session._atomic_write_json(path_join(this.dir, ".state/workbench.json"), {
          outcome: field(event, "status"),
          time: float_(yield* now),
          turn_id: _turn ?? null,
          summary: py_head(py_str(py_or(field(event, "summary"), "")), 300)
        }).pipe(Effect.catchDefect(() => Effect.void))
      }
      this.seq += 1
      event = { ...event, seq: this.seq }
      this.buffer.push(event)
      if (this.buffer.length > BUFFER_MAX) this.buffer.shift()
      for (const listener of this.listeners.slice()) {
        try {
          listener(event)
        } catch {
          continue
        }
      }
    })
  }

  replay_after(last_seq: number): Array<Dict> | null {
    if (last_seq < 0 || last_seq > this.seq) return null
    if (last_seq === this.seq) return []
    if (!this.buffer.length || py_int(this.buffer[0]!.seq) > last_seq + 1) return null
    return this.buffer.filter((ev) => py_int(ev.seq) > last_seq)
  }

  live(): Dict {
    const cfg = this.agent.cfg
    const m = this.agent.meta
    return {
      busy: this.busy,
      stopping: this.stopping,
      retry: this.retry,
      transport_notice: this.transport_notice,
      elsewhere: this.elsewhere && !this.busy,
      image_max_bytes: attachments.budget(cfg),
      model: field(cfg, "model"),
      reasoning_effort: field(cfg, "reasoning_effort"),
      compaction: field(cfg, "compaction"),
      progress_updates: field(cfg, "progress_updates") === true,
      next_question: field(cfg, "next_question") === true,
      suggestion_turn: this.suggestion_turn,
      provider: py_or(field(cfg, "provider"), "openai-responses"),
      models_scope: ui.models_scope(cfg),
      connection: py_or(field(cfg, "connection_id"), "current"),
      context_tokens: py_or(field(m, "last_context_tokens"), 0),
      context_window: field(cfg, "context_window"),
      context_share: ui.context_share(this.agent),
      cost: ui.cost_text(this.agent, false),
      model_calls: field(m, "model_calls", 0),
      since: this.busy ? this.asked_at : this.elsewhere ? this.elsewhere_since : null,
      steer: steerable(this.agent),
      commands: field(m, "bash_calls", 0),
      items: this.agent.items.length,
      undo_off: null,
      queued: [...this.queued],
      queued_messages: [...this.waiting],
      pending: { ...this.pending }
    }
  }

  state(given: Dict | null = null, cfg: Dict = this.agent.cfg): Effect.Effect<Dict, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const m = this.agent.meta
      const info = yield* session.info(this.dir)
      const account = yield* this.account()
      const service = yield* ui.service_text(cfg, py_str(py_or(field(m, "auth"), "")))
      const live = given ?? this.live()
      const efforts = yield* session.model_efforts(
        cfg,
        py_str(py_or(field(live.pending as Dict, "model"), field(cfg, "model")))
      )
      const {
        busy,
        stopping,
        retry,
        transport_notice,
        elsewhere,
        image_max_bytes,
        model,
        reasoning_effort,
        ...rest
      } = live
      return {
        id: name_of(this.dir),
        title: py_or(field(info, "title"), ""),
        cwd: this.cwd,
        busy,
        project: session.project_path(info),
        stopping,
        retry,
        transport_notice,
        elsewhere,
        pinned: truthy(field(info, "pinned")),
        archived: truthy(field(info, "archived")),
        image_max_bytes,
        model,
        reasoning_effort,
        efforts,
        compaction: rest.compaction,
        progress_updates: rest.progress_updates,
        next_question: rest.next_question,
        suggestion_turn: rest.suggestion_turn,
        provider: rest.provider,
        models_scope: rest.models_scope,
        connection: rest.connection,
        account,
        service,
        context_tokens: rest.context_tokens,
        context_window: rest.context_window,
        context_share: rest.context_share,
        cost: rest.cost,
        model_calls: rest.model_calls,
        since: rest.since,
        steer: rest.steer,
        commands: rest.commands,
        items: rest.items,
        undo_off: rest.undo_off,
        queued: rest.queued,
        queued_messages: rest.queued_messages,
        pending: rest.pending
      }
    })
  }

  invalidate_suggestion(persist = true): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.suggestions.cancel()
      this.suggestion_turn = null
      if (!persist) return
      yield* this.in_order(Effect.gen({ self: this }, function*() {
        const path = path_join(this.dir, ".state/workbench.json")
        const fs = yield* FileSystem.FileSystem
        const raw = yield* Effect.option(fs.readFile(path))
        if (Option.isNone(raw)) return
        let marker: unknown
        try {
          marker = loads(utf8_decode(raw.value))
        } catch {
          return
        }
        if (!isDict(marker)) return
        delete marker.turn_id
        yield* session._atomic_write_json(path, marker).pipe(Effect.catchDefect(() => Effect.void))
      }))
    })
  }

  suggest(turn: string, cancel = false): Effect.Effect<Dict, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      if (!turn || turn !== this.suggestion_turn) return { turn, status: "stale", text: "" }
      if (cancel) {
        yield* this.suggestions.cancel(turn)
        return { turn, status: "cancelled", text: "" }
      }
      if (this.closed || this.busy || this.elsewhere || field(this.agent.cfg, "next_question") !== true) {
        return { turn, status: "disabled", text: "" }
      }
      const cfg = { ...this.agent.cfg }
      return yield* this.suggestions.request(turn, cfg, yield* history(this.dir))
    })
  }

  publish_suggestion(result: Dict): void {
    if (
      !this.closed && !this.busy && result.turn === this.suggestion_turn &&
      field(this.agent.cfg, "next_question") === true
    ) {
      this.emit({ type: "suggestion", ...result })
    }
  }

  account(): Effect.Effect<string, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const text = yield* ui.plan_text(this.agent)
      if (
        (yield* session.credentials_problem(this.agent.cfg)) === null &&
        (text.startsWith("Not signed in") || text.endsWith("no API key") || text.endsWith(ui.NAME_A_KEY))
      ) {
        return `Using ${py_str(py_or(field(this.agent.cfg, "api_base"), "the configured service"))}`
      }
      return text.replace("/login, or set", "sign in under Settings, or set")
        .replace("no key: freehand login anthropic", "no key: add one under Settings")
    })
  }

  _journal_size(): Effect.Effect<number, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const info = yield* Effect.option(fs.stat(path_join(this.dir, "log/journal.jsonl")))
      return Option.isSome(info) ? Number(info.value.size) : 0
    })
  }

  locked_elsewhere(): Effect.Effect<boolean, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      if (this.busy) return false
      const fs = yield* FileSystem.FileSystem
      return (yield* _lock_state(fs, path_join(this.agent.state_dir, "session.pid"), false)) === "held"
    })
  }

  mine(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.map(this._journal_size(), (size) => {
      this.journal_size = size
    })
  }

  watch(): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      while (!this.closed) {
        yield* Effect.sleep(WATCH_EVERY)
        if (this.busy) continue
        const size = yield* this._journal_size()
        if (size === this.journal_size && !this.elsewhere) continue
        const was = this.elsewhere
        const held = yield* this.locked_elsewhere()
        if (size === this.journal_size && held === was) continue
        yield* this.lock.withPermit(Effect.gen({ self: this }, function*() {
          if (this.busy || this.closed) return
          const shown = yield* history(this.dir)
          yield* this.invalidate_suggestion(false)
          this.journal_size = size
          this.elsewhere = held
          if (!held) {
            yield* this.agent.sync()
            this.fresh = this.fresh && !this.agent.items.length
          }
          const asks = shown.filter((e) => e.type === "user" && !truthy(field(e, "queued")))
          this.elsewhere_since = held ? (py_or(asks.at(-1)?.at, null) as number | null) ?? (yield* now) : null
          this.emit({ type: "external", history: shown, done: was && !held }, true)
        }))
      }
    })
  }

  observe(kind: string, data: Dict): void {
    if (kind === "model_call") {
      this._said = ""
      this._said_at = this.agent.items.length
      this.emit({ type: "model_call", turn: field(data, "turn") })
    } else if (kind === "stream") {
      if (this.retry) this.emit({ type: "retry_end" })
      const event = data.event
      const d = isDict(data.data) ? data.data : {}
      if (event === "response.output_text.delta") {
        this._said += py_str(field(d, "delta", ""))
        this.emit({ type: "text", delta: field(d, "delta", "") })
      } else if (event === "response.reasoning_summary_text.delta") {
        this.emit({ type: "reasoning", delta: field(d, "delta", "") })
      } else if (
        event === "response.output_item.done" || event === "response.completed" ||
        event === "response.reasoning_summary_part.done"
      ) {
        this.emit({ type: "block_end" })
      }
    } else if (kind === "tool_start") {
      this._turn_tools += 1
      this.emit({ type: "tool_start", name: data.name, args: data.args })
      if (data.name === "bash" && typeof data.output === "string") this.follow_output(data.output)
    } else if (kind === "tool_end") {
      this.stop_tail()
      let output = py_str(data.result)
      let ok = true
      let status = ""
      if (data.name === "bash") [output, ok, status] = ui.bash_parts(output)
      this.emit({ type: "tool_end", name: data.name, output: clip(output), ok, status })
    } else if (kind === "compaction_start") {
      this.emit({ type: kind })
    } else if (kind === "compaction" || kind === "compaction_failed") {
      this.emit({ type: "compaction", note: ui.compaction_note(data) }, true)
    } else if (kind === "transcript_edit") {
      this.emit(edit_event(data, field(data, "when") === "between turns"), true)
    } else if (kind === "delivered") {
      const text = py_str(field(data, "text", ""))
      const entry = this.forget_waiting(text, "steer")
      const images = Array.isArray(data.images) ? data.images.filter(isDict) : []
      this.emit_built(Effect.gen({ self: this }, function*() {
        const pictures: Array<string> = []
        for (const part of images) {
          const stored = yield* Effect.option(exporter.store_image(this.dir, image_bytes(part.image_url)))
          if (Option.isSome(stored)) pictures.push(picture_name(stored.value))
        }
        return {
          type: "user",
          text,
          queued: true,
          queue_id: entry ? entry.id : null,
          images: pictures.length,
          pictures
        }
      }))
    } else if (kind === "retry") {
      this._said = ""
      this.emit({ type: "retry", ...data })
    } else if (kind === "transport_fallback") {
      this._said = ""
      this.emit({ type: kind, ...data })
    }
  }

  stop_tail(): void {
    const tail = this.tail
    if (tail !== null) Deferred.doneUnsafe(tail, Exit.void)
  }

  follow_output(path: string): void {
    this.stop_tail()
    const stop = Deferred.makeUnsafe<void>()
    this.tail = stop
    this.start_job(Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const decoder = new TextDecoder("utf-8")
      let sent = 0
      let skipped = false
      let position = 0
      while (sent < OUTPUT_MAX) {
        const done = Option.isSome(yield* Deferred.await(stop).pipe(Effect.timeoutOption(TAIL_EVERY)))
        const raw = yield* read_from(fs, path, position, OUTPUT_MAX * 4)
        position += raw.length
        let text = decoder.decode(raw, { stream: true })
        if (!skipped && text.includes("\n")) {
          text = text.slice(text.indexOf("\n") + 1)
          skipped = true
        } else if (!skipped) {
          text = ""
        }
        if (text && !done) {
          sent += py_len(text)
          this.emit({ type: "tool_output", delta: text })
        }
        if (done) return
      }
    }))
  }

  subscribe(listener: Listener, after: number | null): { readonly missed: Array<Dict> | null; readonly seq: number } {
    const missed = after !== null ? this.replay_after(after) : null
    this.listeners.push(listener)
    return { missed, seq: this.seq }
  }

  unsubscribe(listener: Listener): void {
    const at = this.listeners.indexOf(listener)
    if (at >= 0) this.listeners.splice(at, 1)
  }

  asked(): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    return Effect.map(exporter.timeline(this.dir), (entries) =>
      entries.filter((e) => e.kind === "user" && !truthy(field(e, "queued"))))
  }

  messages(): Effect.Effect<Array<unknown>, never, FileSystem.FileSystem> {
    return Effect.map(read_value(path_join(this.dir, "messages.json")), (value) => Array.isArray(value) ? value : [])
  }

  save_messages(records: ReadonlyArray<unknown>): Effect.Effect<void, never, FileSystem.FileSystem> {
    return session._atomic_write_json(path_join(this.dir, "messages.json"), records)
  }

  send(
    given: string,
    images: Images = [],
    mode: unknown = "steer"
  ): Effect.Effect<string, ControlError, AgentServices> {
    return this.lock.withPermit(Effect.gen({ self: this }, function*() {
      if (mode !== "steer" && mode !== "queue") {
        return yield* Effect.fail(refuse("Message mode must be steer or queue."))
      }
      const stripped = py_strip(given)
      if (!stripped && !images.length) return yield* Effect.fail(refuse("The message is empty."))
      const text = stripped || "(see the image)"
      if (this.busy) {
        const parts = images.map(([, data]) => image_part(data)).filter((p): p is Dict => p !== null)
        const kept: Array<Dict> = []
        for (const [name, data] of images) {
          const stored = yield* exporter.store_image(path_join(this.dir, ".state/queue"), data).pipe(Effect.orDie)
          kept.push({ name, picture: picture_name(stored) })
        }
        this.queued.push(text)
        this.waiting.push({ id: hex_id(), text, mode, images: kept })
        if (mode === "queue") this.deferred.push([text, [...images]])
        else yield* this.agent.queue_message(text, parts)
        this.emit({ type: "queue_changed" }, true)
        return "queued"
      }
      if (yield* this.locked_elsewhere()) {
        this.elsewhere = true
        return yield* Effect.fail(refuse(
          "The model is working on this session in another Freehand window or terminal. " +
            "Your message stays in the input: send it once that turn is done."
        ))
      }
      const problem = yield* session.credentials_problem(this.agent.cfg)
      if (problem) return yield* Effect.fail(refuse(problem))
      yield* this.invalidate_suggestion()
      this.agent.reset_cancel()
      this.stopping = false
      this.busy = true
      this.asked_at = yield* now
      this.emit({ type: "user", text, images: images.length, n: (yield* this.asked()).length })
      yield* FiberSet.run(this.workers, this.work(text, images))
      return "started"
    }))
  }

  forget_waiting(text: string, mode: string, latest = false): Dict | null {
    const indices = [...this.waiting.keys()]
    if (latest) indices.reverse()
    const at = indices.find((i) => this.waiting[i]!.text === text && this.waiting[i]!.mode === mode)
    if (at === undefined) return null
    const [entry] = this.waiting.splice(at, 1)
    const queued = this.queued.indexOf(text)
    if (queued >= 0) this.queued.splice(queued, 1)
    return entry!
  }

  unqueue(given: string, queue_id = ""): Effect.Effect<void, ControlError> {
    return Effect.suspend(() => {
      let text = given
      const entry = queue_id ? this.waiting.find((e) => e.id === queue_id) ?? null : null
      if (queue_id && entry === null) return Effect.fail(refuse("The model has read it already."))
      if (entry !== null) text = py_str(entry.text)
      if (entry === null || entry.mode === "queue") {
        const deferred = this.waiting.filter((e) => e.mode === "queue")
        let index: number | null = null
        for (let i = this.deferred.length - 1; i >= 0; i--) {
          if (queue_id ? deferred[i]?.id === queue_id : this.deferred[i]![0] === text) {
            index = i
            break
          }
        }
        if (index !== null) {
          this.deferred.splice(index, 1)
          const removed = index < deferred.length ? deferred[index]! : null
          if (removed) this.waiting.splice(this.waiting.indexOf(removed), 1)
          const queued = this.queued.indexOf(text)
          if (queued < 0) throw new Error("list.remove(x): x not in list")
          this.queued.splice(queued, 1)
          this.emit({ type: "unqueued", text, queue_id: removed ? removed.id : null }, true)
          return Effect.void
        }
      }
      if (entry !== null) {
        const matches = this.waiting.filter((e) => e.mode === "steer" && e.text === text)
        if (matches.at(-1) !== entry) return Effect.fail(refuse("Take back the newest matching message first."))
      }
      if (!this.queued.includes(text) || !this.agent.unqueue(text)) {
        return Effect.fail(refuse("The model has read it already."))
      }
      const removed = this.forget_waiting(text, "steer", true)
      this.emit({ type: "unqueued", text, queue_id: removed ? removed.id : null }, true)
      return Effect.void
    })
  }

  name(): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const title = yield* session.auto_title(this.dir)
      if (title) this.emit({ type: "title", title })
    })
  }

  work(text: string, images: Images): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      let message: string | null = text
      let pictures: Images = images
      while (message) {
        if (!(yield* this.turn(message, pictures))) break
        message = yield* this.lock.withPermit(Effect.gen({ self: this }, function*() {
          const leftovers = this.agent.take_pending(1)
          let next: string | null = leftovers.length ? leftovers[0]![0] : null
          let parts: ReadonlyArray<Dict> = leftovers.length ? leftovers[0]![1] : []
          let mode = "steer"
          pictures = parts.map((p) => ["image", image_bytes(p.image_url)] as const)
          if (next === null && this.deferred.length) {
            ;[next, pictures] = this.deferred.shift()!
            mode = "queue"
            parts = pictures.map(([, data]) => image_part(data)).filter((p): p is Dict => p !== null)
          }
          if (!next) return null
          const entry = this.forget_waiting(next, mode)
          this.emit({
            type: "user",
            text: next,
            images: pictures.length,
            queue_id: entry ? entry.id : null,
            pics: parts.map((p) => p.image_url),
            n: (yield* this.asked()).length
          })
          return next
        }))
      }
      yield* this.finish_work()
    }).pipe(Effect.onInterrupt(() =>
      Effect.sync(() => {
        this.busy = false
        this.stopping = false
      })
    ))
  }

  finish_work(): Effect.Effect<void, never, AgentServices> {
    return this.lock.withPermit(Effect.gen({ self: this }, function*() {
      this.stop_tail()
      yield* this.mine()
      this.busy = false
      this.stopping = false
      if (this.deferred.length) {
        this.emit({
          type: "returned",
          texts: this.deferred.map(([t]) => t),
          images: this.deferred.flatMap(([, imgs]) =>
            imgs.map(([name, data]) => ({
              name,
              data: Buffer.from(data).toString("base64"),
              url: image_part(data)?.image_url ?? null
            }))
          )
        })
      }
      this.queued = []
      this.waiting = []
      this.deferred = []
      const problem = yield* this.apply_pending()
      const live = this.live()
      const stopped = this._interrupted_event
      this._interrupted_event = null
      if (stopped !== null) this.emit(stopped, live)
      this.emit({ type: "idle", ...(problem ? { problem } : {}) }, live)
    }))
  }

  apply_pending(): Effect.Effect<string | null, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const pending = this.pending
      this.pending = {}
      const ordered = Object.entries(pending).map((kv, i) => [kv, i] as const)
        .sort(([[a], i], [[b], j]) => Number(a !== "model") - Number(b !== "model") || i - j).map(([kv]) => kv)
      for (const [key, given] of ordered) {
        let value = given
        if (key === "reasoning_effort") value = session.fit_effort(value, yield* session.model_efforts(this.agent.cfg))
        const failed = yield* Effect.flip(this.configure(key, value)).pipe(Effect.option)
        if (Option.isSome(failed)) return failed.value.message
      }
      return null
    })
  }

  turn(given: string, images: Images): Effect.Effect<boolean, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const agent = this.agent
      yield* agent.sync()
      const asked = given
      const at = agent.items.length
      const sent = float_(yield* now)
      this._turn_tools = 0
      let commit: string | null = null
      const record = (taken: string | null) =>
        this.lock.withPermit(Effect.gen({ self: this }, function*() {
          commit = taken
          yield* this.save_messages([
            ...(yield* this.messages()),
            { items: at, commit: taken, text: py_head(asked, 4000), time: sent }
          ])
        }))
      const ready = yield* this.snaps.checkpoint_async(
        py_head(session.splitlines(asked)[0] ?? "", 80),
        record,
        this.workers
      )
      this._last_snap = ready
      agent.tools_gate = ready
      const parts: Array<Dict> = []
      for (const [, data] of images) {
        yield* exporter.store_image(this.dir, data).pipe(Effect.orDie)
        const part = image_part(data)
        if (part) parts.push(part)
      }
      let text = given
      if (this.fresh) {
        const trusted = field(agent.cfg, "project_instructions", true) !== false
        text = (yield* session.context_block(this.cwd, { project: trusted, mcp_names: this.mcp_names })) + text
        this.fresh = false
      } else if (this.mcp_refresh !== null) {
        text = this.mcp_refresh + "\n\n" + text
      }
      this.mcp_refresh = null
      const t0 = yield* now
      let kept: Dict | null = null
      const stopped = Effect.gen({ self: this }, function*() {
        const cut = agent.items.length === this._said_at ? py_strip(this._said) : ""
        kept = cut ? ui.said_item(agent.provider.name, cut) : null
        if (kept) yield* agent.journal("assistant", { text: cut })
        yield* agent.interrupted()
        if (kept) {
          agent.items.push(kept)
          yield* agent.save_transcript()
          yield* agent.save_meta()
        }
      })
      const submitting = yield* Effect.forkChild(agent.submit(text, parts, stopped, false), {
        startImmediately: true
      })
      this.submitting = submitting
      const exit = yield* Fiber.await(submitting)
      this.submitting = null
      agent.tools_gate = null
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          this._said = ""
          const pending: Array<readonly [string, ReadonlyArray<Dict>]> = agent.take_pending()
          const deferred = this.deferred
          this.deferred = []
          for (const [t, imgs] of deferred) {
            pending.push([t, imgs.map(([, data]) => image_part(data)).filter((p): p is Dict => p !== null)])
          }
          if (Deferred.isDoneUnsafe(ready) && this._turn_tools > 0) yield* this.report_changes(commit)
          this._interrupted_event = {
            type: "turn_end",
            status: "interrupted",
            summary: "",
            not_sent: pending.map(([t]) => t),
            give_back: [...this.queued],
            returned_images: pending.flatMap(([, ps]) =>
              ps.map((p) => ({ name: "image", data: py_str(p.image_url).split(",", 2)[1], url: p.image_url }))
            ),
            kept: kept !== null
          }
          return false
        }
        const busy = Cause.findErrorOption(exit.cause)
        if (Option.isSome(busy) && busy.value instanceof SessionBusy) {
          yield* Deferred.await(ready)
          this.elsewhere = true
          this.emit({
            type: "turn_end",
            status: "error",
            not_sent: [asked],
            give_back: [asked],
            summary: "The model is working on this session in another Freehand window or terminal; " +
              "your message was not sent."
          })
          return false
        }
        yield* Deferred.await(ready)
        yield* this.report_changes(commit)
        this.emit({ type: "turn_end", status: "error", summary: python_repr(Cause.squash(exit.cause)) })
        return false
      }
      yield* Deferred.await(ready)
      yield* this.report_changes(commit)
      const [status, summary] = exit.value
      const elapsed_s = float_(round_((yield* now) - t0, 1))
      this.emit({ type: "turn_end", status, summary: status !== "replied" ? summary : "", elapsed_s })
      yield* hooks.run_event("post_turn", {
        session: this.dir.slice(this.dir.lastIndexOf("/") + 1),
        cwd: this.cwd,
        status,
        elapsed_s
      }, this.cwd)
      if ((status === "replied" || status === "done") && !this.titling && (yield* session.auto_titles)) {
        this.titling = true
        this.start_job(this.name())
      }
      return status === "replied" || status === "done"
    })
  }

  interrupt(): Effect.Effect<void> {
    return Effect.sync(() => {
      const shell = this.shell_running
      if (shell !== null) {
        Deferred.doneUnsafe(shell.stop, Exit.void)
        return
      }
      if (!this.busy) return
      const first = !this.stopping
      this.stopping = true
      if (first) this.emit({ type: "stopping" })
      this.agent.cancel()
      this.submitting?.interruptUnsafe()
    })
  }

  idle(): Effect.Effect<void, ControlError> {
    return this.busy ? Effect.fail(refuse("This waits until the model is done.")) : Effect.void
  }

  shell(given: string, share = true): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const command = py_strip(given)
      if (!command) return yield* Effect.fail(refuse("There is no command."))
      if (this.shell_running !== null) {
        return yield* Effect.fail(refuse("A shell command is already running. Stop it before starting another."))
      }
      const running: Shell = { stop: yield* Deferred.make<void>() }
      this.shell_running = running
      const run = yield* Effect.gen({ self: this }, function*() {
        yield* this.invalidate_suggestion()
        this.emit({ type: "shell_start", command })
        const limit = py_int(py_or(field(this.agent.cfg, "tool_output_max_chars"), 40000))
        return yield* Fiber.join(yield* FiberSet.run(this.workers, run_shell(command, this.cwd, limit, running.stop)))
      }).pipe(Effect.ensuring(Effect.sync(() => {
        this.shell_running = null
      })))
      const output = run.stopped ? run.output + "\n[stopped]" : run.output
      let shared = share
      if (shared) {
        const words = `I ran this command myself:\n$ ${command}\n${output.replace(/\s+$/, "")}\n[exit ${run.rc}]`
        if (this.busy) {
          yield* this.agent.queue_message(words)
        } else {
          const added = yield* Effect.exit(this.agent.add_user_context(words))
          if (Exit.isFailure(added)) {
            shared = false
            this.elsewhere = true
          } else {
            yield* this.mine()
          }
        }
      }
      const event = { type: "shell", command, rc: run.rc, output: clip(output.replace(/\n+$/, "")), shared }
      this.emit(event)
      return event
    })
  }

  configure(key: string, given: unknown): Effect.Effect<void, ControlError | session.SettingsError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      let value = given
      if (key === "reasoning_effort") {
        const model = py_str(py_or(field(this.pending, "model"), field(this.agent.cfg, "model")))
        const offered = yield* session.model_efforts(this.agent.cfg, model)
        if (!offered.includes(value as string)) {
          return yield* Effect.fail(refuse(
            offered.length
              ? `${model} takes the effort ${ui.efforts_text(offered)}.`
              : `The reasoning effort of ${model} cannot be set.`
          ))
        }
      }
      if (key === "progress_updates" || key === "next_question") {
        if (typeof value !== "boolean") return yield* Effect.fail(refuse(`${key} must be true or false.`))
      } else if (key === "compaction") {
        try {
          value = validate(value)
        } catch (error) {
          return yield* Effect.fail(refuse(error instanceof Error ? error.message : py_str(error)))
        }
      } else if ((key !== "model" && key !== "reasoning_effort") || typeof value !== "string" || !value) {
        return yield* Effect.fail(refuse(`${key} cannot be set here.`))
      }
      if (this.busy) {
        this.pending[key] = value
        return
      }
      yield* this.suggestions.cancel()
      const changes: Dict = { [key]: value }
      if (key === "model") {
        const gw = field(this.agent.cfg, "gateway")
        const route = truthy(gw) && isDict(gw) ? session.gateway_route(value as string, gw) : null
        if (route && route.provider !== this.agent.provider.name) {
          const { provider, ...settings } = route
          yield* this.agent.switch_api(value as string, py_str(provider), settings).pipe(
            Effect.catchTag("SwitchRefused", (refused) => Effect.fail(refuse(refused.message)))
          )
          Object.assign(changes, route)
        }
        Object.assign(changes, yield* session.model_changes(this.agent.cfg, value as string))
      }
      const fs = yield* FileSystem.FileSystem
      const path = path_join(this.dir, "config.json")
      const cfg = loads(utf8_decode(yield* fs.readFile(path).pipe(Effect.orDie)))
      if (!isDict(cfg)) throw new TypeError("'list' object has no attribute 'update'")
      Object.assign(cfg, changes)
      yield* session._atomic_write_json(path, cfg)
      Object.assign(this.agent.cfg, changes)
      if (key === "progress_updates") yield* this.agent.load_prompt()
      yield* this.mine()
      if (key === "model" || key === "reasoning_effort") yield* session.save_session_setting(this.agent.cfg, key, value)
      else yield* session.save_setting(key, value)
    })
  }

  report_changes(commit: string | null): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      if (!commit || this.snaps.disabled) return
      const found = yield* this.snaps.diff(commit, null, 0).pipe(
        Effect.tap((d) => this.snaps.finish(commit, String(d.to))),
        Effect.option
      )
      if (Option.isNone(found)) return
      const files = (found.value.files as Array<Dict>).slice(0, 200)
      if (files.length) {
        yield* this.agent.journal("changes", { files, commit, to: found.value.to })
        this.emit({ type: "changes", files, commit, to: found.value.to })
      }
    })
  }

  workdir(): Effect.Effect<string, never, FileSystem.FileSystem> {
    return Effect.flatMap(expanduser(py_str(py_or(field(this.agent.cfg, "workdir"), this.cwd))), session.resolve)
  }

  _wait_snapshot(): Effect.Effect<void> {
    return this._last_snap === null ? Effect.void : Deferred.await(this._last_snap)
  }

  changes(commit: string | null = null, to: string | null = null): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this._wait_snapshot()
      if (this.snaps.disabled) return { off: this.snaps.disabled, files: [], patch: "", label: "" }
      let label: unknown = ""
      let from = commit
      if (from === null) {
        const entries = yield* this.snaps.entries()
        if (!entries.length) return { files: [], patch: "", label: "" }
        from = String(entries.at(-1)!.commit)
        label = entries.at(-1)!.label
      }
      const found = yield* this.snaps.diff(from, to).pipe(Effect.mapError((error) =>
        refuse(
          "The saved checkpoint for these changes could not be read, so they cannot be shown " +
            "here. The Git panel still shows the folder's uncommitted changes.",
          error.message
        )
      ))
      return { ...found, label }
    })
  }

  undid(label: unknown, done: ReadonlyArray<Change>): void {
    if (!done.length) return
    const files = done.slice(0, 20).map(([, p]) => p).join(", ") +
      (done.length > 20 ? ` and ${done.length - 20} more` : "")
    this.agent.notes.push(
      `[harness] the user undid the file changes made since their message \u201c${py_str(label)}\u201d; ` +
        `these files are back to their earlier state: ${files}.`
    )
  }

  undo(): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle()
      yield* this.invalidate_suggestion()
      yield* this._wait_snapshot()
      if (this.snaps.disabled) return yield* Effect.fail(refuse(this.snaps.disabled))
      const entries = yield* this.snaps.entries()
      if (!entries.length) return yield* Effect.fail(refuse("Nothing to undo in this session."))
      const [last, done] = (yield* this.snaps.undo(true).pipe(Effect.mapError(not_restored))) ??
        [entries.at(-1)!, [] as Array<Change>]
      this.undid(last.label, done)
      return { label: last.label, files: done.map(([status, path]) => ({ status, path })) }
    })
  }

  revert_files(paths: ReadonlyArray<string>): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle()
      yield* this.invalidate_suggestion()
      yield* this._wait_snapshot()
      if (this.snaps.disabled) return yield* Effect.fail(refuse(this.snaps.disabled))
      const entries = yield* this.snaps.entries()
      if (!entries.length) return yield* Effect.fail(refuse("There is no checkpoint to put these files back to."))
      const last = entries.at(-1)!
      const done = yield* this.snaps.restore_paths(String(last.commit), paths).pipe(Effect.mapError(not_restored))
      this.undid(last.label, done)
      return { label: last.label, files: done.map(([status, path]) => ({ status, path })) }
    })
  }

  cut_point(record: Dict | null, text: string, nth: number): number | null {
    const snippet = py_head(py_strip(text), 200)
    const found: Array<number> = []
    this.agent.items.forEach((item, i) => {
      if (snippet && ui.user_item_text(item).includes(snippet)) found.push(i)
    })
    if (record !== null) {
      const at = py_int(py_or(field(record, "items"), 0))
      if (found.some((i) => at <= i && i <= at + 2)) return at
    }
    return found.length ? found[Math.min(nth, found.length - 1)]! : null
  }

  rewind_preview(n: number): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle()
      const shown = yield* this.asked()
      const records = yield* this.messages()
      if (!(0 <= n && n < shown.length)) return yield* Effect.fail(refuse("There is no such message to go back to."))
      const at = n - (shown.length - records.length)
      const found = 0 <= at && at < records.length ? records[at] : null
      const record = isDict(found) ? found : found === null ? null : {}
      if (this._last_snap !== null && !Deferred.isDoneUnsafe(this._last_snap)) {
        return { files: [], off: "The file checkpoint is still being saved. Only the conversation will be undone." }
      }
      if (this.snaps.disabled || !truthy(record) || !truthy(field(record!, "commit"))) {
        return { files: [], off: this.snaps.disabled || "No saved file checkpoint for this message." }
      }
      return yield* this.snaps.preview_restore_to(String(record!.commit)).pipe(
        Effect.map((files) => ({ files }) as Dict),
        Effect.catch((error) => Effect.succeed({ files: [], off: error.message }))
      )
    })
  }

  rewind(n: number, what: string, force = false): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle()
      yield* this.invalidate_suggestion()
      yield* this._wait_snapshot()
      const shown = yield* this.asked()
      if (!(0 <= n && n < shown.length) || !["conversation", "code", "both"].includes(what)) {
        return yield* Effect.fail(refuse("There is no such message to go back to."))
      }
      const records = yield* this.messages()
      const offset = shown.length - records.length
      const found = 0 <= n - offset && n - offset < records.length ? records[n - offset] : null
      const record = isDict(found) ? found : found === null ? null : {}
      const firsts = shown.map((e) => session.splitlines(py_strip(py_str(e.text)))[0] ?? "")
      const text = py_str(shown[n]!.text)
      const cut = this.cut_point(record, text, firsts.slice(0, n).filter((f) => f === firsts[n]).length)
      let changes: Array<Change> = []
      if (record && truthy(field(record, "commit")) && !this.snaps.disabled) {
        changes = yield* this.snaps.changes_since(String(record.commit)).pipe(Effect.orElseSucceed(() => []))
      }
      const code = what === "code" || what === "both"
      const talk = what === "conversation" || what === "both"
      if (talk && cut === null) {
        return yield* Effect.fail(
          refuse("A context edit took this message out of the transcript; only the files can go back.")
        )
      }
      if (code && !talk && !changes.length) return yield* Effect.fail(refuse("The files have not changed since this message."))
      const listing = (list: ReadonlyArray<Change>) =>
        list.slice(0, 20).map(([, p]) => p).join(", ") + (list.length > 20 ? ` and ${list.length - 20} more` : "")
      let listed = listing(changes)
      let overwritten: Array<string> = []
      if (code && record && changes.length) {
        changes = yield* this.snaps.restore_to(String(record.commit), true, force).pipe(Effect.mapError(not_restored))
        overwritten = this.snaps.overwritten ? this.snaps.overwritten[1] : []
        listed = listing(changes)
      }
      if (talk && cut !== null) {
        yield* this.lock.withPermit(Effect.gen({ self: this }, function*() {
          this.agent.items = this.agent.items.slice(0, cut)
          yield* this.agent.save_transcript()
          yield* this.agent.journal("rewind", { users: n })
          yield* this.agent.save_meta()
          yield* this.mine()
        }))
        yield* this.save_messages(records.slice(0, Math.max(n - offset, 0)))
        this.fresh = this.fresh || cut === 0
        if (!code && changes.length) {
          this.agent.notes.push(
            "[harness] the user rewound the conversation to before one of their messages; " +
              `the files kept the changes made after it: ${listed}.`
          )
        }
      } else if (code && changes.length) {
        this.agent.notes.push(
          `[harness] the user put the files back as they were before their message ` +
            `\u201c${py_head(firsts[n]!, 80)}\u201d: ${listed}.`
        )
      }
      return { text: talk ? text : "", files: code ? changes.length : 0, conversation: talk, overwritten }
    })
  }

  put_back(): Effect.Effect<Dict, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle()
      yield* this.invalidate_suggestion()
      yield* this._wait_snapshot()
      if (!this.snaps.overwritten) return yield* Effect.fail(refuse("There are no overwritten changes to put back."))
      const [before, paths] = this.snaps.overwritten
      const done = yield* this.snaps.restore_paths(before, paths).pipe(Effect.mapError(not_restored))
      this.snaps.overwritten = null
      if (done.length) {
        const files = done.slice(0, 20).map(([, p]) => p).join(", ") +
          (done.length > 20 ? ` and ${done.length - 20} more` : "")
        this.agent.notes.push(`[harness] the user put back their own changes to these files: ${files}.`)
      }
      return { files: done.map(([status, path]) => ({ status, path })) }
    })
  }

  branch(n: number): Effect.Effect<string, ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      if (this.busy) return yield* Effect.fail(refuse("This waits until the model is done."))
      yield* this._wait_snapshot()
      const shown = yield* this.asked()
      if (!(0 <= n && n < shown.length)) return yield* Effect.fail(refuse("There is no such reply to branch from."))
      const records = yield* this.messages()
      const offset = shown.length - records.length
      let items = [...this.agent.items]
      const kept = records.slice(0, Math.max(n + 1 - offset, 0))
      if (n + 1 < shown.length) {
        const nxt = n + 1
        const found = 0 <= nxt - offset && nxt - offset < records.length ? records[nxt - offset] : null
        const record = isDict(found) ? found : found === null ? null : {}
        const firsts = shown.map((e) => session.splitlines(py_strip(py_str(e.text)))[0] ?? "")
        const cut = this.cut_point(
          record,
          py_str(shown[nxt]!.text),
          firsts.slice(0, nxt).filter((f) => f === firsts[nxt]).length
        )
        if (cut === null) {
          return yield* Effect.fail(refuse(
            "A context edit took the next message out of the transcript, so the conversation " +
              "cannot be cut after this reply."
          ))
        }
        items = items.slice(0, cut)
      }
      const fs = yield* FileSystem.FileSystem
      const d = yield* session.create(this.cwd, {
        interactive: true,
        project: session.project_path(yield* session.info(this.dir)) !== null
      })
      for (const name of ["config.json", "prompt.md", "snapshots.json"]) {
        if (yield* exists(path_join(this.dir, name))) {
          yield* fs.copyFile(path_join(this.dir, name), path_join(d, name)).pipe(Effect.orDie)
        }
      }
      for (const name of ["images", "snapshots.git"]) {
        const info = yield* Effect.option(fs.stat(path_join(this.dir, name)))
        if (Option.isSome(info) && info.value.type === "Directory") {
          yield* fs.copy(path_join(this.dir, name), path_join(d, name)).pipe(Effect.orDie)
        }
      }
      yield* fs.makeDirectory(path_join(d, "log"), { recursive: true }).pipe(Effect.orDie)
      const journal = path_join(this.dir, "log/journal.jsonl")
      if (yield* exists(journal)) yield* fs.copyFile(journal, path_join(d, "log/journal.jsonl")).pipe(Effect.orDie)
      if (n + 1 < shown.length) {
        const line = dumps({
          ts: float_(round_(yield* now, 3)),
          turn: field(this.agent.meta, "turn", 0),
          kind: "rewind",
          users: n + 1
        }) + "\n"
        yield* fs.writeFileString(path_join(d, "log/journal.jsonl"), line, { flag: "a" }).pipe(Effect.orDie)
      }
      yield* session._atomic_write_json(path_join(d, "messages.json"), kept)
      yield* fs.makeDirectory(path_join(d, ".state"), { recursive: true }).pipe(Effect.orDie)
      yield* session._atomic_write_json(path_join(d, ".state/meta.json"), {
        ...this.agent.meta,
        status: "idle",
        finish_summary: null
      })
      const copy = yield* Agent.make(d)
      copy.log_to_stderr = false
      yield* copy.start()
      copy.items = items
      yield* copy.save_transcript()
      yield* copy.save_meta()
      const title = py_str(py_or(field(yield* session.info(this.dir), "title"), "Untitled"))
      yield* session.set_title(d, title.endsWith("(branch)") ? title : `${title} (branch)`)
      return d
    })
  }

  image_file(raw: string): Effect.Effect<readonly [Uint8Array, string], ImageRefused, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const workdir = yield* session.resolve(
        yield* expanduser(py_str(py_or(field(this.agent.cfg, "workdir"), this.cwd)))
      )
      const given = yield* expanduser(raw.startsWith("file://") ? raw.slice("file://".length) : raw)
      const path = yield* session.resolve(given.startsWith("/") ? given : path_join(workdir, given))
      const roots = [workdir, yield* session.resolve(this.dir), yield* session.resolve(tmpdir()),
        yield* session.resolve("/tmp")]
      const info = yield* Effect.option(fs.stat(path))
      const inside = roots.some((r) => path === r || path.startsWith(r.endsWith("/") ? r : r + "/"))
      if (Option.isNone(info) || info.value.type !== "File" || (!inside && !(yield* in_related_worktree(workdir, path)))) {
        return yield* new ImageRefused({ status: 404, message: "No such image here." })
      }
      if (Number(info.value.size) > IMAGE_FILE_MAX) {
        return yield* new ImageRefused({ status: 413, message: "The image is too large to show." })
      }
      const data = yield* fs.readFile(path).pipe(Effect.orDie)
      const kind = image_mime(data)
      if (!kind) return yield* new ImageRefused({ status: 404, message: "That is not an image." })
      return [data, kind] as const
    })
  }

  context(): Dict {
    const rows = this.agent.items.map(item_summary)
    const total = rows.reduce((n, r) => n + (r.chars as number), 0) || 1
    const tokens = py_or(field(this.agent.meta, "last_context_tokens"), 0) as number
    for (const r of rows) {
      r.tokens = tokens ? round_(tokens * (r.chars as number) / total, 0) : round_((r.chars as number) / 4, 0)
    }
    return {
      items: rows,
      tokens,
      window: field(this.agent.cfg, "context_window"),
      path: path_join(this.dir, "transcript.json")
    }
  }

  close(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      this.closed = true
      yield* this.suggestions.cancel()
      yield* Scope.close(this.scope, Exit.void)
    })
  }
}

const not_restored = (error: SnapshotError): ControlError =>
  refuse(`The files could not be restored: ${error.message}`)

const exists = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)))

const read_from = (
  fs: FileSystem.FileSystem,
  path: string,
  position: number,
  most: number
): Effect.Effect<Uint8Array> =>
  Effect.scoped(Effect.gen(function*() {
    const file = yield* fs.open(path, { flag: "r" })
    const got = yield* file.readAlloc(most, { position: BigInt(position) })
    return Option.getOrElse(got, () => new Uint8Array())
  })).pipe(Effect.orElseSucceed(() => new Uint8Array()))

const steerable = (agent: Agent): boolean => {
  const provider = agent.provider as { readonly steerable?: (agent: Agent) => boolean }
  return provider.steerable?.(agent) ?? false
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const read_value = (path: string): Effect.Effect<unknown, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* Effect.option(fs.readFile(path))
    if (Option.isNone(raw)) return null
    try {
      return loads(utf8_decode(raw.value))
    } catch {
      return null
    }
  })
