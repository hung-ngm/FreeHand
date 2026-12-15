import { createHash } from "node:crypto"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Socket from "effect/socket/Socket"
import { type Dict, dumps, utf8_decode, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import { stream_events } from "./fakes.ts"

export interface Held {
  readonly output: ReadonlyArray<Dict>
  readonly hold?: boolean
  readonly continue?: ReadonlyArray<Dict> | null
}

export type WSEntry = ReadonlyArray<Dict> | Held

const exhausted = (): Array<Dict> => [
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "script exhausted" }] }
]

export const _frame = (obj: unknown): Uint8Array => {
  const data = utf8_encode(dumps(obj))
  const n = data.length
  const head = n < 126
    ? Uint8Array.of(0x81, n)
    : n < 65536
    ? Uint8Array.of(0x81, 126, n >> 8, n & 0xff)
    : Uint8Array.of(0x81, 127, 0, 0, 0, 0, n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff)
  const out = new Uint8Array(head.length + n)
  out.set(head)
  out.set(data, head.length)
  return out
}

const join = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

const PING = Uint8Array.of(0x89, 0x00)

export class Peer {
  inbuf: Uint8Array = new Uint8Array(0)
  upgraded = false
  hung_up = false
  client_closed = false
  k = 0
  held: { readonly last: Dict; readonly spec: Held } | null = null
  beats = 0
  readonly srv: FakeResponsesWS
  readonly outbox: Queue.Queue<Uint8Array | null>

  constructor(srv: FakeResponsesWS, outbox: Queue.Queue<Uint8Array | null>) {
    this.srv = srv
    this.outbox = outbox
  }

  write(bytes: Uint8Array): void {
    if (!this.hung_up) Queue.offerUnsafe(this.outbox, bytes)
  }

  send(event: Dict): void {
    this.write(_frame(event))
  }

  hang_up(): void {
    if (!this.hung_up) Queue.offerUnsafe(this.outbox, null)
    this.hung_up = true
  }

  receive(chunk: Uint8Array): void {
    this.inbuf = join(this.inbuf, chunk)
    if (!this.upgraded) {
      const text = new TextDecoder("latin1").decode(this.inbuf)
      const end = text.indexOf("\r\n\r\n")
      if (end < 0) return
      this.inbuf = this.inbuf.subarray(end + 4)
      this.upgraded = true
      this.handshake(text.slice(0, end))
    }
    while (!this.hung_up) {
      const frame = this.frame()
      if (frame === null) return
      const [op, data] = frame
      if (op === 8) return this.hang_up()
      if (op === 1) this.srv.on_message(this, JSON.parse(utf8_decode(data)) as Dict)
    }
  }

  frame(): readonly [number, Uint8Array] | null {
    const buf = this.inbuf
    if (buf.length < 2) return null
    let n = buf[1]! & 0x7f
    let at = 2
    if (n === 126) {
      if (buf.length < 4) return null
      n = (buf[2]! << 8) | buf[3]!
      at = 4
    } else if (n === 127) {
      if (buf.length < 10) return null
      n = Number(new DataView(buf.slice(2, 10).buffer).getBigUint64(0))
      at = 10
    }
    if (buf.length < at + 4 + n) return null
    const mask = buf.subarray(at, at + 4)
    const data = buf.subarray(at + 4, at + 4 + n).map((b, i) => b ^ mask[i % 4]!)
    this.inbuf = buf.subarray(at + 4 + n)
    return [buf[0]! & 0x0f, data]
  }

  handshake(head: string): void {
    const headers = new Map<string, string>()
    for (const line of head.split("\r\n").slice(1)) {
      const colon = line.indexOf(":")
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
    }
    this.srv.handshakes.push(head)
    if (this.srv.refuse !== null) {
      this.write(utf8_encode(`HTTP/1.1 ${this.srv.refuse} Refused\r\nContent-Length: 2\r\n\r\nno`))
      return this.hang_up()
    }
    const key = headers.get("sec-websocket-key") ?? ""
    const accept = createHash("sha1").update(key + wsclient.GUID).digest("base64")
    this.write(utf8_encode(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    ))
  }
}

export class FakeResponsesWS {
  readonly url = "http://127.0.0.1:9"
  readonly script: Array<WSEntry>
  readonly refuse: number | null
  readonly creates: Array<Dict> = []
  readonly steers: Array<Dict> = []
  readonly http: Array<Dict> = []
  readonly handshakes: Array<string> = []
  readonly peers: Array<Peer> = []
  readonly holding = Latch.makeUnsafe(false)
  readonly client: HttpClient.HttpClient
  readonly dialer: Layer.Layer<wsclient.Dialer>
  on_message: (peer: Peer, msg: Dict) => void = (peer, msg) => this.scripted(peer, msg)

  constructor(script: ReadonlyArray<WSEntry>, refuse: number | null = null) {
    this.script = [...script]
    this.refuse = refuse
    this.client = HttpClient.make((request) =>
      Effect.sync(() => {
        const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
        this.http.push(JSON.parse(utf8_decode(raw)) as Dict)
        const entry = this.script.shift()
        const output = entry === undefined ? exhausted() : "output" in entry ? entry.output : entry
        const resp = {
          id: `http${this.http.length}`,
          status: "completed",
          model: "fake",
          output,
          usage: { input_tokens: 10, output_tokens: 1 }
        }
        const data = stream_events(resp).map((ev) => `data: ${dumps(ev)}\n\n`).join("")
        return HttpClientResponse.fromWeb(
          request,
          new Response(utf8_encode(data), { status: 200, headers: { "Content-Type": "text/event-stream" } })
        )
      })
    )
    this.dialer = Layer.succeed(wsclient.Dialer, { dial: () => this.connect() })
  }

  connect(): Effect.Effect<Socket.Socket> {
    return Effect.map(Queue.unbounded<Uint8Array | null>(), (outbox) => {
      const peer = new Peer(this, outbox)
      this.peers.push(peer)
      const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) })
      const next: Effect.Effect<Uint8Array | null> = Effect.gen(function*() {
        while (true) {
          const ready = yield* Queue.poll(outbox)
          if (Option.isSome(ready)) return ready.value
          if (peer.beats === 0) return yield* Queue.take(outbox)
          yield* Effect.sleep(Duration.millis(20))
          peer.beats -= 1
          if (peer.beats === 0) peer.hang_up()
          return PING
        }
      })
      const pull = Effect.flatMap(next, (chunk) => {
        if (chunk !== null) return Effect.succeed([chunk] as const)
        Queue.offerUnsafe(outbox, null)
        return Effect.fail(closed)
      })
      return Socket.make({
        reader: Effect.as(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              peer.client_closed = true
            })
          ),
          {
            pull,
            upgrade: () =>
              Effect.fail(
                new Socket.SocketError({ reason: new Socket.SocketUpgradeError({ cause: new Error("no TLS here") }) })
              )
          }
        ),
        writer: Effect.succeed({
          write: (chunk) =>
            Effect.sync(() => {
              if (typeof chunk === "string") peer.receive(utf8_encode(chunk))
              else if (chunk instanceof Uint8Array) peer.receive(chunk)
            }),
          writeAll: (chunks) =>
            Effect.sync(() => {
              for (const chunk of chunks) peer.receive(typeof chunk === "string" ? utf8_encode(chunk) : chunk)
            })
        })
      })
    })
  }

  scripted(peer: Peer, msg: Dict): void {
    const held = peer.held
    if (held !== null) {
      peer.held = null
      const steer = msg.type === "response.steer" ? msg : null
      if (steer !== null) {
        this.steers.push(steer)
        peer.send({
          type: "response.steer.accepted",
          steer: { id: "steer1", previous_response_id: steer.previous_response_id ?? null }
        })
      }
      peer.send(held.last)
      if (steer !== null && held.spec.continue !== undefined && held.spec.continue !== null) {
        peer.k += 1
        const next = {
          id: `resp${peer.k}`,
          status: "completed",
          model: "fake",
          output: held.spec.continue,
          usage: { input_tokens: 120, output_tokens: 3 }
        }
        for (const ev of stream_events(next)) peer.send(ev)
      }
      return
    }
    if (msg.type !== "response.create") return peer.hang_up()
    this.creates.push(msg)
    const entry = this.script.shift() ?? exhausted()
    const spec: Held = "output" in entry ? entry : { output: entry }
    peer.k += 1
    const resp = {
      id: `resp${peer.k}`,
      status: "completed",
      model: "fake",
      output: spec.output,
      usage: { input_tokens: 100, output_tokens: 5 }
    }
    const events = stream_events(resp)
    for (const ev of events.slice(0, -1)) peer.send(ev)
    if (!spec.hold) return peer.send(events.at(-1)!)
    peer.held = { last: events.at(-1)!, spec }
    Latch.openUnsafe(this.holding)
  }
}
