import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { FakeAnthropic, text, thinking, tool_use } from "./fake_providers.ts"
import { agent_layer, clocked, make_session, meta, send_json, transcript } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-upstream-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const ran = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (!Exit.isSuccess(exit)) throw new Error("the agent failed")
  return exit.value
}

const run = (h: string) => clocked(Effect.flatMap(runtime.Agent.make(h), (agent) => agent.run()))

const started = (h: string) => Effect.tap(runtime.Agent.make(h), (agent) => agent.start())

const replying = (replies: ReadonlyArray<unknown>) => {
  const requests: Array<Dict> = []
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
      requests.push(JSON.parse(new TextDecoder().decode(raw)))
      return HttpClientResponse.fromWeb(request, send_json(200, replies[requests.length - 1]))
    })
  )
  return { url: "http://127.0.0.1:9", requests, client }
}

const ANTHROPIC_ENV = { FH_ANTHROPIC_KEY: "sk-ant-test" }

const anthropic_session = (tmp_path: string, url: string) =>
  make_session(tmp_path, url, {
    provider: "anthropic",
    api_key_env: "FH_ANTHROPIC_KEY",
    model: "claude-opus-5-5",
    pricing_per_token: null
  })

const CHAT_ENV = { FH_CHAT_KEY: "k" }

const chat_session = (tmp_path: string, url: string) =>
  make_session(tmp_path, url, {
    provider: "openai-chat",
    api_base: url + "/v1",
    api_key_env: "FH_CHAT_KEY",
    model: "some-model"
  })

it.effect("test_a_claude_stream_cut_before_message_stop_is_retried_not_kept", () =>
  temporary((tmp_path) => {
    const srv = new FakeAnthropic([["cut", [thinking("I'm thinking through how to", "")]], [text("Done."), text("ok")]])
    const h = anthropic_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const [exit] = yield* run(h)
      expect(ran(exit)).toBe(0)
      expect(srv.requests.length).toBe(2)
      expect(meta(h).status).toBe("done")
      const blocks = transcript(h).flatMap((i) => Array.isArray(i.content) ? i.content as Array<Dict> : [])
      expect(blocks.some((b) => b.type === "thinking")).toBe(false)
      const messages = srv.requests[1]!.messages as Array<Dict>
      expect(messages.every((m) => m.role !== "assistant" || (m.content as Array<unknown>).length > 0)).toBe(true)
    }).pipe(Effect.provide(agent_layer(h, srv.client, ANTHROPIC_ENV)))
  }))

it.effect("test_claude_requests_leave_out_what_the_api_rejects", () =>
  temporary((tmp_path) => {
    const h = anthropic_session(tmp_path, "http://127.0.0.1:9")
    return Effect.gen(function*() {
      const agent = yield* started(h)
      agent.items = [
        { role: "user", content: [text("task")] },
        { role: "assistant", content: [thinking("plan", "sig-1"), tool_use("bash", 1, { command: "ls" })] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bash_1", content: "a" }] },
        { role: "system", content: "[harness] turn 1" },
        { role: "assistant", content: [thinking("I'm thinking through", "")] },
        { role: "user", content: [text("[harness] turn 2")] },
        { role: "user", content: [text(""), text("continue")] },
        { role: "assistant", content: [{ type: "redacted_thinking", data: "" }, text("")] },
        { role: "user", content: [] },
        { role: "user", content: [text("continue")] }
      ]
      const sent = (yield* new providers.Anthropic().params(agent)).messages as Array<Dict>
      expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "user", "user", "user"])
      expect(sent[3]).toEqual({ role: "user", content: "[harness] turn 1" })
      expect(sent[5]!.content).toEqual([text("continue")])
      const blocks = sent.flatMap((m) => Array.isArray(m.content) ? m.content as Array<Dict> : [])
      expect(blocks.some((b) =>
        (b.type === "thinking" || b.type === "redacted_thinking") && !(b.signature || b.data)
      )).toBe(false)
      expect(blocks.some((b) => b.type === "text" && !b.text)).toBe(false)
      expect(agent.items[4]!.content).toEqual([thinking("I'm thinking through", "")])
    }).pipe(Effect.provide(agent_layer(h, replying([]).client, ANTHROPIC_ENV)))
  }))

const finished = (k: number) => ({
  id: `resp${k}`,
  status: "completed",
  model: "fake",
  output: [{
    type: "message",
    id: `msg${k}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }]
  }],
  usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5 }
})

it.effect("test_responses_200_bodies_that_are_not_a_finished_response_are_retried", () =>
  temporary((tmp_path) => {
    const srv = replying([
      { error: { code: "server_error", message: "upstream failed" } },
      { id: "resp1", status: "in_progress", output: [] },
      ["not", "a", "response"],
      finished(3)
    ])
    const h = make_session(tmp_path, srv.url, { stream: false })
    return Effect.gen(function*() {
      const [exit] = yield* run(h)
      expect(ran(exit)).toBe(0)
      expect(srv.requests.length).toBe(4)
      expect(meta(h).status).toBe("done")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_responses_requests_leave_out_reasoning_that_cannot_verify", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:9")
    return Effect.gen(function*() {
      const agent = yield* started(h)
      agent.items = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
        { type: "reasoning", id: "rs1", summary: [], encrypted_content: "enc" },
        { type: "reasoning", id: "rs2", summary: [] },
        { type: "reasoning", summary: [], encrypted_content: "" }
      ]
      const sent = new providers.Responses().body(agent, false).input as Array<Dict>
      expect(sent.filter((i) => i.type === "reasoning").map((i) => i.encrypted_content)).toEqual(["enc"])
      expect(agent.items.length).toBe(4)
    }).pipe(Effect.provide(agent_layer(h, replying([]).client)))
  }))

it.effect("test_chat_json_replies_that_are_not_finished_are_retried", () =>
  temporary((tmp_path) => {
    const done = {
      model: "m",
      usage: { prompt_tokens: 10, completion_tokens: 2 },
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }]
    }
    const srv = replying([
      { error: "upstream timed out" },
      { model: "m", choices: [{ index: 0, finish_reason: null, message: { role: "assistant", content: "partial" } }] },
      { model: "m", choices: [] },
      done
    ])
    const h = chat_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const [exit] = yield* run(h)
      expect(ran(exit)).toBe(0)
      expect(srv.requests.length).toBe(4)
      expect(meta(h).status).toBe("done")
      expect(transcript(h).some((i) => dumps(i).includes("partial"))).toBe(false)
    }).pipe(Effect.provide(agent_layer(h, srv.client, CHAT_ENV)))
  }))

it.effect("test_chat_requests_leave_out_empty_assistant_messages", () =>
  temporary((tmp_path) => {
    const h = chat_session(tmp_path, "http://127.0.0.1:9")
    return Effect.gen(function*() {
      const agent = yield* started(h)
      agent.items = [
        { role: "user", content: "task" },
        { role: "assistant", content: null, reasoning_content: "cut off" },
        { role: "assistant", content: "" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "continue" }
      ]
      const sent = new providers.Chat().body(agent).messages as Array<Dict>
      expect(sent.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"])
      expect(sent[2]!.content).toBe("ok")
    }).pipe(Effect.provide(agent_layer(h, replying([]).client, CHAT_ENV)))
  }))
