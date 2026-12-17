import * as net from "node:net"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { exit_code, VERSION } from "./runtime/agent.ts"
import { Remote } from "./acp_mcp.ts"
import * as auth from "./runtime/auth.ts"
import { byte_lines, network_error } from "./runtime/providers.ts"
import {
  b64decode,
  type Dict,
  dumps,
  environ,
  format_g,
  getenv,
  isDict,
  json_error,
  loads,
  path_join,
  PyFloat,
  py_eq,
  py_or,
  py_repr,
  py_str,
  py_strip,
  rstrip,
  sha256_hex,
  strerror,
  truthy,
  type_name,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const PROTOCOL = "2025-06-18"
export const TIMEOUT_S = 120.0
export const DAEMON_IDLE_S = 300.0
const _SAFE_EXT = /^[a-z0-9]{1,10}$/

export class McpError extends Data.TaggedError("McpError")<{ readonly message: string }> {}

const fail = (message: string): Effect.Effect<never, McpError> => Effect.fail(new McpError({ message }))

export type Services = session.Services | HttpClient.HttpClient

export const expand_with = (env: Record<string, string>, value: unknown): string =>
  py_str(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => env[name] ?? "")

export const expand = (value: unknown): Effect.Effect<string> => Effect.map(environ, (env) => expand_with(env, value))

export const servers = (settings: Dict): Record<string, Dict> => {
  const found = settings.mcp_servers
  if (!isDict(found)) return {}
  return Object.fromEntries(
    Object.entries(found).filter(([, v]) => isDict(v) && (truthy(v.command) || truthy(v.url)))
  ) as Record<string, Dict>
}

export const describe = (spec: Dict): string => {
  if (truthy(spec.url)) return py_str(spec.url)
  return [py_str(spec.command), ...(Array.isArray(spec.args) ? spec.args : []).map(py_str)].join(" ")
}

const pairs = (raw: unknown): Array<readonly [string, unknown]> =>
  isDict(raw) ? Object.entries(raw) : []

const os_reason = (error: unknown): string => {
  const cause = Predicate.hasProperty(error, "reason") && Predicate.hasProperty(error.reason, "cause")
    ? error.reason.cause
    : error
  const code = Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : ""
  return strerror(code) ?? (cause instanceof Error ? cause.message : py_str(cause))
}

const seconds = (value: number) => Duration.millis(Math.max(0, value * 1000))

export interface Transport {
  send(message: Dict): Effect.Effect<void, McpError, HttpClient.HttpClient>
  receive(timeout: number): Effect.Effect<Dict, McpError>
  readonly alive: Effect.Effect<boolean>
}

export class Stdio implements Transport {
  readonly errors: Array<string> = []
  _broken = false
  _write_failed = false
  readonly proc: ChildProcessSpawner.ChildProcessHandle
  readonly inbox: Queue.Queue<Dict | null>
  private readonly outbox: Queue.Queue<Uint8Array, Cause.Done>
  stderr_drained: Fiber.Fiber<void> | null = null

  private constructor(
    proc: ChildProcessSpawner.ChildProcessHandle,
    inbox: Queue.Queue<Dict | null>,
    outbox: Queue.Queue<Uint8Array, Cause.Done>
  ) {
    this.proc = proc
    this.inbox = inbox
    this.outbox = outbox
  }

  static open(
    spec: Dict
  ): Effect.Effect<Stdio, McpError, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
    return Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const base = yield* environ
      const env: Record<string, string> = { ...base }
      for (const [k, v] of pairs(spec.env)) env[k] = truthy(spec._literal) ? py_str(v) : expand_with(base, v)
      const argv = [py_str(spec.command), ...(Array.isArray(spec.args) ? spec.args : []).map(py_str)]
      const cwd = truthy(spec.cwd) ? py_str(spec.cwd) : undefined
      const proc = yield* spawner.spawn(ChildProcess.make(argv[0]!, argv.slice(1), {
        ...(cwd === undefined ? {} : { cwd }),
        env,
        extendEnv: false,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe"
      })).pipe(
        Effect.mapError((error) =>
          new McpError({ message: `could not start \`${argv.join(" ")}\` (${os_reason(error)})` })
        )
      )
      const transport = new Stdio(proc, yield* Queue.unbounded<Dict | null>(),
        yield* Queue.unbounded<Uint8Array, Cause.Done>())
      yield* Effect.addFinalizer(() => transport.close)
      yield* transport._start()
      return transport
    })
  }

  private _start(): Effect.Effect<void, never, Scope.Scope> {
    return Effect.gen({ self: this }, function*() {
      yield* Effect.forkScoped(Stream.fromQueue(this.outbox).pipe(
        Stream.run(this.proc.stdin),
        Effect.catchCause(() =>
          Effect.sync(() => {
            this._write_failed = true
            this._broken = true
          })
        )
      ))
      yield* Effect.forkScoped(byte_lines(this.proc.stdout).pipe(
        Stream.runForEach((raw) => Effect.sync(() => this._read(raw))),
        Effect.ignore,
        Effect.andThen(Effect.sync(() => {
          this._broken = true
          Queue.offerUnsafe(this.inbox, null)
        }))
      ))
      this.stderr_drained = yield* Effect.forkScoped(byte_lines(this.proc.stderr).pipe(
        Stream.runForEach((raw) =>
          Effect.sync(() => this._error(rstrip(utf8_decode(raw, "replace"), " \t\n\r\x0b\x0c")))
        ),
        Effect.ignore
      ))
    })
  }

  private _error(line: string): void {
    this.errors.push(line)
    if (this.errors.length > 40) this.errors.shift()
  }

  _read(raw: Uint8Array): void {
    const line = py_strip(utf8_decode(raw, "replace"))
    if (!line) return
    let message: unknown
    try {
      message = loads(line)
    } catch {
      this._error(line)
      return
    }
    if (isDict(message)) Queue.offerUnsafe(this.inbox, message)
    else this._error(line)
  }

  said(): string {
    const tail = py_strip(this.errors.join("\n"))
    return tail ? `; it said:\n${Array.from(tail).slice(-2000).join("")}` : ""
  }

  get alive(): Effect.Effect<boolean> {
    return Effect.map(Effect.orElseSucceed(this.proc.isRunning, () => false), (running) => running && !this._broken)
  }

  send(message: Dict): Effect.Effect<void, McpError> {
    return Effect.suspend(() => {
      if (this._write_failed) return fail("the server stopped" + this.said())
      Queue.offerUnsafe(this.outbox, utf8_encode(dumps(message) + "\n"))
      return Effect.void
    })
  }

  receive(timeout: number): Effect.Effect<Dict, McpError> {
    return Effect.gen({ self: this }, function*() {
      const got = yield* Effect.timeoutOption(Queue.take(this.inbox), seconds(timeout))
      if (Option.isNone(got)) {
        return yield* fail(`no answer from the server in ${format_g(timeout)} seconds` + this.said())
      }
      if (got.value !== null) return got.value
      Queue.offerUnsafe(this.inbox, null)
      const status = yield* Effect.timeoutOption(Effect.option(this.proc.exitStatus), seconds(Math.min(timeout, 0.1)))
      if (Option.isNone(status)) return yield* fail("the server closed its output before replying" + this.said())
      if (this.stderr_drained !== null) yield* Effect.timeoutOption(Fiber.join(this.stderr_drained), "1 second")
      const code = Option.match(status.value, { onNone: () => null, onSome: exit_code })
      return yield* fail(`the server stopped (exit status ${py_repr(code)})` + this.said())
    })
  }

  get close(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      yield* Queue.end(this.outbox)
      const status = yield* Effect.timeoutOption(Effect.option(this.proc.exitStatus), "3 seconds")
      if (Option.isNone(status)) yield* Effect.ignore(this.proc.kill({ killSignal: "SIGKILL" }))
    })
  }
}

export class Http implements Transport {
  readonly url: string
  readonly headers: Record<string, string>
  session: string | null = null
  version: string | null = null
  readonly inbox: Array<Dict> = []
  timeout = TIMEOUT_S

  constructor(url: string, headers: Record<string, string>) {
    this.url = url
    this.headers = headers
  }

  static open(spec: Dict): Effect.Effect<Http> {
    return Effect.map(environ, (env) =>
      new Http(
        py_str(spec.url),
        Object.fromEntries(
          pairs(spec.headers).map(([k, v]) => [k, truthy(spec._literal) ? py_str(v) : expand_with(env, v)])
        )
      ))
  }

  readonly alive = Effect.succeed(true)

  send(message: Dict): Effect.Effect<void, McpError, HttpClient.HttpClient> {
    return Effect.gen({ self: this }, function*() {
      const client = yield* HttpClient.HttpClient
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": `freehand/${VERSION}`,
        ...this.headers
      }
      if (this.session) headers["Mcp-Session-Id"] = this.session
      if (this.version) headers["MCP-Protocol-Version"] = this.version
      const request = HttpClientRequest.post(this.url).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyText(dumps(message), headers["Content-Type"])
      )
      const unreachable = (reason: string) => new McpError({ message: `could not reach ${this.url} (${reason})` })
      const timeout = seconds(this.timeout)
      const response = yield* Effect.timeoutOrElse(client.execute(request), {
        duration: timeout,
        orElse: () => Effect.fail(unreachable("timed out"))
      })
      const body = response.stream.pipe(
        Stream.catchReason("HttpClientError", "EmptyBodyError", () => Stream.empty),
        Stream.timeoutOrElse({ duration: timeout, orElse: () => Stream.fail(unreachable("timed out")) })
      )
      if (response.status < 200 || response.status >= 300) {
        const text = utf8_decode(yield* Stream.mkUint8Array(body).pipe(Effect.orElseSucceed(() => new Uint8Array())),
          "replace")
        const detail = py_strip(Array.from(text).slice(0, 500).join(""))
        return yield* fail(`the server answered HTTP ${response.status}` + (detail ? `: ${detail}` : ""))
      }
      this.session = response.headers["mcp-session-id"] || this.session
      const kind = py_strip((response.headers["content-type"] ?? "").split(";")[0]!)
      if (kind === "text/event-stream") {
        let data: Array<string> = []
        const wanted = "method" in message ? message.id ?? null : null
        yield* byte_lines(body).pipe(Stream.runForEachWhile((raw) =>
          Effect.sync(() => {
            const line = rstrip(utf8_decode(raw, "replace"), "\r\n")
            if (line.startsWith("data:")) data.push(line.slice(5).replace(/^\s+/, ""))
            else if (!line && data.length) {
              this._take(data.join("\n"))
              data = []
              if (wanted !== null && this.inbox.some((m) =>
                py_eq(m.id, wanted) && !("method" in m) && ("result" in m || "error" in m)
              )) return false
            }
            return true
          })
        ))
        if (data.length) this._take(data.join("\n"))
      } else {
        const raw = yield* Stream.mkUint8Array(body)
        if (py_strip(utf8_decode(raw, "replace"))) this._take(utf8_decode(raw, "replace"))
      }
    }).pipe(
      Effect.catchTag("HttpClientError", (error) => network_error(error)),
      Effect.catchTag("NetworkError", (error) =>
        fail(`could not reach ${this.url} (${error.text})`))
    )
  }

  _take(text: string): void {
    let parsed: unknown
    try {
      parsed = loads(text)
    } catch {
      return
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) if (isDict(m)) this.inbox.push(m)
  }

  receive(_timeout: number): Effect.Effect<Dict, McpError> {
    return Effect.suspend(() => {
      const next = this.inbox.shift()
      return next === undefined
        ? fail("the server's answer did not hold the reply that was asked for")
        : Effect.succeed(next)
    })
  }
}

export interface McpClient {
  tools(): Effect.Effect<Array<Dict>, McpError, Services>
  call(tool: string, args: Dict): Effect.Effect<Dict, McpError, Services>
}

export class Client implements McpClient {
  readonly name: string
  readonly transport: Transport
  timeout: number
  n = 0

  constructor(name: string, transport: Transport, timeout: number = TIMEOUT_S) {
    this.name = name
    this.transport = transport
    this.timeout = timeout
  }

  static create(
    name: string,
    spec: Dict,
    timeout: number = TIMEOUT_S
  ): Effect.Effect<Client, McpError, Scope.Scope | Services> {
    return Effect.gen(function*() {
      const transport: Transport = truthy(spec.url) ? yield* Http.open(spec) : yield* Stdio.open(spec)
      if (transport instanceof Http) transport.timeout = timeout
      return new Client(name, transport, timeout)
    })
  }

  static open(
    name: string,
    spec: Dict,
    timeout: number = TIMEOUT_S
  ): Effect.Effect<Client, McpError, Scope.Scope | Services> {
    return Effect.gen(function*() {
      const client = yield* Client.create(name, spec, timeout)
      const transport = client.transport
      const hello = yield* client.request("initialize", {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: "freehand", version: VERSION }
      })
      if (transport instanceof Http) transport.version = py_str(py_or(hello.protocolVersion, PROTOCOL))
      yield* transport.send({ jsonrpc: "2.0", method: "notifications/initialized" })
      return client
    })
  }

  request(method: string, params: Dict | null = null): Effect.Effect<Dict, McpError, HttpClient.HttpClient> {
    return Effect.gen({ self: this }, function*() {
      this.n += 1
      const wanted = this.n
      yield* this.transport.send({
        jsonrpc: "2.0",
        id: wanted,
        method,
        ...(params !== null && Object.keys(params).length ? { params } : {})
      })
      while (true) {
        const message = yield* this.transport.receive(this.timeout)
        if ("method" in message) {
          if ("id" in message) {
            const reply = message.method === "ping"
              ? { result: {} }
              : { error: { code: -32601, message: "not supported by this client" } }
            yield* this.transport.send({ jsonrpc: "2.0", id: message.id, ...reply })
          }
          continue
        }
        if (!py_eq(message.id ?? null, wanted)) continue
        if (truthy(message.error)) {
          const err = message.error
          return yield* fail(py_str(isDict(err) ? err.message ?? null : err))
        }
        return isDict(message.result) ? message.result : {}
      }
    })
  }

  tools(): Effect.Effect<Array<Dict>, McpError, HttpClient.HttpClient> {
    return Effect.gen({ self: this }, function*() {
      const found: Array<Dict> = []
      let cursor: unknown = null
      const cursors = new Set<string>()
      for (let page_n = 0; page_n < 50; page_n++) {
        const page = yield* this.request("tools/list", truthy(cursor) ? { cursor } : null)
        const tools = Array.isArray(page.tools) ? page.tools : []
        found.push(...tools.filter((t): t is Dict => isDict(t) && truthy(t.name)))
        cursor = page.nextCursor ?? null
        if (!truthy(cursor)) return found
        if (typeof cursor !== "string" || cursors.has(cursor)) {
          return yield* fail("the server returned an invalid or repeated tools/list cursor")
        }
        cursors.add(cursor)
      }
      return yield* fail("the server's tool list exceeded 50 pages; the list is incomplete")
    })
  }

  call(tool: string, args: Dict): Effect.Effect<Dict, McpError, HttpClient.HttpClient> {
    return this.request("tools/call", { name: tool, arguments: args })
  }
}

const tempdir: Effect.Effect<string> = Effect.gen(function*() {
  for (const name of ["TMPDIR", "TEMP", "TMP"]) {
    const value = yield* getenv(name)
    if (value) return value
  }
  return "/tmp"
})

export const _socket_path = (name: string, spec: Dict): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const env = yield* environ
    const expanded: Dict = {}
    for (const [k, v] of pairs(spec.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      expanded[k] = expand_with(env, v)
    }
    const sig = sha256_hex(utf8_encode(dumps({
      command: spec.command ?? null,
      args: py_or(spec.args, []),
      cwd: spec.cwd ?? null,
      env: expanded
    }, { sort_keys: true }))).slice(0, 12)
    const root = path_join(yield* auth.home, "mcp")
    const fs = yield* FileSystem.FileSystem
    yield* Effect.ignore(fs.makeDirectory(root, { recursive: true, mode: 0o700 }))
    const short = Array.from(name.replace(/[^A-Za-z0-9_.-]/gu, "_")).slice(0, 20).join("")
    const path = path_join(root, `${short}-${sig}.sock`)
    if (utf8_encode(path).length > 96) {
      return path_join(yield* tempdir, `fh-mcp-${process.getuid?.() ?? 0}-${sig}.sock`)
    }
    return path
  })

const valid_timeout = (timeout: unknown): number | null => {
  const value = timeout instanceof PyFloat ? timeout.value : typeof timeout === "bigint" ? Number(timeout) : timeout
  return typeof value === "number" && value > 0 && value < Infinity ? value : null
}

export const _sock_call = (sock_path: string, payload: Dict, timeout: number): Effect.Effect<Dict, McpError> =>
  Effect.gen(function*() {
    const limit = valid_timeout(timeout)
    if (limit === null) return yield* fail("timeout must be a positive finite number")
    const body = utf8_encode(dumps(payload, { ensure_ascii: false }) + "\n")
    const received = yield* Effect.callback<Uint8Array, McpError>((resume) => {
      const chunks: Array<Uint8Array> = []
      let done = false
      const finish = (effect: Effect.Effect<Uint8Array, McpError>) => {
        if (done) return
        done = true
        conn.destroy()
        resume(effect)
      }
      const conn = net.createConnection({ path: sock_path })
      conn.setTimeout(limit * 1000, () => finish(fail(`no answer from the server in ${format_g(limit)} seconds`)))
      conn.on("connect", () => conn.end(body))
      conn.on("data", (chunk: Uint8Array) => chunks.push(chunk))
      conn.on("end", () => finish(Effect.succeed(concat(chunks))))
      conn.on("close", () => finish(Effect.succeed(concat(chunks))))
      conn.on("error", (error) =>
        finish(fail(`the persistent MCP proxy could not be reached (${os_reason(error)})`)))
      return Effect.sync(() => {
        done = true
        conn.destroy()
      })
    })
    const raw = py_strip(utf8_decode(received, "replace"))
    if (!raw) return yield* fail("the persistent MCP proxy closed without answering")
    let data: unknown
    try {
      data = loads(raw)
    } catch {
      return yield* fail("the persistent MCP proxy returned an invalid reply")
    }
    if (!isDict(data)) return yield* fail("the persistent MCP proxy returned an invalid reply")
    if (truthy(data.error)) return yield* fail(py_str(data.error))
    return data
  })

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const _client_alive = (client: Client): Effect.Effect<boolean> => client.transport.alive

export const _socket_id = (path: string): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    if (Option.isNone(info)) return null
    return `${info.value.dev}:${Option.getOrElse(info.value.ino, () => 0n)}`
  })

export const _unlink_socket = (path: string, ident: string | null): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (ident !== null && (yield* _socket_id(path)) === ident) {
      yield* Effect.ignore((yield* FileSystem.FileSystem).remove(path))
    }
  })

export const listen = (path: string): Effect.Effect<net.Server, unknown> =>
  Effect.callback<net.Server, unknown>((resume) => {
    const server = net.createServer({ allowHalfOpen: true })
    const old = process.umask(0o177)
    server.once("error", (error) => {
      process.umask(old)
      resume(Effect.fail(error))
    })
    server.listen(path, () => {
      process.umask(old)
      resume(Effect.succeed(server))
    })
  })

export const read_request = (conn: net.Socket, timeout_s = TIMEOUT_S): Effect.Effect<Uint8Array | null> =>
  Effect.callback<Uint8Array | null>((resume) => {
    const chunks: Array<Uint8Array> = []
    let done = false
    const finish = (value: Uint8Array | null) => {
      if (done) return
      done = true
      conn.off("data", on_data)
      resume(Effect.succeed(value))
    }
    const on_data = (chunk: Uint8Array) => {
      chunks.push(chunk)
      if (chunk.length && chunk[chunk.length - 1] === 0x0a) finish(concat(chunks))
    }
    conn.setTimeout(timeout_s * 1000, () => finish(null))
    conn.on("data", on_data)
    conn.on("end", () => finish(concat(chunks)))
    conn.on("error", () => finish(null))
  })

export const write_reply = (conn: net.Socket, text: string): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    conn.setTimeout(0)
    conn.on("error", () => {})
    conn.end(utf8_encode(text), () => {
      conn.destroy()
      resume(Effect.void)
    })
    conn.once("close", () => resume(Effect.void))
  })

export const serve_daemon = (
  name: string,
  spec: Dict,
  idle_s: number = DAEMON_IDLE_S
): Effect.Effect<number, McpError, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const sock_path = yield* _socket_path(name, spec)
    yield* Effect.ignore(fs.remove(sock_path))
    const srv = yield* Effect.orDie(listen(sock_path))
    const connections = yield* Queue.unbounded<net.Socket>()
    srv.on("connection", (conn) => Queue.offerUnsafe(connections, conn))
    const sock_id = yield* _socket_id(sock_path)
    yield* Effect.ignore(fs.chmod(sock_path, 0o600))
    let released = false
    const release = Effect.gen(function*() {
      if (!released) {
        released = true
        srv.close()
      }
      yield* _unlink_socket(sock_path, sock_id)
    })
    const now = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000)
    return yield* Effect.scoped(Effect.gen(function*() {
      const client = yield* Client.open(name, { ...spec, persistent: false })
      let last_active = yield* now
      while ((yield* now) - last_active < idle_s && (yield* _client_alive(client))) {
        const taken = yield* Effect.timeoutOption(Queue.take(connections), "1 second")
        if (Option.isNone(taken)) continue
        const conn = taken.value
        last_active = yield* now
        const buf = yield* read_request(conn)
        if (buf === null) {
          conn.destroy()
          break
        }
        const outcome = yield* handle_request(client, utf8_decode(buf, "replace"), release).pipe(
          Effect.catch((error: McpError) => Effect.succeed({ reply: { error: error.message || "McpError" } as Dict }))
        )
        if ("stop" in outcome) {
          yield* write_reply(conn, "{\"ok\":true}\n")
          break
        }
        const dead = !(yield* _client_alive(client))
        if (dead) yield* release
        yield* write_reply(conn, dumps(outcome.reply, { ensure_ascii: false }) + "\n")
        if (dead) break
        last_active = yield* now
      }
      return 0
    })).pipe(Effect.ensuring(release))
  })

const handle_request = (
  client: Client,
  text: string,
  release: Effect.Effect<void, never, FileSystem.FileSystem>
): Effect.Effect<{ readonly reply: Dict } | { readonly stop: true }, McpError, Services> =>
  Effect.gen(function*() {
    let req: unknown
    try {
      req = loads(text || "{}")
    } catch {
      return { reply: { error: json_error(text || "{}") ?? "invalid JSON" } }
    }
    if (!isDict(req)) return { reply: { error: `'${type_name(req)}' object has no attribute 'get'` } }
    const op = req.op ?? null
    client.timeout = valid_timeout(typeof req.timeout === "boolean" ? null : req.timeout) ?? TIMEOUT_S
    if (op === "ping") {
      return { reply: (yield* _client_alive(client)) ? { ok: true } : { error: "the server stopped" } }
    }
    if (op === "tools") return { reply: { tools: yield* client.tools() } }
    if (op === "call") {
      const args = py_or(req.arguments, {})
      return {
        reply: { result: yield* client.call(py_str(py_or(req.tool, "")), isDict(args) ? args : {}) }
      }
    }
    if (op === "stop") {
      yield* release
      return { stop: true } as const
    }
    return { reply: { error: `unknown op ${py_repr(op)}` } }
  })

export class PersistentClient implements McpClient {
  readonly name: string
  readonly spec: Dict
  readonly timeout: number
  readonly sock: string

  constructor(name: string, spec: Dict, timeout: number, sock: string) {
    this.name = name
    this.spec = spec
    this.timeout = timeout
    this.sock = sock
  }

  static open(
    name: string,
    spec: Dict,
    timeout: number = TIMEOUT_S
  ): Effect.Effect<PersistentClient, McpError, Services> {
    return Effect.gen(function*() {
      const client = new PersistentClient(name, spec, timeout, yield* _socket_path(name, spec))
      yield* client._ensure()
      return client
    })
  }

  _ensure(): Effect.Effect<void, McpError, Services> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const exists = fs.exists(this.sock).pipe(Effect.orElseSucceed(() => false))
      const ping = Effect.isSuccess(_sock_call(this.sock, { op: "ping" }, 2.0))
      if (yield* exists) {
        const sock_id = yield* _socket_id(this.sock)
        if (yield* ping) return
        yield* _unlink_socket(this.sock, sock_id)
      }
      const launch = yield* session.Launcher
      yield* Effect.ignore(launch(["mcp", "_daemon", this.name]))
      const deadline = (yield* Clock.currentTimeMillis) + Math.min(15.0, this.timeout) * 1000
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if ((yield* exists) && (yield* ping)) return
        yield* Effect.sleep("50 millis")
      }
      return yield* fail("the persistent server did not start in time")
    })
  }

  tools(): Effect.Effect<Array<Dict>, McpError> {
    return Effect.map(
      _sock_call(this.sock, { op: "tools", timeout: this.timeout }, this.timeout),
      (data) => (Array.isArray(data.tools) ? [...data.tools] : [])
    )
  }

  call(tool: string, args: Dict): Effect.Effect<Dict, McpError> {
    const payload = { op: "call", tool, arguments: args, timeout: this.timeout }
    return Effect.map(_sock_call(this.sock, payload, this.timeout), (data) => (isDict(data.result) ? data.result : {}))
  }
}

export const open_client = (
  name: string,
  spec: Dict,
  timeout: number = TIMEOUT_S
): Effect.Effect<McpClient, McpError, Scope.Scope | Services> => {
  if ("_acp_socket" in spec) return Effect.succeed(new Remote(name, spec, timeout))
  if (truthy(spec.persistent) && !truthy(spec.url)) return PersistentClient.open(name, spec, timeout)
  return Client.open(name, spec, timeout)
}

export const result_text = (
  result: Dict,
  save_dir: string | null = null
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const out: Array<string> = []
    let folder = save_dir
    for (const part of Array.isArray(result.content) ? result.content : []) {
      if (!isDict(part)) continue
      const kind = part.type
      if (kind === "text") out.push(py_str(part.text ?? ""))
      else if ((kind === "image" || kind === "audio") && truthy(part.data)) {
        const mime = py_str(py_or(part.mimeType, "application/octet-stream"))
        const subtype = mime.includes("/") ? mime.slice(mime.indexOf("/") + 1) : mime
        const raw_ext = py_strip(subtype.split("+", 1)[0]!.split(";", 1)[0]!).toLowerCase()
        const ext = _SAFE_EXT.test(raw_ext) ? raw_ext : "bin"
        if (folder === null) folder = yield* Effect.orDie(fs.makeTempDirectory({ prefix: "freehand-mcp-" }))
        const path = path_join(folder, `${kind}-${out.length + 1}.${ext}`)
        const bytes = typeof part.data === "string" ? b64decode(part.data) : null
        if (bytes === null) {
          out.push(`[${kind} (${mime}) could not be saved: Incorrect padding]`)
          continue
        }
        const wrote = yield* Effect.exit(fs.writeFile(path, bytes))
        out.push(wrote._tag === "Success"
          ? `[${kind} (${mime}) saved to ${path}]`
          : `[${kind} (${mime}) could not be saved: ${os_reason(Cause.squash(wrote.cause))}]`)
      } else if (kind === "resource" && isDict(part.resource)) {
        const res = part.resource
        const text = res.text ?? null
        out.push(text !== null ? py_str(text) : `[resource ${py_str(res.uri ?? null)}]`)
      } else if (kind === "resource_link") {
        out.push(`[resource ${py_str(part.uri ?? null)}]`)
      } else {
        out.push(dumps(part, { ensure_ascii: false }))
      }
    }
    if (!out.length && result.structuredContent !== undefined && result.structuredContent !== null) {
      out.push(dumps(result.structuredContent, { ensure_ascii: false, indent: 1 }))
    }
    return out.join("\n")
  })

export const note = (names: ReadonlyArray<string>, command: string): string =>
  "<mcp_servers>\nMCP servers the person has set up, reached from bash: " +
  `\`${command} tools <server>\` lists a server's tools, \`${command} tools <server> <tool>\` shows one with its ` +
  `input schema, and \`${command} call <server> <tool> '<JSON arguments>'\` calls it.\n` +
  names.map((n) => `- ${n}`).join("\n") + "\n</mcp_servers>"
