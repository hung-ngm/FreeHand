import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { add, fake, in_web, item, listing, post } from "./connections.ts"
import { _dummy_agent, anthropic_params } from "./fake_providers.ts"
import { FakeResponsesWS } from "./fake_ws.ts"
import { agent_layer, FakeResponses, make_session, meta, say, send_json, signed_in_store } from "./fakes.ts"
import { in_tmp } from "./headless.ts"
import { bench_get, bench_post, create, type Served } from "./web.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-tier-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const credential = (h: string, auth: string) =>
  auth === "chatgpt" ? signed_in_store(join(h, "..", "home"), { access: "fixture-plan-token" }) : Effect.void

it("test_responses_tier_is_explicit_and_independent", () => {
  for (const plan of [false, true]) {
    for (
      const tier of [null, "auto", "default", "priority", "flex", "fast", "scale", "ultrafast", "future-tier"]
    ) {
      const agent = _dummy_agent("custom-model")
      Object.assign(agent.cfg, { stream: false, max_output_tokens: 123, request_extra: { service_tier: "ignored" } })
      const original = new providers.Responses().body(agent, plan)
      expect("service_tier" in original).toBe(false)
      agent.cfg.service_tier = tier
      const body = new providers.Responses().body(agent, plan)
      expect(body).toEqual(tier === null ? original : { ...original, service_tier: tier })
      expect(body.model).toBe("custom-model")
      expect(body.reasoning).toEqual({ effort: "high" })
      expect(body.store).toBe(false)
      expect(body.stream).toBe(plan)
      expect("max_output_tokens" in body).toBe(!plan)
    }
  }
})

it("test_other_providers_do_not_take_the_responses_tier", () => {
  const agent = _dummy_agent("claude-opus-5-5")
  const chat = new providers.Chat().body(agent)
  const anthropic = anthropic_params(agent)
  agent.cfg.service_tier = "priority"
  expect(new providers.Chat().body(agent)).toEqual(chat)
  expect(anthropic_params(agent)).toEqual(anthropic)
})

it.effect("test_tier_reaches_the_wire_with_either_credential", () =>
  Effect.forEach(["api_key", "chatgpt"], (auth) =>
    Effect.forEach(["http", "websocket", "fallback"], (transport) =>
      Effect.forEach([null, "priority"], (tier) =>
        temporary((tmp_path) => {
          const http = new FakeResponses([[say("ok")]])
          const ws = new FakeResponsesWS([[say("ok")]], transport === "fallback" ? 404 : null)
          const srv = transport === "http" ? http : ws
          const h = make_session(tmp_path, srv.url, {
            auth,
            service_tier: tier,
            reasoning_effort: "high",
            stream: false,
            mid_turn_steering: transport !== "http",
            max_output_tokens: 123,
            api_key_env: "OPENAI_API_KEY"
          })
          const layer = transport === "http"
            ? agent_layer(h, http.client, { OPENAI_API_KEY: "fixture-api-key" })
            : agent_layer(h, ws.client, { OPENAI_API_KEY: "fixture-api-key" }, ws.dialer)
          return Effect.gen(function*() {
            yield* credential(h, auth)
            const agent = yield* runtime.Agent.make(h)
            yield* agent.start()
            agent.steerable = transport !== "http"
            expect(yield* agent.submit("hello")).toEqual(["replied", "ok"])
            const requests = transport === "http" ? http.requests : transport === "fallback" ? ws.http : ws.creates
            expect(requests.length).toBe(1)
            const body = requests[0]!
            expect("service_tier" in body).toBe(tier !== null)
            if (tier !== null) expect(body.service_tier).toBe(tier)
            expect(body.reasoning).toEqual({ effort: "high" })
            expect(body.model).toBe("fake")
            expect("max_output_tokens" in body).toBe(auth === "api_key")
            expect(body.store).toBe(false)
            expect(agent.meta.auth).toBe(auth)
            if (transport !== "websocket") expect(body.stream).toBe(auth === "chatgpt")
            else expect("stream" in body).toBe(false)
          }).pipe(Effect.provide(layer))
        })
      ))))

it.effect("test_rejected_tier_does_not_retry_downgrade_or_switch_credentials", () =>
  Effect.forEach(["api_key", "chatgpt"], (auth) =>
    temporary((tmp_path) => {
      const requests: Array<Dict> = []
      const headers: Array<string | undefined> = []
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
          requests.push(JSON.parse(new TextDecoder().decode(raw)))
          headers.push(request.headers.authorization)
          return HttpClientResponse.fromWeb(
            request,
            send_json(400, {
              error: {
                type: "invalid_request_error",
                param: "service_tier",
                message: "service_tier priority is not supported"
              }
            })
          )
        })
      )
      const h = make_session(tmp_path, "http://127.0.0.1:9", {
        auth,
        service_tier: "priority",
        api_key_env: "OPENAI_API_KEY"
      })
      return Effect.gen(function*() {
        yield* credential(h, auth)
        const agent = yield* runtime.Agent.make(h)
        expect(yield* agent.run()).not.toBe(0)
        expect(requests.length).toBe(1)
        expect(requests[0]!.service_tier).toBe("priority")
        expect(headers).toEqual(["Bearer " + (auth === "chatgpt" ? "fixture-plan-token" : "fixture-api-key")])
        expect(JSON.parse(readFileSync(join(h, "config.json"), "utf8")).service_tier).toBe("priority")
        expect(meta(h).finish_summary).toContain("service_tier priority is not supported")
      }).pipe(Effect.provide(agent_layer(h, client, { OPENAI_API_KEY: "fixture-api-key" })))
    })))

const web = (body: (s: Served) => Effect.Effect<void, unknown, any>) => () =>
  in_tmp((tmp_path) => in_web(tmp_path, fake(listing()).client, body))

const workbench_create = (s: Served) => create(s)

describe("test_tier_model_overrides_restore_connection_default", () => {
  const overrides = (fallback: string | null) =>
    web((s) =>
      Effect.gen(function*() {
        const cfg = {
          provider: "openai-responses",
          model: "custom-a",
          service_tier: fallback,
          model_options: {
            "custom-a": { service_tier: "default" },
            "custom-b": { service_tier: "flex" },
            "custom-c": { service_tier: null }
          }
        }
        yield* add(s, cfg, { default: true })
        const c = yield* s.hub.controller(yield* workbench_create(s))
        expect(c.agent.cfg.service_tier).toBe("default")
        for (const [model, tier] of [["custom-b", "flex"], ["other", fallback], ["custom-c", fallback],
          ["custom-a", "default"]] as const) {
          yield* c.configure("model", model)
          expect(c.agent.cfg.service_tier ?? null).toBe(tier)
        }
        expect((c.agent.cfg.model_defaults as Dict).service_tier ?? null).toBe(fallback)
      }))
  it.live("default=None", overrides(null))
  it.live("default=priority", overrides("priority"))
})

it.live("test_tier_profiles_and_advanced_clear_do_not_change_existing_session", web((s) =>
  Effect.gen(function*() {
    const a = yield* add(s, { provider: "openai-responses", model: "custom", service_tier: "priority" },
      { default: true }, "A")
    const c = yield* s.hub.controller(yield* workbench_create(s))
    const before = { ...c.agent.cfg }
    const b = yield* add(s, { provider: "openai-responses", model: "custom" }, {}, "B")
    for (const [cid, tier] of [[b, null], [a, "priority"], [b, null], [a, "priority"]] as const) {
      expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(200)
      expect((yield* session.new_config(s.hub.cwd, { interactive: true })).service_tier ?? null).toBe(tier)
    }
    expect(((yield* bench_get(s, "advanced")).data.values as Dict).service_tier).toBe("priority")
    expect((yield* bench_post(s, "advanced", null, { values: { service_tier: null } })).status).toBe(200)
    expect("service_tier" in (yield* session.read_settings)).toBe(false)
    expect("service_tier" in ((yield* item(s, a)).config as Dict)).toBe(false)
    expect(c.agent.cfg).toEqual(before)
    for (const provider of ["anthropic", "openai-chat"]) {
      yield* session.save_setting("service_tier", "priority")
      const cfg = yield* session.new_config(s.hub.cwd, { interactive: true, overrides: { provider } })
      expect("service_tier" in cfg).toBe(false)
    }
  })))

describe("test_invalid_tiers_fail_before_saving", () => {
  const refused = (tier: unknown, override: boolean) =>
    web((s) =>
      Effect.gen(function*() {
        const setting = { service_tier: tier }
        const values: Dict = override ? { model_options: { custom: setting } } : setting
        const before = yield* session.read_settings
        expect((yield* bench_post(s, "advanced", null, { values: { model: "not-saved", ...values } })).status)
          .toBe(400)
        expect((yield* post(s, { name: "Not saved", config: { provider: "openai-responses", ...values } })).status)
          .toBe(400)
        expect(yield* session.read_settings).toEqual(before)
      }))
  const tiers: Array<readonly [string, unknown]> = [["True", true], ["123", 123], ["tier2", []], ["tier3", {}],
    ["", ""], [" priority", " priority"], ["priority\n", "priority\n"], ["tier7", "a".repeat(101)]]
  for (const override of [false, true]) {
    for (const [name, tier] of tiers) {
      it.live(`override=${override ? "True" : "False"}-tier=${name}`, refused(tier, override))
    }
  }
})

it.live("test_future_tier_name_is_not_rewritten", web((s) =>
  Effect.gen(function*() {
    expect((yield* bench_post(s, "advanced", null, { values: { service_tier: "future-tier" } })).status).toBe(200)
    expect((yield* session.new_config(s.hub.cwd, { interactive: false })).service_tier).toBe("future-tier")
  })))
