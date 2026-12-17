import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import * as Effect from "effect/Effect"
import * as connections from "../src/freehand/connections.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { signed_in_store } from "./fakes.ts"
import { add, type Answer, fake, in_web, listing, WORK } from "./connections.ts"
import { freehand_home, in_tmp } from "./headless.ts"
import { bench_post } from "./web.ts"

it.live("test_save_requests_a_check_only_when_connection_details_change", () =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(listing())
    return in_web(tmp_path, client, (s) =>
      Effect.gen(function*() {
        const post = (data: Dict) => Effect.map(bench_post(s, "connection", null, data), (r) => r.data)
        const config: Dict = {
          provider: "openai-chat",
          api_base: "https://work.example/v1",
          auth: "api_key",
          api_key_env: "FIXTURE_CHECK_KEY",
          model: "custom"
        }
        const made = yield* post({ name: "Work", config })
        expect(made.check_required).toBe(true)
        const cid = made.id
        for (
          const change of [
            {},
            { model: "other" },
            { reasoning_effort: "low" },
            { max_output_tokens: 500 },
            { api_base: "https://work.example/v1/" }
          ]
        ) {
          Object.assign(config, change)
          expect((yield* post({ id: cid, name: "Renamed", config })).check_required).toBe(false)
        }
        for (
          const change of [
            { api_base: "https://other.example/v1" },
            { auth: "none" },
            { api_key_env: "FIXTURE_OTHER_KEY" },
            { provider: "openai-responses" },
            { gateway: { api_base: "https://gateway.example/v1", api_key_env: "FIXTURE_GATEWAY_KEY" } }
          ]
        ) {
          Object.assign(config, change)
          expect((yield* post({ id: cid, name: "Work", config })).check_required).toBe(true)
        }
        for (const extra of [{ key: "fixture-only" }, { remove_key: true }]) {
          expect((yield* post({ id: cid, name: "Work", config, ...extra })).check_required).toBe(true)
        }
        expect((yield* post({ id: cid, operation: "activate" })).check_required).toBe(false)
        expect((yield* post({ id: "current", operation: "activate" })).check_required).toBe(false)
        expect((yield* post({ id: cid, operation: "delete", confirm: true })).check_required).toBe(false)
        expect(asked).toEqual([])
      }))
  }))

const status = (code: number) => () => new Response("fixture-private", { status: code })
const broken = (code: string) => () => Object.assign(new Error("fixture-private"), { code })

describe("test_check_failure_keeps_saved_config_and_never_echoes_third_party_text", () => {
  const cases: ReadonlyArray<readonly [string, Answer, string, string]> = [
    ["401", status(401), "unauthorized", "401"],
    ["403", status(403), "forbidden", "403"],
    ["404", status(404), "unsupported", "manually"],
    ["405", status(405), "unsupported", "manually"],
    ["429", status(429), "http", "429"],
    ["503", status(503), "http", "503"],
    ["TimeoutError", broken("TimeoutError"), "timeout", "timed out"],
    ["URLError(TimeoutError)", broken("ETIMEDOUT"), "timeout", "timed out"],
    ["URLError", broken("ENOTFOUND"), "network", "network"],
    ["undecodable", () => new Response("fixture-private"), "unknown", "manually"]
  ]
  for (const [id, answer, code, detail] of cases) {
    it.live(id, () =>
      in_tmp((tmp_path) =>
        in_web(tmp_path, fake(answer).client, (s) =>
          Effect.gen(function*() {
            const cid = yield* add(s, WORK, { key: "fixture-only-key" })
            const before = readFileSync(yield* session.settings_path)
            const result = yield* bench_post(s, "connection-models", null, { id: cid })
            expect([result.status, result.data.code]).toEqual([502, "discovery_" + code])
            expect(String(result.data.error)).toContain(detail)
            expect(JSON.stringify(result.data)).not.toContain("fixture-private")
            expect(readFileSync(yield* session.settings_path)).toEqual(before)
          }))
      ))
  }
  for (
    const [id, error, code, detail] of [
      ["NeedLogin", new auth.NeedLogin({ message: "fixture-private" }), "credentials", "sign in"],
      ["AuthError", new auth.AuthError({ message: "fixture-private" }), "signin", "refresh"]
    ] as const
  ) {
    it(id, () => {
      const [found, said] = connections.discovery_error(error)
      expect(found).toBe(code)
      expect(said).toContain(detail)
      expect(said).not.toContain("fixture-private")
    })
  }
})

it.live("test_sdk_errors_use_only_status_or_exception_category", () =>
  in_tmp((tmp_path) => {
    let answer: Answer = status(401)
    const { client } = fake((request, url) => answer(request, url))
    return in_web(tmp_path, client, (s) =>
      Effect.gen(function*() {
        const cid = yield* add(s, { provider: providers.ANTHROPIC, auth: "api_key" }, { key: "fixture-only" })
        for (
          const [given, code] of [
            [status(401), "unauthorized"],
            [broken("ECONNREFUSED"), "network"]
          ] as const
        ) {
          answer = given
          const result = yield* bench_post(s, "connection-models", null, { id: cid })
          expect([result.status, result.data.code]).toEqual([502, "discovery_" + code])
          expect(JSON.stringify(result.data)).not.toContain("fixture-private")
        }
        expect(connections.discovery_error(new auth.RequestFailed({ exception: "APITimeoutError" }))[0])
          .toBe("timeout")
      }))
  }))

describe("test_discovery_fetches_once_with_a_short_timeout", () => {
  for (const mode of ["compatible", "gateway", "chatgpt"] as const) {
    it.live(mode, () =>
      in_tmp((tmp_path) => {
        const { asked, client } = fake(listing())
        let config: Dict = { provider: providers.CHAT, api_base: "https://fixture.example/v1", auth: "none" }
        if (mode === "gateway") {
          config.gateway = { api_base: "https://gateway.example/v1", api_key_env: "FIXTURE_GATEWAY_KEY" }
        } else if (mode === "chatgpt") {
          config = { provider: providers.RESPONSES, auth: "chatgpt" }
        }
        return in_web(tmp_path, client, (s) =>
          Effect.gen(function*() {
            if (mode === "chatgpt") yield* signed_in_store(freehand_home(tmp_path))
            const cid = yield* add(s, config)
            const result = yield* bench_post(s, "connection-models", null, { id: cid })
            expect([result.status, result.data.models]).toEqual([200, ["fixture-model"]])
            expect(asked.length).toBe(1)
            expect(asked[0]!.split("?")[0]!.endsWith("/models")).toBe(true)
            if (mode === "gateway") expect(asked[0]).toBe("https://gateway.example/v1/models")
          }))
      }))
  }
})

it.live("test_anthropic_discovery_does_not_retry_or_follow_pages", () =>
  in_tmp((tmp_path) => {
    const { asked, client } = fake(() =>
      Response.json({ data: [{ id: "fixture-claude", display_name: "Fixture", max_input_tokens: 1000 }] })
    )
    return in_web(tmp_path, client, (s) =>
      Effect.gen(function*() {
        const cid = yield* add(s, { provider: providers.ANTHROPIC, auth: "api_key" }, { key: "fixture-only" })
        const result = yield* bench_post(s, "connection-models", null, { id: cid })
        expect([result.status, result.data.models]).toEqual([200, ["fixture-claude"]])
        expect(asked).toEqual(["https://api.anthropic.com/v1/models?limit=1000"])
      }))
  }))

it.live("test_empty_model_list_is_not_an_authentication_failure", () =>
  in_tmp((tmp_path) =>
    in_web(tmp_path, fake(() => Response.json({ data: [] })).client, (s) =>
      Effect.gen(function*() {
        const cid = yield* add(s)
        const result = yield* bench_post(s, "connection-models", null, { id: cid })
        expect([result.status, result.data]).toEqual([200, { models: [], current: "custom", metadata: {} }])
      }))
  ))
