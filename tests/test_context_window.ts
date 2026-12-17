import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import {
  agent_layer,
  call,
  developer_texts,
  FakeAuth,
  FakeResponses,
  make_session,
  run_agent,
  say,
  send_json,
  transcript
} from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-context-window-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const status_line = (h: string) => developer_texts(transcript(h)).filter((t) => t.includes("[harness] turn 1"))[0]

const answering = (respond: (request: Dict) => Response) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
      return HttpClientResponse.fromWeb(request, respond(JSON.parse(new TextDecoder().decode(raw)) as Dict))
    })
  )

const submitted = (h: string, client: HttpClient.HttpClient) =>
  Effect.gen(function*() {
    const agent = yield* runtime.Agent.make(h)
    yield* agent.start()
    return yield* agent.submit("hello")
  }).pipe(Effect.provide(agent_layer(h, client)))

it.effect("test_the_model_sees_the_window_in_its_status_line", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[call("bash", 1, { command: "true" })], [say("ok")]])
      const h = make_session(tmp_path, srv.url, { context_window: 500000 })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(status_line(h)).toContain("context 1,000 / 500,000 tokens")
    })
  ))

it.effect("test_benchmark_sessions_without_a_window_keep_the_old_status_line", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[call("bash", 1, { command: "true" })], [say("ok")]])
      const h = make_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(status_line(h)).toContain("context 1,000 tokens |")
    })
  ))

it.effect("test_an_overflow_ends_the_turn_as_context_full", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const client = answering(() =>
        send_json(400, {
          error: {
            code: "context_length_exceeded",
            type: "invalid_request_error",
            message: "Your input exceeds the context window of this model."
          }
        })
      )
      const h = make_session(tmp_path, "http://127.0.0.1:9", { context_window: 272000 })
      const [status, summary] = yield* submitted(h, client)
      expect(status).toBe("context_full")
      expect(summary).toContain("272,000")
    })
  ))

const FM_OVERFLOW = {
  error: { message: "The session's transcript exceeded the model's context size.", type: "server_error", code: "500" }
}

it.effect("test_apple_fm_overflow_is_context_full_and_not_retried", () =>
  Effect.forEach([true, false], (stream) =>
    temporary((tmp_path) =>
      Effect.gen(function*() {
        const posts: Array<Dict> = []
        const client = answering((body) => {
          posts.push(body)
          if (!stream) return send_json(500, FM_OVERFLOW)
          const data = "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\"}}]}\n\n" +
            `event: error\ndata: ${dumps(FM_OVERFLOW)}\n\n`
          return new Response(data, { status: 200, headers: { "Content-Type": "text/event-stream" } })
        })
        const h = make_session(tmp_path, "http://127.0.0.1:9", {
          provider: "openai-chat",
          model: "pcc",
          auth: "none",
          stream,
          context_window: 32768
        })
        const [status, summary] = yield* submitted(h, client)
        expect(status).toBe("context_full")
        expect(summary).toContain("32,768")
        expect(posts.length).toBe(1)
      })
    ), { discard: true }))

it.effect("test_status_bar_shows_used_over_window", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:1", { context_window: 500000, model: "gpt-6.1-sol" })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      agent.meta.last_context_tokens = 450000
      expect(ui.status_text(agent)).toContain("context 450.0K/500.0K (90%)")
    }).pipe(Effect.provide(agent_layer(h, new FakeResponses([]).client)))
  }))

it("test_every_claude_or_gpt_model_with_a_window_has_a_price", () => {
  const missing = Object.keys(session.CONTEXT_WINDOWS).filter((m) =>
    (m.startsWith("claude-") || m.startsWith("gpt-")) && !Object.hasOwn(runtime.PRICING, m)
  )
  expect(missing).toEqual([])
})

it.live("test_every_current_claude_model_through_a_gateway_has_its_window", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const current = ["claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-8", "claude-haiku-5-5"]
      for (const name of current) {
        expect(yield* session.context_window(`gw-anthropic-${name}`), name).toBe(1000000)
      }
      expect(yield* session.context_window("gw-anthropic-claude-haiku-4-5")).toBe(200000)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_new_sessions_take_the_window_from_the_cache_then_the_table", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeAuth()
    const config = (d: string): Dict => JSON.parse(readFileSync(join(d, "config.json"), "utf8"))
    return Effect.gen(function*() {
      const d = yield* session.create(tmp_path, { interactive: true, overrides: { model: "gpt-6-astra" } })
      expect(config(d).context_window).toBe(272000)
      yield* session.refresh_models("t", fake.url + "/v1")
      const models = join(freehand_home(tmp_path), "models.json")
      const cache = JSON.parse(readFileSync(models, "utf8"))
      expect("gpt-6.1-sol" in cache.models).toBe(true)
      expect(cache.fetched).toBeGreaterThan(0)
      cache.models["gpt-6.1-sol"].context_window = 123456
      writeFileSync(models, JSON.stringify(cache))
      const d2 = yield* session.create(tmp_path, { interactive: true, overrides: { model: "gpt-6.1-sol" } })
      expect(config(d2).context_window).toBe(123456)
      expect(yield* session.context_window("unknown-model")).toBe(null)
    }).pipe(Effect.provide(cli_layer(tmp_path, fake.client)))
  }))
