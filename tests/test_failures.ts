import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { agent_layer, clocked, fetch_client, make_session, meta, say, send_sse, serve, stream_events } from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"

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

it.effect("test_a_reply_cut_off_and_retried_is_on_the_screen_once", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const hits: Array<number> = []
      const server = yield* serve(async (request) => {
        await request.arrayBuffer()
        hits.push(1)
        const reply = {
          id: "r1",
          status: "completed",
          model: "fake",
          usage: { input_tokens: 1, output_tokens: 1 },
          output: [say("Hello there, the first paragraph.\n\nAnd the second one.")]
        }
        const events = stream_events(reply)
        return send_sse(hits.length === 1 ? events.slice(0, -2) : events)
      })
      const log = new tui.ScreenLog(80)
      const renderer = new ui.Renderer(log, { live: true })
      renderer.logc = log
      const h = make_session(tmp_path, `http://127.0.0.1:${server.port}`)
      const client = yield* fetch_client
      const run = Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(h)
        agent.observer = (kind, data) => renderer.observe(kind, data)
        return yield* agent.run()
      }).pipe(Effect.provide(agent_layer(h, client)))
      const [exit] = yield* clocked(run)
      expect(Exit.isSuccess(exit) && exit.value).toBe(0)
      renderer.close_line()
      const shown = log.text().join("\n")
      expect(hits.length).toBe(2)
      expect(shown.split("Hello there").length - 1).toBe(1)
      expect(renderer.retrying).toBe(null)
    }))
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

it.live("test_headless_errors_go_to_stderr_and_json_still_ends_with_a_result", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const refused = yield* run_cli(["-p", "hi", "--json"], tmp_path).pipe(Effect.provide(cli_layer(tmp_path)))
      expect(refused.rc).toBe(2)
      const last = JSON.parse(refused.out.trim().split("\n").at(-1)!)
      expect([last.type, last.status]).toEqual(["result", "error"])
      expect(last.summary).toContain("OPENAI_API_KEY")
      const server = yield* serve(failing(401, { error: { message: "bad key" } }, []))
      const client = yield* fetch_client
      const layer = cli_layer(tmp_path, client, { OPENAI_API_KEY: "sk-test" })
      const ran = yield* Effect.gen(function*() {
        yield* session.save_setting("api_base", `http://127.0.0.1:${server.port}`)
        yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
        return yield* run_cli(["-p", "hi"], tmp_path)
      }).pipe(Effect.provide(layer))
      expect(ran.rc).toBe(1)
      expect(ran.out).toBe("")
      expect(ran.err).toContain("did not accept the API key (HTTP 401): bad key. Check")
    }))
  ))

it.live("test_new_sessions_use_retry_counts_and_preserve_explicit_wait_caps", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const config = (d: string): Dict => JSON.parse(readFileSync(join(d, "config.json"), "utf8"))
      const cfg = config(yield* session.create(tmp_path, { interactive: true }))
      expect(cfg.retry_budget_s).toBe(null)
      expect(session.RETRY_BUDGET_S).toBe(null)
      yield* session.save_setting("retry_budget_s", 30)
      expect(config(yield* session.create(tmp_path, { interactive: false })).retry_budget_s).toBe(30)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
