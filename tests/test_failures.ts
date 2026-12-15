import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { agent_layer, clocked, fetch_client, make_session, meta, serve } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-failures-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const failing = (status: number, payload: unknown, hits: Array<number>) => async (request: Request) => {
  await request.arrayBuffer()
  hits.push(1)
  if (payload instanceof Uint8Array) {
    return new Response(payload, { status, headers: { "Content-Type": "text/html" } })
  }
  return new Response(dumps(payload), { status, headers: { "Content-Type": "application/json" } })
}

const run_against = (
  tmp_path: string,
  handler: (request: Request) => Promise<Response>,
  config: Dict = {}
): Effect.Effect<readonly [number, unknown]> =>
  Effect.scoped(Effect.gen(function*() {
    const server = yield* serve(handler)
    const h = make_session(tmp_path, `http://127.0.0.1:${server.port}`, { provider: "openai-chat", ...config })
    const client = yield* fetch_client
    const run = Effect.flatMap(runtime.Agent.make(h), (agent) => agent.run()).pipe(
      Effect.provide(agent_layer(h, client, { OPENAI_API_KEY: "sk-test" }))
    )
    const [exit] = yield* clocked(run)
    if (!Exit.isSuccess(exit)) throw new Error("the run failed")
    return [exit.value, meta(h).finish_summary] as const
  }))

it.effect("test_a_rejected_call_is_told_in_words_with_the_services_own_message", () =>
  Effect.forEach(
    [
      [401, { error: { message: "Incorrect API key provided: sk-te****1234.", code: "invalid_api_key" } }, [
        "did not accept the API key (HTTP 401): Incorrect API key provided",
        "$OPENAI_API_KEY",
        "freehand login"
      ]],
      [402, { error: { message: "Add credits at https://example.com/credits", code: 402 } }, [
        "no credit or quota left (HTTP 402): Add credits at https://example.com/credits"
      ]],
      [403, [{ error: { message: "User location is not supported.", status: "FAILED_PRECONDITION" } }], [
        "refused the request (HTTP 403): User location is not supported."
      ]],
      [404, { error: { message: "The model `x` does not exist.", code: "model_not_found" } }, [
        "does not know the model",
        "/model"
      ]],
      [402, {
        error: {
          message: "litellm.APIError: APIError: OpenAIException - {\"error\":{\"message\":\"You have " +
            "exceeded your monthly quota\",\"code\":\"quota_exceeded\"}}\n\n\nLiteLLM: model group " +
            "'gw/gpt@x' failed with the error above. No fallback was attempted."
        }
      }, ["no credit or quota left (HTTP 402): You have exceeded your monthly quota."]]
    ] as const,
    ([status, body, expected]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const hits: Array<number> = []
          const [rc, summary] = yield* run_against(tmp_path, failing(status, body, hits), {
            api_key_env: "OPENAI_API_KEY"
          })
          expect(rc).toBe(1)
          expect(hits.length).toBe(1)
          expect(String(summary).startsWith("127.0.0.1 ")).toBe(true)
          for (const words of expected) expect(summary).toContain(words)
          expect(summary).not.toContain("{")
        })
      ),
    { discard: true }
  ))

it.effect("test_a_failing_service_is_reported_once_the_retry_budget_is_spent", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const page = new TextEncoder().encode(
        "<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>"
      )
      const [rc, summary] = yield* run_against(tmp_path, failing(502, page, hits), { retry_budget_s: 1.0 })
      expect(rc).toBe(1)
      expect(hits.length).toBe(3)
      expect(String(summary).startsWith("127.0.0.1 is failing (HTTP 502), still after retrying for")).toBe(true)
      expect(String(summary).endsWith(": 502 Bad Gateway.")).toBe(true)
    })
  ))

it.effect("test_without_a_wait_budget_http_errors_still_have_a_retry_count", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const [rc] = yield* run_against(tmp_path, failing(503, { error: { message: "busy" } }, hits))
      expect(rc).toBe(1)
      expect(hits.length).toBe(5)
    })
  ))

it.effect("test_no_answer_at_all_says_so_without_a_python_repr", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const [rc, summary] = yield* run_against(tmp_path, failing(200, {}, []), {
        api_base: "http://127.0.0.1:9/v1",
        retry_budget_s: 1.0
      })
      expect(rc).toBe(1)
      expect(String(summary).startsWith("No answer from 127.0.0.1, still after retrying for")).toBe(true)
      expect(summary).toContain("connection was refused")
      expect(summary).not.toContain("Error(")
    })
  ))

it.effect("test_a_message_that_ends_with_a_link_gets_no_full_stop_after_it", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const body = { error: { message: "Add credits at https://example.com/credits" } }
      const [, summary] = yield* run_against(tmp_path, failing(402, body, []))
      expect(String(summary).endsWith("https://example.com/credits")).toBe(true)
    })
  ))

it.effect("a streamed reply without a body is retried as a cut stream", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<number> = []
      const [rc, summary] = yield* run_against(tmp_path, async (request) => {
        await request.arrayBuffer()
        hits.push(1)
        return new Response(null, { status: 204 })
      })
      expect(rc).toBe(1)
      expect(hits.length).toBe(6)
      const [before, after] = String(summary).split(/ \d+s: /)
      expect(before).toBe("No answer from 127.0.0.1, still after retrying for")
      expect(after).toBe("the connection was cut before the reply was finished.")
    })
  ))
