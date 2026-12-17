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
  unported,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import { Suggestions } from "./suggestions.ts"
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
      for (const event of hooks.EVENTS) {
        if ((yield* hooks.configured(event)).length) unported(27, "hooks")
      }
      const resumed = yield* agent.start()
      const scope = yield* Scope.make()
      const workers = yield* FiberSet.make().pipe(Scope.provide(scope))
      const outgoing = yield* Queue.unbounded<Outgoing>()
      const c = new Controller(session_dir, cwd, agent, scope, workers, outgoing, !resumed || agent.items.length === 0)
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
      yield* this.save_messages([
        ...(yield* this.messages()),
        { items: at, commit: null, text: py_head(asked, 4000), time: sent }
      ])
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
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          this._said = ""
          const pending: Array<readonly [string, ReadonlyArray<Dict>]> = agent.take_pending()
          const deferred = this.deferred
          this.deferred = []
          for (const [t, imgs] of deferred) {
            pending.push([t, imgs.map(([, data]) => image_part(data)).filter((p): p is Dict => p !== null)])
          }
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
        this.emit({ type: "turn_end", status: "error", summary: python_repr(Cause.squash(exit.cause)) })
        return false
      }
      const [status, summary] = exit.value
      const elapsed_s = float_(round_((yield* now) - t0, 1))
      this.emit({ type: "turn_end", status, summary: status !== "replied" ? summary : "", elapsed_s })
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

  changes(): Effect.Effect<Dict, never, FileSystem.FileSystem> {
    return Effect.map(read_value(path_join(this.dir, "snapshots.json")), (entries) =>
      Array.isArray(entries) && entries.length
        ? unported(26, "the changes since a checkpoint")
        : { files: [], patch: "", label: "" })
  }

  image_file(raw: string): Effect.Effect<readonly [Uint8Array, string] | null, "large", FileSystem.FileSystem> {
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
      if (Option.isNone(info) || info.value.type !== "File") return null
      if (!roots.some((r) => path === r || path.startsWith(r.endsWith("/") ? r : r + "/"))) return null
      if (Number(info.value.size) > IMAGE_FILE_MAX) return yield* Effect.fail("large" as const)
      const data = yield* fs.readFile(path).pipe(Effect.orDie)
      const kind = image_mime(data)
      return kind ? [data, kind] as const : null
    })
  }

  close(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      this.closed = true
      yield* this.suggestions.cancel()
      yield* Scope.close(this.scope, Exit.void)
    })
  }
}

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
