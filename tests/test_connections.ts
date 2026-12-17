import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as PlatformError from "effect/PlatformError"
import * as connections from "../src/freehand/connections.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import { type Dict, py_equal } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { add, type Answer, fake, in_web, item, listing, post, state } from "./connections.ts"
import { signed_in_store } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { bench_post, call, create, type Served, start } from "./web.ts"

const served = (
  answer: Answer,
  body: (s: Served, asked: Array<string>, tmp_path: string) => Effect.Effect<void, unknown, any>,
  env: Record<string, string> = {}
) =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(answer)
    return in_web(tmp_path, client, (s) => body(s, asked, tmp_path), env)
  })

const new_config = (s: Served) => session.new_config(s.hub.cwd, { interactive: true })

const saved_keys = Effect.flatMap(auth.Store.make(), (store) => store.api_keys())

it.live("test_read_only_migration_and_legacy_settings_are_preserved", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* session.write_settings({
        provider: "openai-chat",
        model: "legacy",
        auth: "none",
        api_base: "http://localhost:9000/v1",
        bash_timeout_s: 39,
        unknown: "keep"
      })
      const before = readFileSync(yield* session.settings_path)
      const profiles = yield* state(s)
      expect([(profiles.items as Array<Dict>).length, profiles.active]).toEqual([1, "current"])
      expect(readFileSync(yield* session.settings_path)).toEqual(before)
      const cid = yield* add(s)
      const settings = yield* session.read_settings
      expect([settings.model, settings.unknown, settings.bash_timeout_s]).toEqual(["legacy", "keep", 39])
      expect((((settings.connections as Dict).current as Dict).config as Dict).model).toBe("legacy")
      expect((yield* post(s, { id: cid, operation: "activate" })).status).toBe(200)
      expect((yield* new_config(s)).model).toBe("custom")
      expect((yield* post(s, { id: "current", operation: "activate" })).status).toBe(200)
      expect((yield* new_config(s)).model).toBe("legacy")
    })))

it.live("test_same_model_in_two_connections_is_not_ambiguous", () =>
  served(listing(), (s, _asked, tmp_path) =>
    Effect.gen(function*() {
      const a = yield* add(s, { provider: "openai-chat", api_base: "https://a.example/v1", model: "shared" },
        { key: "fake-a" }, "A")
      const b = yield* add(s, { provider: "openai-chat", api_base: "https://b.example/v1", model: "shared" },
        { key: "fake-b" }, "B")
      const rows = Object.fromEntries(((yield* state(s)).items as Array<Dict>).map((p) => [p.id, p]))
      expect((rows[a]!.config as Dict).api_key_env).not.toBe((rows[b]!.config as Dict).api_key_env)
      expect((rows[a]!.credential as Dict).source).toBe("saved")
      expect(JSON.stringify(rows)).not.toContain("fake-a")
      expect(readFileSync(yield* session.settings_path, "utf8")).not.toContain("fake-b")
      expect(statSync(join(freehand_home(tmp_path), "auth.json")).mode & 0o777).toBe(0o600)
      for (const [cid, host] of [[a, "a"], [b, "b"], [a, "a"]] as const) {
        expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(200)
        const cfg = yield* new_config(s)
        expect([cfg.connection_id, cfg.api_base]).toEqual([cid, `https://${host}.example/v1`])
      }
    })))

it.live("test_profile_save_and_advanced_and_cli_default_writes_stay_in_sync", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, undefined, { default: true })
      const values = { model: "advanced", reasoning_effort: "low" }
      expect((yield* bench_post(s, "advanced", null, { values })).status).toBe(200)
      yield* session.save_setting("model", "cli")
      expect((yield* post(s, { operation: "activate", id: "current" })).status).toBe(200)
      expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(200)
      expect((yield* session.read_settings).model).toBe("cli")
      expect((yield* session.read_settings).reasoning_effort).toBe("low")
    })))

it.live("test_delete_requires_nondefault_and_keeps_shared_keys_and_sessions", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, undefined, { key: "fake-key", default: true })
      const sid = yield* create(s)
      const before = { ...(yield* s.hub.controller(sid)).agent.cfg }
      expect((yield* post(s, { operation: "delete", id: cid, confirm: true })).status).toBe(409)
      expect((yield* post(s, { operation: "activate", id: "current" })).status).toBe(200)
      expect((yield* post(s, { operation: "delete", id: cid })).status).toBe(400)
      expect((yield* post(s, { operation: "delete", id: cid, confirm: true })).status).toBe(200)
      expect((yield* s.hub.controller(sid)).agent.cfg).toEqual(before)
      expect(Object.values(yield* saved_keys)).toContain("fake-key")
    })))

describe("test_invalid_profiles_do_not_modify_config_or_credentials", () => {
  const cases: ReadonlyArray<Dict> = [
    { provider: "typo" },
    { api_base: "http://remote.example/v1" },
    { auth: "chatgpt", api_base: "https://proxy.example/v1" },
    { provider: "openai-chat", auth: "chatgpt" },
    { api_key_env: "BAD NAME" },
    { context_window: true },
    { max_output_tokens: 0 },
    { model_options: { private: { headers: { secret: "not-supported" } } } },
    { model_options: { private: { context_window: -1 } } },
    { image_max_bytes: 4_000_001 },
    { model_options: { private: { image_max_bytes: false } } }
  ]
  for (const config of cases) {
    it.live(JSON.stringify(config), () =>
      served(listing(), (s) =>
        Effect.gen(function*() {
          const before = yield* session.read_settings
          expect((yield* post(s, { name: "Broken", config, key: "fake-key" })).status).toBe(400)
          expect(yield* session.read_settings).toEqual(before)
          expect(Object.values(yield* saved_keys)).not.toContain("fake-key")
        })))
  }
})

it.live("test_explicit_discovery_uses_selected_saved_connection_not_active_gateway", () => {
  const seen: Array<readonly [string, string | null]> = []
  return served((request, url) => {
    seen.push([url.href, request.headers.authorization ?? null])
    return Response.json({ data: [{ id: "local" }, { id: "other" }] })
  }, (s) =>
    Effect.gen(function*() {
      yield* session.save_setting("gateway", { api_base: "https://gateway.example/v1", api_key_env: "GW_KEY" })
      const cfg = { provider: "openai-chat", api_base: "http://localhost:9000/v1", auth: "none", model: "local" }
      const cid = yield* add(s, cfg, {}, "Local")
      expect((yield* bench_post(s, "connection-models", null, { id: cid })).data.models).toEqual(["local", "other"])
      expect(seen).toEqual([["http://localhost:9000/v1/models", null]])
      expect(((yield* session.read_settings).gateway as Dict).api_key_env).toBe("GW_KEY")
    }))
})

it.live("test_discovery_errors_do_not_echo_secret_response_content", () =>
  served(() => new Response("header Bearer fake-secret"), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s)
      const result = yield* bench_post(s, "connection-models", null, { id: cid })
      expect(result.status).toBe(502)
      expect(JSON.stringify(result.data)).not.toContain("fake-secret")
      expect(String(result.data.error)).toContain("manually")
    })))

it.live("test_model_options_apply_to_new_sessions_and_switch_without_sticky_limits", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* add(s, {
        provider: "openai-chat",
        api_base: "http://localhost:9000/v1",
        auth: "none",
        model: "small",
        reasoning_effort: "low",
        max_output_tokens: 800,
        image_max_bytes: 3_000_000,
        model_options: {
          small: {
            context_window: 32000,
            max_output_tokens: 300,
            image_max_bytes: 500_000,
            request_extra: { temperature: 0.2 }
          },
          large: { context_window: 200000, reasoning_effort: "high" }
        }
      }, { default: true })
      const c = yield* s.hub.controller(yield* create(s))
      expect([c.agent.cfg.context_window, c.agent.cfg.max_output_tokens]).toEqual([32000, 300])
      expect((yield* c.state()).image_max_bytes).toBe(500_000)
      yield* c.configure("model", "large")
      expect((yield* c.state()).image_max_bytes).toBe(3_000_000)
      expect([c.agent.cfg.context_window, c.agent.cfg.max_output_tokens]).toEqual([200000, 800])
      expect([c.agent.cfg.request_extra, c.agent.cfg.reasoning_effort]).toEqual([null, "high"])
      yield* c.configure("model", "small")
      expect([c.agent.cfg.max_output_tokens, c.agent.cfg.reasoning_effort]).toEqual([300, "low"])
    })))

it.live("test_existing_session_gateway_and_discovery_cache_are_not_global", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* session.save_setting("gateway", { api_base: "https://old.example/v1", api_key_env: "OLD_KEY" })
      const original = yield* new_config(s)
      const key = ui.models_key(original)
      yield* session.save_setting("gateway", { api_base: "https://new.example/v1", api_key_env: "NEW_KEY" })
      expect(ui.models_key(original)).toEqual(key)
      const cid = yield* add(s, {
        provider: "openai-chat",
        auth: "none",
        model: "local",
        api_base: "http://localhost:9000/v1"
      }, { default: true })
      const cfg = yield* new_config(s)
      expect([cfg.gateway, cfg.connection_id]).toEqual([null, cid])
      expect(ui.models_key(cfg)).not.toEqual(key)
    })))

it.live("test_discovery_does_not_send_chatgpt_token_to_custom_or_api_key_connection", () => {
  const seen: Array<readonly [string | null, string]> = []
  return served((request, url) => {
    seen.push([request.headers.authorization ?? null, url.href])
    return Response.json({ data: [{ id: "x" }] })
  }, (_s, _asked, tmp_path) =>
    Effect.gen(function*() {
      yield* signed_in_store(freehand_home(tmp_path))
      yield* (yield* auth.Store.make()).set_api_key("WORK_KEY", "fake-work")
      for (
        const [mode, base, expected] of [
          ["auto", "https://work.example/v1", "Bearer fake-work"],
          ["api_key", "https://api.openai.com/v1", "Bearer fake-work"],
          ["none", "https://work.example/v1", null]
        ] as const
      ) {
        const cfg = { provider: "openai-responses", api_base: base, api_key_env: "WORK_KEY", auth: mode, gateway: null }
        expect(yield* ui._fetch_models(cfg)).toEqual(["x"])
        expect(seen.at(-1)).toEqual([expected, `${base}/models`])
      }
      expect(seen.length).toBe(3)
    }))
})

it.live("test_credential_source_environment_precedes_saved_and_remove_only_removes_saved", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const config = { provider: "openai-chat", api_key_env: "PROFILE_TEST_KEY", api_base: "https://work.example/v1" }
      const cid = yield* add(s, config, { key: "fake-saved" })
      expect(((yield* item(s, cid)).credential as Dict).source).toBe("environment")
      expect((yield* post(s, { id: cid, name: "Work", config, remove_key: true })).status).toBe(200)
      expect("PROFILE_TEST_KEY" in (yield* saved_keys)).toBe(false)
      expect((yield* connections.credential(config)).source).toBe("environment")
    }), { PROFILE_TEST_KEY: "fake-env" }))

it.live("test_selecting_model_in_old_connection_does_not_overwrite_new_default", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const a = yield* add(s, { provider: "openai-chat", api_base: "http://localhost:9001/v1", model: "a" },
        { default: true }, "A")
      const sid = yield* create(s)
      const b = yield* add(s, { provider: "openai-chat", api_base: "http://localhost:9002/v1", model: "b" },
        { default: true }, "B")
      yield* (yield* s.hub.controller(sid)).configure("model", "a-next")
      const cfg = yield* new_config(s)
      expect([cfg.connection_id, cfg.model]).toEqual([b, "b"])
      const profiles = (yield* session.read_settings).connections as Dict
      expect(((profiles[a] as Dict).config as Dict).model).toBe("a")
    })))

it.live("test_current_snapshot_does_not_update_default_after_same_profile_endpoint_changes", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { provider: "openai-chat", api_base: "http://localhost:9001/v1", model: "old" },
        { default: true })
      const sid = yield* create(s)
      const config = { provider: "openai-chat", model: "new", api_base: "http://localhost:9002/v1" }
      expect((yield* post(s, { id: cid, name: "Updated", config })).status).toBe(200)
      const c = yield* s.hub.controller(sid)
      yield* c.configure("model", "old-only")
      expect(c.agent.cfg.api_base).toBe("http://localhost:9001/v1")
      expect((yield* session.read_settings).model).toBe("new")
    })))

const failing = (which: { name: string | null }) =>
  Effect.map(FileSystem.FileSystem, (real) =>
    FileSystem.makeNoop({
      ...real,
      rename: (from, to) =>
        which.name !== null && to.endsWith(`/${which.name}`)
          ? Effect.fail(PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            description: "fixture disk failure"
          }))
          : real.rename(from, to)
    }))

it.live("test_key_failure_prevents_config_mutation_and_config_failure_is_explicit", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const which: { name: string | null } = { name: null }
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd, { recursive: true })
      const fs = yield* failing(which)
      yield* Effect.gen(function*() {
        const s = yield* start(cwd)
        const before = yield* session.read_settings
        const request = { name: "Fail", config: { model: "should-not-save" }, key: "fake-key" }
        which.name = "auth.json"
        expect((yield* post(s, request)).status).toBe(500)
        which.name = null
        expect(yield* session.read_settings).toEqual(before)
        which.name = "config.json"
        const result = yield* post(s, request)
        which.name = null
        expect(result.status).toBe(500)
        expect(String(result.data.error)).toContain("may already be saved")
        expect(yield* session.read_settings).toEqual(before)
        expect(Object.values(yield* saved_keys)).toContain("fake-key")
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_official_endpoint_status_uses_selected_key_variable_not_builtin_row", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* add(s, { provider: "openai-responses", api_key_env: "CUSTOM_OFFICIAL_KEY", auth: "api_key" },
        { key: "fake-custom", default: true })
      const got = yield* call(s, "/api/settings")
      expect(got.status).toBe(200)
      const credential = got.data.connection_credential as Dict
      expect([credential.source, credential.variable]).toEqual(["saved", "CUSTOM_OFFICIAL_KEY"])
    })))

it.live("test_model_switch_without_overrides_preserves_explicit_session_effort", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const c = yield* s.hub.controller(yield* create(s))
      yield* c.configure("reasoning_effort", "low")
      yield* c.configure("model", "another-model")
      expect(c.agent.cfg.reasoning_effort).toBe("low")
    })))

it.live("test_saved_profile_readiness_distinguishes_missing_key_from_explicit_no_auth", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const config: Dict = {
        provider: "openai-chat",
        api_base: "http://localhost:9000/v1",
        model: "local",
        auth: "api_key"
      }
      const cid = yield* add(s, config, { default: true })
      expect((yield* call(s, "/api/state")).data.ready).toBe(false)
      config.auth = "none"
      expect((yield* post(s, { id: cid, name: "Local", config })).status).toBe(200)
      expect((yield* call(s, "/api/state")).data.ready).toBe(true)
    })))

it.live("test_gateway_model_options_apply_even_when_route_uses_another_protocol", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* add(s, {
        provider: "openai-responses",
        model: "claude-private",
        gateway: { api_base: "https://gateway.example/v1", api_key_env: "GW_KEY" },
        model_options: { "claude-private": { context_window: 48000, max_output_tokens: 500 } }
      }, { default: true })
      const cfg = yield* new_config(s)
      expect([cfg.provider, cfg.context_window, cfg.max_output_tokens]).toEqual(["anthropic", 48000, 500])
    })))

it.live("test_send_reasoning_setting_reaches_new_sessions", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* session.save_setting("send_reasoning", true)
      expect((yield* new_config(s)).send_reasoning).toBe(true)
    })))

it.live("test_builtin_default_switch_restores_previously_saved_connection", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* s.hub.use_service("deepseek")
      yield* session.save_setting("model", "my-deepseek")
      yield* session.save_setting("request_extra", { temperature: 0.4 })
      yield* s.hub.use_service("anthropic")
      expect((yield* session.read_settings).request_extra ?? null).toBeFalsy()
      yield* s.hub.use_service("deepseek")
      expect((yield* session.read_settings).model).toBe("my-deepseek")
      expect(py_equal((yield* session.read_settings).request_extra, { temperature: 0.4 })).toBe(true)
    })))

it.live("test_legacy_profile_activation_sets_explicit_provider", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      yield* session.write_settings({ model: "custom-gpt" })
      yield* s.hub.use_service("anthropic")
      yield* s.hub.use_service("chatgpt")
      expect((yield* session.read_settings).provider).toBe("openai-responses")
      expect((yield* session.read_settings).model).toBe("custom-gpt")
    })))

it.live("test_builtin_account_action_reuses_ui_saved_api_key_profile", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const spec: Dict = { ...session.SERVICES.deepseek, auth: "api_key", model: "custom-deepseek" }
      delete spec.label
      const cid = yield* add(s, spec, {}, "Saved DeepSeek")
      yield* s.hub.use_service("deepseek")
      expect((yield* session.read_settings).active_connection).toBe(cid)
      expect((yield* session.read_settings).model).toBe("custom-deepseek")
    })))
