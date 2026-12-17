import { describe, expect, it } from "@effect/vitest"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { _dummy_agent, anthropic_params, FakeChat } from "./fake_providers.ts"
import {  } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, run_cli } from "./headless.ts"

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
