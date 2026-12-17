import { describe, expect, it } from "@effect/vitest"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FiberSet from "effect/FiberSet"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as suggestions from "../src/freehand/suggestions.ts"
import { FakeAnthropic, FakeChat, text, tool_use } from "./fake_providers.ts"
import { call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { call as fetch_api, created, post, type Served, start, wait_until } from "./web.ts"

const manager_at = (path: string, publish: suggestions.Publish = () => {}) =>
  Effect.flatMap(FiberSet.make(), (workers) => suggestions.Suggestions.make(path, publish, workers))

const finished = (manager: suggestions.Suggestions) =>
  Effect.map(wait_until(() => manager.saved.status !== "pending"), () => manager.saved)

const env = { TEST_KEY: "test-key", OPENAI_API_KEY: "sk-test" }

describe("test_one_tool_free_request_uses_public_text_and_never_executes_tools", () => {
  const tool_free = (provider: string, tools: boolean) =>
    in_tmp((tmp_path) => {
      const command = `touch ${join(tmp_path, "MUST_NOT_EXIST")}`
      const question = "Can you add a regression test?"
      const srv = provider === "openai-chat"
        ? new FakeChat([tools ? { tool_calls: [["bash", { command }]] } : { content: question }])
        : provider === "anthropic"
        ? new FakeAnthropic([[tools ? tool_use("bash", 1, { command }) : text(question)]])
        : new FakeResponses([[tools ? call("bash", 1, { command }) : say(question)]])
      return Effect.scoped(Effect.gen(function*() {
        const published: Array<Dict> = []
        const manager = yield* manager_at(join(tmp_path, "suggestion.json"), (r) => published.push(r))
        const cfg: Dict = {
          provider,
          api_base: srv.url,
          api_key_env: "TEST_KEY",
          model: provider === "anthropic" ? "claude-opus-5-5" : "fake",
          progress_updates: true,
          request_extra: { tools: [{ name: "unwanted" }], model: "wrong" }
        }
        const entries = [
          { type: "user", text: "Fix this failure", pictures: ["private image"] },
          { type: "tool", output: "private tool output" },
          { type: "thought", text: "private reasoning" },
          { type: "assistant", text: "Fixed it. I can add a regression test if you like." }
        ]
        yield* manager.request("turn-1", cfg, entries)
        expect(yield* finished(manager)).toEqual({
          turn: "turn-1",
          status: tools ? "empty" : "ready",
          text: tools ? "" : question
        })
        yield* wait_until(() => published.length > 0)
        expect(published).toEqual([manager.saved])
        yield* manager.request("turn-1", cfg, entries)
        const reopened = yield* manager_at(manager.path, (r) => published.push(r))
        expect(yield* reopened.request("turn-1", cfg, entries)).toEqual(manager.saved)
        expect(srv.requests).toHaveLength(1)
        const request = srv.requests[0]!
        expect(request.tools).toEqual([])
        expect(request.model).toBe(cfg.model)
        const wire = JSON.stringify(request)
        expect(wire).toContain("Fix this failure")
        expect(wire).toContain("Fixed it.")
        expect(wire).not.toContain("private")
        expect(wire).not.toContain("## Progress updates")
        expect(existsSync(join(tmp_path, "MUST_NOT_EXIST"))).toBe(false)
        expect(cfg.progress_updates).toBe(true)
        expect((cfg.request_extra as Dict).model).toBe("wrong")
        yield* manager.cancel()
      })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env)))
    })
  for (const tools of [false, true]) {
    for (const provider of ["openai-responses", "openai-chat", "anthropic"]) {
      it.live(`tools=${tools}-provider=${provider}`, () => tool_free(provider, tools))
    }
  }
})

it("test_context_is_bounded_and_only_recent_public_messages_are_sent", () => {
  const entries: Array<Dict> = [{ type: "user", text: "old message" }]
  for (let i = 0; i < 20; i++) entries.push({ type: i % 2 ? "assistant" : "user", text: String(i) + "x".repeat(10000) })
  const packed = suggestions.context([...entries, { type: "tool", text: "private output" }])
  expect(Array.from(packed).length).toBeLessThanOrEqual(suggestions.MAX_CONTEXT_CHARS)
  const n = (JSON.parse(packed) as Array<unknown>).length
  expect(n >= 1 && n <= 8).toBe(true)
  expect(packed).not.toContain("old message")
  expect(packed).not.toContain("private")
})

describe("test_empty_or_malformed_suggestions_are_not_displayed", () => {
  for (const reply of ["", "  ", "x".repeat(161), "one\ntwo", "```bad```", "# Heading", "- Option"]) {
    it(JSON.stringify(reply), () => expect(suggestions.clean(reply)).toBe(""))
  }
})

it.effect("test_pending_on_service_restart_and_cancellation_before_request_do_not_retry", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const path = join(tmp_path, "suggestion.json")
      writeFileSync(path, JSON.stringify({ turn: "one", status: "pending", text: "" }))
      const manager = yield* manager_at(path)
      expect(yield* manager.request("one", {}, [])).toEqual({ turn: "one", status: "cancelled", text: "" })
      yield* manager.cancel("two")
      expect(yield* manager.request("two", {}, [])).toEqual({ turn: "two", status: "cancelled", text: "" })
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_running_request_can_be_cut_and_late_results_are_discarded", () => {
  const cut = (timeout: boolean) =>
    in_tmp((tmp_path) => {
      const fake = new FakeResponses([[say("Too late.")]])
      const started = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()
      const client = HttpClient.make((request, url) =>
        Effect.gen(function*() {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return HttpClientResponse.fromWeb(request, fake.respond(request, url))
        })
      )
      return Effect.scoped(Effect.gen(function*() {
        const manager = yield* manager_at(join(tmp_path, "suggestion.json"))
        manager.timeout_s = timeout ? 0.1 : 10
        yield* manager.request("one", { api_base: "http://127.0.0.1:1", api_key_env: "TEST_KEY" }, [])
        yield* Deferred.await(started)
        if (timeout) yield* wait_until(() => manager.attempt === null || manager.attempt.stopped)
        else yield* manager.cancel("one")
        yield* Deferred.succeed(release, undefined)
        yield* wait_until(() => manager.attempt === null)
        const saved = yield* finished(manager)
        expect(saved.status).toBe("cancelled")
        expect(saved.text).toBeFalsy()
        yield* manager.cancel()
      })).pipe(Effect.provide(cli_layer(tmp_path, client, env)))
    })
  it.live("timeout=False", () => cut(false))
  it.live("timeout=True", () => cut(true))
})

const create = (s: Served, tmp_path: string) =>
  Effect.gen(function*() {
    yield* session.set_trust(tmp_path, true)
    return yield* created(s)
  })

const files = (c: Controller) => [
  readFileSync(join(c.dir, "transcript.json")),
  readFileSync(join(c.dir, ".state", "meta.json"))
]

it.live("test_api_generates_only_after_completed_turn_and_never_changes_agent_context_or_accounting", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("Fixed it. Want a regression test?")], [say("Add a regression test")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("session_titles", "off")
      yield* session.save_setting("api_base", srv.url)
      yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
      const s = yield* start(tmp_path)
      const [sid, c] = yield* create(s, tmp_path)
      yield* c.send("Fix this failure")
      yield* wait_until(() => !c.busy)
      const turn = (yield* c.state()).suggestion_turn as string
      const path = `/api/sessions/${sid}/suggestion`
      expect(turn).toBeTruthy()
      expect((yield* post(s, path, { turn: "wrong" })).data.status).toBe("stale")
      expect((yield* post(s, path, { turn })).data.status).toBe("disabled")
      yield* c.configure("next_question", true)
      const before = files(c)
      yield* c.mine()
      expect((yield* post(s, path, { turn })).status).toBe(200)
      expect((yield* finished(c.suggestions)).text).toBe("Add a regression test")
      expect(files(c)).toEqual(before)
      expect((yield* post(s, path, { turn })).data.text).toBe("Add a regression test")
      expect(srv.requests).toHaveLength(2)
      yield* c.settled
      expect(c.buffer.some((e) => e.type === "suggestion")).toBe(true)
      c.busy = true
      expect((yield* post(s, path, { turn })).data.status).toBe("disabled")
      c.busy = false
      c.emit({ type: "turn_end", status: "error", summary: "failed" })
      expect((yield* post(s, path, { turn })).data.status).toBe("stale")
      expect(srv.requests).toHaveLength(2)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env)))
  }))

it.live("test_failure_is_silent_and_does_not_retry_even_if_model_settings_allow_retries", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeChat([["error", 503, { error: { message: "test unavailable" } }]])
    return Effect.scoped(Effect.gen(function*() {
      const manager = yield* manager_at(join(tmp_path, "suggestion.json"))
      const cfg = {
        provider: "openai-chat",
        model: "fake",
        api_base: srv.url,
        api_key_env: "TEST_KEY",
        request_max_retries: 100,
        stream_max_retries: 100,
        unbounded_connection_retries: true
      }
      yield* manager.request("one", cfg, [])
      expect((yield* finished(manager)).status).toBe("failed")
      expect((yield* manager.request("one", cfg, [])).status).toBe("failed")
      expect(srv.requests).toHaveLength(1)
      yield* manager.cancel()
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env)))
  }))

const workbench = (c: Controller): Dict => JSON.parse(readFileSync(join(c.dir, ".state", "workbench.json"), "utf8"))

it.live("test_enabled_setting_alone_never_starts_a_request_and_stale_events_are_suppressed", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const [, controller] = yield* create(s, tmp_path)
      yield* controller.configure("next_question", true)
      controller.emit({ type: "turn_end", status: "replied", summary: "done" })
      yield* controller.settled
      const turn = (yield* controller.state()).suggestion_turn as string
      expect(turn).toBeTruthy()
      expect(controller.suggestions.saved).toEqual({})
      expect(controller.suggestions.attempt).toBeNull()
      yield* controller.invalidate_suggestion(false)
      controller.publish_suggestion({ turn, status: "ready", text: "Continue" })
      yield* controller.settled
      expect(controller.buffer.some((event) => event.type === "suggestion")).toBe(false)
      expect(workbench(controller).turn_id).toBe(turn)
      yield* controller.invalidate_suggestion()
      expect("turn_id" in workbench(controller)).toBe(false)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_reopened_controller_preserves_completed_turn_and_cached_prediction", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const [, controller] = yield* create(s, tmp_path)
      yield* controller.configure("next_question", true)
      controller.emit({ type: "turn_end", status: "replied", summary: "done" })
      yield* controller.settled
      const turn = (yield* controller.state()).suggestion_turn
      const cached = { turn, status: "ready", text: "Add a regression test" }
      yield* controller.suggestions.save(cached)
      controller.closed = true
      const reopened = yield* Controller.make(controller.dir, controller.cwd)
      expect((yield* reopened.state()).suggestion_turn).toBe(turn)
      expect(yield* reopened.suggest(String(turn))).toEqual(cached)
      expect(reopened.suggestions.attempt).toBeNull()
      yield* reopened.close()
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_setting_defaults_scopes_and_boolean_validation", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      expect(((yield* fetch_api(s, "/api/settings")).data.values as Dict).next_question).toBe(null)
      const [sid, first] = yield* create(s, tmp_path)
      expect((yield* first.state()).next_question).toBeFalsy()
      expect((yield* first.state()).suggestion_turn).toBe(null)
      for (const value of [true, false, null]) {
        const set = yield* post(s, "/api/settings", { key: "next_question", value })
        expect([set.status, (set.data.values as Dict).next_question]).toEqual([200, value])
        const [, controller] = yield* create(s, tmp_path)
        expect((yield* controller.state()).next_question).toBe(value === true)
      }
      expect((yield* first.state()).next_question).toBe(false)
      for (const value of [1, 0, "true", [], {}]) {
        expect((yield* post(s, "/api/settings", { key: "next_question", value })).status).toBe(400)
        expect((yield* post(s, `/api/sessions/${sid}/config`, { key: "next_question", value })).status).toBe(409)
      }
      first.busy = true
      expect((yield* post(s, `/api/sessions/${sid}/config`, { key: "next_question", value: true })).status).toBe(200)
      expect(first.pending).toEqual({ next_question: true })
      expect((yield* first.state()).next_question).toBeFalsy()
      first.busy = false
      yield* first.apply_pending()
      expect((yield* first.state()).next_question).toBe(true)
      expect((yield* session.read_settings).next_question).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path)))))
