import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import {
  agent_layer,
  call,
  developer_texts,
  FakeResponses,
  make_session,
  run_agent,
  say,
  send_json,
  transcript
} from "./fakes.ts"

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
