import * as net from "node:net"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as FileSystem from "effect/FileSystem"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import { _take_lock } from "./runtime/auth.ts"
import {
  type Dict,
  dumps,
  field,
  isDict,
  loads,
  path_join,
  py_float,
  py_str,
  truthy,
  urlparse_port,
  urlparse_userinfo,
  urlsplit,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as mcp from "./mcp.ts"
import * as session from "./session.ts"

export const MAX_BYTES = 16 * 1024 * 1024
export const MARKER = ".state/acp-mcp.json"
export const CAPACITY = 32

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export class ValueError extends Data.TaggedError("ValueError")<{ readonly message: string }> {}

const invalid = (message: string): Effect.Effect<never, ValueError> => Effect.fail(new ValueError({ message }))

const mcp_error = (message: string): mcp.McpError => new mcp.McpError({ message })

const http_url = (url: string): boolean => {
  try {
    const cleaned = url.replace(/[\t\r\n]/g, "")
    const parts = urlsplit(url)
    const netloc = parts.netloc
    if (netloc.includes("[") !== netloc.includes("]")) return false
    const info = netloc.slice(netloc.lastIndexOf("@") + 1)
    const open = info.indexOf("[")
    let hostname: string
    if (open >= 0) {
      const bracketed = info.slice(open + 1)
      hostname = bracketed.slice(0, bracketed.includes("]") ? bracketed.indexOf("]") : bracketed.length)
      if (!net.isIPv6(hostname.split("%", 1)[0]!) && !/^v[0-9a-fA-F]+\.[\w.~!$&'()*+,;=:-]+$/.test(hostname)) {
        return false
      }
    } else {
      hostname = info.includes(":") ? info.slice(0, info.indexOf(":")) : info
    }
    const hash = cleaned.indexOf("#")
    const fragment = hash >= 0 ? cleaned.slice(hash + 1) : ""
    if (!["http", "https"].includes(parts.scheme) || !hostname || fragment) return false
    const [username, password] = urlparse_userinfo(url)
    return !username && !password && urlparse_port(url) !== 0
  } catch {
    return false
  }
}

export const validate = (
  raw: unknown,
  cwd: string
): Effect.Effect<Map<string, Dict>, ValueError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (!Array.isArray(raw) || raw.length > 64) {
      return yield* invalid("mcpServers must be a list of at most 64 servers.")
    }
    const out = new Map<string, Dict>()
    const global_names = mcp.servers(yield* session.load_settings)
    for (const item of raw) {
      if (!isDict(item)) return yield* invalid("Each MCP server must be an object.")
      const name = field(item, "name")
      if (typeof name !== "string" || !NAME.test(name)) {
        return yield* invalid("MCP names must use letters, digits, underscore, dot or hyphen.")
      }
      if (out.has(name) || Object.hasOwn(global_names, name)) {
        return yield* invalid("MCP server names must be unique and must not shadow global servers.")
      }
      const kind = field(item, "type", "stdio")
      const pairs = field(item, kind === "http" ? "headers" : "env")
      if (!Array.isArray(pairs)) return yield* invalid("MCP env/headers must be lists of name/value pairs.")
      const values = new Map<string, string>()
      for (const pair of pairs) {
        const key = isDict(pair) ? field(pair, "name") : null
        const value = isDict(pair) ? field(pair, "value") : null
        if (typeof key !== "string" || !key || typeof value !== "string" || values.has(key) ||
          (key + value).includes("\x00")) {
          return yield* invalid("Invalid MCP env/header pair.")
        }
        if (kind === "http" && (!HEADER_NAME.test(key) || /[\r\n]/.test(value))) {
          return yield* invalid("Invalid MCP HTTP header.")
        }
        values.set(key, value)
      }
      let spec: Dict
      if (kind === "http") {
        const url = field(item, "url")
        if (typeof url !== "string") return yield* invalid("MCP HTTP servers require a URL.")
        if (!http_url(url)) return yield* invalid("MCP URLs must use HTTP(S), without userinfo or fragments.")
        spec = { url, headers: Object.fromEntries(values) }
      } else if (kind === "stdio") {
        const command = field(item, "command")
        const args = field(item, "args")
        if (typeof command !== "string" || !command || command.includes("\x00") || !Array.isArray(args) ||
          args.some((a) => typeof a !== "string" || a.includes("\x00")) || [...values.keys()].some((k) =>
            k.includes("=")
          )) {
          return yield* invalid("MCP stdio servers require command, args and env.")
        }
        spec = { command, args, env: Object.fromEntries(values), cwd }
      } else {
        return yield* invalid("Only MCP stdio and Streamable HTTP are supported, not legacy SSE.")
      }
      out.set(name, { ...spec, _literal: true })
    }
    return out
  })

export const metadata = (directory: string): Effect.Effect<Dict, ValueError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* fs.readFileString(path_join(directory, "session.json")).pipe(
      Effect.map((text): string | null => text),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.orDie
    )
    if (raw === null) return {}
    let data: unknown
    try {
      data = loads(raw)
    } catch {
      return yield* invalid("session.json is not JSON")
    }
    if (!isDict(data)) return yield* invalid("session.json is not an object")
    return data
  })

const strings = (value: unknown): Array<unknown> | null => (Array.isArray(value) ? value : null)

export const binding = (
  directory: string,
  reconnect = false
): Effect.Effect<Dict | null, mcp.McpError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const unreadable = Effect.fail(mcp_error("The session MCP binding is unreadable; reconnect the ACP client."))
    const info = yield* metadata(directory).pipe(Effect.catchDefect(() => Effect.fail(null)), Effect.option)
    if (info._tag === "None") return yield* unreadable
    const historic = strings(field(info.value, "acp_mcp_names", []))
    const raw = yield* fs.readFileString(path_join(directory, MARKER)).pipe(
      Effect.map((text): string | null => text),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.option
    )
    if (raw._tag === "None") return yield* unreadable
    let data: unknown
    if (raw.value === null) {
      if (!Object.hasOwn(info.value, "acp_mcp_names")) return null
      if (!reconnect) return yield* unreadable
      data = { names: [], removed: historic, socket: "" }
    } else {
      try {
        data = loads(raw.value)
      } catch {
        return yield* unreadable
      }
    }
    if (!isDict(data) || !Array.isArray(data.names) || typeof data.socket !== "string") return yield* unreadable
    const removed = strings(field(data, "removed", []))
    if (removed === null || historic === null) return yield* unreadable
    const names = [...data.names, ...removed, ...historic]
    if (names.some((n) => typeof n !== "string" || !NAME.test(n))) return yield* unreadable
    const current = new Set(data.names as Array<string>)
    data.removed = [...new Set(names as Array<string>)].filter((n) => !current.has(n)).sort()
    return data
  })

export const servers = (
  settings: Dict,
  directory: string
): Effect.Effect<Record<string, Dict>, mcp.McpError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const known = mcp.servers(settings)
    const bound = yield* binding(directory)
    if (bound !== null) {
      const names = bound.names as Array<string>
      for (const name of new Set([...names, ...(bound.removed as Array<string>)])) {
        known[name] = { _acp_socket: bound.socket, _acp_removed: !names.includes(name) }
      }
    }
    return known
  })

export class Remote implements mcp.McpClient {
  readonly name: string
  readonly spec: Dict
  readonly timeout: number

  constructor(name: string, spec: Dict, timeout: number) {
    this.name = name
    this.spec = spec
    this.timeout = timeout
  }

  request(method: string, params: Dict = {}): Effect.Effect<unknown, mcp.McpError> {
    if (truthy(this.spec._acp_removed)) {
      return Effect.fail(mcp_error("This MCP server is no longer supplied by the ACP client."))
    }
    return Effect.gen({ self: this }, function*() {
      const payload = { name: this.name, method, timeout: this.timeout, ...params }
      const data = yield* mcp._sock_call(py_str(this.spec._acp_socket), payload, this.timeout + 2)
      if (!Object.hasOwn(data, "result")) return yield* Effect.fail(mcp_error("no result"))
      return data.result
    }).pipe(Effect.mapError(() =>
      mcp_error("Session MCP request failed or disconnected; reconnect the ACP client.")
    ))
  }

  tools(): Effect.Effect<Array<Dict>, mcp.McpError> {
    return Effect.map(this.request("tools"), (tools) => (Array.isArray(tools) ? tools.filter(isDict) : []))
  }

  call(tool: string, args: Dict): Effect.Effect<Dict, mcp.McpError> {
    return Effect.map(this.request("call", { tool, arguments: args }), (result) => (isDict(result) ? result : {}))
  }
}

export class Slot {
  readonly name: string
  readonly spec: Dict
  busy = false
  active = false
  client: mcp.Client | null = null
  scope: Scope.Closeable | null = null
  running: Fiber.Fiber<unknown, mcp.McpError> | null = null

  constructor(name: string, spec: Dict) {
    this.name = name
    this.spec = spec
  }

  get proc(): number | null {
    const transport = this.client?.transport
    return transport instanceof mcp.Stdio ? transport.proc.pid : null
  }

  stop(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      const running = this.running
      const client = this.client
      const scope = this.scope
      this.running = null
      this.client = null
      this.scope = null
      if (running !== null) yield* Fiber.interrupt(running)
      if (client !== null && client.transport instanceof mcp.Stdio) {
        yield* Effect.ignore(client.transport.proc.kill({ killSignal: "SIGKILL" }))
      }
      if (scope !== null) yield* Scope.close(scope, Exit.void)
    })
  }

  request(msg: Dict, allowed: () => boolean): Effect.Effect<unknown, mcp.McpError, mcp.Services> {
    return Effect.suspend(() => {
      if (this.busy) return Effect.fail(mcp_error("This session MCP server is busy."))
      this.busy = true
      return Effect.gen({ self: this }, function*() {
        if (!allowed()) return yield* Effect.fail(mcp_error("Session MCP request cancelled."))
        this.active = true
        let limit: number
        try {
          limit = Math.max(0.1, Math.min(py_float(field(msg, "timeout", 120)), 120))
        } catch {
          return yield* Effect.andThen(this.stop(), Effect.fail(mcp_error("Session MCP request failed.")))
        }
        const work = Effect.gen({ self: this }, function*() {
          if (this.client === null) {
            const scope = yield* Scope.make()
            this.scope = scope
            this.client = yield* mcp.Client.open(this.name, this.spec).pipe(Scope.provide(scope))
          }
          const client = this.client
          if (field(msg, "method") === "tools") return yield* client.tools()
          const args = field(msg, "arguments")
          if (typeof msg.tool !== "string" || !isDict(args)) return yield* Effect.fail(mcp_error("bad request"))
          return yield* client.call(msg.tool, args)
        }).pipe(Effect.timeoutOrElse({
          duration: `${limit} seconds`,
          orElse: () => Effect.fail(mcp_error("timed out"))
        }))
        const fiber = yield* Effect.forkChild(work, { startImmediately: true })
        this.running = fiber
        const exit = yield* Fiber.await(fiber)
        if (this.running === fiber) this.running = null
        if (Exit.isSuccess(exit)) return exit.value
        yield* this.stop()
        return yield* Effect.fail(mcp_error("Session MCP request failed."))
      }).pipe(Effect.ensuring(Effect.sync(() => {
        this.active = false
        this.busy = false
      })))
    })
  }
}

const read_line = (conn: net.Socket): Effect.Effect<Uint8Array | null> =>
  Effect.callback<Uint8Array | null>((resume) => {
    const chunks: Array<Uint8Array> = []
    let size = 0
    let done = false
    const finish = (value: Uint8Array | null) => {
      if (done) return
      done = true
      conn.off("data", on_data)
      resume(Effect.succeed(value))
    }
    const on_data = (chunk: Uint8Array) => {
      const end = chunk.indexOf(0x0a)
      chunks.push(end >= 0 ? chunk.subarray(0, end + 1) : chunk)
      size += chunk.length
      if (end >= 0 || size > MAX_BYTES) finish(Buffer.concat(chunks))
    }
    conn.setTimeout(5000, () => finish(null))
    conn.on("data", on_data)
    conn.on("end", () => finish(Buffer.concat(chunks)))
    conn.on("error", () => finish(null))
  })

export class Broker {
  readonly directory: string
  readonly slots: Record<string, Slot>
  readonly scope: Scope.Closeable
  closed = false
  epoch = 0
  handling = 0
  root = ""
  path = ""
  server: net.Server | null = null

  constructor(directory: string, slots: Record<string, Slot>, scope: Scope.Closeable) {
    this.directory = directory
    this.slots = slots
    this.scope = scope
  }

  static make(
    directory: string,
    specs: Map<string, Dict>
  ): Effect.Effect<Broker, ValueError | mcp.McpError, mcp.Services> {
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const scope = yield* Scope.make()
      const slots: Record<string, Slot> = {}
      for (const [name, spec] of specs) slots[name] = new Slot(name, spec)
      const b = new Broker(directory, slots, scope)
      return yield* Effect.gen(function*() {
        const state = path_join(directory, ".state")
        yield* fs.makeDirectory(state).pipe(
          Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
          Effect.orDie
        )
        yield* fs.writeFile(path_join(state, "acp.lock"), new Uint8Array(), { flag: "a" }).pipe(Effect.orDie)
        yield* _take_lock(
          fs,
          path_join(state, "acp.pid"),
          invalid("This session is already connected to another ACP client."),
          false
        ).pipe(Scope.provide(scope))
        const old = (yield* binding(directory, true)) ?? {}
        b.root = yield* fs.makeTempDirectory({ directory: "/tmp", prefix: "freehand-acp-" }).pipe(Effect.orDie)
        const root = b.root
        yield* Scope.addFinalizer(scope, Effect.ignore(fs.remove(root, { recursive: true })))
        b.path = path_join(root, "mcp.sock")
        const server = yield* Effect.orDie(mcp.listen(b.path))
        b.server = server
        yield* Scope.addFinalizer(scope, Effect.sync(() => server.close()))
        const earlier = [...(old.names as Array<string> ?? []), ...(old.removed as Array<string> ?? [])]
        const removed = [...new Set(earlier)].filter((n) => !specs.has(n)).sort()
        const info = yield* metadata(directory)
        info.acp_mcp_names = [...new Set([...removed, ...specs.keys()])].sort()
        yield* session._atomic_write_json(path_join(directory, "session.json"), info)
        yield* session._atomic_write_json(path_join(directory, MARKER), {
          socket: b.path,
          names: [...specs.keys()],
          removed
        })
        const connections = yield* Queue.unbounded<net.Socket>()
        server.on("connection", (conn) => Queue.offerUnsafe(connections, conn))
        const handlers = yield* FiberSet.make().pipe(Scope.provide(scope))
        yield* FiberSet.run(handlers, b.serve(connections, handlers))
        return b
      }).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))))
    })
  }

  serve(
    connections: Queue.Queue<net.Socket>,
    handlers: FiberSet.FiberSet
  ): Effect.Effect<void, never, mcp.Services> {
    return Effect.forever(Effect.gen({ self: this }, function*() {
      const conn = yield* Queue.take(connections)
      if (this.closed || this.handling >= CAPACITY) {
        conn.destroy()
        return
      }
      this.handling += 1
      yield* FiberSet.run(handlers, this.handle(conn, this.epoch))
    }))
  }

  handle(conn: net.Socket, epoch: number): Effect.Effect<void, never, mcp.Services> {
    return Effect.gen({ self: this }, function*() {
      const raw = yield* read_line(conn)
      if (this.closed) {
        conn.destroy()
        return
      }
      const answer = yield* Effect.gen({ self: this }, function*() {
        if (raw === null || raw.length > MAX_BYTES) return yield* Effect.fail(null)
        let msg: unknown
        try {
          msg = loads(utf8_decode(raw))
        } catch {
          return yield* Effect.fail(null)
        }
        const name = isDict(msg) ? field(msg, "name") : null
        if (!isDict(msg) || typeof name !== "string" || !Object.hasOwn(this.slots, name)) {
          return yield* Effect.fail(null)
        }
        const result = yield* this.slots[name]!.request(msg, () => !this.closed && this.epoch === epoch)
        return { result } as Dict
      }).pipe(
        Effect.catchDefect(() => Effect.fail(null)),
        Effect.orElseSucceed((): Dict => ({ error: "Session MCP request failed." }))
      )
      yield* mcp.write_reply(conn, dumps(answer) + "\n")
    }).pipe(Effect.ensuring(Effect.sync(() => {
      this.handling -= 1
    })))
  }

  cancel(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      this.epoch += 1
      for (const slot of Object.values(this.slots)) if (slot.active) yield* slot.stop()
    })
  }

  close(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      this.closed = true
      this.server?.close()
      for (const slot of Object.values(this.slots)) yield* slot.stop()
      yield* Scope.close(this.scope, Exit.void)
    })
  }
}
