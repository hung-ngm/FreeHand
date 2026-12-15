import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { Agent } from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import {
  agent_layer,
  fetch_client,
  interrupt_fixture,
  make_session,
  meta,
  run_agent,
  saved,
  serve,
  transcript
} from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-providers-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it("test_responses_and_chat_repair_tool_calls_without_a_result", () => {
  const r = new providers.Responses()
  const items: Array<Dict> = [
    { type: "message", role: "user", content: [] },
    { type: "function_call", call_id: "a" },
    { type: "function_call", call_id: "b" },
    { type: "function_call_output", call_id: "a", output: "ok" },
    { type: "message", role: "developer", content: [] }
  ]
  expect(r.pair_calls(items, "none")).toBe(1)
  expect(items[4]).toEqual({ type: "function_call_output", call_id: "b", output: "none" })
  expect(r.open_calls(items)).toEqual([])
  const c = new providers.Chat()
  const msgs: Array<Dict> = [
    { role: "assistant", content: null, tool_calls: [{ id: "a" }, { id: "b" }] },
    { role: "tool", tool_call_id: "a", content: "ok" },
    { role: "user", content: "next" }
  ]
  expect(c.pair_calls(msgs, "none")).toBe(1)
  expect(msgs[1]).toEqual({ role: "tool", tool_call_id: "b", content: "none" })
  expect(c.open_calls(msgs)).toEqual([])
})

const chat_session = (tmp_path: string, url: string, cfg: Dict = {}) =>
  make_session(tmp_path, url + "/v1", { provider: "openai-chat", model: "some/model", pricing_per_token: null, ...cfg })

it.effect("test_chat_loop_streams_tool_calls_and_keeps_reasoning_out_of_requests", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([
        { reasoning: "let me look", content: "Checking.", tool_calls: [["bash", { command: "echo hi" }]] },
        { content: "said hi" }
      ])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.paths[0]).toBe("/v1/chat/completions")
      const first = srv.requests[0]!
      expect((first.messages as Array<Dict>)[0]!.role).toBe("system")
      expect(first.stream_options).toEqual({ include_usage: true })
      const tool = (first.tools as Array<Dict>)[0]!
      const fn = tool.function as Dict
      expect(tool).toEqual({
        type: "function",
        function: { name: "bash", description: fn.description, parameters: fn.parameters }
      })
      const second = srv.requests[1]!.messages as Array<Dict>
      const assistant = second[2]!
      expect(assistant.role).toBe("assistant")
      expect(assistant.content).toBe("Checking.")
      expect(Object.hasOwn(assistant, "reasoning_content")).toBe(false)
      const call = (assistant.tool_calls as Array<Dict>)[0]!
      expect(JSON.parse((call.function as Dict).arguments as string)).toEqual({ command: "echo hi" })
      expect(second[3]!.role).toBe("tool")
      expect(second[3]!.tool_call_id).toBe(call.id)
      expect(second[3]!.content).toContain("hi")
      const stored = transcript(h).filter((i) => i.role === "assistant")[0]!
      expect(stored.reasoning_content).toBe("let me look")
      const m = meta(h)
      expect(m.status).toBe("done")
      expect(m.cached_tokens).toBe(1600)
      expect(m.reasoning_tokens).toBe(10)
    })
  ))

it.effect("test_chat_service_that_ignores_stream_still_works", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([["json", { content: "json ok" }]])
      const h = chat_session(tmp_path, srv.url, { request_extra: { reasoning: { effort: "low" } } })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(meta(h).finish_summary).toBe("json ok")
      expect(srv.requests[0]!.reasoning).toEqual({ effort: "low" })
    })
  ))

it.effect("a run from source records the src_hash Python records for the runtime directory", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "done" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const runtime_dir = join(import.meta.dirname, "..", "src", "freehand", "runtime")
      const python = Bun.spawnSync([
        "python3",
        "-I",
        "-B",
        "-c",
        "import sys; sys.path.insert(0, sys.argv[1]); import agent; print(agent.src_hash(agent.RUNTIME_DIR))",
        runtime_dir
      ])
      expect(python.exitCode).toBe(0)
      expect(meta(h).src_hash).toBe(python.stdout.toString().trim())
    })
  ))

it("test_chat_transcript_helpers", () => {
  const p = new providers.Chat()
  expect(p.user([{ type: "input_text", text: "hi" }])).toEqual({ role: "user", content: "hi" })
  const img = p.user([
    { type: "input_text", text: "see" },
    { type: "input_image", image_url: "data:image/png;base64,QQ==" }
  ])
  expect((img.content as Array<Dict>)[1]).toEqual({
    type: "image_url",
    image_url: { url: "data:image/png;base64,QQ==" }
  })
  const items: Array<Dict> = [
    {
      role: "assistant",
      content: null,
      reasoning_content: "r",
      tool_calls: [{ id: "a", function: {} }, { id: "b", function: {} }]
    },
    p.tool_result("a", "ok"),
    img
  ]
  expect(p.open_calls(items)).toEqual(["b"])
  expect(p.strip_images(items)).toBe(1)
  expect(p.strip_reasoning(items)).toBe(1)
})

const stub = (api_base: string, model: string, effort: string | null = "medium", items?: Array<Dict>) => ({
  cfg: { api_base, model, reasoning_effort: effort, send_reasoning: "auto" } as Dict,
  prompt: "sys",
  tools: [] as Array<Dict>,
  items: items ?? [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }]
    },
    { role: "tool", tool_call_id: "c1", content: "ok" }
  ]
})

it("test_vendor_request_fields_and_thinking_switches", () => {
  const p = new providers.Chat()
  const has = (body: Dict, key: string) => Object.hasOwn(body, key)
  const third = (body: Dict) => (body.messages as Array<Dict>)[2]!

  const ds = p.body(stub("https://api.deepseek.com/v1", "deepseek-v4-pro", "medium"))
  expect(ds.thinking).toEqual({ type: "enabled" })
  expect(ds.reasoning_effort).toBe("medium")
  expect(third(ds).reasoning_content).toBe("")

  const k3 = p.body(stub("https://api.moonshot.cn/v1", "kimi-k3.1-pro", "max"))
  expect(k3.reasoning_effort === "max" && !has(k3, "thinking") && third(k3).reasoning_content === "").toBe(true)
  const k27 = p.body(stub("https://api.moonshot.ai/v1", "kimi-k2.7-code", "none"))
  expect(k27.thinking).toEqual({ type: "enabled" })
  const k26 = p.body(stub("https://api.moonshot.ai/v1", "kimi-k2.6", "none"))
  expect(k26.thinking).toEqual({ type: "disabled" })

  const mm3 = p.body(stub("https://api.minimax.cn/v1", "MiniMax-M3", "high"))
  expect(mm3.thinking).toEqual({ type: "adaptive" })
  const mm3_off = p.body(stub("https://api.minimax.io/v1", "MiniMax-M3", "none"))
  expect(mm3_off.thinking).toEqual({ type: "disabled" })
  const mm31 = p.body(stub("https://api.minimax.io/v1", "MiniMax-M3.1-Flash", "none"))
  expect(has(mm31, "thinking") || has(mm31, "reasoning_effort")).toBe(false)

  const qw = p.body(stub("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.8-max", "high"))
  expect(qw.enable_thinking === true && qw.reasoning_effort === "high").toBe(true)
  const qw_off = p.body(stub("https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "qwen3.8-max", "none"))
  expect(qw_off.enable_thinking === false && !has(qw_off, "reasoning_effort")).toBe(true)

  const glm53 = p.body(stub("https://open.bigmodel.cn/api/paas/v4", "glm-5.3", "low"))
  expect(glm53.thinking).toEqual({ type: "enabled" })
  expect(glm53.reasoning_effort).toBe("low")
  const glm5 = p.body(stub("https://api.z.ai/api/paas/v4", "glm-5", "none"))
  expect(glm5.thinking).toEqual({ type: "disabled" })

  const gem4 = p.body(stub("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-4-neon", "xhigh"))
  expect(gem4.reasoning_effort).toBe("xhigh")
  const gem4c = p.body(stub("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-4-carbon", "xhigh"))
  expect(gem4c.reasoning_effort).toBe("xhigh")
  const mis4 = p.body(stub("https://api.mistral.ai/v1", "mistral-large-4", "medium"))
  expect(mis4.reasoning_effort).toBe("medium")
  const groq_oss = p.body(stub("https://api.groq.com/openai/v1", "openai/gpt-oss-120b", "low"))
  expect(groq_oss.reasoning_effort).toBe("low")
  expect(providers.takes_system("claude-fable-5-2")).toBe(true)
})

const _glm_stub = (api_base: string, model: string, effort: string) =>
  stub(api_base, model, effort, [{ role: "user", content: "hi" }])

it("test_glm_5_2_and_later_receive_the_reasoning_effort", () => {
  const body = (model: string, effort: string, host = "https://api.z.ai/api/paas/v4") =>
    new providers.Chat().body(_glm_stub(host, model, effort))

  for (const model of ["glm-5.4", "glm-5.3-flash", "glm-5.3", "glm-6"]) {
    const on = body(model, "high", "https://open.bigmodel.cn/api/paas/v4")
    expect(on.thinking).toEqual({ type: "enabled" })
    expect(on.reasoning_effort).toBe("high")
    const off = body(model, "none")
    expect(off.thinking).toEqual({ type: "enabled" })
    expect(Object.hasOwn(off, "reasoning_effort")).toBe(false)
  }
  const glm52 = body("glm-5.2", "max")
  expect(glm52.thinking).toEqual({ type: "enabled" })
  expect(glm52.reasoning_effort).toBe("max")
  const glm52_off = body("glm-5.2", "none")
  expect(glm52_off.thinking).toEqual({ type: "disabled" })
  expect(Object.hasOwn(glm52_off, "reasoning_effort")).toBe(false)
  for (const model of ["glm-5.1", "glm-5", "glm-4.7"]) {
    const older = body(model, "high")
    expect(older.thinking).toEqual({ type: "enabled" })
    expect(Object.hasOwn(older, "reasoning_effort")).toBe(false)
  }
})

it("test_a_tool_result_written_as_content_parts_goes_out_as_a_string", () => {
  const chat = new providers.Chat()
  const parts = [{ type: "input_text", text: "README.md" }, { type: "output_text", text: " done" }]
  const items: Array<Dict> = [
    { role: "user", content: [{ type: "input_text", text: "list files" }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }]
    },
    { role: "tool", tool_call_id: "call_1", content: parts },
    { role: "user", content: [{ type: "input_text", text: "thanks" }] }
  ]
  const agent = {
    cfg: { api_base: "https://gateway.example/v1", model: "m", send_reasoning: "auto" },
    prompt: "sys",
    items,
    tools: []
  }
  const sent = (chat.body(agent).messages as Array<Dict>).filter((m) => m.role === "tool")
  expect(sent).toEqual([{ role: "tool", tool_call_id: "call_1", content: "README.md done" }])
  expect(items[2]!.content).toEqual(parts)
})

it("test_a_tool_result_that_is_already_a_string_goes_out_unchanged", () => {
  const chat = new providers.Chat()
  const items: Array<Dict> = [{ role: "tool", tool_call_id: "call_1", content: "README.md" }]
  const agent = {
    cfg: { api_base: "https://gateway.example/v1", model: "m", send_reasoning: "auto" },
    prompt: "sys",
    items,
    tools: []
  }
  expect((chat.body(agent).messages as Array<Dict>).filter((m) => m.role === "tool")).toEqual(items)
})

it.effect("test_deepseek_interleaved_thinking_sends_reasoning_content_and_fills_missing_field", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const message = "Missing `reasoning_content` field in assistant message"
      const missing = ["error", 400, { error: { message } }] as const
      const assistants = (body: Dict) => (body.messages as Array<Dict>).filter((m) => m.role === "assistant")
      const second_turn = (body: Dict) => {
        expect(body.thinking).toEqual({ type: "enabled" })
        if (assistants(body).some((m) => !Object.hasOwn(m, "reasoning_content") || m.content === null)) return missing
        expect(assistants(body)[0]!.reasoning_content).toBe("step 1")
        return { tool_calls: [["bash", { command: "echo two" }]] } as const
      }
      const third_turn = (body: Dict) => {
        if (assistants(body).some((m) => !Object.hasOwn(m, "reasoning_content"))) return missing
        expect(assistants(body)[1]!.reasoning_content).toBe("")
        expect(assistants(body)[1]!.content).toBe("")
        return { content: "all done" }
      }
      const srv = new FakeChat([
        { reasoning: "step 1", tool_calls: [["bash", { command: "echo one" }]] },
        second_turn,
        third_turn
      ])
      const h = chat_session(tmp_path, srv.url, { model: "deepseek-reasoner", reasoning_effort: "high" })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(meta(h).finish_summary).toBe("all done")
    })
  ))

it.effect("test_gemini_thought_signature_on_tool_calls_is_preserved_across_turns", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const sig = { extra_content: { google: { thought_signature: "gem-sig-123" } } }
      const verify_signature = (body: Dict) => {
        expect(body.reasoning_effort).toBe("high")
        const assistant = (body.messages as Array<Dict>).find((m) => m.role === "assistant")!
        const tc = (assistant.tool_calls as Array<Dict>)[0]!
        if (JSON.stringify(tc.extra_content) !== JSON.stringify(sig.extra_content)) {
          return ["error", 400, { error: { message: "Function call is missing a thought_signature" } }] as const
        }
        return { content: "gemini ok" }
      }
      const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo gem" }, sig]] }, verify_signature])
      const h = chat_session(tmp_path, srv.url, { model: "gemini-2.5-pro", reasoning_effort: "high" })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(meta(h).finish_summary).toBe("gemini ok")
    })
  ))

it.effect("test_openrouter_reasoning_details_and_mistral_quirks_and_stream_options_fallback", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const details = [{ type: "reasoning.encrypted", data: "enc-xyz", index: 0 }]
      const first_rejects_stream_options = (body: Dict) => {
        if (Object.hasOwn(body, "stream_options")) {
          return ["error", 400, { error: { message: "Unknown parameter: stream_options" } }] as const
        }
        return { reasoning_details: details, tool_calls: [["bash", { command: "echo ok" }]] } as const
      }
      const second_checks_mistral_and_details = (body: Dict) => {
        expect(Object.hasOwn(body, "stream_options")).toBe(false)
        const msgs = body.messages as Array<Dict>
        const assistant = msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls))!
        const tid = (assistant.tool_calls as Array<Dict>)[0]!.id as string
        expect(tid).toMatch(/^[A-Za-z0-9]{9}$/)
        expect(assistant.reasoning_details).toEqual(details)
        const tool_idx = msgs.findIndex((m) => m.role === "tool")
        expect(msgs[tool_idx]!.tool_call_id).toBe(tid)
        expect(msgs[tool_idx + 1]!.role).toBe("assistant")
        return { content: "mistral ok" }
      }
      const srv = new FakeChat(
        [first_rejects_stream_options, first_rejects_stream_options, second_checks_mistral_and_details],
        { prompt_tokens: 100, completion_tokens: 20, cost: 0.00125 }
      )
      const h = chat_session(tmp_path, srv.url, { model: "mistralai/devstral-2512" })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const m = meta(h)
      expect(m.finish_summary).toBe("mistral ok")
      expect(srv.requests.length).toBe(3)
      expect(m.cost_known).toBe(true)
      expect(m.cost_usd).toBe(0.0025)
    })
  ))

it.effect("iter_sse yields what the Python reader yields, however the bytes are split", () =>
  Effect.gen(function*() {
    const raw = new Uint8Array([
      ...new TextEncoder().encode("\ufeffdata: a\r\n: comment\ndata: b\rc\n\nevent: x\ndata: y\ndata:z\n\ndata: "),
      0xff,
      ...new TextEncoder().encode(" tail\nretry: 5\nid: 7")
    ])
    const expected = [[null, "b\rc"], ["x", "y\nz"], [null, "\ufffd tail"]]
    for (const size of [1, 2, 3, 7, raw.length]) {
      const chunks: Array<Uint8Array> = []
      for (let at = 0; at < raw.length; at += size) chunks.push(raw.slice(at, at + size))
      const events = yield* Stream.runCollect(providers.iter_sse(Stream.fromIterable(chunks)))
      expect(Array.from(events)).toEqual(expected)
    }
  }))

it.effect("test_cancel_cuts_urllib_and_anthropic_during_ttft_before_headers_arrive", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const arrived = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      const server = yield* serve(async (request) => {
        await request.arrayBuffer()
        request.signal.addEventListener("abort", () => Deferred.doneUnsafe(cut, Effect.void))
        Deferred.doneUnsafe(arrived, Effect.void)
        return new Promise<Response>(() => {})
      })
      const h = chat_session(tmp_path, `http://127.0.0.1:${server.port}`)
      const client = yield* fetch_client
      yield* Effect.gen(function*() {
        const agent = yield* Agent.make(h)
        yield* agent.start()
        const turn = yield* Effect.forkChild(agent.submit("think for a long time"))
        yield* Deferred.await(arrived)
        yield* Fiber.interrupt(turn)
        const exit = yield* Fiber.await(turn)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        yield* Deferred.await(cut)
        expect(saved(h, tmp_path)).toEqual(interrupt_fixture("before_headers"))
        expect(meta(h).status).toBe("idle")
      }).pipe(Effect.provide(agent_layer(h, client)))
    }))
  ))

it.effect("test_cancel_cuts_websocket_during_handshake", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const arrived = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      const listener = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
              data: () => {
                Deferred.doneUnsafe(arrived, Effect.void)
              },
              close: () => {
                Deferred.doneUnsafe(cut, Effect.void)
              }
            }
          })
        ),
        (server) => Effect.sync(() => server.stop(true))
      )
      const d = join(tmp_path, "ws")
      mkdirSync(d)
      writeFileSync(
        join(d, "config.json"),
        JSON.stringify({
          model: "gpt-6-astra",
          provider: "openai-responses",
          api_base: `http://127.0.0.1:${listener.port}/v1`,
          auth: "api_key",
          workdir: tmp_path,
          mid_turn_steering: "on"
        })
      )
      writeFileSync(join(d, "prompt.md"), "You are a test agent.\n")
      yield* Effect.gen(function*() {
        const agent = yield* Agent.make(d)
        agent.steerable = true
        yield* agent.start()
        const turn = yield* Effect.forkChild(agent.submit("hello ws"))
        yield* Deferred.await(arrived)
        const t0 = performance.now()
        yield* Fiber.interrupt(turn)
        const exit = yield* Fiber.await(turn)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(performance.now() - t0).toBeLessThan(2000)
        expect(agent._ws_off).toBe(false)
        yield* Deferred.await(cut)
      }).pipe(Effect.provide(agent_layer(d, new FakeChat([]).client, { OPENAI_API_KEY: "test-key" })))
    }))
  ))
