import { tmpdir } from "node:os"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as attachments from "./attachments.ts"
import * as exporter from "./export.ts"
import * as hooks from "./hooks.ts"
import { Agent, type AgentServices, image_mime, image_part, now, SessionBusy } from "./runtime/agent.ts"
import { _lock_state } from "./runtime/auth.ts"
import {
  type Dict,
  expanduser,
  field,
  float_,
  group_thousands,
  isDict,
  loads,
  path_join,
  py_float,
  py_head,
  py_int,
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
        pictures.set(field(ev, "ts"), names)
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
          pictures: pictures.get(field(e, "ts")) ?? []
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

interface Outgoing {
  readonly event: Dict
  readonly with_state: boolean
}

export const IMAGE_FILE_MAX = 20_000_000

export class Controller {
  readonly listeners: Array<Listener> = []
  readonly buffer: Array<Dict> = []
  readonly queued: Array<string> = []
  readonly waiting: Array<Dict> = []
  readonly pending: Dict = {}
  readonly starting = Semaphore.makeUnsafe(1)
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
  mcp_names: Array<string> | null = null
  mcp_refresh: string | null = null
  suggestion_turn: string | null = null
  _said = ""
  _said_at = -1

  readonly dir: string
  readonly cwd: string
  readonly agent: Agent
  readonly scope: Scope.Closeable
  readonly outgoing: Queue.Queue<Outgoing>
  fresh: boolean

  constructor(
    dir: string,
    cwd: string,
    agent: Agent,
    scope: Scope.Closeable,
    outgoing: Queue.Queue<Outgoing>,
    fresh: boolean
  ) {
    this.dir = dir
    this.cwd = cwd
    this.agent = agent
    this.scope = scope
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
      const outgoing = yield* Queue.unbounded<Outgoing>()
      const c = new Controller(session_dir, cwd, agent, scope, outgoing, !resumed || agent.items.length === 0)
      agent.observer = (kind, data) => c.observe(kind, data)
      c.elsewhere = yield* c.locked_elsewhere()
      const marker = yield* read_dict(path_join(session_dir, ".state/workbench.json"))
      const outcome = field(marker, "outcome")
      c.suggestion_turn = (outcome === "replied" || outcome === "done") && typeof marker.turn_id === "string"
        ? marker.turn_id
        : null
      yield* Effect.forkIn(Effect.forever(Effect.flatMap(Queue.take(c.outgoing), (out) => c.publish(out))), scope)
      return c
    })
  }

  emit(event: Dict, with_state = false): void {
    Queue.offerUnsafe(this.outgoing, { event, with_state })
  }

  publish(out: Outgoing): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      let event = out.with_state ? { ...out.event, state: yield* this.state() } : out.event
      const kind = field(event, "type")
      if (kind === "turn_end") {
        const status = field(event, "status")
        this.suggestion_turn = status === "replied" || status === "done" ? hex_id() : null
        yield* session._atomic_write_json(path_join(this.dir, ".state/workbench.json"), {
          outcome: status,
          time: float_(yield* now),
          turn_id: this.suggestion_turn,
          summary: py_head(py_str(py_or(field(event, "summary"), "")), 300)
        }).pipe(Effect.catchDefect(() => Effect.void))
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

  state(): Effect.Effect<Dict, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const cfg = this.agent.cfg
      const m = this.agent.meta
      const info = yield* session.info(this.dir)
      const model = py_or(field(this.pending, "model"), field(cfg, "model"))
      return {
        id: name_of(this.dir),
        title: py_or(field(info, "title"), ""),
        cwd: this.cwd,
        busy: this.busy,
        project: session.project_path(info),
        stopping: this.stopping,
        retry: this.retry,
        transport_notice: this.transport_notice,
        elsewhere: this.elsewhere && !this.busy,
        pinned: truthy(field(info, "pinned")),
        archived: truthy(field(info, "archived")),
        image_max_bytes: attachments.budget(cfg),
        model: field(cfg, "model"),
        reasoning_effort: field(cfg, "reasoning_effort"),
        efforts: yield* session.model_efforts(cfg, py_str(model)),
        compaction: field(cfg, "compaction"),
        progress_updates: field(cfg, "progress_updates") === true,
        next_question: field(cfg, "next_question") === true,
        suggestion_turn: this.suggestion_turn,
        provider: py_or(field(cfg, "provider"), "openai-responses"),
        models_scope: ui.models_scope(cfg),
        connection: py_or(field(cfg, "connection_id"), "current"),
        account: yield* this.account(),
        service: yield* ui.service_text(cfg, py_str(py_or(field(m, "auth"), ""))),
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
    })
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

  locked_elsewhere(): Effect.Effect<boolean, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      if (this.busy) return false
      const fs = yield* FileSystem.FileSystem
      return (yield* _lock_state(fs, path_join(this.agent.state_dir, "session.pid"), false)) === "held"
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
      this.emit({ type: "tool_start", name: data.name, args: data.args })
    } else if (kind === "tool_end") {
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
      unported(25, "a message delivered during a turn")
    } else if (kind === "retry") {
      this._said = ""
      this.emit({ type: "retry", ...data })
    } else if (kind === "transport_fallback") {
      this._said = ""
      this.emit({ type: kind, ...data })
    }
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

  invalidate_suggestion(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      this.suggestion_turn = null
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
    })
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
    images: ReadonlyArray<readonly [string, Uint8Array]> = [],
    mode: unknown = "steer"
  ): Effect.Effect<string, ControlError, AgentServices> {
    return this.starting.withPermit(Effect.gen({ self: this }, function*() {
      if (mode !== "steer" && mode !== "queue") {
        return yield* Effect.fail(refuse("Message mode must be steer or queue."))
      }
      const stripped = py_strip(given)
      if (!stripped && !images.length) return yield* Effect.fail(refuse("The message is empty."))
      const text = stripped || "(see the image)"
      if (this.busy) return unported(25, "a message sent while the model works")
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
      this.stopping = false
      this.busy = true
      this.asked_at = yield* now
      this.emit({ type: "user", text, images: images.length, n: (yield* this.asked()).length })
      yield* Effect.forkIn(this.work(text, images), this.scope)
      return "started"
    }))
  }

  work(text: string, images: ReadonlyArray<readonly [string, Uint8Array]>): Effect.Effect<void, never, AgentServices> {
    return this.turn(text, images).pipe(
      Effect.asVoid,
      Effect.ensuring(Effect.sync(() => {
        this.busy = false
        this.stopping = false
        this.queued.length = 0
        this.waiting.length = 0
        this.emit({ type: "idle" }, true)
      }))
    )
  }

  turn(
    given: string,
    images: ReadonlyArray<readonly [string, Uint8Array]>
  ): Effect.Effect<boolean, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const agent = this.agent
      yield* agent.sync()
      const asked = given
      const at = agent.items.length
      const sent = float_(yield* now)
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
      const exit = yield* Effect.exit(agent.submit(text, parts))
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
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
      return status === "replied" || status === "done"
    })
  }

  idle(): Effect.Effect<void, ControlError> {
    return this.busy ? Effect.fail(refuse("This waits until the model is done.")) : Effect.void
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
}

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
