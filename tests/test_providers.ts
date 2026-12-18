import { expect, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { Agent, SwitchRefused } from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, isDict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import {
  anthropic_params,
  type AnthropicEntry,
  FakeAnthropic,
  FakeChat,
  text,
  thinking,
  tool_use
} from "./fake_providers.ts"
import {
  agent_layer,
  call,
  clocked,
  expected_prompt,
  FakeResponses,
  fetch_client,
  interrupt_fixture,
  make_session,
  meta,
  run_agent,
  saved,
  say,
  serve,
  transcript
} from "./fakes.ts"
import { cli_layer, in_tmp, login, new_config } from "./headless.ts"
import { Driver, wait_until } from "./repl_driver.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-providers-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const ANTHROPIC_KEY = { FH_ANTHROPIC_KEY: "sk-ant-test" }

const anthropic_session = (tmp_path: string, url: string, cfg: Dict = {}) =>
  make_session(tmp_path, url, {
    provider: "anthropic",
    api_key_env: "FH_ANTHROPIC_KEY",
    pricing_per_token: null,
    model: "claude-opus-5-5",
    ...cfg
  })

const run_anthropic = (h: string, srv: FakeAnthropic) => run_agent(h, srv.client, ANTHROPIC_KEY)

const run_clocked = (h: string, srv: FakeAnthropic) =>
  Effect.gen(function*() {
    const [exit] = yield* clocked(Effect.flatMap(Agent.make(h), (agent) => agent.run()))
    if (Exit.isFailure(exit)) throw new Error(`the run failed: ${String(exit.cause)}`)
    return exit.value
  }).pipe(Effect.provide(agent_layer(h, srv.client, ANTHROPIC_KEY)))

const blocks_of = (items: ReadonlyArray<Dict>, role: string) =>
  items.filter((i) => i.role === role && Array.isArray(i.content)).flatMap((i) => i.content as Array<Dict>)

it.effect("test_anthropic_loop_sends_the_documented_request_and_keeps_thinking_verbatim", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([
        [thinking("Check the file first.", "sig-abc"), tool_use("bash", 1, { command: "echo hi" })],
        [text("printed hi")]
      ])
      const h = anthropic_session(tmp_path, srv.url)
      expect(yield* run_anthropic(h, srv)).toBe(0)
      expect(srv.paths[0]!.startsWith("/v1/messages")).toBe(true)
      const hdr = srv.headers[0]!
      expect(hdr["x-api-key"]).toBe("sk-ant-test")
      expect(Object.hasOwn(hdr, "anthropic-beta")).toBe(false)
      const body = srv.requests[0]!
      expect([body.model, body.max_tokens, body.stream]).toEqual(["claude-opus-5-5", 128000, true])
      expect(body.system).toBe(expected_prompt(h, "an image block"))
      expect(body.system).toContain("To view an image, add it as an image block to ")
      expect(body.thinking).toEqual({ type: "adaptive" })
      expect(Object.hasOwn(body, "fallbacks") || Object.hasOwn(body, "tool_choice")).toBe(false)
      expect(body.output_config).toEqual({ effort: "high" })
      expect(body.cache_control).toEqual({ type: "ephemeral" })
      const tools = body.tools as Array<Dict>
      expect(tools.map((t) => t.name)).toEqual(["bash"])
      expect(tools[0]!.eager_input_streaming).toBe(true)
      expect(Object.hasOwn((tools[0]!.input_schema as Dict).properties as Dict, "command")).toBe(true)

      const second = srv.requests[1]!.messages as Array<Dict>
      const assistant = second[1]!
      expect(assistant.role).toBe("assistant")
      const content = assistant.content as Array<Dict>
      expect(content[0]).toEqual({ type: "thinking", thinking: "Check the file first.", signature: "sig-abc" })
      expect(content[1]!.type).toBe("tool_use")
      expect(content[1]!.input).toEqual({ command: "echo hi" })
      const result = (second[2]!.content as Array<Dict>)[0]!
      expect([result.type, result.tool_use_id]).toEqual(["tool_result", "toolu_bash_1"])
      expect(result.content).toContain("hi")
      expect(second[3]!.role).toBe("system")
      expect((second[3]!.content as string).startsWith("[harness] turn 1")).toBe(true)
      expect((second[0]!.content as Array<Dict>).at(-1)!.cache_control).toEqual({ type: "ephemeral" })
      expect(JSON.stringify(transcript(h))).not.toContain("cache_control")
      const m = meta(h)
      expect([m.status, m.finish_summary]).toEqual(["done", "printed hi"])
      expect([m.input_tokens, m.cached_tokens, m.cache_write_tokens]).toEqual([2 * 1000, 2 * 850, 2 * 50])
      const expected = 2 * (100 * 4 + 850 * 0.20 + 50 * 5 + 40 * 20) / 1e6
      expect(Math.abs((m.cost_usd as number) / expected - 1)).toBeLessThan(1e-6)
    })
  ))

it.effect("test_rejected_effort_preserves_the_selection_and_earlier_thinking", () =>
  Effect.forEach([
    "output_config.effort: unsupported value xhigh for adaptive thinking",
    "reasoning_effort does not support xhigh with this model"
  ], (message) =>
    temporary((tmp_path) =>
      Effect.gen(function*() {
        const srv = new FakeAnthropic([
          [thinking("Keep this reasoning.", "valid-sig"), tool_use("bash", 1, { command: "true" })],
          ["error", 400, { error: { type: "invalid_request_error", message } }]
        ])
        const h = anthropic_session(tmp_path, srv.url, { reasoning_effort: "xhigh" })
        expect(yield* run_anthropic(h, srv)).not.toBe(0)
        expect(srv.requests.length).toBe(2)
        expect(srv.requests.every((body) => (body.output_config as Dict).effort === "xhigh")).toBe(true)
        expect(JSON.parse(readFileSync(join(h, "config.json"), "utf8")).reasoning_effort).toBe("xhigh")
        expect(blocks_of(transcript(h), "assistant")).toContainEqual(thinking("Keep this reasoning.", "valid-sig"))
        expect(meta(h).finish_summary).toContain(message)
      })
    ), { discard: true }))

it.effect("test_a_rejected_thinking_signature_is_stripped_and_the_turn_retried", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const reject_thinking = (body: Dict): AnthropicEntry =>
        blocks_of(body.messages as Array<Dict>, "assistant").some((b) => b.type === "thinking")
          ? ["error", 400, {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "messages.1.content.0: Invalid `signature` in `thinking` block."
            }
          }]
          : [text("recovered")]
      const srv = new FakeAnthropic([
        [thinking("t", "bad"), tool_use("bash", 1, { command: "true" })],
        reject_thinking,
        reject_thinking
      ])
      const h = anthropic_session(tmp_path, srv.url)
      expect(yield* run_clocked(h, srv)).toBe(0)
      expect(srv.requests.length).toBe(3)
      expect(meta(h).status).toBe("done")
      expect(transcript(h).flatMap((i) => Array.isArray(i.content) ? i.content as Array<Dict> : [])
        .some((b) => b.type === "thinking")).toBe(false)
    })
  ))

it.effect("test_overloaded_and_rate_limited_calls_are_retried", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([
        ["error", 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }],
        ["error", 429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }],
        [text("ok")]
      ])
      const h = anthropic_session(tmp_path, srv.url)
      expect(yield* run_clocked(h, srv)).toBe(0)
      expect(srv.requests.length).toBe(3)
      expect(meta(h).throttle_waits).toBe(2)
    })
  ))

it.effect("test_a_tool_call_cut_off_by_max_tokens_is_not_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([
        [[tool_use("bash", 1, { command: "touch should-not-exist" })], "max_tokens"],
        [text("ok")]
      ])
      const h = anthropic_session(tmp_path, srv.url)
      expect(yield* run_anthropic(h, srv)).toBe(0)
      expect(existsSync(join(tmp_path, "work", "should-not-exist"))).toBe(false)
      const result = ((srv.requests[1]!.messages as Array<Dict>)[2]!.content as Array<Dict>)[0]!
      expect(result.content).toContain("cut off")
      expect(result.content).toContain("not run")
    })
  ))

it.effect("test_a_refusal_ends_the_interactive_turn_with_an_explanation", () =>
  temporary((tmp_path) => {
    const srv = new FakeAnthropic([[[], "refusal"]])
    const h = anthropic_session(tmp_path, srv.url, { model: "claude-opus-4-8" })
    return Effect.gen(function*() {
      const agent = yield* Agent.make(h)
      yield* agent.start()
      const [status, reply] = yield* agent.submit("hello")
      expect(status).toBe("stopped_refusal")
      expect(reply).toContain("declined")
    }).pipe(Effect.provide(agent_layer(h, srv.client, ANTHROPIC_KEY)))
  }))

it.effect("test_a_refusal_stops_the_run_and_nothing_from_it_is_kept_or_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const cyber: AnthropicEntry = [
        [tool_use("bash", 1, { command: "touch refused" })],
        "refusal",
        { type: "refusal", category: "cyber" }
      ]
      const srv = new FakeAnthropic([[tool_use("bash", 0, { command: "true" })], cyber, [text("never asked")]])
      const h = anthropic_session(tmp_path, srv.url, { model: "my-gateway-claude-opus-5-5" })
      expect(yield* run_anthropic(h, srv)).toBe(0)
      expect(srv.requests.map((r) => r.model)).toEqual(Array(2).fill("my-gateway-claude-opus-5-5"))
      expect(existsSync(join(tmp_path, "work", "refused"))).toBe(false)
      expect(JSON.stringify(transcript(h))).not.toContain("touch refused")
      const m = meta(h)
      expect(m.status).toBe("stopped_refusal")
      expect(m).not.toHaveProperty("claude_refusal_fallback")
    })
  ))

it.effect("test_anthropic_without_a_key_says_which_variable_to_set", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([])
      const h = make_session(tmp_path, "http://127.0.0.1:1", {
        provider: "anthropic",
        model: "claude-opus-5-5",
        api_key_env: "FH_ANTHROPIC_KEY"
      })
      expect(yield* run_agent(h, srv.client)).toBe(1)
      expect(meta(h).finish_summary).toContain("FH_ANTHROPIC_KEY")
      expect(srv.requests.length).toBe(0)
    })
  ))

it("test_anthropic_transcript_helpers", () => {
  const p = new providers.Anthropic()
  const msg = p.user([
    { type: "input_text", text: "look" },
    { type: "input_image", image_url: "data:image/png;base64,QUJD" }
  ])
  expect(msg).toEqual({
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }
    ]
  })
  const items: Array<Dict> = [
    msg,
    {
      role: "assistant",
      content: [thinking("x", "s"), tool_use("bash", 1, { command: "a" }), tool_use("bash", 2, { command: "b" })]
    },
    p.tool_result("toolu_bash_1", "ok"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [(msg.content as Array<Dict>)[1]] }] }
  ]
  expect(p.open_calls(items)).toEqual(["toolu_bash_2"])
  expect(p.strip_images(items)).toBe(2)
  expect(dumps(items)).not.toContain("\"type\": \"image\"")
  expect(p.strip_reasoning(items)).toBe(1)
  expect((items[1]!.content as Array<Dict>).every((b) => b.type !== "thinking")).toBe(true)
  const agent = (model: string, items: Array<Dict> = []) => ({
    cfg: { model, reasoning_effort: "high" } as Dict,
    prompt: "p",
    items: [...items],
    tools: [] as Array<Dict>
  })
  const haiku = anthropic_params(agent("claude-haiku-4-5"))
  expect(["thinking", "output_config", "betas"].some((key) => Object.hasOwn(haiku, key))).toBe(false)
  expect(haiku.max_tokens).toBe(64000)
  const a = agent("claude-opus-5-5", [{ role: "user", content: "hi" }])
  p.add_note(a, "one")
  p.add_note(a, "two")
  expect(a.items.slice(1)).toEqual([{ role: "system", content: "one\ntwo" }])
  const s5 = agent("claude-sonnet-5", [{ role: "user", content: "hi" }, { role: "system", content: "old" }])
  p.add_note(s5, "three")
  expect(s5.items.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "three" }] })
  expect((anthropic_params(s5).messages as Array<Dict>)[1]).toEqual({ role: "user", content: "old" })
  const o = agent("claude-opus-5-5", [
    { role: "user", content: "hi" },
    { role: "system", content: "status" },
    { role: "user", content: "next" },
    { role: "system", content: "last" }
  ])
  const sent = anthropic_params(o).messages as Array<Dict>
  expect(sent.map((m) => m.role)).toEqual(["user", "user", "user", "system"])
  expect(o.items[1]!.role).toBe("system")
  o.items.push({ role: "assistant", content: [{ type: "text", text: "ok" }] })
  expect((anthropic_params(o).messages as Array<Dict>)[3]!.role).toBe("system")
  const calls: Array<Dict> = [
    { role: "user", content: "go" },
    { role: "assistant", content: [tool_use("bash", 1, { command: "a" })] },
    { role: "system", content: "status" }
  ]
  expect(p.pair_calls(calls, "none")).toBe(1)
  expect(p.pair_calls(calls, "none")).toBe(0)
  expect(calls[2]).toEqual({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_bash_1", content: "none", is_error: true }]
  })
  const msgs: Array<Dict> = [
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [thinking("t", "s")] },
    { role: "user", content: [{ type: "text", text: "b" }] },
    { role: "user", content: [{ type: "text", text: "c" }] }
  ]
  expect(providers.Anthropic.cache_points([2, 3, 4], msgs)).toEqual([0, 2])
})

const strict_pairing = (reply: AnthropicEntry) => (body: Dict): AnthropicEntry => {
  const msgs = body.messages as Array<Dict>
  for (const [i, m] of msgs.entries()) {
    const calls = m.role === "assistant" && Array.isArray(m.content)
      ? (m.content as Array<Dict>).filter((b) => b.type === "tool_use").map((b) => b.id)
      : []
    const next = msgs[i + 1]
    const after = next !== undefined && next.role === "user" ? next.content as Array<unknown> : []
    const answered = new Set(
      after.filter((b): b is Dict => isDict(b) && b.type === "tool_result").map((b) => b.tool_use_id)
    )
    const missing = calls.filter((c) => !answered.has(c))
    if (missing.length > 0) {
      return ["error", 400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `messages.${i + 1}: \`tool_use\` ids were found without \`tool_result\` blocks ` +
            `immediately after: ${missing.join(", ")}. Each \`tool_use\` block must have a ` +
            "corresponding `tool_result` block in the next message."
        }
      }]
    }
  }
  return reply
}

const result_ids = (message: Dict) =>
  (message.content as Array<Dict>).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)

it.effect("test_anthropic_parallel_tool_results_go_out_in_one_message", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([
        [tool_use("bash", 1, { command: "echo one" }), tool_use("bash", 2, { command: "echo two" })],
        strict_pairing([text("both ran")])
      ])
      const h = anthropic_session(tmp_path, srv.url, { model: "deepseek-v4-pro", status_line: false })
      expect(yield* run_anthropic(h, srv)).toBe(0)
      expect(srv.requests.length).toBe(2)
      expect(meta(h).finish_summary).toBe("both ran")
      const sent = srv.requests[1]!.messages as Array<Dict>
      const at = sent.findIndex((m) => m.role === "assistant")
      expect(result_ids(sent[at + 1]!)).toEqual(["toolu_bash_1", "toolu_bash_2"])
      expect(transcript(h).filter((m) => m.role === "user" && result_ids(m).length > 0).map(result_ids)).toEqual([
        ["toolu_bash_1"],
        ["toolu_bash_2"]
      ])
    })
  ))

const resume_anthropic = (h: string, srv: FakeAnthropic, items: ReadonlyArray<Dict>) =>
  Effect.gen(function*() {
    yield* Effect.gen(function*() {
      const agent = yield* Agent.make(h)
      yield* agent.start()
      agent.items.push(...items)
      yield* agent.save_transcript()
      yield* agent.save_meta()
    }).pipe(Effect.provide(agent_layer(h, srv.client, ANTHROPIC_KEY)))
    return yield* run_anthropic(h, srv)
  })

it.effect("test_anthropic_session_stuck_on_split_tool_results_continues", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([strict_pairing([text("back")])])
      const result = (n: number, content: string) => ({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `toolu_bash_${n}`, content }]
      })
      const stuck = [
        { role: "assistant", content: [tool_use("bash", 1, { command: "a" }), tool_use("bash", 2, { command: "b" })] },
        result(1, "a"),
        result(2, "b"),
        { role: "user", content: [text("go on")] }
      ]
      const h = anthropic_session(tmp_path, srv.url, { model: "deepseek-v4-pro", status_line: false })
      expect(yield* resume_anthropic(h, srv, stuck)).toBe(0)
      expect(srv.requests.length).toBe(1)
      expect(meta(h).finish_summary).toBe("back")
    })
  ))

it.effect("test_anthropic_result_added_after_a_crash_joins_the_ones_already_there", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([strict_pairing([text("resumed")])])
      const crashed = [
        { role: "assistant", content: [tool_use("bash", 1, { command: "a" }), tool_use("bash", 2, { command: "b" })] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bash_1", content: "a" }] }
      ]
      const h = anthropic_session(tmp_path, srv.url, { model: "deepseek-v4-pro", status_line: false })
      expect(yield* resume_anthropic(h, srv, crashed)).toBe(0)
      expect(srv.requests.length).toBe(1)
      expect(meta(h).finish_summary).toBe("resumed")
      const sent = srv.requests[0]!.messages as Array<Dict>
      const at = sent.findIndex((m) => m.role === "assistant")
      expect(result_ids(sent[at + 1]!).toSorted()).toEqual(["toolu_bash_1", "toolu_bash_2"])
    })
  ))

it("test_anthropic_joins_only_messages_made_of_tool_results", () => {
  const result = (n: number) => ({ type: "tool_result", tool_use_id: `toolu_bash_${n}`, content: String(n) })
  const items: Array<Dict> = [
    { role: "user", content: [text("task")] },
    { role: "user", content: [text("more")] },
    { role: "assistant", content: [1, 2, 3].map((n) => tool_use("bash", n, { command: "x" })) },
    { role: "user", content: [result(1)] },
    { role: "user", content: [result(2)] },
    { role: "user", content: [result(3), text("a note the model wrote next to its result")] },
    { role: "user", content: [text("status")] }
  ]
  const before = dumps(items)
  const agent = { items, cfg: { model: "claude-opus-5-5", workdir: "/tmp" }, prompt: "p", tools: [] }
  const sent = anthropic_params(agent).messages as Array<Dict>
  expect(sent.map((m) => (m.content as Array<Dict>).length)).toEqual([1, 1, 3, 2, 2, 1])
  expect(sent[3]!.content).toEqual([result(1), result(2)])
  expect(sent[4]).toEqual(items[5])
  expect(dumps(items)).toBe(before)
})

const send_agent = (cfg: Dict): providers.SendAgent => ({
  cfg: { model: "claude-opus-5-5", ...cfg },
  prompt: "p",
  items: [{ role: "user", content: [text("hi")] }],
  tools: [],
  meta: {},
  user_agent: "freehand/test",
  _no_stream_options: false,
  _response_started: false,
  _last_transport: null,
  _steer: null,
  request_ends: [],
  sending: () => Effect.void,
  fallback_http: () => Effect.void,
  account: () => Effect.void,
  _on_stream: () => {}
})

const send_services = Layer.merge(FileSystem.layerNoop({}), Digest.layerWebCrypto)

const replying = (status: number, body: string, headers: Record<string, string> = {}) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status, headers })))
  )

const send_failure = (client: HttpClient.HttpClient, token: string | null = "sk-ant-test", cfg: Dict = {}) =>
  Effect.flip(new providers.Anthropic().send(send_agent(cfg), token, "")).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.provide(send_services)
  )

it.effect("an Anthropic request without a key is refused before it is sent, naming the variable to set", () =>
  Effect.gen(function*() {
    const srv = new FakeAnthropic([])
    const named = yield* send_failure(srv.client, null, { api_key_env: "FH_ANTHROPIC_KEY" })
    const unnamed = yield* send_failure(srv.client, null, { api_base: "https://gateway.invalid" })
    const need = "name the variable that holds the key for this address (\"api_key_env\")"
    expect([named, unnamed].map((e) => e._tag === "HTTPStatusError" && [e.status, e.body])).toEqual([
      [401, dumps({ error: { type: "authentication_error", message: "set FH_ANTHROPIC_KEY" } })],
      [401, dumps({ error: { type: "authentication_error", message: need } })]
    ])
    expect(srv.requests).toEqual([])
  }))

it.effect("an Anthropic error reply becomes the status and body the SDK reported", () =>
  Effect.gen(function*() {
    const json = "{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}"
    const cases = [
      [replying(529, ` ${json}\n`, { "retry-after": "7" }), 529, dumps(JSON.parse(json)), 7],
      [replying(502, "bad gateway\n"), 502, "bad gateway", null],
      [replying(500, ""), 500, "Error code: 500", null],
      [replying(400, "\"\""), 400, "Error code: 400 - ", null],
      [replying(503, "17"), 503, "17", null]
    ] as const
    for (const [client, status, body, retry_after] of cases) {
      const error = yield* send_failure(client)
      expect(error._tag === "HTTPStatusError" && [error.status, error.body, error.retry_after]).toEqual([
        status,
        body,
        retry_after
      ])
    }
    const start = dumps({
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", model: "x", content: [], usage: {} }
    })
    const streamed = yield* send_failure(replying(
      200,
      `event: message_start\ndata: ${start}\n\nevent: error\ndata: ${json}\n\n`,
      { "content-type": "text/event-stream" }
    ))
    expect(streamed._tag === "HTTPStatusError" && [streamed.status, streamed.body]).toEqual([
      200,
      dumps(JSON.parse(json))
    ])
    const cut = yield* send_failure(replying(200, `event: message_start\ndata: ${start}\n\n`))
    expect(cut).toEqual(new providers.StreamInterrupted({
      message: "the stream ended before message_stop (no stop_reason)"
    }))
  }))

it.effect("Claude on Vertex AI is reached with a bearer token, the model in the path and the version in the body", () =>
  Effect.gen(function*() {
    const srv = new FakeAnthropic([[text("vertex ok")]])
    const base = "https://aiplatform.googleapis.com/v1/projects/p-1/locations/global"
    const resp = yield* new providers.Anthropic().send(send_agent({ auth: "google", api_base: base }), "ya29.x", "")
      .pipe(Effect.provideService(HttpClient.HttpClient, srv.client), Effect.provide(send_services))
    expect(resp.output).toEqual([{ text: "vertex ok", type: "text" }])
    expect(srv.paths).toEqual([
      "/v1/projects/p-1/locations/global/publishers/anthropic/models/claude-opus-5-5:streamRawPredict"
    ])
    const headers = srv.headers[0]!
    expect(headers.authorization).toBe("Bearer ya29.x")
    expect(["x-api-key", "anthropic-version"].some((name) => Object.hasOwn(headers, name))).toBe(false)
    const raw = new TextDecoder().decode(srv.raw_bodies[0]!)
    expect(Object.hasOwn(srv.requests[0]!, "model")).toBe(false)
    expect(raw.endsWith(",\"stream\":true,\"anthropic_version\":\"vertex-2023-10-16\"}")).toBe(true)
    const elsewhere = yield* Effect.exit(
      new providers.Anthropic().send(send_agent({ auth: "google", api_base: "https://example.com/v1" }), "t", "")
        .pipe(Effect.provideService(HttpClient.HttpClient, srv.client), Effect.provide(send_services))
    )
    expect(Exit.isFailure(elsewhere) && Cause.pretty(elsewhere.cause)).toContain(
      "https://example.com/v1 is not a Vertex AI address like"
    )
  }))

it.effect("headers named in ANTHROPIC_CUSTOM_HEADERS go out with every Anthropic request", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([[text("ok")]])
      const h = anthropic_session(tmp_path, srv.url)
      const custom = " X-Gateway-Team : team-a \nanthropic-version: 2099-01-01\nnot a header\n"
      expect(yield* run_agent(h, srv.client, { ...ANTHROPIC_KEY, ANTHROPIC_CUSTOM_HEADERS: custom })).toBe(0)
      const headers = srv.headers[0]!
      expect([headers["x-gateway-team"], headers["anthropic-version"]]).toEqual(["team-a", "2099-01-01"])
      expect(Object.keys(headers).some((name) => name.startsWith("not a header"))).toBe(false)
    })
  ))

it.effect("the Anthropic event stream is read as the SDK reads it, however the bytes are split", () =>
  Effect.gen(function*() {
    const raw = new TextEncoder().encode(
      "event: a\rdata: 1\r\revent: b\r\ndata: 2\r\n\r\n: c\nevent: only\n\ndata: lonely\n\n" +
        "event: m\ndata: x\ndata:y\n\nevent: tail\ndata: 3"
    )
    const expected = [["a", "1"], ["b", "2"], ["only", ""], [null, "lonely"], ["m", "x\ny"]]
    for (const size of [1, 2, 3, 7, raw.length]) {
      const chunks: Array<Uint8Array> = []
      for (let at = 0; at < raw.length; at += size) chunks.push(raw.slice(at, at + size))
      const events = yield* Stream.runCollect(providers.sdk_sse(Stream.fromIterable(chunks)))
      expect(Array.from(events)).toEqual(expected)
    }
  }))

it("a tool input streamed in pieces is read as the SDK's partial JSON parser reads it", () => {
  const partial = [
    ["{", {}],
    ["{\"a", {}],
    ["{\"a\": ", {}],
    ["{\"a\": \"x", {}],
    ["{\"a\": \"x\"", { a: "x" }],
    ["{\"a\": \"x\",", { a: "x" }],
    ["{\"a\": 12.", {}],
    ["{\"a\": 1", { a: 1 }],
    ["{\"a\": nul", {}],
    ["{\"a\": [1, \"x", { a: [1] }],
    ["{\"a\": {\"b\": \"c", { a: {} }],
    ["{\"a\": [1 2], \"b\": 3}", { a: [1] }],
    ["{\"a\": 1.5x}", { a: 1.5 }],
    ["{\"a\": 1}x", { a: 1 }],
    ["[1,", [1]]
  ] as const
  for (const [input, value] of partial) expect(JSON.parse(dumps(providers.partial_json(input)))).toEqual(value)
  const trailing = [
    ["{\"a\": \"x", { a: "x" }],
    ["{\"a\": {\"b\": \"c", { a: { b: "c" } }],
    ["{\"a\": \"x\\", { a: "x" }],
    ["{\"a\": \"\\u12", { a: "" }],
    ["[\"a\\u00e9b", ["a\u00e9b"]],
    ["\"\\ud83d", ""],
    ["{\"a", {}]
  ] as const
  for (const [input, value] of trailing) expect(providers.partial_json(input, true)).toEqual(value)
  const errors = [
    ["", "EOF while parsing a value at line 1 column 0"],
    ["{\"a\": 1,}", "trailing comma at line 1 column 9"],
    ["x", "expected value at line 1 column 1"],
    ["{\"a\" 1}", "expected `:` at line 1 column 6"],
    ["{1}", "key must be a string at line 1 column 2"],
    ["{\"a\": tx}", "expected ident at line 1 column 8"],
    ["{\"a\": 01}", "invalid number at line 1 column 8"],
    ["{\n\"a\": x}", "expected value at line 2 column 6"],
    ["{\"a\": \"\\q\"}", "invalid escape at line 1 column 9"],
    ["\"abc", "EOF while parsing a string at line 1 column 4"]
  ] as const
  for (const [input, message] of errors) expect(() => providers.partial_json(input)).toThrow(message)
})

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

it("test_transcripts_convert_between_responses_and_messages", () => {
  const img = "data:image/png;base64,QUJD"
  const responses: Array<Dict> = [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: img }]
    },
    { type: "reasoning", id: "rs_1", encrypted_content: "enc", summary: [] },
    { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "Checking." }] },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "{\"command\": \"ls\"}" },
    { type: "function_call_output", call_id: "call_1", output: "a.txt\n[exit 0, 0.0s]" },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "[harness] turn 1" }] }
  ]
  const claude = providers.convert(responses, providers.RESPONSES, providers.ANTHROPIC)!
  expect(claude).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }
      ]
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking." },
        { type: "tool_use", id: "call_1", name: "bash", input: { command: "ls" } }
      ]
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a.txt\n[exit 0, 0.0s]" }] },
    { role: "system", content: "[harness] turn 1" }
  ])
  ;(claude[1]!.content as Array<Dict>).unshift(thinking("hmm", "sig"))
  const back = providers.convert(claude, providers.ANTHROPIC, providers.RESPONSES)!
  expect(back).toEqual([
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: img }]
    },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking." }] },
    { type: "function_call", call_id: "call_1", name: "bash", arguments: "{\"command\": \"ls\"}" },
    { type: "function_call_output", call_id: "call_1", output: "a.txt\n[exit 0, 0.0s]" },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "[harness] turn 1" }] }
  ])
  const chat = providers.convert(back, providers.RESPONSES, providers.CHAT)!
  expect(chat).toEqual([
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: img } }] },
    {
      role: "assistant",
      content: "Checking.",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{\"command\": \"ls\"}" } }]
    },
    { role: "tool", tool_call_id: "call_1", content: "a.txt\n[exit 0, 0.0s]" },
    { role: "user", content: "[harness] turn 1" }
  ])
  expect(providers.convert(chat, providers.CHAT, providers.ANTHROPIC)).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }
      ]
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking." },
        { type: "tool_use", id: "call_1", name: "bash", input: { command: "ls" } }
      ]
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a.txt\n[exit 0, 0.0s]" }] },
    { role: "user", content: [{ type: "text", text: "[harness] turn 1" }] }
  ])
  expect(providers.convert(back, providers.RESPONSES, "unknown")).toBeNull()
})

it("test_to_anthropic_sanitizes_tool_call_ids_that_violate_messages_api_pattern", () => {
  const bad_id = "call_abc|item_xyz_" + "0".repeat(80)
  const items: Array<Dict> = [
    { type: "function_call", call_id: bad_id, name: "bash", arguments: "{\"command\": \"pwd\"}" },
    { type: "function_call_output", call_id: bad_id, output: "/tmp" }
  ]
  const claude = providers.convert(items, providers.RESPONSES, providers.ANTHROPIC)!
  const tid = (claude[0]!.content as Array<Dict>)[0]!.id as string
  expect(tid.length).toBeLessThanOrEqual(64)
  expect(tid).not.toContain("|")
  expect((claude[1]!.content as Array<Dict>)[0]!.tool_use_id).toBe(tid)
})

const journal = (h: string): Array<Dict> =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as Dict
  )

it.effect("a live session switches from GPT to Claude and back, its transcript converted each way", () =>
  temporary((tmp_path) => {
    const gpt = new FakeResponses([[call("bash", 1, { command: "echo hi" })], [say("GPT here.")], [say("GPT again.")]])
    const claude = new FakeAnthropic([[text("Claude here.")]])
    const client = HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, (url.pathname.endsWith("/messages") ? claude : gpt).respond(request, url))
      )
    )
    const gateway = { api_key_env: "GW_KEY", auth: "api_key", accounts: null }
    const h = make_session(tmp_path, gpt.url + "/v1", { model: "gpt-6-astra", ...gateway })
    return Effect.gen(function*() {
      const agent = yield* Agent.make(h)
      yield* agent.start()
      expect(yield* agent.submit("run something")).toEqual(["replied", "GPT here."])
      const edit = { type: "message", role: "user", content: [{ type: "input_text", text: "edited between turns" }] }
      writeFileSync(join(h, "transcript.json"), JSON.stringify({ items: [...transcript(h), edit] }))
      yield* agent.switch_api("claude-opus-5-5", providers.ANTHROPIC, { ...gateway, api_base: claude.url })
      expect(transcript(h).some((i) => i.type === "reasoning" || i.type === "function_call")).toBe(false)
      expect(yield* agent.submit("your turn, Claude")).toEqual(["replied", "Claude here."])
      yield* agent.switch_api("gpt-6-astra", providers.RESPONSES, { api_base: gpt.url + "/v1", ...gateway })
      expect(yield* agent.submit("and GPT again")).toEqual(["replied", "GPT again."])
      expect(agent.cfg.provider).toBe("openai-responses")
      expect(journal(h).filter((r) => r.kind === "api_switch").map((r) => [r.model, r.before, r.after])).toEqual([
        ["claude-opus-5-5", "openai-responses", "anthropic"],
        ["gpt-6-astra", "anthropic", "openai-responses"]
      ])
      const body = claude.requests[0]!
      expect(body.model).toBe("claude-opus-5-5")
      expect(body.system).toContain("add it as an image block to")
      const msgs = body.messages as Array<Dict>
      const tool_uses = blocks_of(msgs, "assistant").filter((b) => b.type === "tool_use")
      expect(tool_uses.map((b) => b.id)).toEqual(["call_bash_1"])
      const sent = dumps(msgs)
      expect(sent).toContain("\"tool_result\"")
      expect(sent).toContain("edited between turns")
      const note = `[harness] the person switched the model from gpt-6-astra to claude-opus-5-5. ` +
        `${join(h, "transcript.json")} was converted to the Anthropic Messages API format; ` +
        "earlier reasoning could not be carried over."
      expect(sent).toContain(dumps(note).slice(1, -1))
      expect(sent).not.toContain("encrypted_content")
      const back = gpt.requests.at(-1)!
      expect(back.instructions).toContain("add it as an input_image part to")
      const input = back.input as Array<Dict>
      expect(input.some((i) => i.type === "function_call" && i.call_id === "call_bash_1")).toBe(true)
      expect(dumps(input)).toContain("Claude here.")
      expect(dumps(input)).toContain("converted to the OpenAI Responses API format")
    }).pipe(Effect.provide(agent_layer(h, client, { GW_KEY: "k" })))
  }))

it.effect("an empty session moves to another API without a note and one without a transcript format is refused", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:9/v1")
    return Effect.gen(function*() {
      const agent = yield* Agent.make(h)
      yield* agent.start()
      yield* agent.switch_api("claude-opus-5-5", providers.ANTHROPIC, { api_base: "http://127.0.0.1:9" })
      expect([agent.provider.name, agent.cfg.model, agent.cfg.api_base]).toEqual([
        "anthropic",
        "claude-opus-5-5",
        "http://127.0.0.1:9"
      ])
      expect(agent.prompt).toContain("add it as an image block to")
      expect(agent.notes).toEqual([])
      expect(existsSync(join(h, "transcript.json"))).toBe(false)
      const refused = yield* Effect.flip(agent.switch_api("other-model", "unknown"))
      expect(refused).toBeInstanceOf(SwitchRefused)
      expect(refused.message).toBe("a session cannot move from anthropic to unknown; start a new one with /new")
      expect([agent.provider.name, agent.cfg.model]).toEqual(["anthropic", "claude-opus-5-5"])
    }).pipe(Effect.provide(agent_layer(h, HttpClient.make(() => Effect.die("no request expected")))))
  }))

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

it.effect("a run from source records the sha256 of the runtime directory's sorted paths and contents", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "done" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const runtime_dir = join(import.meta.dirname, "..", "src", "freehand", "runtime")
      const parts = (readdirSync(runtime_dir, { recursive: true }) as Array<string>).map((name) => name.split(sep))
        .filter((p) => !p.includes("__pycache__") && statSync(join(runtime_dir, ...p)).isFile())
        .sort((a, b) => {
          for (let i = 0; i < Math.min(a.length, b.length); i++) {
            if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1
          }
          return a.length - b.length
        })
      const hash = createHash("sha256")
      for (const p of parts) hash.update(p.join("/")).update(readFileSync(join(runtime_dir, ...p)))
      expect(meta(h).src_hash).toBe(hash.digest("hex"))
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

const cut_before_headers = (
  tmp_path: string,
  session: (url: string) => string,
  env: Record<string, string>,
  saved_as: string | null
) =>
  Effect.scoped(Effect.gen(function*() {
    const arrived = yield* Deferred.make<void>()
    const cut = yield* Deferred.make<void>()
    const server = yield* serve(async (request) => {
      await request.arrayBuffer()
      request.signal.addEventListener("abort", () => Deferred.doneUnsafe(cut, Effect.void))
      Deferred.doneUnsafe(arrived, Effect.void)
      return new Promise<Response>(() => {})
    })
    const h = session(`http://127.0.0.1:${server.port}`)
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
      if (saved_as !== null) expect(saved(h, tmp_path)).toEqual(interrupt_fixture(saved_as))
      expect(meta(h).status).toBe("idle")
    }).pipe(Effect.provide(agent_layer(h, client, env)))
  }))

it.effect("test_cancel_cuts_urllib_and_anthropic_during_ttft_before_headers_arrive", () =>
  Effect.andThen(
    temporary((tmp_path) => cut_before_headers(tmp_path, (url) => chat_session(tmp_path, url), {}, "before_headers")),
    temporary((tmp_path) =>
      cut_before_headers(tmp_path, (url) => anthropic_session(tmp_path, url), ANTHROPIC_KEY, null)
    )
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

const created_config = (tmp_path: string, overrides: Dict | null = null) =>
  Effect.map(
    session.create(tmp_path, { interactive: true, overrides }),
    (d): Dict => JSON.parse(readFileSync(join(d, "config.json"), "utf8"))
  )

it.live("test_sessions_take_defaults_from_their_provider", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* session.save_setting("model", "gpt-6.1-sol")
      yield* session.save_setting("reasoning_effort", "medium")
      const cfg = yield* created_config(tmp_path, { provider: "anthropic" })
      expect([cfg.provider, cfg.model]).toEqual(["anthropic", "claude-opus-5-5"])
      expect([cfg.api_base, cfg.api_key_env]).toEqual(["https://api.anthropic.com", "ANTHROPIC_API_KEY"])
      expect([cfg.context_window, cfg.reasoning_effort]).toEqual([1000000, "medium"])
      const plain = yield* created_config(tmp_path)
      expect([plain.provider, plain.model]).toEqual(["openai-responses", "gpt-6.1-sol"])
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_the_gateway_setting_picks_the_api_from_the_model_name", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const gateway = { api_base: "http://127.0.0.1:4000/v1", api_key_env: "GW_KEY" }
      yield* session.save_setting("gateway", gateway)
      yield* session.save_setting("model", "gw-gpt-6-astra")
      const gpt = yield* created_config(tmp_path)
      expect([gpt.provider, gpt.api_base, gpt.api_key_env, gpt.auth]).toEqual([
        "openai-responses",
        "http://127.0.0.1:4000/v1",
        "GW_KEY",
        "api_key"
      ])
      const claude = yield* created_config(tmp_path, { model: "my-gateway-claude-opus-5-5" })
      expect([claude.provider, claude.api_base, claude.model]).toEqual([
        "anthropic",
        "http://127.0.0.1:4000",
        "my-gateway-claude-opus-5-5"
      ])
      expect(claude.context_window).toBe(1000000)
      const gemini = yield* created_config(tmp_path, { model: "gw-gemini-4-carbon" })
      expect([gemini.provider, gemini.api_base]).toEqual(["openai-chat", "http://127.0.0.1:4000/v1"])
      yield* session.save_setting("gateway", { ...gateway, accounts: { "gw-": "team-a" } })
      const pinned = yield* created_config(tmp_path)
      expect(pinned.model).toBe("gw-gpt-6-astra")
      expect(pinned.accounts).toEqual({ "gw-": "team-a" })
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.effect("test_service_presets_configure_chat_sessions", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const ran = yield* login(tmp_path, "ds-secret-key\n", {}, "deepseek")
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("New sessions use DeepSeek")
      const cfg = yield* new_config(tmp_path).pipe(Effect.provide(cli_layer(tmp_path)))
      expect([cfg.provider, cfg.api_base]).toEqual(["openai-chat", "https://api.deepseek.com/v1"])
      expect([cfg.api_key_env, cfg.model]).toEqual(["DEEPSEEK_API_KEY", "deepseek-v4-pro"])
      expect(cfg.context_window).toBe(1048576)
    })
  ))

it.live("test_model_switches_a_live_session_from_gpt_to_claude_and_back", () =>
  in_tmp((tmp_path) => {
    const gpt = new FakeResponses([[call("bash", 1, { command: "echo hi" })], [say("GPT here.")], [say("GPT again.")]])
    const claude = new FakeAnthropic([[text("Claude here.")]])
    const client = HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(
          request,
          request.method === "GET"
            ? new Response("Unsupported method ('GET')", { status: 501 })
            : (url.pathname.endsWith("/messages") ? claude : gpt).respond(request, url)
        )
      )
    )
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("gateway", {
        api_base: gpt.url + "/v1",
        api_key_env: "GW_KEY",
        anthropic_api_base: claude.url
      })
      yield* session.save_setting("model", "gpt-6-astra")
      yield* session.set_trust(tmp_path, true)
      const d = yield* session.create(tmp_path, { interactive: true })
      const drv = yield* Driver.make(d, tmp_path)
      yield* drv.turn("run something")
      drv.send("/model claude-opus-5-5\r")
      yield* wait_until(() => drv.out.includes("Model: claude-opus-5-5"), "the switch")
      yield* drv.turn("your turn, Claude")
      drv.send("/model gpt-6-astra\r")
      yield* wait_until(() => drv.out.includes("Model: gpt-6-astra"), "the switch back")
      yield* drv.turn("and GPT again")
      yield* drv.quit()
      const body = claude.requests[0]!
      expect(body.model).toBe("claude-opus-5-5")
      expect(body.system).toContain("add it as an image block to")
      const msgs = body.messages as Array<Dict>
      const tool_use = msgs.filter((m) => m.role === "assistant")
        .flatMap((m) => m.content as Array<Dict>).filter((b) => b.type === "tool_use")
      expect(tool_use[0]?.id).toBe("call_bash_1")
      const sent = dumps(msgs)
      expect(sent).toContain("\"tool_result\"")
      expect(sent).toContain("was converted to the Anthropic Messages API format")
      expect(sent).not.toContain("encrypted_content")
      expect(msgs[0]!.type).not.toBe("reasoning")
      const back = gpt.requests.at(-1)!
      expect(back.instructions).toContain("add it as an input_image part to")
      const input = back.input as Array<Dict>
      expect(input.some((i) => i.type === "function_call" && i.call_id === "call_bash_1")).toBe(true)
      expect(dumps(input)).toContain("Claude here.")
      expect(dumps(input)).toContain("converted to the OpenAI Responses API format")
      expect(JSON.parse(readFileSync(join(d, "config.json"), "utf8")).provider).toBe("openai-responses")
      expect((yield* session.load_settings).model).toBe("gpt-6-astra")
      expect(drv.out).toContain("Claude here.")
    })).pipe(Effect.provide(cli_layer(tmp_path, client, { GW_KEY: "k" })))
  }))
