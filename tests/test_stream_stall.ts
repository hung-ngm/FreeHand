import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Stream from "effect/Stream"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import { FakeAnthropic, FakeChat, text } from "./fake_providers.ts"
import { FakeResponsesWS } from "./fake_ws.ts"
import { agent_layer, clocked, FakeResponses, make_session, say, transcript } from "./fakes.ts"

const PING = "event: ping\ndata: {\"type\": \"ping\"}\n\n"
const COMMENT = ": keep-alive\n\n"
const SERVER_GIVES_UP_S = 8
const BEAT_MS = 20

const _event = (name: string, payload: Dict) => `event: ${name}\ndata: ${dumps(payload)}\n\n`
const _data = (payload: unknown) => `data: ${typeof payload === "string" ? payload : dumps(payload)}\n\n`
const delta = (content: string) => _data({ choices: [{ index: 0, delta: { role: "assistant", content } }] })

type Part = readonly [wait_ms: number, text: string]

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-stall-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

interface Scripted {
  readonly url: string
  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response
}

class Served {
  calls = 0
  opened_ms = 0
  closed_ms = 0
  readonly client: HttpClient.HttpClient
  readonly parts: ReadonlyArray<Part>

  constructor(srv: Scripted, parts: ReadonlyArray<Part>) {
    this.parts = parts
    this.client = HttpClient.make((request, url) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        this.calls += 1
        if (this.calls > 1) return HttpClientResponse.fromWeb(request, srv.respond(request, url))
        this.opened_ms = now
        return this.streamed(request)
      })
    )
  }

  streamed(request: HttpClientRequest.HttpClientRequest): HttpClientResponse.HttpClientResponse {
    const body = Stream.fromIterable(this.parts).pipe(
      Stream.mapEffect(([wait, text]) => Effect.as(Effect.sleep(Duration.millis(wait)), utf8_encode(text))),
      Stream.ensuring(Effect.map(Clock.currentTimeMillis, (now) => {
        this.closed_ms = now
      }))
    )
    const head = new Response(null, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    return Object.create(HttpClientResponse.fromWeb(request, head), { stream: { get: () => body } })
  }

  open_s(): number {
    return (this.closed_ms - this.opened_ms) / 1000
  }
}

const keepalives_after = (head: string, beat: string): ReadonlyArray<Part> => [
  [0, head],
  ...Array.from({ length: SERVER_GIVES_UP_S * 1000 / BEAT_MS }, (): Part => [BEAT_MS, beat])
]

const exit_code = <E>(exit: Exit.Exit<number, E>): number => {
  if (Exit.isFailure(exit)) throw new Error(`the run failed: ${String(exit.cause)}`)
  return exit.value
}

const ANTHROPIC_KEY = { FH_ANTHROPIC_KEY: "sk-ant-test" }

const run_logged = (h: string, client: HttpClient.HttpClient) =>
  Effect.gen(function*() {
    const agent = yield* runtime.Agent.make(h)
    const retries: Array<Dict> = []
    agent.observer = (kind, data) => {
      if (kind === "retry") retries.push(data)
    }
    const [exit] = yield* clocked(agent.run())
    return [exit, retries] as const
  }).pipe(Effect.provide(agent_layer(h, client, ANTHROPIC_KEY)))

const chat_session = (tmp_path: string, srv: FakeChat) =>
  make_session(tmp_path, srv.url + "/v1", {
    provider: "openai-chat",
    model: "some/model",
    pricing_per_token: null,
    stream_idle_timeout_ms: 300
  })

const HALF = delta("half a ")
const KEEPALIVE = _event("keepalive", { type: "keepalive", sequence_number: 7 })

const anthropic_session = (tmp_path: string, srv: FakeAnthropic) =>
  make_session(tmp_path, srv.url, {
    provider: "anthropic",
    api_key_env: "FH_ANTHROPIC_KEY",
    model: "claude-opus-5-5",
    pricing_per_token: null,
    stream_idle_timeout_ms: 300
  })

const anthropic = (tmp_path: string): readonly [Scripted, string, string] => {
  const srv = new FakeAnthropic([[text("done")]])
  const head = _event("message_start", {
    type: "message_start",
    message: {
      id: "msg_0",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 }
    }
  })
  return [srv, anthropic_session(tmp_path, srv), head]
}

const chat = (tmp_path: string): readonly [Scripted, string, string] => {
  const srv = new FakeChat([{ content: "done" }])
  return [srv, chat_session(tmp_path, srv), HALF]
}

const responses = (tmp_path: string): readonly [Scripted, string, string] => {
  const srv = new FakeResponses([[say("done")]])
  const h = make_session(tmp_path, srv.url, { stream_idle_timeout_ms: 300 })
  return [srv, h, _event("response.created", { type: "response.created", response: { id: "resp_0" } })]
}

it.effect("test_a_stream_of_only_keepalives_times_out_and_is_retried", () =>
  Effect.forEach(
    [
      [anthropic, PING],
      [anthropic, COMMENT],
      [chat, COMMENT],
      [chat, PING],
      [chat, KEEPALIVE],
      [responses, COMMENT],
      [responses, KEEPALIVE]
    ] as const,
    ([service, beat]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const [srv, h, head] = service(tmp_path)
          const served = new Served(srv, keepalives_after(head, beat))
          const [exit, retries] = yield* run_logged(h, served.client)
          expect(exit_code(exit)).toBe(0)
          expect(served.open_s()).toBeCloseTo(1.2, 9)
          expect(served.open_s()).toBeLessThan(SERVER_GIVES_UP_S)
          expect(served.calls).toBe(2)
          expect(dumps(transcript(h))).toContain("done")
          expect(dumps(transcript(h))).not.toContain("half a ")
          expect(retries.map((r) => [r.layer, r.reason, r.detail])).toEqual([[
            "stream",
            "the connection was cut before the reply was finished",
            "the service did not answer in time (only keep-alives and no reply data for 1.2 s)"
          ]])
          expect(readFileSync(join(h, "log", "harness.log"), "utf8")).toContain("(stream retry 1)")
        })
      ),
    { discard: true }
  ))

it.effect("test_a_websocket_that_only_pings_times_out_and_is_retried", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponsesWS([[say("done")]])
    const scripted = srv.on_message
    srv.on_message = (peer, msg) => {
      if (peer !== srv.peers[0]) return scripted(peer, msg)
      peer.send({ type: "response.created", response: { id: "resp0" } })
      peer.beats = SERVER_GIVES_UP_S * 1000 / BEAT_MS
    }
    const h = make_session(tmp_path, srv.url, { mid_turn_steering: true, stream_idle_timeout_ms: 300 })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      agent.steerable = true
      const [exit] = yield* clocked(agent.submit("hi"))
      expect(exit).toEqual(Exit.succeed(["replied", "done"]))
      const first = srv.peers[0]!
      expect(first.client_closed && first.beats > 0).toBe(true)
      expect(srv.peers.length === 2 && srv.creates.length === 1 && srv.http.length === 0).toBe(true)
    }).pipe(Effect.provide(agent_layer(h, srv.client, {}, srv.dialer)))
  }))

const just_before_the_limit = (text: string): ReadonlyArray<Part> => [
  [0, text],
  ...Array.from({ length: 7 }, (): Part => [170, PING + COMMENT])
]

const SLOW = ["slow ", "but ", "all ", "there"]

const slow_chat = (tmp_path: string): readonly [Scripted, string, ReadonlyArray<Part>] => {
  const srv = new FakeChat([])
  const usage = { prompt_tokens: 10, completion_tokens: 4 }
  const parts = [
    ...SLOW.flatMap((text) => just_before_the_limit(delta(text))),
    ...just_before_the_limit(_data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })),
    [0, _data({ choices: [], usage, model: "some/model" }) + _data("[DONE]")] as const
  ]
  return [srv, chat_session(tmp_path, srv), parts]
}

const slow_anthropic = (tmp_path: string): readonly [Scripted, string, ReadonlyArray<Part>] => {
  const srv = new FakeAnthropic([])
  const events = srv.events(SLOW.map(text), "end_turn", "claude-opus-5-5")
  const parts = events.flatMap(([name, payload]) => just_before_the_limit(_event(name, payload)))
  return [srv, anthropic_session(tmp_path, srv), parts]
}

it.effect("test_a_slow_reply_between_keepalives_is_not_cut", () =>
  Effect.forEach([slow_chat, slow_anthropic], (service) =>
    temporary((tmp_path) =>
      Effect.gen(function*() {
        const [srv, h, parts] = service(tmp_path)
        const served = new Served(srv, parts)
        const limit = providers.stall_timeout({ cfg: { stream_idle_timeout_ms: 300 } })
        const [exit, retries] = yield* run_logged(h, served.client)
        expect(exit_code(exit)).toBe(0)
        expect(limit).toBe(1.2)
        expect(served.open_s()).toBeGreaterThan(limit)
        expect(served.calls).toBe(1)
        expect(retries).toEqual([])
        expect(dumps(transcript(h))).toContain("there")
        const summary = JSON.parse(readFileSync(join(h, ".state", "meta.json"), "utf8")).finish_summary
        expect(summary).toBe("slow but all there")
      })
    ), { discard: true }))

it.effect("a service failure that comes after the silent limit, among keep-alives, is kept as that failure", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "done" }])
      const failure = _data({ error: { message: "upstream gave up", code: "server_error" } })
      const parts: ReadonlyArray<Part> = [
        [0, HALF],
        ...Array.from({ length: 50 }, (): Part => [BEAT_MS, COMMENT]),
        [BEAT_MS, failure]
      ]
      const served = new Served(srv, parts)
      const h = chat_session(tmp_path, srv)
      const [exit, retries] = yield* run_logged(h, served.client)
      expect(exit_code(exit)).toBe(0)
      expect(served.open_s()).toBeCloseTo(1.02, 9)
      expect(served.calls).toBe(2)
      expect(retries.map((r) => [r.layer, r.reason, r.detail])).toEqual([[
        "stream",
        "the stream failed (server_error)",
        "upstream gave up"
      ]])
    })
  ))

it.effect("a silent connection times out after stream_idle_timeout_ms, before or after the headers", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "done" }, { content: "done" }])
      let calls = 0
      const silent = HttpClient.make((request, url) =>
        Effect.suspend(() => {
          calls += 1
          if (calls === 1) return Effect.never
          if (calls === 2) return Effect.succeed(new Served(srv, [[0, HALF], [60_000, COMMENT]]).streamed(request))
          return Effect.sync(() => HttpClientResponse.fromWeb(request, srv.respond(request, url)))
        })
      )
      const h = chat_session(tmp_path, srv)
      const [exit, retries] = yield* run_logged(h, silent)
      expect(exit_code(exit)).toBe(0)
      expect(calls).toBe(3)
      expect(retries.map((r) => [r.layer, r.reason, r.detail])).toEqual([
        ["request", "the service did not answer in time", ""],
        ["stream", "the connection was cut before the reply was finished", "the service did not answer in time"]
      ])
    })
  ))

it.effect("test_only_reply_data_resets_the_stall_watch", () =>
  Effect.gen(function*() {
    const idle = { cfg: { stream_idle_timeout_ms: 300000 } }
    expect(providers.response_timeout(idle)).toBe(300)
    expect(providers.stall_timeout(idle)).toBe(1200)
    const body = [
      ": keep-alive\n",
      "\n",
      "event: ping\n",
      "data: {\"type\": \"ping\"}\n",
      "\n",
      "event: keepalive\n",
      "data: {\"type\": \"keepalive\", \"sequence_number\": 1}\n",
      "\n",
      "event: message\n",
      "retry: 5\n",
      "\n",
      "data: {\"type\": \"response.created\"}\n",
      "\n",
      "data: [DONE]\n",
      "\n"
    ]
    const encoded = body.map(utf8_encode)
    expect(encoded.filter(providers._reply_data).length).toBe(2)
    const watch = (spacing_s: number) =>
      Effect.gen(function*() {
        const start = (yield* Clock.currentTimeMillis) / 1000
        const seen: Array<readonly [number, string]> = []
        const lines = Stream.fromIterable(encoded).pipe(
          Stream.mapEffect((line) => Effect.as(Effect.sleep(Duration.seconds(spacing_s)), line)),
          Stream.concat(Stream.never)
        )
        const watched = Stream.runForEach(providers._stall_watch(lines, 60), (line) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            seen.push([now / 1000 - start, new TextDecoder().decode(line)])
          }))
        const [exit] = yield* clocked(Effect.flatMap(Effect.flip(watched), (error) =>
          Effect.map(Clock.currentTimeMillis, (now) => [error, now / 1000 - start] as const)))
        if (Exit.isFailure(exit)) throw new Error("the watched stream ended without failing")
        const [error, stalled_at] = exit.value
        expect([error.kind, error.message]).toEqual(["stalled", "only keep-alives and no reply data for 60 s"])
        return [seen, stalled_at] as const
      })
    const [sparse, sparse_stalled_at] = yield* watch(10)
    expect(sparse.map(([, line]) => line)).toEqual(body.slice(0, 6))
    expect(sparse_stalled_at).toBe(60)
    const [dense, dense_stalled_at] = yield* watch(4)
    expect(dense.map(([, line]) => line)).toEqual(body)
    expect(dense.find(([, line]) => line.startsWith("data: [DONE]"))![0]).toBe(56)
    expect(dense_stalled_at).toBe(56 + 60)
    expect(runtime._connection_problem(new providers.NetworkError({ kind: "stalled", text: "x" }))).toBe(
      "the service did not answer in time (x)"
    )
  }))
