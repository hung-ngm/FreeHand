import { expect, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as TestClock from "effect/testing/TestClock"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, float_ } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import {
  agent_layer,
  alive,
  call,
  developer_texts,
  expected_prompt,
  FakeResponses,
  make_session,
  meta,
  PKG,
  run_agent,
  say,
  send_json,
  send_sse,
  transcript,
  until
} from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-runtime-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const chat_session = (tmp_path: string, url: string, cfg: Dict = {}) =>
  make_session(tmp_path, url, { provider: "openai-chat", ...cfg })

const tool_outputs = (h: string) => transcript(h).filter((i) => i.role === "tool").map((i) => i.content as string)

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as Dict
  )

const chat_json = (replies: ReadonlyArray<Dict>, hits: Array<Dict> = []) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const reply = replies[hits.length]!
      hits.push(reply)
      const body = {
        id: `r${hits.length}`,
        model: "fake",
        choices: [{ index: 0, ...reply }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
      )
    })
  )

it("test_versions_match", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as Dict
  expect(runtime.VERSION).toBe(manifest.version)
})

it.effect("test_loop_runs_bash_then_finishes_and_carries_reasoning", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([
        [say("Let me create the file."), call("bash", 1, { command: "echo hello > hello.txt && cat hello.txt && ls" })],
        [say("hello.txt written")]
      ])
      const h = make_session(tmp_path, srv.url + "/v1")
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(readFileSync(join(tmp_path, "work", "hello.txt"), "utf8")).toBe("hello\n")
      expect(srv.paths).toEqual(["/v1/responses", "/v1/responses"])
      const items = transcript(h)
      const kinds = items.map((i) => [i.type ?? null, i.role ?? null])
      expect(kinds[0]).toEqual(["message", "user"])
      expect(kinds).toContainEqual(["reasoning", null])
      expect(kinds).toContainEqual(["function_call", null])
      expect(kinds).toContainEqual(["function_call_output", null])
      const out = items.find((i) => i.type === "function_call_output")!
      expect(out.output).toContain("hello")
      expect(out.output).toContain("[exit 0")
      const status = developer_texts(items).filter((t) => t.includes("[harness] turn 1"))
      expect(status[0]).toContain("context 1,000 tokens")
      expect(status[0]).toContain("$0.0")
      const req2 = srv.requests[1]!
      const input = req2.input as Array<Dict>
      expect(input.some((i) => i.type === "reasoning" && i.encrypted_content === "enc0")).toBe(true)
      expect(input.filter((i) => Object.hasOwn(i, "id"))).toEqual([])
      expect(transcript(h).filter((i) => i.type === "reasoning" && i.id).length).toBeGreaterThan(0)
      expect(req2.instructions).toBe(expected_prompt(h))
      expect(req2.reasoning).toEqual({ effort: "high" })
      expect(req2.store).toBe(false)
      const m = meta(h)
      expect([m.status, m.turn, m.model_calls, m.bash_calls]).toEqual(["done", 2, 2, 1])
      expect(m.finish_summary).toBe("hello.txt written")
      expect(existsSync(join(h, "log", "result.md"))).toBe(true)
      expect(m.version).toBe(runtime.VERSION)
      expect(m.cost_known).toBe(true)
      const cost = 2 * ((100 * 1e-5 + 900 * 1e-6) + 50 * 5e-5) + 1e-5
      expect(Math.abs((m.cost_usd as number) - cost)).toBeLessThanOrEqual(cost * 0.05)
    })
  ))

it.effect("test_prompt_names_the_real_transcript_path", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("ok")]])
      const h = make_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const sent = srv.requests[0]!.instructions as string
      expect(sent).not.toContain("{transcript_path}")
      expect(sent).not.toContain("{image_part}")
      expect(sent).toContain(`Your editable context is stored in ${join(h, "transcript.json")}.`)
      expect(sent).toContain(
        "so you can stay more focused and do better work. To view an image, add it as an input_image part to " +
          `${join(h, "transcript.json")}; you will see it on the next turn.`
      )
      expect(sent).toContain("Tool: bash.")
      expect(sent).not.toContain("finish")
      expect(sent).toContain("When the task is done, reply without calling a tool")
      const tools = srv.requests[0]!.tools as Array<Dict>
      expect(tools.map((t) => t.name)).toEqual(["bash"])
      expect(JSON.stringify(tools)).not.toContain("setsid")
    })
  ))

it("test_truncate_middle_keeps_head_and_tail", () => {
  const s = runtime.truncate_middle("a".repeat(100) + "b".repeat(100), 50, "/x/out.txt")
  expect(s.startsWith("a".repeat(25))).toBe(true)
  expect(s.endsWith("b".repeat(25))).toBe(true)
  expect(s).toContain("150 chars truncated; full output: /x/out.txt")
  expect(runtime.truncate_middle("short", 50, null)).toBe("short")
})

it.effect("the status line is byte-identical to Python's for the same state", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      yield* TestClock.setTime(1_000_000)
      const agent = yield* runtime.Agent.make(join(tmp_path, "s"))
      const states: ReadonlyArray<readonly [Dict, Dict, string]> = [
        [
          {
            turn: 12,
            last_context_tokens: 123456,
            input_tokens: 9876543,
            cached_tokens: 8765432,
            output_tokens: 54321,
            cost_usd: float_(12.345),
            cost_known: true,
            t0: float_(850)
          },
          { context_window: 272000 },
          "[harness] turn 12 | context 123,456 / 272,000 tokens | total in 9,876,543 (cached 8,765,432) out 54,321 | " +
          "$12.35 | 2.5 min elapsed"
        ],
        [
          {
            turn: 1,
            last_context_tokens: 0,
            input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            cost_usd: float_(0),
            cost_known: false,
            t0: float_(1000)
          },
          {},
          "[harness] turn 1 | context 0 tokens | total in 0 (cached 0) out 0 | 0.0 min elapsed"
        ],
        [
          {
            turn: 3,
            last_context_tokens: 1000,
            input_tokens: 2001,
            cached_tokens: 1600,
            output_tokens: 60,
            cost_usd: float_(0.005),
            cost_known: true,
            t0: float_(997)
          },
          { context_window: true },
          "[harness] turn 3 | context 1,000 / 1 tokens | total in 2,001 (cached 1,600) out 60 | $0.01 | 0.1 min elapsed"
        ]
      ]
      for (const [meta_state, cfg, wanted] of states) {
        Object.assign(agent.meta, meta_state)
        agent.cfg = cfg
        expect(yield* agent.status_line()).toBe(wanted)
      }
    }).pipe(Effect.provide(BunFileSystem.layer))
  ))

it.effect("test_max_turns_limits_each_headless_run_after_resume", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([...[1, 2, 3, 4].map((k) => [call("bash", k, { command: "true" })]), [say("done")]])
      const h = make_session(tmp_path, srv.url, { max_turns: 2 })
      for (const total of [2, 4]) {
        expect(yield* run_agent(h, srv.client)).toBe(0)
        const m = meta(h)
        expect([m.status, m.finish_summary]).toEqual(["stopped_max_turns", "max_turns=2 reached"])
        expect([m.turn, m.model_calls, m.bash_calls, srv.requests.length]).toEqual([total, total, total, total])
      }
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const m = meta(h)
      expect([m.status, m.finish_summary]).toEqual(["done", "done"])
      expect([m.turn, m.model_calls, srv.requests.length]).toEqual([5, 5, 5])
      expect(developer_texts(transcript(h)).some((text) => text.includes("[harness] turn 5"))).toBe(true)
      expect(existsSync(join(h, "log", "outputs", "t004_c1.txt"))).toBe(true)
    })
  ))

it.effect("test_max_turns_resets_for_each_submission_without_restarting", () =>
  temporary((tmp_path) => {
    const keep_going = { tool_calls: [["bash", { command: "true" }]] as const }
    const srv = new FakeChat([keep_going, keep_going, keep_going, keep_going, { content: "done" }])
    const h = chat_session(tmp_path, srv.url, { max_turns: 2 })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      for (const total of [2, 4]) {
        expect(yield* agent.submit("keep going")).toEqual(["stopped_max_turns", "max_turns=2 reached"])
        expect([meta(h).turn, meta(h).model_calls, srv.requests.length]).toEqual([total, total, total])
      }
      expect(yield* agent.submit("finish")).toEqual(["replied", "done"])
      expect([meta(h).turn, meta(h).model_calls, srv.requests.length]).toEqual([5, 5, 5])
      expect(meta(h).status).toBe("idle")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_gateway_model_names_get_the_builtin_price", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      expect(runtime.base_model("gw-gpt-6-astra")).toBe("gpt-6-astra")
      expect(runtime.base_model("my-gateway-claude-opus-5-5")).toBe("claude-opus-5-5")
      expect(runtime.base_model("gpt-6.1-sol")).toBe("gpt-6.1-sol")
      expect(runtime.base_model("mystery")).toBe("mystery")
      const srv = new FakeChat([{ content: "ok" }])
      const h = chat_session(tmp_path, srv.url, { model: "gw-gpt-6-astra", pricing_per_token: null })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(meta(h).cost_known).toBe(true)
      expect(meta(h).cost_usd).toBeGreaterThan(0)
    })
  ))

it.effect("test_accounts_pin_the_gateway_deployment_but_keep_the_configured_name", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo hi" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url, {
        model: "gw-gpt-6-astra",
        pricing_per_token: null,
        accounts: { "gw-": "team-a" }
      })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.requests.map((r) => r.model)).toEqual(["gw/gpt-6-astra@team-a", "gw/gpt-6-astra@team-a"])
      expect(meta(h).cost_known).toBe(true)
      expect(meta(h).cost_usd).toBeGreaterThan(0)
      expect(providers.deployment("gpt-6.1-sol", { "gw-": "team-a" })).toBe("gpt-6.1-sol")
      expect(providers.deployment("gw-gpt-6-astra", null)).toBe("gw-gpt-6-astra")
    })
  ))

it.effect("test_api_key_is_sent_only_from_the_configured_variable", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "ok" }])
      const h = chat_session(tmp_path, srv.url, { api_key_env: "FREEHAND_TEST_KEY" })
      expect(yield* run_agent(h, srv.client, { FREEHAND_TEST_KEY: "test-key-123" })).toBe(0)
      expect(srv.headers[0]!.authorization).toBe("Bearer test-key-123")
      expect(readFileSync(join(h, "config.json"), "utf8")).not.toContain("test-key-123")
      expect(readFileSync(join(h, "transcript.json"), "utf8")).not.toContain("test-key-123")

      const second = new FakeChat([{ content: "ok" }])
      const h2 = chat_session(join(tmp_path, "second"), second.url)
      expect(yield* run_agent(h2, second.client)).toBe(0)
      expect(Object.hasOwn(second.headers[0]!, "authorization")).toBe(false)
    })
  ))

it.effect("test_unknown_model_shows_no_cost_and_known_model_uses_builtin_price", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const script = [{ tool_calls: [["bash", { command: "true" }]] }, { content: "ok" }] as const
      const srv = new FakeChat(script)
      const h = chat_session(tmp_path, srv.url, { pricing_per_token: null })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const notes = transcript(h).map((i) => i.content).filter((c): c is string => typeof c === "string")
      const status = notes.filter((t) => t.includes("[harness] turn 1"))[0]!
      expect(status).not.toContain("$")
      expect(meta(h).cost_known).toBe(false)
      expect(meta(h).cost_usd).toBe(0)

      const second = new FakeChat(script)
      const h2 = chat_session(join(tmp_path, "second"), second.url, { pricing_per_token: null, model: "gpt-6-astra" })
      expect(yield* run_agent(h2, second.client)).toBe(0)
      expect(meta(h2).cost_known).toBe(true)
      expect(meta(h2).cost_usd).toBeGreaterThan(0)
    })
  ))

const written = (path: string, content: string) =>
  `cat > "$FREEHAND_SESSION/${path}" <<'FREEHAND_EDIT'\n${content}\nFREEHAND_EDIT`

const body_of = (request: { readonly body: { readonly _tag: string; readonly body?: unknown } }): Dict =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body as Uint8Array)) : {}

const completed = (id: string, output: ReadonlyArray<Dict>) => ({
  id,
  status: "completed",
  model: "fake",
  output,
  usage: { input_tokens: 10, output_tokens: 1 }
})

const image_into_transcript = (h: string, work: string) => {
  const t = JSON.parse(readFileSync(join(h, "transcript.json"), "utf8")) as { items: Array<Dict> }
  const data = readFileSync(join(work, "img.png")).toString("base64")
  t.items.push({
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: "data:image/png;base64," + data }]
  })
  return written("transcript.json", JSON.stringify(t))
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_MAGIC_ONLY = Uint8Array.from([...PNG_SIGNATURE, ...Array(16).fill(0)])

const approx = (value: number | null, wanted: number, rel: number) =>
  expect(Math.abs((value ?? Number.NaN) - wanted)).toBeLessThanOrEqual(rel * wanted)

it.effect("test_context_suffix_edit_preserves_prefix_without_reloading_framework", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const compact_and_try_self_edit = () => {
        const keep = (srv.requests[1]!.input as Array<Dict>).length
        const t = JSON.parse(readFileSync(join(h, "transcript.json"), "utf8")) as { items: Array<Dict> }
        const summary = {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Stage two complete; hello.txt verified." }]
        }
        t.items = [...t.items.slice(0, keep), summary]
        const c = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
        Object.assign(c, {
          model: "replacement-model",
          reasoning_effort: "low",
          max_turns: 1,
          api_base: "http://127.0.0.1:1"
        })
        const command = [
          written("transcript.json", JSON.stringify(t)),
          "printf 'REPLACEMENT PROMPT' > \"$FREEHAND_SESSION/prompt.md\"",
          written("config.json", JSON.stringify(c))
        ].join("\n")
        return [call("bash", 3, { command })]
      }
      const srv = new FakeResponses([
        [call("bash", 1, { command: "echo hello > hello.txt && cat hello.txt" })],
        [call("bash", 2, { command: "echo dispensable-stage-two-detail && test -s hello.txt" })],
        compact_and_try_self_edit,
        [say("hello.txt verified")]
      ])
      const h = make_session(tmp_path, srv.url)
      const approved_prompt = expected_prompt(h)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.requests.length).toBe(4)
      const prefix = srv.requests[1]!.input as Array<Dict>
      const sent = srv.requests[3]!.input as Array<Dict>
      expect(sent.slice(0, prefix.length)).toEqual(prefix)
      expect((sent[prefix.length]!.content as Array<Dict>)[0]!.text).toBe("Stage two complete; hello.txt verified.")
      expect(sent.some((i) => i.call_id === "call_bash_2")).toBe(false)
      expect(sent.some((i) => i.type === "function_call_output" && i.call_id === "call_bash_3")).toBe(true)
      expect(new Set(sent.filter((i) => i.type === "function_call").map((i) => i.call_id))).toEqual(
        new Set(sent.filter((i) => i.type === "function_call_output").map((i) => i.call_id))
      )
      for (const request of srv.requests) {
        expect(request.instructions).toBe(approved_prompt)
        expect(request.model).toBe("fake")
        expect(request.reasoning).toEqual({ effort: "high" })
      }
      const m = meta(h)
      expect(m.status).toBe("done")
      expect([m.transcript_edits, m.model_calls]).toEqual([1, 4])
      expect(m.cached_tokens).toBe(3600)
      expect(m.cost_usd).toBeGreaterThan(0)
      expect([m.restarts, m.crashes, m.prompt_reloads, m.config_reloads]).toEqual([0, 0, 0, 0])
      expect(readFileSync(join(tmp_path, "work", "hello.txt"), "utf8")).toBe("hello\n")
      const detail = readFileSync(join(h, "log", "outputs", "t002_c1.txt"), "utf8")
      expect(detail).toContain("dispensable-stage-two-detail")
    })
  ))

it.effect("test_invalid_transcript_json_keeps_the_previous_context", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([
        [call("bash", 1, { command: "echo 'not json' > \"$FREEHAND_SESSION/transcript.json\"" })],
        [say("ok")]
      ])
      const h = make_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const sent = srv.requests[1]!.input as Array<Dict>
      expect(sent[0]).toEqual((srv.requests[0]!.input as Array<Dict>)[0])
      expect(developer_texts(sent).some((t) => t.includes("could not be loaded"))).toBe(true)
      expect(meta(h).status).toBe("done")
    })
  ))

const each_rejection_and_resume = <A, E>(use: (rejection: string, resume: boolean) => Effect.Effect<A, E>) =>
  Effect.forEach(
    ["http-400", "response.failed", "error"].flatMap((rejection) => [[rejection, false], [rejection, true]] as const),
    ([rejection, resume]) => use(rejection, resume)
  )

it.effect("test_api_rejected_transcript_edit_restores_last_accepted_context", () =>
  each_rejection_and_resume((rejection, resume) =>
    temporary((tmp_path) =>
      Effect.gen(function*() {
        const requests: Array<Dict> = []
        const edit = () => {
          const t = JSON.parse(readFileSync(join(h, "transcript.json"), "utf8")) as { items: Array<Dict> }
          const orphan = { type: "function_call_output", call_id: "orphan", output: "invalid edit" }
          t.items = [...t.items.slice(0, 1), orphan]
          return written("transcript.json", JSON.stringify(t))
        }
        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            const body = body_of(request)
            requests.push(body)
            const respond = (): Response => {
              if ((body.input as Array<Dict>).some((i) => i.call_id === "orphan")) {
                const error = {
                  code: "validation_error",
                  message: "No tool call found for function call output with call_id orphan."
                }
                if (rejection === "http-400") return send_json(400, { error })
                if (rejection === "response.failed") {
                  return send_sse([{ type: rejection, response: { status: "failed", error } }])
                }
                return send_sse([{ type: rejection, ...error }])
              }
              const output = requests.length === 1 ? [call("bash", 1, { command: edit() })] : [say("recovered")]
              return send_json(200, completed(`resp${requests.length}`, output))
            }
            return HttpClientResponse.fromWeb(request, respond())
          })
        )
        const h = make_session(tmp_path, "http://127.0.0.1:9", { max_turns: resume ? 1 : 4 })
        if (resume) {
          expect(yield* run_agent(h, client)).toBe(0)
          expect(meta(h).transcript_edit_pending).toBe(true)
          const good = JSON.parse(readFileSync(join(h, ".state", "transcript.last_good.json"), "utf8")) as Dict
          expect(good.items).toEqual(requests[0]!.input)
          const config = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
          writeFileSync(join(h, "config.json"), JSON.stringify({ ...config, max_turns: 4 }))
        }
        expect(yield* run_agent(h, client)).toBe(0)
        expect(requests.length).toBe(3)
        expect((requests[2]!.input as Array<Dict>)[0]).toEqual((requests[0]!.input as Array<Dict>)[0])
        expect(transcript(h).some((i) => i.call_id === "orphan")).toBe(false)
        const notes = developer_texts(requests[2]!.input as Array<Dict>)
        expect(notes.some((t) => t.includes("last accepted transcript was restored"))).toBe(true)
        const m = meta(h)
        expect([m.status, m.model_calls, m.bash_calls, m.transcript_edit_pending]).toEqual(["done", 2, 1, false])
        expect(journal(h).filter((item) => item.kind === "transcript_revert").length).toBe(1)
        expect(readFileSync(join(h, "log", "harness.log"), "utf8")).not.toContain("; retrying in ")
      })
    )))

it.effect("a tool call the API finds without a result gets an error result and the run goes on", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const requests: Array<Dict> = []
      const dangling = () => {
        const t = JSON.parse(readFileSync(join(h, "transcript.json"), "utf8")) as { items: Array<Dict> }
        t.items = [...t.items.slice(0, 1), call("bash", 9, { command: "true" })]
        return written("transcript.json", JSON.stringify(t))
      }
      const unpaired = {
        error: { type: "invalid_request_error", message: "No tool output found for function call call_bash_9." }
      }
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(body_of(request))
          const n = requests.length
          const output = n === 1
            ? [call("bash", 1, { command: dangling() })]
            : n === 2
            ? [call("bash", 2, { command: "true" })]
            : [say("done")]
          const response = n === 3 ? send_json(400, unpaired) : send_json(200, completed(`resp${n}`, output))
          return HttpClientResponse.fromWeb(request, response)
        })
      )
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* run_agent(h, client)).toBe(0)
      expect(requests.length).toBe(4)
      const sent = requests[3]!.input as Array<Dict>
      expect(sent.filter((i) => i.call_id === "call_bash_9").map((i) => [i.type, i.output ?? null])).toEqual([
        ["function_call", null],
        ["function_call_output", runtime.NO_RESULT]
      ])
      expect(developer_texts(sent)).toContain(
        "[harness] 1 tool call(s) had no result because the agent process stopped before they returned; " +
          "each got an error result. Re-run them if still needed."
      )
      expect(journal(h).filter((e) => e.kind === "tool_result_repair").map((e) => e.added)).toEqual([1])
      expect(meta(h).status).toBe("done")
    })
  ))

it("test_runner_propagates_failure_without_restart", () => {
  for (const exit_code of [1, 75]) {
    const tmp_path = mkdtempSync(join(tmpdir(), "freehand-runner-"))
    try {
      const h = make_session(tmp_path, "http://127.0.0.1:1")
      mkdirSync(join(h, "src"))
      copyFileSync(join(PKG, "runtime", "run.sh"), join(h, "src", "run.sh"))
      writeFileSync(join(h, "src", "freehand-runtime"), `#!/bin/sh\necho started >> invocations\nexit ${exit_code}\n`, {
        mode: 0o755
      })
      const result = spawnSync("bash", [join(h, "src", "run.sh")], {
        env: { ...process.env, FREEHAND_SESSION: h },
        timeout: 10_000
      })
      expect(result.status).toBe(exit_code)
      expect(readFileSync(join(h, "invocations"), "utf8")).toBe("started\n")
    } finally {
      rmSync(tmp_path, { recursive: true, force: true })
    }
  }
})

it.effect("test_unhandled_runtime_error_is_recorded_as_stopped", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:1", { max_turns: { invalid: "type" } })
    return Effect.gen(function*() {
      expect(yield* runtime.main).toBe(1)
      expect([meta(h).status, meta(h).crashes]).toEqual(["error", 1])
      expect(readFileSync(join(h, ".state", "last_error.txt"), "utf8")).toContain("TypeError")
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(agent_layer(h, new FakeChat([]).client, { FREEHAND_SESSION: h }))
    )
  }))

it.effect("test_the_model_views_an_image_by_adding_it_to_the_transcript", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([
        () => [call("bash", 1, { command: image_into_transcript(h, join(tmp_path, "work")) })],
        [say("seen")]
      ])
      const h = make_session(tmp_path, srv.url)
      writeFileSync(join(tmp_path, "work", "img.png"), PNG_MAGIC_ONLY)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const parts = (srv.requests[1]!.input as Array<Dict>).filter((i) => Array.isArray(i.content)).flatMap((i) =>
        i.content as Array<Dict>
      )
      expect(parts.some((c) =>
        c.type === "input_image" && (c.image_url as string).startsWith("data:image/png;base64,")
      )).toBe(true)
      expect([meta(h).transcript_edits, meta(h).status]).toEqual([1, "done"])
      const edits = journal(h).filter((e) => e.kind === "transcript_edit")
      expect(edits.map((e) => e.viewed)).toEqual([[{ kb: 0, w: 0, h: 0 }]])
    })
  ))

it.effect("test_image_rejected_by_the_api_is_dropped_instead_of_killing_the_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const state = { rejected: 0, asked: false }
      const work = join(tmp_path, "work")
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = body_of(request)
          const has_image = (body.input as Array<Dict>).filter((i) => Array.isArray(i.content)).some((i) =>
            (i.content as Array<Dict>).some((c) => c.type === "input_image")
          )
          if (has_image) {
            state.rejected += 1
            return HttpClientResponse.fromWeb(
              request,
              send_json(400, {
                error: {
                  message: "The image data you provided does not represent a valid image.",
                  code: "invalid_value"
                }
              })
            )
          }
          const out = state.asked ? [say("recovered")] : [{
            type: "function_call",
            id: "fc1",
            call_id: "c1",
            name: "bash",
            arguments: JSON.stringify({ command: image_into_transcript(h, work) })
          }]
          state.asked = true
          return HttpClientResponse.fromWeb(request, send_json(200, completed("r", out)))
        })
      )
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      writeFileSync(join(work, "img.png"), PNG_MAGIC_ONLY)
      expect(yield* run_agent(h, client)).toBe(0)
      expect(state.rejected).toBe(1)
      const parts = transcript(h).filter((i) => Array.isArray(i.content)).flatMap((i) => i.content as Array<Dict>)
      expect(parts.filter((c) => c.type === "input_image")).toEqual([])
      expect(parts.some((c) => String(c.text ?? "").includes("rejected your edited transcript"))).toBe(true)
      expect(meta(h).status).toBe("done")
    })
  ))

it("test_the_context_estimate_after_an_edit_counts_images_not_their_bytes", () => {
  const text = [{ type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(4000) }] }]
  const image = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: "data:image/png;base64," + "A".repeat(1_000_000) }]
  }
  expect(runtime.text_size([...text, image])[1]).toBe(1)
  expect(runtime.text_size([...text, image])[0]).toBeLessThan(5000)
  const [est, i0, i1] = runtime.estimate_tokens(10_000, text, [...text, image])
  approx(est, 10_000 + runtime.IMAGE_TOKENS_EST, 0.05)
  expect([i0, i1]).toEqual([0, 1])
  const [back] = runtime.estimate_tokens(10_000 + runtime.IMAGE_TOKENS_EST, [...text, image], text)
  approx(back, 10_000, 0.05)
})

it.effect("test_a_second_edit_before_the_next_request_starts_from_the_first_edits_estimate", () =>
  temporary((tmp_path) => {
    const h = join(tmp_path, "s")
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      const text = { type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(4000) }] }
      const image = {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: "data:image/png;base64," + "A".repeat(200_000) }]
      }
      agent.items = [text]
      yield* agent.save_transcript()
      agent.meta.last_context_tokens = 10_000
      const seen: Array<Dict> = []
      agent.observer = (kind, data) => {
        if (kind === "transcript_edit") seen.push(data)
      }
      for (const items of [[text, image, image], [text]]) {
        writeFileSync(join(h, "transcript.json"), JSON.stringify({ items }))
        yield* agent.load_transcript_if_edited()
        yield* agent.save_transcript()
      }
      const [first, second] = seen
      expect([first!.images_before, first!.images_after]).toEqual([0, 2])
      approx(first!.tokens_after_est as number, 10_000 + 2 * runtime.IMAGE_TOKENS_EST, 0.05)
      expect(second!.tokens_before).toBe(first!.tokens_after_est)
      approx(second!.tokens_after_est as number, 10_000, 0.05)
    }).pipe(Effect.provide(agent_layer(h, new FakeResponses([]).client)))
  }))

it("test_an_edit_counts_as_viewing_images_only_when_it_adds_images_and_nothing_else", () => {
  const b64 = (bytes: ReadonlyArray<number>) => Buffer.from(bytes).toString("base64")
  const be32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
  const png = b64([
    ...PNG_SIGNATURE,
    0,
    0,
    0,
    13,
    ...Buffer.from("IHDR"),
    ...be32(1400),
    ...be32(954),
    ...Array(64).fill(0)
  ])
  const old_png = b64([...PNG_SIGNATURE, ...Array(64).fill(1)])
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: png } }
  const shown = { type: "image", source: { type: "base64", media_type: "image/png", data: old_png } }
  const before: Array<Dict> = [
    { role: "user", content: "look at my screenshots" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "earlier" }, shown] }
  ]
  const labelled: Array<Dict> = [
    {
      role: "user",
      content: [
        { type: "text", text: "look at my screenshots" },
        { type: "text", text: "[screenshots attached]" },
        image,
        image
      ]
    },
    ...before.slice(1)
  ]
  const size = { kb: 0, w: 1400, h: 954 }
  expect(runtime.viewed_images(before, labelled)).toEqual([size, size])
  const swapped = [...before.slice(0, 2), { role: "user", content: [{ type: "text", text: "earlier" }, image] }]
  expect(runtime.viewed_images(before, swapped)).toEqual([size])
  const appended = [...before, {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: "data:image/png;base64," + png }]
  }]
  expect(runtime.viewed_images(before, appended)).toEqual([size])
  expect(runtime.viewed_images(labelled, before)).toBeNull()
  expect(runtime.viewed_images(before, [before[0]!, ...labelled.slice(1, 2), ...before.slice(2)])).toBeNull()
  expect(runtime.viewed_images(before, [{ role: "user", content: "rewritten" }, ...before.slice(1), appended.at(-1)!]))
    .toBeNull()
  expect(runtime.viewed_images(before, [...before.slice(1), appended.at(-1)!])).toBeNull()
})

it("an image's size and dimensions are read from its header as Python reads them", () => {
  const payloads = [
    "data:image/gif;base64,R0lGODlhLAHIAAAAAAAAAAAA",
    "/9j/4AAQAAAAAAAAAAAAAAAAAAD/wAARCAHgAoAAAAAAAAAAAAAAAAA=",
    "R0lGODdhBQ==",
    "A".repeat(5000),
    "not*base64",
    "data:image/png;base64,QQ",
    "é".repeat(8)
  ]
  expect(payloads.map((p) => dumps(runtime.image_size(p)))).toEqual([
    "{\"kb\": 0, \"w\": 300, \"h\": 200}",
    "{\"kb\": 0, \"h\": 480, \"w\": 640}",
    "{\"kb\": 0, \"w\": 5, \"h\": 0}",
    "{\"kb\": 3}",
    "{\"kb\": 0}",
    "{\"kb\": 0}",
    "{\"kb\": 0}"
  ])
})

it.effect("test_bash_timeout_kills_process_group", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "sleep 30 & echo $! > bg.pid; sleep 30; echo late"
      const srv = new FakeChat([{ tool_calls: [["bash", { command, timeout_s: 1 }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      const pid_file = join(tmp_path, "work", "bg.pid")
      const run = yield* Effect.forkChild(run_agent(h, srv.client))
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      yield* until(() =>
        clock.stateUnsafe().sleeps.length > 0 && existsSync(pid_file) && readFileSync(pid_file, "utf8").endsWith("\n")
      )
      const background = Number(readFileSync(pid_file, "utf8"))
      expect(alive(background)).toBe(true)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(run)).toBe(0)
      const outs = tool_outputs(h)
      expect(outs[0]).toContain("[killed after 1s timeout]")
      expect(outs[0]).not.toContain("late")
      expect(alive(background)).toBe(false)
    })
  ))

it.effect("interrupting a running command kills its process group", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "sleep 30 & echo $! > bg.pid; sleep 30"
      const srv = new FakeChat([{ tool_calls: [["bash", { command }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      const pid_file = join(tmp_path, "work", "bg.pid")
      const run = yield* Effect.forkChild(run_agent(h, srv.client))
      yield* until(() => existsSync(pid_file) && readFileSync(pid_file, "utf8").endsWith("\n"))
      const background = Number(readFileSync(pid_file, "utf8"))
      expect(alive(background)).toBe(true)
      yield* Fiber.interrupt(run)
      expect(alive(background)).toBe(false)
      expect(srv.requests.length).toBe(1)
    })
  ))

it.effect("test_a_tool_that_raises_answers_the_model_instead_of_crashing", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([
        {
          tool_calls: [["bash", { command: "true" }], ["bash", { command: "true", timeout_s: "soon" }]]
        },
        { content: "ok" }
      ])
      const h = chat_session(tmp_path, srv.url)
      writeFileSync(join(tmp_path, "file"), "x")
      const cfg = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
      cfg.workdir = join(tmp_path, "file", "sub")
      writeFileSync(join(h, "config.json"), JSON.stringify(cfg))
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const outs = tool_outputs(h)
      const workdir = join(tmp_path, "file", "sub")
      expect(outs[0]).toBe(`bash: the tool call failed (NotADirectoryError: [Errno 20] Not a directory: '${workdir}')`)
      expect(outs[1]).toContain("timeout_s must be a number")
      expect(meta(h).status).toBe("done")
      expect(meta(h).crashes).toBe(0)
      expect(journal(h).filter((e) => e.kind === "tool_error").map((e) => e.error)).toEqual([outs[0]])
    })
  ))

it.effect("test_a_tool_call_left_without_a_result_is_repaired_on_resume", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "sleep 30", timeout_s: 60 })], [say("ok")]])
    const h = make_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      agent.tool_bash = () => Effect.interrupt
      expect(Exit.hasInterrupts(yield* Fiber.await(yield* Effect.forkChild(agent.run())))).toBe(true)
      yield* agent.save_transcript(false)
      yield* agent.save_meta()
      expect(transcript(h).at(-1)?.type).toBe("function_call")
      expect(yield* Effect.flatMap(runtime.Agent.make(h), (resumed) => resumed.run())).toBe(0)
      const sent = srv.requests[1]!.input as Array<Dict>
      const out = sent.filter((i) => i.type === "function_call_output").map((i) => String(i.output))
      expect(out.length).toBe(1)
      expect(out[0]!.startsWith("[harness] this tool call has no result")).toBe(true)
      expect(developer_texts(sent).some((text) => text.includes("1 tool call(s) had no result"))).toBe(true)
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(agent_layer(h, srv.client))
    )
  }))

it.effect("test_a_reply_without_a_tool_call_ends_a_headless_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([
        { tool_calls: [["bash", { command: "true" }]] },
        { content: "all done" },
        { content: "never asked" }
      ])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const m = meta(h)
      expect(m.status).toBe("done")
      expect(m.finish_summary).toBe("all done")
      expect(srv.requests.length).toBe(2)
    })
  ))

it.effect("test_a_reply_cut_off_by_the_output_limit_does_not_end_the_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<Dict> = []
      const client = chat_json([
        { message: { role: "assistant", content: "half a" }, finish_reason: "length" },
        { message: { role: "assistant", content: "whole answer" }, finish_reason: "stop" }
      ], hits)
      const h = chat_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* run_agent(h, client)).toBe(0)
      const m = meta(h)
      expect(hits.map((hit) => (hit.message as Dict).content)).toEqual(["half a", "whole answer"])
      expect(m.status).toBe("done")
      expect(m.finish_summary).toBe("whole answer")
    })
  ))

it.effect("test_view_image_is_no_longer_a_tool", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["view_image", { path: "img.png" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(tool_outputs(h)[0]).toBe("unknown tool view_image")
    })
  ))

it.effect("tool arguments that are not valid JSON are answered with the parse error Python gives", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const call = { id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\": \"ls" } }
      const client = chat_json([
        { message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" },
        { message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
      ])
      const h = chat_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* run_agent(h, client)).toBe(0)
      expect(tool_outputs(h)[0]).toBe(
        "bash: arguments are not valid JSON (Unterminated string starting at: line 1 column 13 (char 12))"
      )
      expect(existsSync(join(h, "log", "outputs", "t001_c1.txt"))).toBe(false)
    })
  ))

it.effect("a command killed by a signal reports minus the signal number", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo before; kill -9 $$" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(tool_outputs(h)[0]).toMatch(/^before\n\[exit -9, \d+\.\ds\]$/)
      expect(journal(h).find((e) => e.kind === "tool_result")!.exit_code).toBe(-9)
    })
  ))

it.effect("an output over 4 MB is read as its first and last 2 MB", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "head -c 4000010 /dev/zero | tr '\\0' a"
      const srv = new FakeChat([{ tool_calls: [["bash", { command }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const outfile = join(h, "log", "outputs", "t001_c1.txt")
      const marker = `\n…[${`$ ${command}\n`.length + 10} bytes omitted here; full output: ${outfile}]…\n`
      const result = journal(h).find((e) => e.kind === "tool_result")!
      expect(result.chars).toBe(4_000_000 - `$ ${command}\n`.length + [...marker].length)
      expect(tool_outputs(h)[0]).toContain(`chars truncated; full output: ${outfile}]`)
    })
  ))
