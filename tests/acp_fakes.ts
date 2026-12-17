import { expect } from "@effect/vitest"
import type * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as EffectStdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as acp from "../src/freehand/acp.ts"
import type { AgentServices } from "../src/freehand/runtime/agent.ts"
import { type Dict, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { fetch_client, FakeResponses, serve } from "./fakes.ts"

export const ENV = { ACP_TEST_KEY: "offline-test" }

export const configure = (srv: { readonly url: string }) =>
  session.write_settings({
    api_base: srv.url,
    provider: "openai-responses",
    api_key_env: "ACP_TEST_KEY",
    model: "offline",
    session_titles: "off"
  })

export class Model extends FakeResponses {
  override readonly url: string
  readonly gates = new Map<number, Effect.Effect<void>>()
  readonly holds = new Map<number, Promise<void>>()

  constructor(script: ConstructorParameters<typeof FakeResponses>[0], port = 9) {
    super(script)
    this.url = `http://127.0.0.1:${port}`
  }

  answer(request: Parameters<FakeResponses["respond"]>[0], url: URL): Effect.Effect<Response> {
    const k = this.requests.length
    const gate = this.gates.get(k) ?? Effect.void
    return Effect.andThen(gate, Effect.sync(() => {
      const response = this.respond(request, url)
      const hold = this.holds.get(k)
      return hold === undefined ? response : held(response, hold)
    }))
  }
}

const held = (response: Response, hold: Promise<void>): Response => {
  const body = response.text()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const text = await body
      const cut = text.indexOf("\n\n", text.indexOf("response.output_text.delta")) + 2
      controller.enqueue(utf8_encode(text.slice(0, cut)))
      await hold
      controller.enqueue(utf8_encode(text.slice(cut)))
      controller.close()
    }
  })
  return new Response(stream, { status: response.status, headers: response.headers })
}

export const routed = (...models: ReadonlyArray<Model>): Effect.Effect<HttpClient.HttpClient> =>
  Effect.map(fetch_client, (real) =>
    HttpClient.make((request, url) => {
      const model = models.find((m) => new URL(m.url).origin === url.origin)
      if (model === undefined) return real.execute(request)
      return Effect.map(model.answer(request, url), (response) => HttpClientResponse.fromWeb(request, response))
    }))

export const signal = (): readonly [Deferred.Deferred<void>, Promise<void>] => {
  const deferred = Deferred.makeUnsafe<void>()
  return [deferred, Effect.runPromise(Deferred.await(deferred))]
}

export const updates = (peer: Peer, kind: string): Array<Dict> =>
  peer.seen.filter((m) => m.method === "session/update" && ((m.params as Dict).update as Dict).sessionUpdate === kind)
    .map((m) => (m.params as Dict).update as Dict)

export const update_of = (m: Dict): Dict => {
  const params = m.params
  const update = params !== null && typeof params === "object" ? (params as Dict).update : undefined
  return update !== null && typeof update === "object" ? update as Dict : {}
}

export class Peer {
  readonly input: Queue.Queue<Uint8Array, Cause.Done>
  readonly inbox: Queue.Queue<Dict>
  readonly seen: Array<Dict> = []
  n = 0
  rest = ""
  fiber: Fiber.Fiber<number> | null = null

  constructor(input: Queue.Queue<Uint8Array, Cause.Done>, inbox: Queue.Queue<Dict>) {
    this.input = input
    this.inbox = inbox
  }

  static open(): Effect.Effect<Peer, never, AgentServices | Scope.Scope> {
    return Effect.gen(function*() {
      const peer = new Peer(yield* Queue.unbounded<Uint8Array, Cause.Done>(), yield* Queue.unbounded<Dict>())
      const stdio = EffectStdio.make({
        args: Effect.succeed([]),
        stdin: Stream.fromQueue(peer.input),
        stdout: () => Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => peer.read(chunk))),
        stderr: () => Sink.drain
      })
      peer.fiber = yield* acp.run().pipe(Effect.provideService(EffectStdio.Stdio, stdio), Effect.forkScoped)
      return peer
    })
  }

  read(chunk: string | Uint8Array): void {
    this.rest += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
    let end = this.rest.indexOf("\n")
    while (end >= 0) {
      const line = this.rest.slice(0, end)
      this.rest = this.rest.slice(end + 1)
      try {
        Queue.offerUnsafe(this.inbox, JSON.parse(line) as Dict)
      } catch {
        Queue.offerUnsafe(this.inbox, { invalid_stdout: line })
      }
      end = this.rest.indexOf("\n")
    }
  }

  write(raw: string | Uint8Array): Effect.Effect<void> {
    return Effect.asVoid(Queue.offer(this.input, typeof raw === "string" ? utf8_encode(raw) : raw))
  }

  send(method: string, params: Dict | null = null, notification = false): Effect.Effect<number> {
    return Effect.suspend(() => {
      this.n += 1
      const msg: Dict = { jsonrpc: "2.0", method, params: params ?? {} }
      if (!notification) msg.id = this.n
      const n = this.n
      return Effect.as(this.write(JSON.stringify(msg) + "\n"), n)
    })
  }

  until(predicate: (m: Dict) => boolean, timeout = 15): Effect.Effect<Dict> {
    return Effect.gen({ self: this }, function*() {
      const deadline = Date.now() + timeout * 1000
      while (Date.now() < deadline) {
        const got = yield* Effect.timeoutOption(Queue.take(this.inbox), `${Math.max(10, deadline - Date.now())} millis`)
        if (Option.isNone(got)) break
        const msg = got.value
        this.seen.push(msg)
        expect(msg.invalid_stdout).toBeUndefined()
        if (predicate(msg)) return msg
      }
      throw new Error("ACP response did not arrive")
    })
  }

  response(rid: number): Effect.Effect<Dict> {
    return this.until((m) => m.id === rid)
  }

  request(method: string, params: Dict | null = null): Effect.Effect<unknown> {
    return Effect.gen({ self: this }, function*() {
      const msg = yield* this.response(yield* this.send(method, params))
      expect(msg.error).toBeUndefined()
      return msg.result
    })
  }

  initialize(): Effect.Effect<Dict> {
    return this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as Effect.Effect<Dict>
  }

  new(cwd: string, servers: Array<Dict> = []): Effect.Effect<string> {
    return Effect.map(this.request("session/new", { cwd, mcpServers: servers }), (r) => (r as Dict).sessionId as string)
  }

  prompt(sid: string, text: string): Effect.Effect<number> {
    return this.send("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] })
  }

  close(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      yield* Queue.end(this.input)
      if (this.fiber === null) return
      const exit = yield* Effect.timeoutOption(Fiber.await(this.fiber), "10 seconds")
      if (Option.isNone(exit)) throw new Error("ACP did not stop on EOF")
      expect(exit.value._tag).toBe("Success")
      if (exit.value._tag === "Success") expect(exit.value.value).toBe(0)
      this.fiber = null
    })
  }
}

export interface HttpServer {
  readonly spec: Dict
  readonly seen: Array<readonly [Dict, Headers]>
  readonly entered: Promise<void>
  readonly secret: string
  aborted: boolean
}

export const http_server = (label: string, options: { readonly slow?: boolean; readonly fail?: boolean } = {}) =>
  Effect.gen(function*() {
    const [entered_signal, entered] = signal()
    const [release_signal, release] = signal()
    yield* Effect.addFinalizer(() => Deferred.succeed(release_signal, undefined))
    const secret = "test-" + crypto.randomUUID().replaceAll("-", "") + "-${LITERAL}"
    const state: { aborted: boolean } = { aborted: false }
    const seen: Array<readonly [Dict, Headers]> = []
    const http = yield* serve(async (request) => {
      const msg = await request.json() as Dict
      seen.push([msg, request.headers])
      if (request.headers.get("Authorization") !== secret) return new Response("bad auth", { status: 500 })
      const method = msg.method
      let result: Dict
      if (method === "initialize") {
        result = { protocolVersion: "2025-03-26", capabilities: {} }
      } else if (!("id" in msg)) {
        return new Response(null, { status: 202 })
      } else if (method === "tools/list") {
        result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
      } else {
        Effect.runSync(Deferred.succeed(entered_signal, undefined))
        if (options.slow) {
          request.signal.addEventListener("abort", () => {
            state.aborted = true
          })
          await Promise.race([release, new Promise((resolve) => setTimeout(resolve, 5000))])
        }
        result = { content: [{ type: "text", text: label }] }
      }
      const answer = options.fail && method === "tools/call"
        ? { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: secret } }
        : { jsonrpc: "2.0", id: msg.id, result }
      const body = JSON.stringify(answer)
      const stream = method === "tools/call"
      return new Response(stream ? `data: ${body}\n\n` : body, {
        status: 200,
        headers: { "Mcp-Session-Id": label, "Content-Type": stream ? "text/event-stream" : "application/json" }
      })
    })
    const spec: Dict = {
      name: "host",
      type: "http",
      url: `http://127.0.0.1:${http.port}/mcp`,
      headers: [{ name: "Authorization", value: secret }]
    }
    const server: HttpServer = {
      spec,
      seen,
      entered,
      secret,
      get aborted() {
        return state.aborted
      }
    }
    return server
  })
