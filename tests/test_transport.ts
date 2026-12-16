import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, uuid_text } from "../src/freehand/runtime/pycompat.ts"
import {
  call,
  clocked,
  FakeResponses,
  fetch_client,
  make_session,
  meta,
  run_agent,
  say,
  send_json,
  send_sse,
  serve,
  stream_events
} from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-transport-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const finish_response = (k = 0): Dict => ({
  id: `r${k}`,
  status: "completed",
  model: "fake",
  output: [say("ok")],
  usage: { input_tokens: 10, output_tokens: 1 }
})

const answering = (hits: Array<number>, respond: (hit: number) => Response): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      hits.push(1)
      return HttpClientResponse.fromWeb(request, respond(hits.length))
    })
  )

const exit_code = (h: string, client: HttpClient.HttpClient, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    const [exit] = yield* clocked(run_agent(h, client, env))
    if (Exit.isFailure(exit)) throw new Error(`the run failed: ${String(exit.cause)}`)
    return exit.value
  })

const lowered = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))

it.effect("test_requests_stream_and_share_one_prompt_cache_key", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[call("bash", 1, { command: "true" })], [say("ok")]])
      const h = make_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const keys = new Set(srv.requests.map((r) => r.prompt_cache_key))
      expect(srv.requests.every((r) => r.stream === true)).toBe(true)
      expect([...keys]).toEqual([meta(h).session_id])
      expect(meta(h).auth).toBe("none")
      const affinity = new Set(srv.headers.map((hd) => lowered(hd).session_id))
      expect([...affinity]).toEqual([uuid_text(meta(h).session_id)])
    })
  ))

it.effect("test_stream_off_and_cache_key_off_send_plain_requests", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("ok")]])
      const h = make_session(tmp_path, srv.url, { stream: false, prompt_cache_key: false })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.requests[0]!.stream).toBe(false)
      expect(Object.hasOwn(srv.requests[0]!, "prompt_cache_key")).toBe(false)
      expect(Object.hasOwn(lowered(srv.headers[0]!), "session_id")).toBe(false)
    })
  ))

it.effect("test_usage_limit_stops_without_retrying", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const client = answering(hits, () =>
        send_json(
          429,
          { error: { code: "subscription_sharing_usage_limit_exceeded", message: "usage limit" } },
          { "Retry-After": "0" }
        ))
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* exit_code(h, client)).toBe(1)
      expect(hits.length).toBe(1)
      const m = meta(h)
      expect(m.status).toBe("stopped_usage_limit")
      expect(m.finish_summary).toContain("chatgpt.com/settings/usage")
    })
  ))

it.effect("test_failure_inside_the_stream", () =>
  Effect.forEach(
    [["subscription_sharing_usage_unavailable", true], ["subscription_sharing_usage_limit_exceeded", false]] as const,
    ([code, retried]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const hits: Array<number> = []
          const client = answering(hits, (hit) =>
            hit === 1
              ? send_sse([
                { type: "response.created", response: { id: "r0" } },
                { type: "response.failed", response: { error: { code, message: "x" } } }
              ])
              : send_sse(stream_events(finish_response(1))))
          const h = make_session(tmp_path, "http://127.0.0.1:9")
          const rc = yield* exit_code(h, client)
          if (retried) {
            expect([rc, hits.length, meta(h).status]).toEqual([0, 2, "done"])
          } else {
            expect([rc, hits.length, meta(h).status]).toEqual([1, 1, "stopped_usage_limit"])
          }
        })
      ),
    { discard: true }
  ))

it.effect("test_a_stream_that_ends_early_is_retried", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const client = answering(hits, (hit) => {
        const events = stream_events(finish_response(hit))
        return send_sse(hit === 1 ? events.slice(0, -1) : events)
      })
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* exit_code(h, client)).toBe(0)
      expect(hits.length).toBe(2)
      expect(meta(h).model_calls).toBe(1)
    })
  ))

it.effect("test_api_key_is_used_when_auto_finds_no_sign_in", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("ok")]])
      const h = make_session(tmp_path, srv.url, {
        auth: "auto",
        api_key_env: "FREEHAND_TEST_KEY",
        max_output_tokens: 500
      })
      expect(yield* run_agent(h, srv.client, { FREEHAND_TEST_KEY: "key-1" })).toBe(0)
      expect(lowered(srv.headers[0]!).authorization).toBe("Bearer key-1")
      expect(srv.requests[0]!.max_output_tokens).toBe(500)
      expect(meta(h).auth).toBe("api_key")
    })
  ))

it.effect("test_a_stream_without_content_type_is_read_as_a_stream", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const client = answering([], () => send_sse(stream_events(finish_response()), null))
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* exit_code(h, client)).toBe(0)
      expect(meta(h).status).toBe("done")
      expect(meta(h).model_calls).toBe(1)
    })
  ))

it.effect("test_an_unreadable_response_is_retried_once_then_reported", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const client = answering(hits, () =>
        new Response(new TextEncoder().encode("<html>not json</html>"), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        }))
      const h = make_session(tmp_path, "http://127.0.0.1:9", { stream: false })
      expect(yield* exit_code(h, client)).toBe(1)
      expect(hits.length).toBe(2)
      expect(meta(h).status).toBe("error")
      expect(meta(h).finish_summary).toContain("could not be parsed")
    })
  ))

it.effect("test_an_https_request_reaches_the_network_on_every_python", () =>
  Effect.gen(function*() {
    const port = yield* Effect.scoped(Effect.map(serve(() => new Response("")), (server) => server.port))
    const agent = { cfg: { stream_idle_timeout_ms: 5000 }, user_agent: "freehand/test", _response_started: false }
    const failed = yield* Effect.flip(
      providers._post(agent, `https://127.0.0.1:${port}/v1/responses`, {}, {}, () => Effect.succeed({})).pipe(
        Effect.provideService(HttpClient.HttpClient, yield* fetch_client)
      )
    )
    expect(failed._tag).toBe("NetworkError")
    expect(failed._tag === "NetworkError" && failed.kind).toBe("refused")
  }))
