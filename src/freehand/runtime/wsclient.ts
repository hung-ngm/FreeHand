import * as BunSocket from "@effect/platform-bun/BunSocket"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Socket from "effect/socket/Socket"
import {
  type Dict,
  dict_set,
  dumps,
  environ,
  errno_text,
  json_loads,
  type JSONDecodeError,
  latin1_decode,
  py_int,
  py_split,
  py_strip,
  unquote,
  urlparse_hostname,
  urlparse_port,
  urlparse_userinfo,
  urlsplit,
  utf8_decode,
  utf8_encode
} from "./pycompat.ts"

export const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

export class HandshakeError extends Data.TaggedError("HandshakeError")<{
  readonly status: number
  readonly body: string
  readonly headers: Dict
}> {
  override get message(): string {
    return `HTTP ${this.status}`
  }
}

export class Closed extends Data.TaggedError("Closed")<{ readonly message: string }> {}

export class OSError extends Data.TaggedError("OSError")<{ readonly message: string }> {}

export interface Endpoint {
  readonly host: string
  readonly port: number
  readonly tls: boolean
  readonly timeout: number
}

export class Dialer extends Context.Service<Dialer, {
  readonly dial: (endpoint: Endpoint) => Effect.Effect<Socket.Socket>
}>()("freehand/runtime/wsclient/Dialer") {}

export const layer = Layer.succeed(Dialer, {
  dial: ({ host, port, tls, timeout }) => {
    const openTimeout = Duration.seconds(timeout)
    return tls ? BunSocket.makeTls({ host, port, openTimeout }) : BunSocket.makeNet({ host, port, openTimeout })
  }
})

const os_error = (error: Socket.SocketError): OSError => {
  const reason = error.reason
  if (reason._tag === "SocketOpenError" && reason.kind === "Timeout") return new OSError({ message: "timed out" })
  const cause: unknown = "cause" in reason ? reason.cause : undefined
  const code = Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : ""
  return new OSError({ message: errno_text(code) ?? (cause instanceof Error ? cause.message : reason.message) })
}

const timed_out = () => Effect.fail(new OSError({ message: "timed out" }))

const concat = (chunks: ReadonlyArray<Uint8Array | string>): Uint8Array => {
  const bytes = chunks.map((chunk) => typeof chunk === "string" ? utf8_encode(chunk) : chunk)
  if (bytes.length === 1) return bytes[0]!
  const out = new Uint8Array(bytes.reduce((size, chunk) => size + chunk.length, 0))
  let at = 0
  for (const chunk of bytes) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

const EMPTY = new Uint8Array(0)

export class Connection {
  timeout: number
  rest: Uint8Array = EMPTY
  private readonly reader: Socket.Reader
  private readonly writer: Socket.Writer

  constructor(reader: Socket.Reader, writer: Socket.Writer, timeout: number) {
    this.reader = reader
    this.writer = writer
    this.timeout = timeout
  }

  static open(endpoint: Endpoint): Effect.Effect<Connection, OSError, Dialer | Scope.Scope> {
    return Effect.gen(function*() {
      const socket = yield* (yield* Dialer).dial(endpoint)
      const reader = yield* Effect.mapError(socket.reader, os_error)
      return new Connection(reader, yield* socket.writer, endpoint.timeout)
    })
  }

  private timed<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | OSError> {
    return Effect.timeoutOrElse(effect, { duration: Duration.seconds(this.timeout), orElse: timed_out })
  }

  recv(size: number): Effect.Effect<Uint8Array, OSError> {
    return Effect.gen({ self: this }, function*() {
      if (this.rest.length === 0) {
        this.rest = yield* this.timed(this.reader.pull).pipe(
          Effect.map(concat),
          Effect.catch((error) =>
            error._tag === "SocketError" && error.reason._tag === "SocketCloseError"
              ? Effect.succeed(EMPTY)
              : Effect.fail(error._tag === "SocketError" ? os_error(error) : error)
          )
        )
      }
      const out = this.rest.subarray(0, size)
      this.rest = this.rest.subarray(size)
      return out
    })
  }

  sendall(data: Uint8Array): Effect.Effect<void, OSError> {
    return this.timed(this.writer.write(data)).pipe(
      Effect.catch((error) => Effect.fail(error._tag === "SocketError" ? os_error(error) : error))
    )
  }

  upgrade(host: string): Effect.Effect<void, OSError> {
    const ip_literal = /^[0-9.]+$/.test(host) || host.includes(":")
    return this.timed(this.reader.upgrade({ servername: ip_literal ? undefined : host })).pipe(
      Effect.catch((error) => Effect.fail(error._tag === "SocketError" ? os_error(error) : error))
    )
  }
}

const getproxies = Effect.map(environ, (env) => {
  const proxies = new Map<string, string>()
  const environment: Array<readonly [string, string, string]> = []
  for (const [name, value] of Object.entries(env)) {
    if (name.length > 5 && name[name.length - 6] === "_" && name.slice(-5).toLowerCase() === "proxy") {
      const proxy_name = name.slice(0, -6).toLowerCase()
      environment.push([name, value, proxy_name])
      if (value) proxies.set(proxy_name, value)
    }
  }
  if (Object.hasOwn(env, "REQUEST_METHOD")) proxies.delete("http")
  for (const [name, value, proxy_name] of environment) {
    if (name.slice(-6) === "_proxy") {
      if (value) proxies.set(proxy_name, value)
      else proxies.delete(proxy_name)
    }
  }
  return proxies
})

const proxy_bypass = (target: string, proxies: ReadonlyMap<string, string>): boolean => {
  const no_proxy = proxies.get("no")
  if (no_proxy === undefined) return false
  if (no_proxy === "*") return true
  const host = target.toLowerCase()
  const hostonly = /^([\s\S]*):[0-9]*$/.exec(host)?.[1] ?? host
  for (const entry of no_proxy.split(",")) {
    const stripped = py_strip(entry)
    if (!stripped) continue
    const name = stripped.replace(/^\.+/, "").toLowerCase()
    if (hostonly === name || host === name) return true
    if (hostonly.endsWith(`.${name}`) || host.endsWith(`.${name}`)) return true
  }
  return false
}

export const _proxy_for = (scheme: string, host: string): Effect.Effect<string | null> =>
  Effect.map(getproxies, (proxies) => {
    if (!host || ["127.0.0.1", "localhost", "::1"].includes(host) || proxy_bypass(host, proxies)) return null
    const proxy = proxies.get(scheme === "wss" || scheme === "https" ? "https" : "http") || proxies.get("http")
    return proxy && (proxy.startsWith("http://") || proxy.startsWith("https://")) ? proxy : null
  })

const ends_head = (buf: Uint8Array): boolean => {
  const n = buf.length
  return n >= 4 && buf[n - 4] === 13 && buf[n - 3] === 10 && buf[n - 2] === 13 && buf[n - 1] === 10
}

const head_end = (buf: Uint8Array): number => {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i
  }
  return -1
}

const status_of = (first: string): number => {
  const parts = py_split(first)
  return parts.length > 1 && /^[0-9]+$/.test(parts[1]!) ? Number(parts[1]) : 0
}

export const _connect = (
  host: string,
  port: number,
  scheme: string,
  timeout: number
): Effect.Effect<Connection, HandshakeError | Closed | OSError, Dialer | Scope.Scope> =>
  Effect.gen(function*() {
    const proxy_url = yield* _proxy_for(scheme, host)
    if (!proxy_url) return yield* Connection.open({ host, port, tls: false, timeout })
    const proxy_scheme = urlsplit(proxy_url).scheme
    const phost = urlparse_hostname(proxy_url) ?? ""
    const pport = urlparse_port(proxy_url) || (proxy_scheme === "https" ? 443 : 8080)
    const raw = yield* Connection.open({ host: phost, port: pport, tls: proxy_scheme === "https", timeout })
    const authority = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`
    const req = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    const [username, password] = urlparse_userinfo(proxy_url)
    if (username !== null) {
      const creds = utf8_encode(`${unquote(username)}:${unquote(password ?? "")}`)
      req.push(`Proxy-Authorization: Basic ${Base64.encode(creds)}`)
    }
    yield* raw.sendall(utf8_encode(req.join("\r\n") + "\r\n\r\n"))
    let buf: Uint8Array = EMPTY
    while (!ends_head(buf)) {
      const chunk = yield* raw.recv(1)
      if (chunk.length === 0) return yield* new Closed({ message: "the proxy closed during CONNECT" })
      buf = concat([buf, chunk])
      if (buf.length > 65536) return yield* new Closed({ message: "proxy CONNECT response too large" })
    }
    const first = latin1_decode(buf.subarray(0, head_end(buf))).split("\r\n", 1)[0]!
    const code = status_of(first)
    if (code !== 200) return yield* new HandshakeError({ status: code || 502, body: first, headers: {} })
    return raw
  })

export const _mask = (data: Uint8Array, mask: Uint8Array): Uint8Array => {
  const out = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ mask[i % 4]!
  return out
}

const frame_head = (opcode: number, n: number): Uint8Array => {
  if (n < 126) return Uint8Array.of(0x80 | opcode, 0x80 | n)
  if (n < 65536) return Uint8Array.of(0x80 | opcode, 0x80 | 126, n >> 8, n & 0xff)
  const head = new Uint8Array(10)
  head[0] = 0x80 | opcode
  head[1] = 0x80 | 127
  new DataView(head.buffer).setBigUint64(2, BigInt(n))
  return head
}

export class WebSocket {
  closed = false
  buf: Uint8Array = EMPTY
  private readonly sock: Connection
  private readonly scope: Scope.Closeable
  private readonly lock = Semaphore.makeUnsafe(1)

  private constructor(sock: Connection, scope: Scope.Closeable) {
    this.sock = sock
    this.scope = scope
  }

  static make(
    url: string,
    headers: Readonly<Record<string, string>>,
    timeout = 1800,
    handshake_timeout = 15
  ): Effect.Effect<WebSocket, HandshakeError | Closed | OSError, Dialer | Digest.Digest | Scope.Scope> {
    return Effect.gen(function*() {
      const u = urlsplit(url)
      const secure = u.scheme === "wss" || u.scheme === "https"
      const host = urlparse_hostname(url) ?? ""
      const port = urlparse_port(url) || (secure ? 443 : 80)
      const ht = Math.min(timeout, handshake_timeout)
      const scope = yield* Scope.fork(yield* Effect.scope)
      const raw = yield* Scope.provide(_connect(host, port, u.scheme, ht), scope).pipe(
        Effect.onError(() => Scope.close(scope, Exit.void))
      )
      const ws = new WebSocket(raw, scope)
      yield* ws.handshake(u, secure, host, headers, timeout).pipe(Effect.onError(() => ws.close()))
      return ws
    })
  }

  private handshake(
    u: ReturnType<typeof urlsplit>,
    secure: boolean,
    host: string,
    headers: Readonly<Record<string, string>>,
    timeout: number
  ): Effect.Effect<void, HandshakeError | Closed | OSError, Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      if (secure) yield* this.sock.upgrade(host)
      const key = Base64.encode(SecureRandom.randomBytesUnsafe(16))
      const path = (u.path || "/") + (u.query ? `?${u.query}` : "")
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${u.netloc}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
      ]
      yield* this.sock.sendall(utf8_encode(lines.join("\r\n") + "\r\n\r\n"))
      while (head_end(this.buf) < 0) {
        const chunk = yield* this.sock.recv(65536)
        if (chunk.length === 0) return yield* new Closed({ message: "the connection closed during the handshake" })
        this.buf = concat([this.buf, chunk])
      }
      const at = head_end(this.buf)
      const [first, ...rest] = latin1_decode(this.buf.subarray(0, at)).split("\r\n")
      this.buf = this.buf.subarray(at + 4)
      const got: Dict = {}
      for (const line of rest) {
        const colon = line.indexOf(":")
        const name = colon < 0 ? line : line.slice(0, colon)
        dict_set(got, py_strip(name).toLowerCase(), colon < 0 ? "" : py_strip(line.slice(colon + 1)))
      }
      const status = status_of(first!)
      if (status !== 101) {
        let body = this.buf
        const want = py_int(got["content-length"] || 0)
        while (body.length < want) {
          const chunk = yield* this.sock.recv(65536)
          if (chunk.length === 0) break
          body = concat([body, chunk])
        }
        yield* this.close()
        return yield* new HandshakeError({ status, body: utf8_decode(body, "replace"), headers: got })
      }
      const digest = yield* Digest.Digest
      const accept = Base64.encode(yield* digest.digest(Digest.sha1, utf8_encode(key + GUID)))
      if (got["sec-websocket-accept"] !== accept) {
        yield* this.close()
        return yield* new Closed({ message: "the server's handshake did not match" })
      }
      this.sock.timeout = timeout
    })
  }

  send_json(obj: unknown): Effect.Effect<void, Closed | OSError> {
    return Effect.suspend(() => this._send(0x1, utf8_encode(dumps(obj))))
  }

  _send(opcode: number, data: Uint8Array): Effect.Effect<void, Closed | OSError> {
    return Effect.suspend(() => {
      const mask = SecureRandom.randomBytesUnsafe(4)
      const frame = concat([frame_head(opcode, data.length), mask, _mask(data, mask)])
      return this.lock.withPermit(Effect.suspend((): Effect.Effect<void, Closed | OSError> =>
        this.closed ? Effect.fail(new Closed({ message: "the connection is closed" })) : this.sock.sendall(frame)
      ))
    })
  }

  _read(n: number): Effect.Effect<Uint8Array, Closed | OSError> {
    return Effect.gen({ self: this }, function*() {
      while (this.buf.length < n) {
        const chunk = yield* this.sock.recv(65536)
        if (chunk.length === 0) return yield* new Closed({ message: "the connection closed" })
        this.buf = concat([this.buf, chunk])
      }
      const out = this.buf.subarray(0, n)
      this.buf = this.buf.subarray(n)
      return out
    })
  }

  recv_json(): Effect.Effect<unknown, Closed | OSError | JSONDecodeError> {
    return Effect.gen({ self: this }, function*() {
      let message: Uint8Array = EMPTY
      let opcode = 0
      while (true) {
        const [b1, b2] = yield* this._read(2)
        let n = b2! & 0x7f
        if (n === 126) {
          n = new DataView((yield* this._read(2)).slice().buffer).getUint16(0)
        } else if (n === 127) {
          n = Number(new DataView((yield* this._read(8)).slice().buffer).getBigUint64(0))
        }
        const mask = b2! & 0x80 ? yield* this._read(4) : null
        let payload: Uint8Array = yield* this._read(n)
        if (mask) payload = _mask(payload, mask)
        const op = b1! & 0x0f
        if (op === 0x9) {
          yield* this._send(0xa, payload)
          continue
        }
        if (op === 0xa) continue
        if (op === 0x8) {
          const code = payload.length >= 2 ? (payload[0]! << 8) | payload[1]! : 0
          const reason = utf8_decode(payload.subarray(2), "replace")
          return yield* new Closed({ message: py_strip(`closed by the server (${code}) ${reason}`) })
        }
        if (op === 0x1 || op === 0x2) opcode = op
        message = concat([message, payload])
        if (b1! & 0x80) return opcode === 0x1 ? yield* json_loads(utf8_decode(message)) : null
      }
    })
  }

  close(): Effect.Effect<void> {
    return this.lock.withPermit(Effect.sync(() => {
      const was = this.closed
      this.closed = true
      return was
    })).pipe(Effect.flatMap((was) => was ? Effect.void : Scope.close(this.scope, Exit.void)))
  }
}
