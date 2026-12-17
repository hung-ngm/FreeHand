import type * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as EffectStdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as acp_mcp from "./acp_mcp.ts"
import * as control from "./control.ts"
import * as mcp from "./mcp.ts"
import { type AgentServices, image_part, VERSION } from "./runtime/agent.ts"
import {
  b64decode,
  type Dict,
  dumps,
  field,
  isDict,
  loads_utf8,
  path_join,
  py_head,
  py_str,
  truthy,
  type_name,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const MAX_BYTES = 16 * 1024 * 1024

export class RpcError extends Data.TaggedError("RpcError")<{ readonly code: number; readonly message: string }> {}

const rpc = (code: number, message: string): Effect.Effect<never, RpcError> =>
  Effect.fail(new RpcError({ code, message }))

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export const string = (obj: Dict, key: string): Effect.Effect<string, RpcError> => {
  const value = field(obj, key)
  if (typeof value !== "string" || !value || value.includes("\x00")) {
    return rpc(-32602, `${key} must be a nonempty string.`)
  }
  return Effect.succeed(value)
}

export const content = (
  blocks: unknown
): Effect.Effect<readonly [string, Array<readonly [string, Uint8Array]>], RpcError> =>
  Effect.gen(function*() {
    if (!Array.isArray(blocks) || !blocks.length) {
      return yield* rpc(-32602, "prompt must be a nonempty list of content blocks.")
    }
    const texts: Array<string> = []
    const images: Array<readonly [string, Uint8Array]> = []
    for (const block of blocks) {
      if (!isDict(block)) return yield* rpc(-32602, "Content blocks must be objects.")
      const kind = field(block, "type")
      if (kind === "text") {
        const text = field(block, "text")
        if (typeof text !== "string") return yield* rpc(-32602, "Text content must be a string.")
        texts.push(text)
      } else if (kind === "resource_link") {
        texts.push(`${yield* string(block, "name")}: ${yield* string(block, "uri")}`)
      } else if (kind === "image" || kind === "resource") {
        const resource = kind === "image" ? block : field(block, "resource")
        if (!isDict(resource)) return yield* rpc(-32602, "resource must be an object.")
        const label = kind === "image" ? "image" : yield* string(resource, "uri")
        if (kind === "resource" && typeof resource.text === "string") {
          texts.push(`${label}:\n${resource.text}`)
          continue
        }
        const encoded = yield* string(resource, kind === "image" ? "data" : "blob")
        const data = STRICT_BASE64.test(encoded) ? b64decode(encoded) : null
        if (data === null) return yield* rpc(-32602, "Invalid base64 content.")
        const mime = field(resource, "mimeType", "")
        if (typeof mime === "string" && mime.startsWith("image/")) {
          const part = image_part(data)
          if (!part || !py_str(part.image_url).startsWith(`data:${mime};`)) {
            return yield* rpc(-32602, "Unsupported image format or mismatched MIME type.")
          }
          images.push([label, data])
        } else if (kind === "resource") {
          let text: string
          try {
            text = utf8_decode(data)
          } catch {
            return yield* rpc(-32602, "Binary resources other than images are not supported.")
          }
          texts.push(`${label}:\n${text}`)
        } else {
          return yield* rpc(-32602, "Image content requires a supported image MIME type.")
        }
      } else {
        return yield* rpc(-32602, "Unsupported prompt content type.")
      }
    }
    const text = texts.join("\n\n")
    if (images.length > control.IMAGES_MAX || !(text.trim() || images.length)) {
      return yield* rpc(-32602, "The prompt is empty or contains too many images (maximum 8).")
    }
    return [text, images] as const
  })

export type Write = (msg: Dict) => Effect.Effect<void>
export type Finish = (rid: unknown, reply: Dict) => Effect.Effect<void>

const REASONS: Record<string, string> = {
  replied: "end_turn",
  done: "end_turn",
  stopped_refusal: "refusal",
  stopped_max_turns: "max_turn_requests",
  context_full: "max_tokens"
}

export class Conversation {
  readonly ctl: control.Controller
  readonly broker: acp_mcp.Broker | null
  readonly write: Write
  readonly inbox: Queue.Queue<Dict>
  readonly lock = Semaphore.makeUnsafe(1)
  active = false
  cancelled = false
  status = "error"
  not_sent = false
  tool: string | null = null
  output = ""
  rid: unknown = null
  finishing: Finish | null = null
  finished: Deferred.Deferred<void> | null = null
  readonly listener: control.Listener

  constructor(ctl: control.Controller, broker: acp_mcp.Broker | null, write: Write, inbox: Queue.Queue<Dict>) {
    this.ctl = ctl
    this.broker = broker
    this.write = write
    this.inbox = inbox
    this.listener = (event) => {
      Queue.offerUnsafe(this.inbox, event)
    }
    ctl.listeners.push(this.listener)
  }

  static make(ctl: control.Controller, broker: acp_mcp.Broker | null, write: Write): Effect.Effect<Conversation> {
    return Effect.map(Queue.unbounded<Dict>(), (inbox) => new Conversation(ctl, broker, write, inbox))
  }

  drain(): Effect.Effect<void> {
    return Effect.forever(Effect.flatMap(Queue.take(this.inbox), (event) =>
      field(event, "type") === "idle" ? this.done() : this.event(event)))
  }

  update(update: Dict): Effect.Effect<void> {
    return this.write({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: name_of(this.ctl.dir), update }
    })
  }

  text(kind: string, text: unknown): Effect.Effect<void> {
    return truthy(text) ? this.update({ sessionUpdate: kind, content: { type: "text", text } }) : Effect.void
  }

  start_tool(event: Dict): Effect.Effect<void> {
    this.tool = crypto.randomUUID().replaceAll("-", "")
    this.output = ""
    const given = field(event, "args")
    const args: Dict = isDict(given) && truthy(given) ? given : {}
    const name = field(event, "name", "tool")
    const description = field(args, "description")
    return this.update({
      sessionUpdate: "tool_call",
      toolCallId: this.tool,
      title: py_str(truthy(description) ? description : name),
      kind: name === "bash" ? "execute" : "other",
      status: "in_progress",
      rawInput: args
    })
  }

  tool_update(text: unknown, status: string): Effect.Effect<void> {
    if (!this.tool) return Effect.void
    return this.update({
      sessionUpdate: "tool_call_update",
      toolCallId: this.tool,
      status,
      content: [{ type: "content", content: { type: "text", text } }]
    })
  }

  event(event: Dict): Effect.Effect<void> {
    return this.lock.withPermit(Effect.gen({ self: this }, function*() {
      if (!this.active) return
      const kind = field(event, "type")
      if (kind === "text" || kind === "reasoning") {
        yield* this.text(kind === "text" ? "agent_message_chunk" : "agent_thought_chunk", field(event, "delta", ""))
      } else if (kind === "retry" || kind === "transport_fallback") {
        yield* this.text("agent_message_chunk", "\n\n[Retrying the model request; partial output may repeat.]\n\n")
      } else if (kind === "tool_start") {
        yield* this.start_tool(event)
      } else if (kind === "tool_output" && this.tool) {
        this.output = py_head(this.output + py_str(field(event, "delta", "")), control.OUTPUT_MAX)
        yield* this.tool_update(this.output, "in_progress")
      } else if (kind === "tool_end") {
        yield* this.tool_update(field(event, "output", ""), truthy(field(event, "ok")) ? "completed" : "failed")
        this.tool = null
      } else if (kind === "turn_end") {
        this.status = py_str(field(event, "status"))
        this.not_sent = this.status === "error" && truthy(field(event, "not_sent"))
        if (!["replied", "interrupted", "error"].includes(this.status)) {
          yield* this.text("agent_message_chunk", field(event, "summary", ""))
        }
      }
    }))
  }

  done(): Effect.Effect<void> {
    return this.lock.withPermit(Effect.gen({ self: this }, function*() {
      if (!this.active) return
      if (this.tool) {
        yield* this.tool_update(this.output, "failed")
        this.tool = null
      }
      let reply: Dict
      if (this.not_sent) {
        reply = {
          error: { code: -32000, message: "Session is running in another Freehand process; the prompt was not sent." }
        }
      } else if (this.cancelled || this.status === "interrupted") {
        reply = { result: { stopReason: "cancelled" } }
      } else if (Object.hasOwn(REASONS, this.status)) {
        reply = { result: { stopReason: REASONS[this.status] } }
      } else {
        reply = { error: { code: -32603, message: "The Freehand turn failed or reached a usage limit." } }
      }
      this.active = false
      const finish = this.finishing
      const finished = this.finished
      this.finishing = null
      if (finish !== null) yield* finish(this.rid, reply)
      if (finished !== null) yield* Deferred.succeed(finished, undefined)
    }))
  }

  prompt(
    rid: unknown,
    blocks: unknown,
    finish: Finish
  ): Effect.Effect<void, RpcError | control.ControlError, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const [text, images] = yield* content(blocks)
      yield* this.lock.withPermit(Effect.gen({ self: this }, function*() {
        if (this.active) return yield* rpc(-32000, "A prompt is already running in this session.")
        if (yield* session.credentials_problem(this.ctl.agent.cfg)) {
          return yield* rpc(-32000, "Authentication required. Run `freehand login` in a terminal first.")
        }
        this.active = true
        this.cancelled = false
        this.status = "error"
        this.not_sent = false
        this.rid = rid
        this.finishing = finish
        this.finished = Deferred.makeUnsafe<void>()
      }))
      yield* this.ctl.send(text, images).pipe(Effect.onError(() =>
        Effect.sync(() => {
          this.active = false
        })
      ))
    })
  }

  cancel(): Effect.Effect<void> {
    return this.lock.withPermit(Effect.gen({ self: this }, function*() {
      if (!this.active) return
      this.cancelled = true
      yield* this.ctl.interrupt()
      if (this.broker !== null) yield* this.broker.cancel()
    }))
  }

  replay(): Effect.Effect<void, control.ImageRefused, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      const kinds: Record<string, string> = {
        user: "user_message_chunk",
        assistant: "agent_message_chunk",
        thought: "agent_thought_chunk"
      }
      for (const event of yield* control.history(this.ctl.dir)) {
        const kind = py_str(field(event, "type"))
        if (Object.hasOwn(kinds, kind)) {
          yield* this.text(kinds[kind]!, field(event, "text", ""))
          const pictures = field(event, "pictures", [])
          for (const name of Array.isArray(pictures) ? pictures : []) {
            const [data, mime] = yield* this.ctl.image_file(path_join(path_join(this.ctl.dir, "images"), py_str(name)))
            yield* this.update({
              sessionUpdate: "user_message_chunk",
              content: { type: "image", mimeType: mime, data: Buffer.from(data).toString("base64") }
            })
          }
        } else if (kind === "tool") {
          yield* this.start_tool(event)
          yield* this.tool_update(field(event, "output", ""), truthy(field(event, "ok")) ? "completed" : "failed")
          this.tool = null
        }
      }
    })
  }

  close(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      yield* this.cancel()
      const finished = this.finished
      if (finished !== null) yield* Effect.timeoutOption(Deferred.await(finished), "10 seconds")
      yield* this.ctl.close()
      if (this.broker !== null) yield* this.broker.close()
      this.ctl.unsubscribe(this.listener)
    })
  }
}

const generic = { code: -32603, message: "Freehand could not complete the request." }

export class Server {
  readonly write: Write
  readonly overrides: Dict
  initialized = false
  readonly sessions = new Map<string, Conversation>()
  readonly pending = new Set<unknown>()
  readonly lock = Semaphore.makeUnsafe(1)

  constructor(write: Write, overrides: Dict | null = null) {
    this.write = write
    this.overrides = overrides ?? {}
  }

  readonly finish: Finish = (rid, reply) =>
    this.lock.withPermit(Effect.gen({ self: this }, function*() {
      yield* this.write({ jsonrpc: "2.0", id: rid, ...reply })
      this.pending.delete(rid)
    }))

  receive(raw: Uint8Array): Effect.Effect<void, never, AgentServices> {
    return Effect.gen({ self: this }, function*() {
      let msg: unknown
      try {
        msg = loads_utf8(raw)
      } catch {
        return yield* this.write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
      }
      if (!isDict(msg) || field(msg, "jsonrpc") !== "2.0" || typeof field(msg, "method") !== "string" ||
        ("id" in msg && !["int", "str", "NoneType"].includes(type_name(msg.id)))) {
        return yield* this.write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } })
      }
      const method = msg.method as string
      const rid = field(msg, "id")
      const notification = !Object.hasOwn(msg, "id")
      if (notification && method !== "session/cancel") return
      if (!notification) {
        const duplicate = yield* this.lock.withPermit(Effect.gen({ self: this }, function*() {
          if (this.pending.has(rid)) {
            yield* this.write({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Duplicate outstanding request id" }
            })
            return true
          }
          this.pending.add(rid)
          return false
        }))
        if (duplicate) return
      }
      const reply = yield* Effect.gen({ self: this }, function*() {
        const params = field(msg, "params", {})
        if (!isDict(params)) return yield* rpc(-32602, "params must be an object.")
        const result = yield* this.dispatch(method, params, rid)
        return method === "session/prompt" ? null : { result } as Dict
      }).pipe(
        Effect.catchTags({
          RpcError: (error) => Effect.succeed({ error: { code: error.code, message: error.message } } as Dict),
          ValueError: () =>
            Effect.succeed({ error: { code: -32602, message: "Invalid session or MCP configuration." } } as Dict),
          ControlError: () =>
            Effect.succeed({ error: { code: -32000, message: "Session is busy or unavailable." } } as Dict)
        }),
        Effect.catch(() => Effect.succeed({ error: generic } as Dict)),
        Effect.catchDefect(() => Effect.succeed({ error: generic } as Dict))
      )
      if (reply !== null && !notification) yield* this.finish(rid, reply)
    })
  }

  dispatch(method: string, params: Dict, rid: unknown) {
    return Effect.gen({ self: this }, function*() {
      if (method === "initialize") {
        if (this.initialized) return yield* rpc(-32600, "Already initialized.")
        const version = field(params, "protocolVersion")
        if (type_name(version) !== "int" || Number(version) < 1) {
          return yield* rpc(-32602, "protocolVersion must be a positive integer.")
        }
        if (!isDict(field(params, "clientCapabilities", {}))) {
          return yield* rpc(-32602, "clientCapabilities must be an object.")
        }
        this.initialized = true
        return {
          protocolVersion: 1,
          agentInfo: { name: "freehand", version: VERSION },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, embeddedContext: true },
            mcpCapabilities: { http: true, sse: false }
          },
          authMethods: []
        } as Dict
      }
      if (!this.initialized) return yield* rpc(-32600, "Initialize the connection first.")
      if (method === "session/new" || method === "session/load") {
        return yield* this.open(params, method === "session/load")
      }
      if (method !== "session/prompt" && method !== "session/cancel") return yield* rpc(-32601, "Method not found")
      const sid = yield* string(params, "sessionId")
      const conv = this.sessions.get(sid)
      if (conv === undefined) return yield* rpc(-32602, "Unknown sessionId; create or load the session first.")
      if (method === "session/cancel") yield* conv.cancel()
      else yield* conv.prompt(rid, field(params, "prompt"), this.finish)
      return {} as Dict
    })
  }

  open(params: Dict, load: boolean) {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      if (this.sessions.size >= 64 && (!load || !this.sessions.has(field(params, "sessionId") as string))) {
        return yield* rpc(-32001, "Too many open sessions; start another ACP connection.")
      }
      const given = yield* string(params, "cwd")
      const info = yield* Effect.option(fs.stat(given))
      if (!given.startsWith("/") || Option.isNone(info) || info.value.type !== "Directory") {
        return yield* rpc(-32602, "cwd must be an existing absolute directory.")
      }
      const cwd = yield* session.resolve(given)
      const specs = yield* acp_mcp.validate(field(params, "mcpServers"), cwd)
      let directory: string
      if (load) {
        const sid = yield* string(params, "sessionId")
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(sid)) return yield* rpc(-32602, "Invalid sessionId.")
        directory = path_join(yield* session.sessions_dir, sid)
        const link = yield* Effect.option(fs.readLink(directory))
        const config_file = yield* Effect.option(fs.stat(path_join(directory, "config.json")))
        if (Option.isSome(link) || Option.isNone(config_file) || config_file.value.type !== "File") {
          return yield* rpc(-32602, "Session not found.")
        }
        const raw = yield* fs.readFile(path_join(directory, "config.json")).pipe(Effect.orDie)
        let config: unknown
        try {
          config = loads_utf8(raw)
        } catch {
          return yield* Effect.fail(new acp_mcp.ValueError({ message: "config.json is not JSON" }))
        }
        const workdir = isDict(config) ? field(config, "workdir") : null
        if (typeof workdir !== "string") return yield* Effect.die(new Error("config.json has no workdir"))
        if ((yield* session.resolve(workdir)) !== cwd) {
          return yield* rpc(-32602, "cwd does not match the saved session directory.")
        }
        const old = this.sessions.get(sid)
        if (old !== undefined) {
          if (old.active) return yield* rpc(-32000, "Cannot load a session while a prompt is running.")
          yield* old.close()
          this.sessions.delete(sid)
        }
      } else {
        directory = yield* session.create(cwd, { interactive: true, overrides: this.overrides })
      }
      const broker = yield* acp_mcp.Broker.make(directory, specs)
      let ctl: control.Controller | null = null
      yield* Effect.gen({ self: this }, function*() {
        const made = yield* control.Controller.make(directory, cwd)
        ctl = made
        if (yield* made.locked_elsewhere()) {
          return yield* rpc(-32000, "Session is running in another Freehand process.")
        }
        const known = yield* acp_mcp.servers(yield* session.load_settings, directory)
        const names = Object.entries(known).filter(([, spec]) => !truthy(spec._acp_removed)).map(([name]) => name)
        made.mcp_names = names
        if (load && !made.fresh) {
          made.mcp_refresh = "<context>\nMCP connections have been refreshed for this session. " +
            "The current server list replaces the earlier list.\n" +
            (names.length ? mcp.note(names, (yield* session.own_command) + " mcp") : "No MCP servers.") +
            "\n</context>"
        }
        const conv = yield* Conversation.make(made, broker, this.write)
        yield* FiberSet.run(made.workers, conv.drain())
        if (load) yield* conv.replay()
        this.sessions.set(name_of(directory), conv)
      }).pipe(Effect.onError(() =>
        Effect.gen(function*() {
          if (ctl !== null) yield* (ctl as control.Controller).close()
          yield* broker.close()
        })
      ))
      return (load ? {} : { sessionId: name_of(directory) }) as Dict
    })
  }

  close(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      for (const conv of this.sessions.values()) yield* conv.cancel()
      for (const conv of this.sessions.values()) yield* conv.close()
    })
  }
}

export const Stall = Context.Reference<number>("freehand/acp/Stall", { defaultValue: () => 5 })

export class Stdio {
  readonly queue: Queue.Queue<Uint8Array, Cause.Done>
  readonly stopped: Deferred.Deferred<void>
  writer: Fiber.Fiber<void> | null = null

  constructor(queue: Queue.Queue<Uint8Array, Cause.Done>, stopped: Deferred.Deferred<void>) {
    this.queue = queue
    this.stopped = stopped
  }

  static make(): Effect.Effect<Stdio, never, EffectStdio.Stdio | Scope.Scope> {
    return Effect.gen(function*() {
      const wire = new Stdio(yield* Queue.bounded<Uint8Array, Cause.Done>(128), yield* Deferred.make<void>())
      wire.writer = yield* Effect.forkScoped(wire.write())
      return wire
    })
  }

  get is_stopped(): boolean {
    return Deferred.isDoneUnsafe(this.stopped)
  }

  readonly send = (msg: Dict): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (this.is_stopped) return Effect.void
      const data = utf8_encode(dumps(msg, { ensure_ascii: false }) + "\n")
      return Effect.asVoid(Effect.raceFirst(Queue.offer(this.queue, data), Deferred.await(this.stopped)))
    })

  write(): Effect.Effect<void, never, EffectStdio.Stdio> {
    return Effect.gen({ self: this }, function*() {
      const stdio = yield* EffectStdio.Stdio
      const stall = yield* Stall
      while (!this.is_stopped) {
        const taken = yield* Effect.option(Queue.take(this.queue))
        if (Option.isNone(taken)) return
        const wrote = yield* Stream.make(taken.value).pipe(
          Stream.run(stdio.stdout()),
          Effect.timeoutOption(`${stall * 1000} millis`),
          Effect.orElseSucceed(() => Option.none())
        )
        if (Option.isNone(wrote)) return
      }
    }).pipe(Effect.ensuring(Deferred.succeed(this.stopped, undefined)))
  }

  done(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      yield* Queue.end(this.queue)
      if (this.writer !== null) yield* Effect.timeoutOption(Fiber.await(this.writer), "6 seconds")
    })
  }
}

type Line = Uint8Array | RpcError

const too_large = new RpcError({ code: -32600, message: "ACP message exceeds 16 MiB." })

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => Buffer.concat(parts)

const read_lines = (lines: Queue.Queue<Line, Cause.Done>): Effect.Effect<void, never, EffectStdio.Stdio> =>
  Effect.gen(function*() {
    const stdio = yield* EffectStdio.Stdio
    let parts: Array<Uint8Array> = []
    let size = 0
    yield* stdio.stdin.pipe(
      Stream.runForEachWhile((chunk) =>
        Effect.gen(function*() {
          let start = 0
          let end = chunk.indexOf(0x0a, start)
          while (end >= 0) {
            parts.push(chunk.subarray(start, end))
            const line = concat(parts)
            parts = []
            size = 0
            if (line.length > MAX_BYTES) {
              yield* Queue.offer(lines, too_large)
              return false
            }
            yield* Queue.offer(lines, line)
            start = end + 1
            end = chunk.indexOf(0x0a, start)
          }
          if (start < chunk.length) {
            parts.push(chunk.slice(start))
            size += chunk.length - start
          }
          if (size > MAX_BYTES) {
            yield* Queue.offer(lines, too_large)
            return false
          }
          return true
        })
      ),
      Effect.ignore
    )
  }).pipe(Effect.ensuring(Queue.end(lines)))

const sigterm: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const handler = () => resume(Effect.void)
  process.once("SIGTERM", handler)
  return Effect.sync(() => {
    process.off("SIGTERM", handler)
  })
})

export const run = (overrides: Dict | null = null): Effect.Effect<number, never, AgentServices> =>
  Effect.scoped(Effect.gen(function*() {
    const wire = yield* Stdio.make()
    const server = new Server(wire.send, overrides)
    const lines = yield* Queue.bounded<Line, Cause.Done>(1)
    yield* Effect.forkScoped(read_lines(lines))
    const stop = Effect.as(Effect.raceFirst(Deferred.await(wire.stopped), sigterm), null)
    yield* Effect.gen(function*() {
      while (true) {
        const next = yield* Effect.raceFirst(Effect.option(Queue.take(lines)), stop)
        if (next === null || Option.isNone(next)) return
        if (next.value instanceof RpcError) {
          const error = { code: next.value.code, message: next.value.message }
          return yield* wire.send({ jsonrpc: "2.0", id: null, error })
        }
        yield* server.receive(next.value)
      }
    }).pipe(Effect.ensuring(Effect.andThen(server.close(), wire.done())))
    return 0
  }))

