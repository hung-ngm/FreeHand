import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as modelmetadata from "../src/freehand/modelmetadata.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { _dummy_agent, anthropic_params, FakeChat } from "./fake_providers.ts"
import {  } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, run_cli } from "./headless.ts"
import { call, create, post, start } from "./web.ts"

const KIMI = "https://api.moonshot.ai/v1"
const MISTRAL = [
  "--provider",
  "openai-chat",
  "--api-base",
  "https://api.mistral.ai/v1",
  "--model",
  "mistral-medium-3.5"
]

const use_kimi = (model = "kimi-k3.1-pro", effort: string | null = null) =>
  Effect.forEach(
    Object.entries({
      provider: "openai-chat",
      api_base: KIMI,
      api_key_env: "MOONSHOT_API_KEY",
      model,
      reasoning_effort: effort
    }).filter(([, value]) => value !== null),
    ([key, value]) => session.save_setting(key, value)
  )

const sessions = (tmp_path: string): Array<string> => {
  const root = join(freehand_home(tmp_path), "sessions")
  return existsSync(root) ? readdirSync(root).map((name) => join(root, name)) : []
}

it("test_claude_turns_thinking_off_for_none_instead_of_sending_an_effort_it_rejects", () => {
  for (const model of ["claude-opus-5-5", "claude-haiku-5-5"]) {
    const params = anthropic_params(_dummy_agent(model, "https://api.anthropic.com", null, "none"))
    expect(params.thinking).toEqual({ type: "disabled" })
    expect("output_config" in params).toBe(false)
  }
})

describe("test_an_effort_a_model_does_not_take_becomes_the_nearest_it_does", () => {
  const cases: Array<readonly [string, Array<string>, string]> = [
    ["medium", ["low", "high", "max"], "high"],
    ["xhigh", ["low", "high", "max"], "max"],
    ["low", ["none", "high"], "high"],
    ["none", ["low", "high", "max"], "low"],
    ["max", ["none", "low", "medium", "high", "xhigh"], "xhigh"],
    ["high", ["low", "high"], "high"],
    ["high", [], "high"]
  ]
  for (const [effort, offered, fitted] of cases) {
    it(`${effort} ${offered.join(",")}`, () => {
      expect(session.fit_effort(effort, offered)).toBe(fitted)
    })
  }
})

describe("test_mistral_medium_35_cli_accepts_documented_efforts", () => {
  for (const effort of ["none", "high"]) {
    it.live(effort, () =>
      in_tmp((tmp_path) => {
        const srv = new FakeChat([{ content: "done" }])
        return Effect.gen(function*() {
          const ran = yield* run_cli([...MISTRAL, "--effort", effort, "-p", "hi"], tmp_path)
          expect(ran.rc).toBe(0)
          const [d] = sessions(tmp_path)
          const cfg: Dict = JSON.parse(readFileSync(join(d!, "config.json"), "utf8"))
          expect(cfg.reasoning_effort).toBe(effort)
          expect(yield* session.model_efforts(cfg)).toEqual(["none", "high"])
          expect(srv.requests[0]!.reasoning_effort).toBe(effort)
        }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
      }))
  }
})

describe("test_mistral_medium_35_cli_rejects_unsupported_efforts", () => {
  for (const effort of ["low", "medium", "xhigh", "max"]) {
    it.live(effort, () =>
      in_tmp((tmp_path) => {
        const srv = new FakeChat([])
        return Effect.gen(function*() {
          const ran = yield* run_cli([...MISTRAL, "--effort", effort, "-p", "hi"], tmp_path)
          expect(ran.rc).toBe(2)
          expect(ran.err).toContain("takes the reasoning effort none, high")
          expect(sessions(tmp_path)).toEqual([])
          expect(srv.requests).toEqual([])
        }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
      }))
  }
})

it.live("test_mistral_medium_35_defaults_fit_without_changing_other_services", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const overrides = { provider: "openai-chat", api_base: "https://api.mistral.ai/v1", model: "mistral-medium-3.5" }
      let cfg = yield* session.new_config(tmp_path, { interactive: false, overrides })
      expect(cfg.reasoning_effort).toBe("high")
      cfg = yield* session.new_config(tmp_path, {
        interactive: false,
        overrides: { ...overrides, reasoning_effort: "none" }
      })
      expect(cfg.reasoning_effort).toBe("none")
      expect(yield* session.model_efforts({ ...cfg, api_base: "https://gateway.example/v1" })).toEqual([...ui.EFFORTS])
      expect(yield* session.model_efforts({ ...cfg, api_base: "https://api.cortecs.ai/v1" })).toEqual([])
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_new_sessions_and_model_switches_get_an_effort_the_model_takes", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* use_kimi("kimi-k3.1-pro", "medium")
      const cfg = yield* session.new_config(tmp_path, { interactive: true })
      expect(cfg.reasoning_effort).toBe("high")
      expect(yield* session.model_efforts(cfg)).toEqual(["low", "high", "max"])
      const switched = yield* session.model_changes({ ...cfg, reasoning_effort: "xhigh" }, "kimi-k3.1-pro")
      expect(switched.reasoning_effort).toBe("max")
      expect("reasoning_effort" in (yield* session.model_changes(cfg, "kimi-k2.7-code"))).toBe(false)
      expect(yield* session.model_efforts(cfg, "kimi-k2.7-code")).toEqual([])
      expect(yield* session.model_efforts({ ...cfg, api_base: "http://127.0.0.1:4000/v1" })).toEqual([...ui.EFFORTS])
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_the_command_line_refuses_an_effort_the_model_does_not_take", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeChat([])
    return Effect.gen(function*() {
      yield* use_kimi()
      const medium = yield* run_cli(["--effort", "medium", "-p", "hi"], tmp_path)
      expect(medium.rc).toBe(2)
      expect(medium.err).toContain("kimi-k3.1-pro takes the reasoning effort low, high, max")
      const fixed = yield* run_cli(["--model", "kimi-k2.7-code", "--effort", "high", "-p", "hi"], tmp_path)
      expect(fixed.rc).toBe(2)
      expect(fixed.err).toContain("cannot be set")
      expect(sessions(tmp_path)).toEqual([])
      expect(srv.requests).toEqual([])
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

describe("test_catalog_reasoning_options_become_freehand_levels", () => {
  const cases: ReadonlyArray<readonly [unknown, string | null]> = [
    [[{ type: "effort", values: ["low", "high", "max"] }], "low high max"],
    [[{ type: "toggle" }], "none high"],
    [[{ type: "toggle" }, { type: "effort", values: ["max", "minimal", "high"] }], "none high max"],
    [[{ type: "effort", values: ["max", "none", "low"] }], "none low max"],
    [[], ""],
    [[{ type: "budget_tokens", min: 1024 }], null],
    [null, null],
    ["toggle", null],
    [[{ type: "effort", values: "low" }], null]
  ]
  for (const [options, levels] of cases) {
    it(JSON.stringify(options), () => {
      expect(modelmetadata.effort_levels(options)).toBe(levels)
    })
  }
})

it("test_levels_are_kept_per_service_and_looked_up_by_the_api_host", () => {
  const entry = (...options: Array<unknown>) => ({ reasoning_options: options })
  const effort = (...values: Array<string>) => ({ type: "effort", values })
  const catalog = {
    moonshotai: { api: KIMI, models: { "kimi-k3": entry(effort("low", "high", "max")) } },
    resale: { api: "https://resale.example/v1", models: { "kimi-k3": entry({ type: "toggle" }) } },
    anthropic: { models: { "claude-x": entry(effort("low", "max")) } },
    "google-vertex": { models: { "claude-x@default": entry() } },
    "twins-a": { api: "https://twins.example/a", models: { m: entry(effort("low", "high")) } },
    "twins-b": { api: "https://twins.example/b", models: { m: entry(effort("high", "max")) } },
    budget: { api: "https://budget.example", models: { m: entry({ type: "budget_tokens" }) } },
    broken: null
  }
  const table = modelmetadata.build_efforts(catalog)
  expect(table).toEqual({
    "api.moonshot.ai": { "kimi-k3": "low high max" },
    "resale.example": { "kimi-k3": "none high" },
    anthropic: { "claude-x": "low max" },
    "google-vertex": { "claude-x@default": "" },
    "twins.example": { m: "high" }
  })
  const look = (base: string, model: string) => modelmetadata.efforts([table], base, model)
  expect(look(KIMI, "kimi-k3")).toEqual(["low", "high", "max"])
  expect(look("https://resale.example/v1", "moonshotai/kimi-k3")).toEqual(["none", "high"])
  expect(look("https://api.anthropic.com", "claude-x")).toEqual(["low", "max"])
  expect(look("https://aiplatform.googleapis.com/v1/projects/p/locations/global", "claude-x")).toEqual([])
  expect(look("http://127.0.0.1:4000/v1", "kimi-k3")).toBe(null)
  expect(look("", "kimi-k3")).toBe(null)
  expect(look(KIMI, "")).toBe(null)
  expect(modelmetadata.clean_efforts({ h: { m: "low max", bad: "loud", n: 3 }, x: [] }))
    .toEqual({ h: { m: "low max" } })
})

it("test_the_bundled_snapshot_has_the_levels_the_services_document", () => {
  const look = (base: string, model: string) => modelmetadata.efforts([modelmetadata.bundled_efforts()], base, model)
  expect(look(KIMI, "kimi-k3.1-pro")).toEqual(["low", "high", "max"])
  expect(look("https://open.bigmodel.cn/api/paas/v4", "glm-5.2")).toEqual(["none", "high", "max"])
  expect(look("https://api.minimax.io/v1", "MiniMax-M3")).toEqual(["none", "high"])
  expect(look("https://api.minimax.cn/v1", "MiniMax-M4")).toEqual(["low", "medium", "high", "xhigh", "max"])
})

it.live("test_catalog_sync_stores_the_levels_and_a_model_list_refresh_keeps_them", () =>
  in_tmp((tmp_path) => {
    const catalog = {
      svc: {
        api: "https://svc.example/v1",
        models: { m: { limit: { context: 1000, output: 100 }, reasoning_options: [{ type: "toggle" }] } }
      }
    }
    let answer: Dict = catalog
    const client = HttpClient.make((request) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(answer)))
    )
    return Effect.gen(function*() {
      expect(yield* session.sync_catalog()).toBe(1)
      expect(yield* session.model_efforts({ api_base: "https://svc.example/v1" }, "m")).toEqual(["none", "high"])
      answer = { data: [{ id: "m" }] }
      yield* session.refresh_models("token", "https://svc.example/v1", providers.CHAT)
      expect(yield* session.model_efforts({ api_base: "https://svc.example/v1" }, "m")).toEqual(["none", "high"])
    }).pipe(Effect.provide(cli_layer(tmp_path, client)))
  }))

it.live("test_the_browser_is_offered_and_may_set_only_the_efforts_of_the_model", () =>
  in_tmp((tmp_path) => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({
        data: [{ id: "kimi-k3.1-pro" }, { id: "kimi-k2.7-code" }]
      })))
    )
    return Effect.scoped(Effect.gen(function*() {
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd)
      yield* session.set_trust(cwd, true)
      yield* use_kimi("kimi-k3.1-pro", "medium")
      const s = yield* start(cwd)
      expect((yield* call(s, "/api/state")).data.efforts).toEqual(["low", "high", "max"])
      const sid = yield* create(s)
      const state = (yield* call(s, `/api/sessions/${sid}`)).data.state as Dict
      expect([state.efforts, state.reasoning_effort]).toEqual([["low", "high", "max"], "high"])
      const refused = yield* post(s, `/api/sessions/${sid}/config`, { key: "reasoning_effort", value: "medium" })
      expect(refused.status).toBe(409)
      expect(JSON.stringify(refused.data)).toContain("low, high or max")
      expect((yield* post(s, `/api/sessions/${sid}/config`, { key: "reasoning_effort", value: "max" })).status)
        .toBe(200)
      const changed = (yield* post(s, `/api/sessions/${sid}/config`, { key: "model", value: "kimi-k2.6" })).data
        .state as Dict
      expect([changed.efforts, changed.reasoning_effort]).toEqual([["none", "high"], "high"])
      expect((yield* call(s, `/api/sessions/${sid}/models`)).data.efforts).toEqual({
        "kimi-k3.1-pro": ["low", "high", "max"],
        "kimi-k2.7-code": []
      })
    })).pipe(Effect.provide(cli_layer(tmp_path, client, { MOONSHOT_API_KEY: "sk-moonshot" })))
  }))

it("test_names_said_for_the_levels", () => {
  expect(ui.effort_label("none", ["none", "high"])).toBe("off")
  expect(ui.effort_label("high", ["none", "high"])).toBe("on")
  expect(ui.effort_label("high", ["none", "high", "max"])).toBe("high")
  expect(ui.efforts_text(["low", "high", "max"])).toBe("low, high or max")
})
