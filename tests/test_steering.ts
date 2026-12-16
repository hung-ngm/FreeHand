import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { FakeResponsesWS } from "./fake_ws.ts"
import { agent_layer, call, make_session, say, transcript } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-steering-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const steerable_agent = (h: string) =>
  Effect.gen(function*() {
    const agent = yield* runtime.Agent.make(h)
    yield* agent.start()
    agent.steerable = true
    return agent
  })

const run_and_steer = (agent: runtime.Agent, srv: FakeResponsesWS, text: string, message: string) =>
  Effect.gen(function*() {
    const turn = yield* Effect.forkChild(agent.submit(text))
    yield* srv.holding.await
    yield* agent.queue_message(message)
    return yield* Fiber.join(turn)
  })

const with_fake = <A, E>(
  tmp_path: string,
  srv: FakeResponsesWS,
  config: Dict,
  test: (h: string) => Effect.Effect<A, E, runtime.AgentServices>
) => {
  const h = make_session(tmp_path, srv.url, { mid_turn_steering: true, ...config })
  return Effect.provide(test(h), agent_layer(h, srv.client, {}, srv.dialer))
}

const journal = (h: string): Array<Dict> =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))

it.effect("test_a_message_sent_while_the_model_writes_steers_the_running_response", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponsesWS([{ output: [say("Half a poem.")], hold: true, continue: [say("Steered.")] }])
    return with_fake(tmp_path, srv, {}, (h) =>
      Effect.gen(function*() {
        const agent = yield* steerable_agent(h)
        const [status, reply] = yield* run_and_steer(agent, srv, "write a poem", "stop, say steered")
        expect(status === "replied" && reply.endsWith("Steered.")).toBe(true)
        expect(srv.creates.length === 1 && srv.steers[0]!.previous_response_id === "resp1").toBe(true)
        expect(srv.steers[0]!.input === "stop, say steered" && !("stream" in srv.creates[0]!)).toBe(true)
        const kinds = transcript(h).filter((i) => i.type === "message" && i.role !== "developer").map((i) => [
          i.type,
          i.role
        ])
        expect(kinds.slice(-3)).toEqual([["message", "assistant"], ["message", "user"], ["message", "assistant"]])
        expect(agent.take_inbox()).toEqual([])
        expect(agent.meta.model_calls).toBe(2)
        expect(journal(h).some((e) => e.kind === "user" && e.steered && e.text === "stop, say steered")).toBe(true)
      }))
  }))

it.effect("test_a_message_steered_at_a_tool_call_waits_for_the_next_call", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponsesWS([
      { output: [call("bash", 1, { command: "echo hi" })], hold: true, continue: null },
      [say("Done, and noted.")]
    ])
    return with_fake(tmp_path, srv, {}, (h) =>
      Effect.gen(function*() {
        const agent = yield* steerable_agent(h)
        const [status, reply] = yield* run_and_steer(agent, srv, "run it", "also note this")
        expect([status, reply]).toEqual(["replied", "Done, and noted."])
        const second = dumps(srv.creates[1]!.input)
        expect(second).toContain("also note this")
        expect(second.indexOf("function_call_output")).toBeLessThan(second.indexOf("also note this"))
        expect(agent.take_inbox()).toEqual([])
      }))
  }))

it.effect("test_a_service_without_websocket_mode_is_used_over_http", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponsesWS([[say("Over HTTP.")], [say("Still HTTP.")]], 404)
    return with_fake(tmp_path, srv, {}, (h) =>
      Effect.gen(function*() {
        const agent = yield* steerable_agent(h)
        expect(yield* agent.submit("hi")).toEqual(["replied", "Over HTTP."])
        expect(yield* agent.submit("again")).toEqual(["replied", "Still HTTP."])
        expect(srv.http.length).toBe(2)
        expect(agent._ws_off).toBe(true)
      }))
  }))

it.effect("test_steering_is_on_by_default_only_for_gpt_6_at_openai_and_an_interface", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "https://api.openai.com/v1", { model: "gpt-6.1-sol" })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      const r = new providers.Responses()
      expect(r.steerable(agent)).toBe(false)
      agent.steerable = true
      expect(r.steerable(agent)).toBe(true)
      agent.cfg.model = "gpt-5.6"
      expect(r.steerable(agent)).toBe(false)
      Object.assign(agent.cfg, { model: "gpt-6.1-sol", api_base: "http://localhost:4000/v1" })
      expect(r.steerable(agent)).toBe(false)
      agent.cfg.mid_turn_steering = true
      expect(r.steerable(agent)).toBe(true)
    }).pipe(Effect.provide(agent_layer(h, new FakeResponsesWS([]).client)))
  }))

it.effect("test_image_messages_wait_whole_and_later_text_does_not_overtake_them", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://unused.invalid/v1")
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      const sent: Array<string> = []
      agent._steer = (text) =>
        Effect.sync(() => {
          sent.push(text)
          return true
        })
      const image = runtime.image_part(Uint8Array.from([0x89, ...new TextEncoder().encode("PNG\r\n\x1a\nqueued")]))!
      expect(image).toEqual({
        type: "input_image",
        image_url: "data:image/png;base64,iVBORw0KGgpxdWV1ZWQ=",
        detail: "auto"
      })
      yield* agent.queue_message("same")
      yield* agent.queue_message("same", [image])
      yield* agent.steered(["same"])
      yield* agent.queue_message("after the screenshot")
      expect(sent).toEqual(["same"])
      expect(agent.take_pending()).toEqual([["same", [image]], ["after the screenshot", []]])
      yield* agent.queue_message("withdraw", [image])
      expect(agent.unqueue("withdraw")).toBe(true)
      expect(agent.take_pending()).toEqual([])
    }).pipe(Effect.provide(agent_layer(h, new FakeResponsesWS([]).client)))
  }))
