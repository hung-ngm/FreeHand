import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as connections from "../src/freehand/connections.ts"
import * as copilot from "../src/freehand/runtime/copilot.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { add, type Answer, by_host, fake, in_web, item, post, state } from "./connections.ts"
import { answering } from "./copilot_fakes.ts"
import { signed_in_store } from "./fakes.ts"
import { freehand_home, in_tmp } from "./headless.ts"
import { call, create, type Served } from "./web.ts"

const A_BASE = "https://a.example/v1"
const B_BASE = "https://b.example/v1"
const LISTS = { "a.example": ["claude", "shared"], "b.example": ["deepseek", "shared"] }

const two_connections = (s: Served) =>
  Effect.gen(function*() {
    const a = yield* add(s, { provider: "anthropic", api_base: A_BASE, model: "claude" },
      { key: "fixture-a", default: true }, "A")
    const b = yield* add(s, { provider: "openai-chat", api_base: B_BASE, model: "deepseek", auth: "none" }, {}, "B")
    return [a, b] as const
  })

const served = (
  answer: Answer,
  body: (s: Served, asked: Array<string>, tmp_path: string) => Effect.Effect<void, unknown, any>
) =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(answer)
    return in_web(tmp_path, client, (s) => body(s, asked, tmp_path))
  })

const models = (s: Served, query = "") => call(s, `/api/models${query}`)

it.live("test_models_for_a_saved_connection_equal_a_new_session_after_activation", () =>
  served(by_host(LISTS), (s, asked) =>
    Effect.gen(function*() {
      const [a, b] = yield* two_connections(s)
      let got = yield* models(s, `?connection=${b}`)
      expect(got.status).toBe(200)
      expect([got.data.models, got.data.current]).toEqual([["deepseek", "shared"], "deepseek"])
      expect(asked.at(-1)).toBe(`${B_BASE}/models`)
      expect((yield* post(s, { operation: "activate", id: b })).status).toBe(200)
      const sid = yield* create(s)
      const live = (yield* s.hub.controller(sid)).agent.cfg
      expect([live.connection_id, live.model, live.gateway]).toEqual([b, "deepseek", null])
      expect(got.data.models_scope).toBe(ui.models_scope(live))
      expect(((yield* call(s, `/api/sessions/${sid}`)).data.state as Dict).models_scope).toBe(got.data.models_scope)
      expect((yield* post(s, { operation: "activate", id: a })).status).toBe(200)
      got = yield* models(s, `?connection=${a}`)
      expect([got.status, got.data.models, got.data.current]).toEqual([200, ["claude", "shared"], "claude"])
    })))

it.live("test_unknown_connection_id_is_a_404", () =>
  served(by_host(LISTS), (s) =>
    Effect.gen(function*() {
      yield* two_connections(s)
      const got = yield* models(s, "?connection=no-such")
      expect([got.status, got.data.error]).toEqual([404, "Connection not found."])
    })))

it.live("test_the_active_connections_gateway_and_defaults_do_not_leak", () => {
  const seen: Array<readonly [string, string | null]> = []
  return served((request, url) => {
    seen.push([url.href, request.headers.authorization ?? null])
    return Response.json({ data: [{ id: "local" }, { id: "other" }] })
  }, (s) =>
    Effect.gen(function*() {
      yield* session.save_setting("gateway", { api_base: "https://gateway.example/v1", api_key_env: "GW_KEY" })
      yield* session.save_setting("model_options", { x: { context_window: 999 } })
      const cid = yield* add(s, {
        provider: "openai-chat",
        api_base: "http://localhost:9000/v1",
        auth: "none",
        model: "local"
      }, {}, "Local")
      const got = yield* models(s, `?connection=${cid}`)
      expect([got.status, got.data.models]).toEqual([200, ["local", "other"]])
      expect(seen).toEqual([["http://localhost:9000/v1/models", null]])
      const cfg = yield* connections.picker_config(cid, s.hub.cwd)
      expect([cfg.gateway, cfg.connection_id, cfg.api_base, cfg.auth]).toEqual([
        null,
        cid,
        "http://localhost:9000/v1",
        "none"
      ])
      expect(["accounts", "model_defaults", "model_options"].filter((k) => k in cfg)).toEqual([])
      expect(cfg.api_key_env).not.toBe("GW_KEY")
    }))
})

it.live("test_without_connection_the_route_is_unchanged", () =>
  served(by_host(LISTS), (s) =>
    Effect.gen(function*() {
      const [a] = yield* two_connections(s)
      const cfg = yield* session.new_config(s.hub.cwd, { interactive: true })
      const got = (yield* models(s)).data
      expect(got.models).toEqual(["claude", "shared"])
      expect(got).toEqual(JSON.parse(JSON.stringify(yield* ui.models_reply(cfg))))
      expect((yield* models(s, `?connection=${a}`)).data).toEqual((yield* models(s)).data)
    })))

it.live("test_activate_with_a_model_sets_only_the_model", () =>
  served(by_host(LISTS), (s) =>
    Effect.gen(function*() {
      const [a] = yield* two_connections(s)
      const cid = yield* add(s, { provider: "openai-chat", api_base: "https://d.example/v1", auth: "none" }, {}, "D")
      expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(400)
      const edited = { provider: "openai-chat", api_base: "https://d2.example/v1", auth: "none", service_tier: "flex" }
      expect((yield* post(s, { id: cid, name: "D moved", config: edited })).status).toBe(200)
      expect((yield* post(s, { operation: "activate", id: cid, model: "d-two" })).status).toBe(200)
      const now = yield* state(s)
      const row = (now.items as Array<Dict>).find((i) => i.id === cid)!
      expect([now.active, row.name]).toEqual([cid, "D moved"])
      const config = row.config as Dict
      expect([config.api_base, config.service_tier, config.model]).toEqual(["https://d2.example/v1", "flex", "d-two"])
      expect((yield* session.new_config(s.hub.cwd, { interactive: true })).model).toBe("d-two")
      expect((yield* post(s, { operation: "activate", id: a })).status).toBe(200)
      expect((yield* post(s, { operation: "activate", id: cid, model: "  " })).status).toBe(400)
      expect((yield* post(s, { operation: "activate", id: "no-such", model: "x" })).status).toBe(404)
    })))

it.live("test_activating_the_active_connection_with_a_model_keeps_the_model", () =>
  served(by_host(LISTS), (s) =>
    Effect.gen(function*() {
      yield* two_connections(s)
      const cid = yield* add(s, { provider: "openai-chat", api_base: "https://d.example/v1", auth: "none" }, {}, "D")
      expect((yield* post(s, { operation: "activate", id: cid, model: "d-two" })).status).toBe(200)
      const before = (yield* item(s, cid)).config as Dict
      expect((yield* post(s, { operation: "activate", id: cid, model: "d-three" })).status).toBe(200)
      expect((yield* item(s, cid)).config).toEqual({ ...before, model: "d-three" })
      expect((yield* session.new_config(s.hub.cwd, { interactive: true })).model).toBe("d-three")
    })))

const no_copilot_models = answering(
  `send({ result: { status: { authenticated: true, login: "octocat" }, models: [] } })`
)

it.live("test_current_is_the_providers_default_model_when_the_profile_has_none", () =>
  Effect.provideService(served(() => Response.json({ data: [] }), (s, _asked, tmp_path) =>
    Effect.gen(function*() {
      yield* signed_in_store(freehand_home(tmp_path))
      const [a] = yield* two_connections(s)
      for (
        const [config, extra] of [
          [{ provider: "copilot" }, {}],
          [{ provider: "openai-responses", auth: "chatgpt" }, {}],
          [{ provider: "anthropic", api_base: "https://api.anthropic.com" }, { key: "fixture-p" }]
        ] as const
      ) {
        const cid = yield* add(s, config, extra, "P")
        const got = yield* models(s, `?connection=${cid}`)
        expect(got.status).toBe(200)
        expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(200)
        const live = (yield* s.hub.controller(yield* create(s))).agent.cfg.model
        expect(got.data.current).toBe(live)
        expect((yield* post(s, { operation: "activate", id: a })).status).toBe(200)
      }
      expect(no_copilot_models.received().map((r) => r.operation)).toContain("models")
    })), copilot.Adapter, no_copilot_models.argv))

it.live("test_a_keyless_openai_chat_connection_lists_but_is_not_ready", () =>
  served(by_host({ "localhost:8000": ["qwen-local", "qwen-big"] }), (s) =>
    Effect.gen(function*() {
      yield* two_connections(s)
      const cid = yield* add(s, {
        provider: "openai-chat",
        api_base: "http://localhost:8000/v1",
        auth: "api_key",
        model: "qwen-local"
      }, {}, "Local vLLM")
      expect(((yield* item(s, cid)).credential as Dict).ready).toBe(false)
      const got = yield* models(s, `?connection=${cid}`)
      expect([got.status, got.data.models, got.data.current]).toEqual([200, ["qwen-local", "qwen-big"], "qwen-local"])
    })))

const SCOPE_CHANGES: ReadonlyArray<Dict> = [
  { connection_id: "other" },
  { provider: "anthropic" },
  { api_base: "https://other.example/v1" },
  { api_key_env: "OTHER_KEY" },
  { auth: "api_key" },
  { gateway: { api_base: "https://gateway.example/v1" } }
]

describe("test_model_scope_changes_with_connection_identity", () => {
  for (const change of SCOPE_CHANGES) {
    it(JSON.stringify(change), () => {
      const cfg: Dict = {
        connection_id: "one",
        provider: "openai-chat",
        api_base: "https://one.example/v1",
        api_key_env: "ONE_KEY",
        auth: "none"
      }
      const scope = ui.models_scope(cfg)
      expect(scope).toMatch(/^[0-9a-f]{64}$/)
      expect(ui.models_scope({ ...cfg, ...change })).not.toBe(scope)
      expect(ui.models_scope({ ...cfg, model: "custom", reasoning_effort: "high" })).toBe(scope)
    })
  }
})

it("test_gateway_model_scope_does_not_change_with_the_models_route", () => {
  const gateway = { api_base: "https://gateway.example/v1", anthropic_api_base: "https://claude.example" }
  const cfg: Dict = { connection_id: "gateway", gateway, provider: "openai-chat" }
  expect(ui.models_scope(cfg)).toBe(
    ui.models_scope({
      ...cfg,
      provider: "anthropic",
      api_base: "https://claude.example",
      model: "anthropic/claude-opus-5.5"
    })
  )
})
