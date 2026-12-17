import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { anthropic_params } from "./fake_providers.ts"

const _dummy_agent = (
  model: string,
  api_base = "https://api.openai.com/v1",
  items: Array<Dict> | null = null,
  effort: string | null = "high"
) => {
  const events: Array<readonly [string, Dict]> = []
  return {
    cfg: {
      model,
      api_base,
      reasoning_effort: effort,
      stream: true,
      parallel_tool_calls: true,
      send_reasoning: "auto"
    } as Dict,
    prompt: "You are a test agent.",
    items: items ?? [],
    tools: [{
      type: "function",
      name: "bash",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }
    }],
    meta: { session_id: "00000000000040008000000000000001" },
    steerable: true,
    _ws_off: false,
    _on_stream: (k: string, d: Dict) => {
      events.push([k, d])
    },
    _events: events
  }
}

const bytes = (text: string) => new TextEncoder().encode(text)
const data = (value: unknown) => `data: ${dumps(value)}\n\n`

it.effect("test_chat_stream_handles_split_tool_args_gemini_thought_sig_and_openrouter_cost", () =>
  Effect.gen(function*() {
    const chunks = [
      ": keepalive comment\n",
      data({ choices: [{ delta: { reasoning_content: "step 1 " } }] }),
      data({ choices: [{ delta: { reasoning_details: [{ index: 0, type: "reasoning.text", text: "partA" }] } }] }),
      data({ choices: [{ delta: { reasoning_details: [{ index: 0, type: "reasoning.text", text: "partB" }] } }] }),
      data({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_gem_1",
              type: "function",
              function: { name: "ba", arguments: "{\"com" },
              extra_content: { google: { thought_signature: "sig-xyz" } }
            }]
          }
        }]
      }),
      data({
        choices: [{
          delta: { tool_calls: [{ index: 0, function: { name: "sh", arguments: "mand\": \"ls\"}" } }] },
          finish_reason: "tool_calls"
        }]
      }),
      data({
        choices: [],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 45,
          cost: 0.0042,
          prompt_tokens_details: { cached_tokens: 900 }
        }
      }),
      "data: [DONE]\n\n"
    ]
    const agent = _dummy_agent("google/gemini-4-neon", "https://openrouter.ai/api/v1")
    const out = yield* new providers.Chat().read_stream(Stream.make(bytes(chunks.join(""))), agent)
    const msg = out.output as Dict
    expect(msg.reasoning_content).toBe("step 1 ")
    expect(((msg.reasoning_details as Array<Dict>)[0]!).text).toBe("partApartB")
    const tc = (msg.tool_calls as Array<Dict>)[0]!
    const fn = tc.function as Dict
    expect(fn.name === "bash" && fn.arguments === "{\"command\": \"ls\"}").toBe(true)
    expect(((tc.extra_content as Dict).google as Dict).thought_signature).toBe("sig-xyz")
    const usage = out.usage as Dict
    expect((usage.input_tokens_details as Dict).cached_tokens).toBe(900)
    expect(usage.cost_usd).toBeCloseTo(0.0042)
  }))

it.effect("test_chat_stream_raises_on_mid_stream_vendor_error_or_truncated_eof", () =>
  Effect.gen(function*() {
    const agent = _dummy_agent("deepseek-v4-pro", "https://api.deepseek.com/v1")
    const failed = yield* Effect.flip(
      new providers.Chat().read_stream(
        Stream.make(bytes("data: {\"error\": {\"code\": \"overloaded\", \"message\": \"busy\"}}\n\n")),
        agent
      )
    )
    expect(failed._tag).toBe("StreamFailure")
    const cut = yield* Effect.flip(
      new providers.Chat().read_stream(
        Stream.make(bytes("data: {\"choices\": [{\"delta\": {\"content\": \"half\"}}]}\n\n")),
        agent
      )
    )
    expect(cut._tag).toBe("StreamInterrupted")
  }))

it("test_minimax_direct_chat_effort", () => {
  for (const model of ["MiniMax-M4", "MiniMax-M3.1-Flash"]) {
    for (const host of ["api.minimax.io", "api.minimax.cn", "api.minimaxi.com"]) {
      for (const effort of ["low", "medium", "high", "xhigh", "max", "off", "none", null]) {
        const agent = _dummy_agent(model, "https://" + host + "/v1", null, effort)
        const body = new providers.Chat().body(agent)
        if (effort === "off" || effort === "none" || effort === null) {
          expect(Object.hasOwn(body, "reasoning_effort")).toBe(false)
        } else {
          expect(body.reasoning_effort).toBe(effort)
        }
        expect(Object.hasOwn(body, "thinking")).toBe(false)
      }
    }
  }
})

it("test_minimax_m4_keeps_gateway_routing_and_request_overrides", () => {
  const chat = new providers.Chat()
  const router = _dummy_agent("minimax/minimax-m4", "https://openrouter.ai/api/v1", null, "xhigh")
  expect(chat.body(router).reasoning).toEqual({ effort: "xhigh" })
  expect(Object.hasOwn(chat.body(router), "reasoning_effort")).toBe(false)
  const proxy = _dummy_agent("MiniMax-M4", "https://proxy.example/v1", null, "xhigh")
  expect(Object.hasOwn(chat.body(proxy), "reasoning_effort")).toBe(false)
  const direct = _dummy_agent("MiniMax-M4", "https://api.minimax.io/v1", null, "xhigh")
  direct.cfg.request_extra = { reasoning_effort: "low" }
  expect(chat.body(direct).reasoning_effort).toBe("low")
})

it("test_future_model_generations_preserve_capabilities_without_hardcoded_bumps", () => {
  expect(new providers.Responses().steerable(_dummy_agent("gpt-7-astra", "https://api.openai.com/v1"))).toBe(true)
  expect(new providers.Responses().steerable(_dummy_agent("gpt-4o", "https://api.openai.com/v1"))).toBe(false)
  expect(providers.takes_system("claude-opus-6")).toBe(true)
  expect(providers.takes_system("my-gw-claude-sonnet-6-5")).toBe(true)
  expect(providers.takes_system("claude-3-5-sonnet")).toBe(false)
  for (const slug of ["deepseek-v5-pro", "kimi-k4", "glm-6", "qwen5-max", "minimax-m4"]) {
    const [send_r] = providers._chat_sends_reasoning("auto", "proxy.local", slug, [])
    expect(send_r, `expected interleaved reasoning for ${slug}`).toBe(true)
  }
})

it("test_mistral_normalizes_tool_ids_and_bridges_tool_to_user_turn", () => {
  const items: Array<Dict> = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "call_very_long_responses_id|with|pipes_123456",
        type: "function",
        function: { name: "bash", arguments: "{\"command\":\"ls\"}" }
      }]
    },
    { role: "tool", tool_call_id: "call_very_long_responses_id|with|pipes_123456", content: "ok" },
    { role: "user", content: "[harness] turn 1" }
  ]
  const agent = _dummy_agent("mistral-large-4", "https://api.mistral.ai/v1", items)
  const body = new providers.Chat().body(agent)
  const msgs = body.messages as Array<Dict>
  const tc_id = ((msgs[2]!.tool_calls as Array<Dict>)[0]!).id as string
  expect(tc_id.length === 9 && /^[\p{L}\p{N}]+$/u.test(tc_id)).toBe(true)
  expect(msgs[3]!.tool_call_id).toBe(tc_id)
  expect(msgs[4]).toEqual({ role: "assistant", content: "Done." })
  expect(msgs[5]!.role).toBe("user")
})

it("test_anthropic_sendable_drops_unsigned_thinking_and_fixes_system_placement", () => {
  const items: Array<Dict> = [
    { role: "user", content: [{ type: "text", text: "hello" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "cut off mid-thought" },
        { type: "text", text: "" }
      ]
    },
    { role: "system", content: "[harness] status" },
    { role: "user", content: [{ type: "text", text: "next" }] }
  ]
  const agent = _dummy_agent("claude-opus-5-5", "https://api.anthropic.com", items)
  const params = anthropic_params(agent)
  expect((params.messages as Array<Dict>).map((m) => m.role)).toEqual(["user", "user", "user"])
})

it("test_responses_preserves_the_selected_effort", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    for (const model of ["gpt-5.6-sol", "gpt-6-astra", "gw-gpt-6-astra"]) {
      const body = new providers.Responses().body(_dummy_agent(model, undefined, null, effort), false)
      expect((body.reasoning as Dict).effort).toBe(effort)
    }
  }
})

it("test_anthropic_preserves_the_selected_effort", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "gw-claude-opus-5-5"]) {
      const params = anthropic_params(_dummy_agent(model, undefined, null, effort))
      expect((params.output_config as Dict).effort).toBe(effort)
    }
  }
})

it("test_chat_preserves_the_selected_effort", () => {
  const targets = [
    ["https://openrouter.ai/api/v1", "anthropic/claude-opus-5-5"],
    ["https://api.deepseek.com/v1", "deepseek-v4-pro"],
    ["https://api.moonshot.ai/v1", "kimi-k3.1-pro"],
    ["https://api.z.ai/api/paas/v4", "glm-5.3"],
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.8-max"],
    ["https://api.mistral.ai/v1", "mistral-large-4"],
    ["https://api.mistral.ai/v1", "mistral-medium-3"],
    ["https://api.groq.com/openai/v1", "gpt-oss-120b"],
    ["https://generativelanguage.googleapis.com/v1beta/openai", "gemini-4-carbon"],
    ["https://generativelanguage.googleapis.com/v1beta/openai", "gemini-4-neon"],
    ["https://gateway.invalid/v1", "gpt-6-astra"],
    ["https://gateway.invalid/v1", "gemini-3-pro"]
  ] as const
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    for (const [host, model] of targets) {
      const body = new providers.Chat().body(_dummy_agent(model, host, null, effort))
      const sent = host.includes("openrouter.ai") ? (body.reasoning as Dict).effort : body.reasoning_effort
      expect(sent).toBe(effort)
    }
  }
})

it("test_chat_request_extra_remains_an_explicit_override", () => {
  const agent = _dummy_agent("qwen3.8-max", "https://dashscope.aliyuncs.com/compatible-mode/v1", null, "high")
  agent.cfg.request_extra = { reasoning_effort: "low" }
  expect(new providers.Chat().body(agent).reasoning_effort).toBe("low")
})

it("test_mistral_hosted_deepseek_uses_the_host_protocol", () => {
  for (const effort of ["none", "off", "low", "high", "max"]) {
    const agent = _dummy_agent("deepseek-v4-1-flash-1017", "https://api.mistral.ai/v1", null, effort)
    const body = new providers.Chat().body(agent)
    expect(Object.hasOwn(body, "thinking")).toBe(false)
    expect(body.reasoning_effort).toBe(effort === "off" ? "none" : effort)
    agent.cfg.request_extra = { reasoning_effort: "high" }
    expect(new providers.Chat().body(agent).reasoning_effort).toBe("high")
  }
})

it("test_deepseek_native_and_gateway_effort_protocols_are_unchanged", () => {
  const model = "deepseek-v4-1-flash-1017"
  for (const effort of ["none", "low", "high"]) {
    for (const base of ["https://api.deepseek.com/v1", "https://gateway.example/v1"]) {
      const body = new providers.Chat().body(_dummy_agent(model, base, null, effort))
      expect(body.thinking).toEqual({ type: effort === "none" ? "disabled" : "enabled" })
      expect(body.reasoning_effort ?? null).toBe(effort === "none" ? null : effort)
    }
    const body = new providers.Chat().body(_dummy_agent(model, "https://openrouter.ai/api/v1", null, effort))
    expect(body.reasoning).toEqual({ effort })
    expect(Object.hasOwn(body, "thinking") || Object.hasOwn(body, "reasoning_effort")).toBe(false)
  }
})
