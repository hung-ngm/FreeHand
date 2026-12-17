import { expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as connections from "../src/freehand/connections.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { add, type Answer, fake, in_web, item, listing, post, state } from "./connections.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { Driver } from "./repl_driver.ts"
import { bench_post, call, create, type Served } from "./web.ts"

const LOCAL = { provider: "openai-chat", auth: "none", api_base: "http://localhost:9000/v1" }

const served = (answer: Answer, body: (s: Served, asked: Array<string>) => Effect.Effect<void, unknown, any>) =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(answer)
    return in_web(tmp_path, client, (s) => body(s, asked))
  })

const models = (s: Served, cid: string, names: unknown) =>
  Effect.map(post(s, { operation: "models", id: cid, models: names }), (got) => {
    expect(got.status).toBe(200)
    return got.data
  })

const saved = (cid: string) =>
  Effect.map(session.read_settings, (data) => ((data.connections as Dict)[cid] as Dict).models)

const profile = (cid: string) => Effect.map(session.read_settings, (data) => (data.connections as Dict)[cid] as Dict)

const hand_edit = (cid: string, value: unknown) =>
  Effect.gen(function*() {
    const data = yield* session.read_settings
    ;((data.connections as Dict)[cid] as Dict).models = value
    yield* session.write_settings(data)
  })

it.live("test_models_operation_rejects_bad_lists_and_names_limit_and_count", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s)
      for (const bad of ["not-a-list", ["ok", 42]]) {
        const got = yield* post(s, { operation: "models", id: cid, models: bad })
        expect(got.status).toBe(400)
        expect(String(got.data.error)).toContain("list of model IDs")
      }
      let got = yield* post(s, { operation: "models", id: cid, models: ["m".repeat(1001)] })
      expect([got.status, got.data.error]).toEqual([400, "Each model ID is 1-1000 characters (got 1001)."])
      got = yield* post(s, { operation: "models", id: cid, models: ["a\nb"] })
      expect([got.status, got.data.error])
        .toEqual([400, "Each model ID must be a single line without control characters."])
      const too_many = Array.from({ length: 1001 }, (_, i) => `m${String(i).padStart(4, "0")}`)
      got = yield* post(s, { operation: "models", id: cid, models: too_many })
      expect(got.status).toBe(400)
      expect(String(got.data.error)).toContain("1000")
      expect(String(got.data.error)).toContain("1001")
      const huge = Array.from({ length: 1000 }, (_, i) => `m${String(i).padStart(3, "0")}.` + "x".repeat(96))
      got = yield* post(s, { operation: "models", id: cid, models: huge })
      expect(got.status).toBe(400)
      expect(String(got.data.error)).toContain("100000")
      expect(String(got.data.error)).toContain(String(dumps(huge).length))
      expect("models" in (yield* profile(cid))).toBe(false)
    })))

it.live("test_models_operation_unknown_id_is_404_and_current_works_after_materializing", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      expect((yield* post(s, { operation: "models", id: "missing", models: ["x"] })).status).toBe(404)
      yield* session.write_settings({ ...LOCAL, model: "local" })
      const got = yield* post(s, { operation: "models", id: "current", models: [" local ", "local", "", " local "] })
      expect([got.status, got.data]).toEqual([200, { id: "current", ok: true, check_required: false }])
      expect(yield* saved("current")).toEqual(["local"])
    })))

it.live("test_models_operation_cleans_dedups_removes_and_never_reaches_the_top_level", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, undefined, { default: true })
      expect((yield* models(s, cid, [" a ", "b", "a", "", "c"])).check_required).toBe(false)
      expect(yield* saved(cid)).toEqual(["a", "b", "c"])
      expect((yield* item(s, cid)).models).toEqual(["a", "b", "c"])
      expect("models" in (yield* session.read_settings)).toBe(false)
      expect((yield* models(s, cid, [])).check_required).toBe(false)
      expect("models" in (yield* profile(cid))).toBe(false)
      expect((yield* item(s, cid)).models).toBe(null)
    })))

it.live("test_the_list_survives_every_save_path_and_never_leaks_into_sessions", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { provider: "openai-chat", api_base: "https://work.example/v1", model: "m1" },
        { default: true })
      yield* models(s, cid, ["m1", "m2"])
      for (
        const config of [
          { provider: "openai-chat", api_base: "https://work.example/v1", model: "m2" },
          { provider: "openai-chat", api_base: "https://work.example/v1", model: "m2", reasoning_effort: "low" }
        ]
      ) {
        expect((yield* post(s, { id: cid, name: "Work 2", config })).status).toBe(200)
        expect(yield* saved(cid)).toEqual(["m1", "m2"])
      }
      expect((yield* bench_post(s, "advanced", null, { values: { reasoning_effort: "high" } })).status).toBe(200)
      expect(yield* saved(cid)).toEqual(["m1", "m2"])
      const other = yield* add(s, { provider: "openai-chat", auth: "none", model: "o" }, {}, "Other")
      expect((yield* post(s, { operation: "activate", id: other })).status).toBe(200)
      expect((yield* post(s, { operation: "activate", id: cid })).status).toBe(200)
      expect(yield* saved(cid)).toEqual(["m1", "m2"])
      expect("models" in (yield* session.read_settings)).toBe(false)
      yield* session.save_setting("web_theme", "dark")
      expect(yield* saved(cid)).toEqual(["m1", "m2"])
      const sid = yield* create(s)
      yield* session.save_session_setting((yield* s.hub.controller(sid)).agent.cfg, "model", "m2")
      expect(yield* saved(cid)).toEqual(["m1", "m2"])
      const stored = JSON.parse(readFileSync(join(yield* session.sessions_dir, sid, "config.json"), "utf8"))
      expect(["models" in stored, stored.connection_id]).toEqual([false, cid])
      expect("models" in (yield* session.new_config(s.hub.cwd, { interactive: true }))).toBe(false)
    })))

it.live("test_delete_removes_the_list_with_the_profile", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { provider: "openai-chat", auth: "none", model: "g" }, {}, "Gone")
      yield* models(s, cid, ["g", "gone-2"])
      expect((yield* post(s, { operation: "delete", id: cid, confirm: true })).status).toBe(200)
      expect(cid in ((yield* session.read_settings).connections as Dict)).toBe(false)
    })))

it.live("test_picker_routes_serve_the_saved_list_without_touching_discovery", () =>
  served(listing(), (s, asked) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "one" }, { default: true })
      yield* models(s, cid, ["one", "two"])
      let got = yield* call(s, "/api/models")
      expect([got.status, got.data.models, got.data.current]).toEqual([200, ["one", "two"], "one"])
      const sid = yield* create(s)
      got = yield* call(s, `/api/sessions/${sid}/models`)
      expect([got.status, got.data.models]).toEqual([200, ["one", "two"]])
      expect(asked).toEqual([])
    })))

it.live("test_picker_routes_discover_as_before_without_a_saved_list", () =>
  served(listing("live-a"), (s, asked) =>
    Effect.gen(function*() {
      yield* add(s, { ...LOCAL, model: "live-a" }, { default: true })
      let got = yield* call(s, "/api/models")
      expect([got.status, got.data.models]).toEqual([200, ["live-a"]])
      expect(asked).toEqual(["http://localhost:9000/v1/models"])
      const sid = yield* create(s)
      got = yield* call(s, `/api/sessions/${sid}/models`)
      expect([got.status, got.data.models]).toEqual([200, ["live-a"]])
    })))

it.live("test_an_old_session_after_an_endpoint_edit_keeps_discovering", () =>
  served(listing("live-b"), (s, asked) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "old", api_base: "http://localhost:9001/v1" }, { default: true })
      yield* models(s, cid, ["old", "kept"])
      const sid = yield* create(s)
      const config = { ...LOCAL, api_base: "http://localhost:9002/v1", model: "old" }
      expect((yield* post(s, { id: cid, name: "Work", config })).status).toBe(200)
      expect(yield* saved(cid)).toEqual(["old", "kept"])
      const got = yield* call(s, `/api/sessions/${sid}/models`)
      expect([got.status, got.data.models]).toEqual([200, ["live-b"]])
      expect(asked).toEqual(["http://localhost:9001/v1/models"])
      expect((yield* call(s, "/api/models")).data.models).toEqual(["old", "kept"])
      expect(asked.length).toBe(1)
    })))

it.live("test_a_gateway_session_gets_the_gateway_profiles_list", () =>
  served(listing(), (s, asked) =>
    Effect.gen(function*() {
      const cid = yield* add(s, {
        provider: "openai-responses",
        model: "claude-opus-5-5",
        gateway: { api_base: "https://gw.example/v1", api_key_env: "GW_KEY" }
      }, { default: true })
      yield* models(s, cid, ["claude-opus-5-5", "gpt-gw"])
      const sid = yield* create(s)
      const got = yield* call(s, `/api/sessions/${sid}/models`)
      expect([got.status, got.data.models]).toEqual([200, ["claude-opus-5-5", "gpt-gw"]])
      expect(asked).toEqual([])
    })))

it.live("test_connection_models_stays_live_with_a_saved_list", () =>
  served(listing("live-one"), (s, asked) =>
    Effect.gen(function*() {
      const cid = yield* add(s)
      yield* models(s, cid, ["saved-only"])
      const got = yield* bench_post(s, "connection-models", null, { id: cid })
      expect([got.status, got.data.models, asked.length]).toEqual([200, ["live-one"], 1])
    })))

it.live("test_models_scope_is_the_connection_identity_not_the_list", () =>
  served(listing("m"), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "m" }, { default: true })
      const before = (yield* call(s, "/api/models")).data.models_scope
      yield* models(s, cid, ["m", "extra"])
      expect((yield* call(s, "/api/models")).data.models_scope).toBe(before)
      yield* models(s, cid, ["m", "extra", "more"])
      expect((yield* call(s, "/api/models")).data.models_scope).toBe(before)
    })))

it.live("test_a_malformed_saved_list_falls_back_to_discovery", () =>
  served(listing("live"), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "live" }, { default: true })
      yield* hand_edit(cid, "not-a-list")
      expect((yield* call(s, "/api/models")).data.models).toEqual(["live"])
    })))

it.live("test_a_malformed_saved_list_is_not_reported_by_the_overview", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "live" }, { default: true })
      yield* hand_edit(cid, "abc")
      const row = ((yield* connections.overview).items as Array<Dict>).find((p) => p.id === cid)!
      const config = row.config as Dict
      expect([row.models, row.name]).toEqual([null, "Work"])
      expect([config.provider, config.auth, config.model, config.api_base])
        .toEqual(["openai-chat", "none", "live", "http://localhost:9000/v1"])
      expect([(row.credential as Dict).variable, row.default_model]).toEqual([config.api_key_env, null])
      expect((yield* state(s)).items).toEqual(JSON.parse(JSON.stringify((yield* connections.overview).items)))
    })))

it.live("test_a_rename_drops_a_hand_edited_string_instead_of_splitting_it", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "live" }, { default: true })
      yield* hand_edit(cid, "abc")
      const got = yield* post(s, { id: cid, name: "Renamed", config: { ...LOCAL, model: "live" } })
      expect(got.status).toBe(200)
      const stored = yield* profile(cid)
      expect([stored.name, "models" in stored]).toEqual(["Renamed", false])
      expect(((yield* connections.overview).items as Array<Dict>).find((p) => p.id === cid)!.models).toBe(null)
    })))

it.live("test_a_model_save_drops_a_hand_edited_number_instead_of_failing", () =>
  served(listing(), (s) =>
    Effect.gen(function*() {
      const cid = yield* add(s, { ...LOCAL, model: "live" }, { default: true })
      yield* hand_edit(cid, 5)
      expect((yield* post(s, { id: cid, name: "Work", config: { ...LOCAL, model: "other" } })).status).toBe(200)
      const stored = yield* profile(cid)
      expect([(stored.config as Dict).model, "models" in stored]).toEqual(["other", false])
    })))

it.live("test_the_terminal_model_command_uses_the_saved_list_without_fetching", () =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(listing())
    return Effect.scoped(Effect.gen(function*() {
      const config = { provider: "openai-chat", auth: "none", api_base: "http://localhost:9000/v1", model: "local" }
      yield* session.write_settings({
        ...config,
        connections: { current: { name: "Current", models: ["local", "other"], config } }
      })
      yield* session.set_trust(tmp_path, true)
      const drv = yield* Driver.make(yield* session.create(tmp_path, { interactive: true }), tmp_path)
      expect(yield* drv.app.models()).toEqual(["local", "other"])
      expect(drv.out).not.toContain("Listing the models")
      expect(asked).toEqual([])
      yield* connections.mutate({ operation: "models", id: "current", models: ["local", "third"] })
      expect(yield* drv.app.models()).toEqual(["local", "third"])
      expect(asked).toEqual([])
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path, client)))
  }))
