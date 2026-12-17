import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as TestClock from "effect/testing/TestClock"
import * as connections from "../src/freehand/connections.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { add, type Answer, fake, in_web } from "./connections.ts"
import { signed_in_store } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, run_cli } from "./headless.ts"
import { Driver, wait_until } from "./repl_driver.ts"
import { bench_post, call, create, type Served } from "./web.ts"

const PRIVATE = "fixture-private-response"
const BASE = "https://fixture.example"

const refusing = (status: number): Answer => () =>
  Response.json({ type: "error", error: { type: "authentication_error", message: PRIVATE } }, {
    status,
    statusText: PRIVATE
  })

const configure = (s: Served, provider: string) =>
  add(s, {
    provider,
    api_base: provider === "anthropic" ? BASE : BASE + "/v1",
    auth: "api_key",
    model: "fixture-model"
  }, { key: "fixture-only", default: true }, "Discovery fixture")

const stepping = <A, E, R>(effect: Effect.Effect<A, E, R>, step: number) =>
  Effect.gen(function*() {
    const started = yield* Clock.currentTimeMillis
    const running = yield* Effect.forkChild(effect)
    for (let i = 0; i < 400 && running.pollUnsafe() === undefined; i++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
      yield* TestClock.adjust(step)
    }
    const value = yield* Fiber.join(running)
    return [value, (yield* Clock.currentTimeMillis) - started] as const
  })

describe("test_api_and_cli_use_settings_safe_errors", () => {
  for (const provider of ["anthropic", "openai-chat"]) {
    for (
      const [status, code, detail] of [[401, "unauthorized", "401"], [404, "unsupported", "manually"], [
        405,
        "unsupported",
        "manually"
      ]] as const
    ) {
      it.live(`${status}-${code}-${detail}-${provider}`, () =>
        in_tmp((tmp_path) => {
          const { asked, client } = fake(refusing(status))
          return in_web(tmp_path, client, (s) =>
            Effect.gen(function*() {
              const cid = yield* configure(s, provider)
              const sid = yield* create(s)
              const before = readFileSync(yield* session.settings_path)
              const expected = yield* bench_post(s, "connection-models", null, { id: cid })
              expect([expected.status, expected.data.code]).toEqual([502, "discovery_" + code])
              expect(String(expected.data.error)).toContain(detail)
              expect(JSON.stringify(expected.data)).not.toContain(PRIVATE)
              for (const route of ["/api/models", `/api/sessions/${sid}/models`]) {
                const got = yield* call(s, route)
                expect([got.status, got.data.code, got.data.error])
                  .toEqual([502, expected.data.code, expected.data.error])
                expect(JSON.stringify(got.data)).not.toContain(PRIVATE)
              }
              const ran = yield* run_cli(["models"], s.hub.cwd)
              expect([ran.rc, ran.out, ran.err.trim()]).toEqual([1, "", expected.data.error])
              expect(readFileSync(yield* session.settings_path)).toEqual(before)
              expect(asked.every((url) => new URL(url).pathname.startsWith("/v1/models"))).toBe(true)
            }))
        }))
    }
  }
})

it.live("test_missing_anthropic_key_keeps_freehands_own_guidance", () =>
  in_tmp((tmp_path) => {
    const variable = "FREEHAND_FIXTURE_MISSING_MODEL_KEY"
    const { asked, client } = fake(refusing(401))
    return in_web(tmp_path, client, (s) =>
      Effect.gen(function*() {
        yield* add(s, { provider: "anthropic", auth: "api_key", api_key_env: variable }, { default: true })
        const sid = yield* create(s)
        for (const route of ["/api/models", `/api/sessions/${sid}/models`]) {
          const got = yield* call(s, route)
          expect([got.status, got.data.code]).toEqual([502, "discovery_credentials"])
          expect(String(got.data.error)).toContain("freehand login anthropic")
          expect(String(got.data.error)).toContain(variable)
        }
        expect(asked).toEqual([])
      }))
  }))

it.effect("test_chatgpt_cli_bounds_signin_and_model_requests", () =>
  in_tmp((tmp_path) => {
    let hang: "token" | "list" | "metadata" | null = null
    let listed = 0
    let begun = 0
    let cut = 0
    const hung = Effect.andThen(
      Effect.map(Clock.currentTimeMillis, (now) => {
        begun = now
      }),
      Effect.onInterrupt(Effect.never, () =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          cut = now
        }))
    )
    const client = HttpClient.make((request, url) => {
      if (url.pathname.endsWith("/oauth/token")) return hung
      if (!url.pathname.endsWith("/models")) return Effect.die(new Error(`unexpected request to ${url.href}`))
      listed += 1
      if ((hang === "list" && listed === 1) || (hang === "metadata" && listed === 2)) return hung
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ models: [] })))
    })
    return Effect.gen(function*() {
      yield* session.write_settings({ provider: "openai-responses", auth: "chatgpt" })
      const bounds: Array<readonly [string, boolean]> = []
      for (const [phase, limit] of [["token", 60_000], ["list", 5_000], ["metadata", 5_000]] as const) {
        hang = phase
        listed = 0
        yield* signed_in_store(freehand_home(tmp_path), { expires_in: phase === "token" ? -10 : 3600 })
        const started = yield* Clock.currentTimeMillis
        const [ran] = yield* stepping(run_cli(["models"], tmp_path), 250)
        bounds.push([phase, ran.rc === 1 && cut - started >= limit && cut - begun <= limit + 1000])
      }
      expect(bounds).toEqual([["token", true], ["list", true], ["metadata", true]])
      hang = null
      listed = 0
      const ran = yield* run_cli(["models"], tmp_path)
      expect([ran.rc, ran.err, listed]).toEqual([0, "", 2])
    }).pipe(Effect.provide(cli_layer(tmp_path, client)))
  }))

describe("test_cli_times_out_without_retrying_a_silent_service", () => {
  for (const provider of ["anthropic", "openai-chat"]) {
    it.effect(provider, () =>
      in_tmp((tmp_path) => {
        const asked: Array<string> = []
        const client = HttpClient.make((_request, url) =>
          Effect.suspend(() => {
            asked.push(url.pathname)
            return Effect.never
          })
        )
        return Effect.gen(function*() {
          const config: Dict = {
            provider,
            api_base: provider === "anthropic" ? BASE : BASE + "/v1",
            auth: "api_key",
            model: "fixture-model"
          }
          yield* connections.mutate({ name: "Discovery fixture", config, key: "fixture-only", default: true })
          const [ran, took] = yield* stepping(run_cli(["models"], tmp_path), 100)
          expect(took).toBeGreaterThanOrEqual(4000)
          expect(took).toBeLessThan(10000)
          expect([ran.rc, ran.out, ran.err.trim()]).toEqual([1, "", "Connection check timed out. Try again later."])
          expect(asked.length).toBe(1)
          expect(asked[0]!.startsWith("/v1/models")).toBe(true)
        }).pipe(Effect.provide(cli_layer(tmp_path, client)))
      }))
  }
})

it.live("test_terminal_picker_uses_safe_error", () =>
  in_tmp((tmp_path) =>
    in_web(tmp_path, fake(refusing(401)).client, (s) =>
      Effect.gen(function*() {
        yield* configure(s, "anthropic")
        const controller = yield* s.hub.controller(yield* create(s))
        const driver = yield* Driver.make(controller.dir, controller.cwd)
        driver.send("/model\r")
        yield* wait_until(() => driver.out.includes("Authentication failed (HTTP 401)"),
          "safe model discovery error", 15000)
        yield* driver.wait_idle()
        expect(driver.out).not.toContain(PRIVATE)
        yield* driver.quit()
      }))))

describe("test_untrusted_exception_text_never_reaches_a_picker", () => {
  const errors: ReadonlyArray<readonly [string, ui.ModelsFailure]> = [
    ["LookupError", new auth.RequestFailed({ exception: "LookupError" })],
    ["KeyError", new auth.RequestFailed({ exception: "KeyError" })],
    ["RuntimeError", new auth.RequestFailed({ exception: "RuntimeError" })],
    ["TimeoutError", new auth.RequestFailed({ exception: "TimeoutError" })],
    ["AuthError", new auth.AuthError({ message: PRIVATE })]
  ]
  for (const [name, error] of errors) {
    it.live(name, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const shown: Array<string> = []
          const terminal = Object.create(ui.Interactive.prototype) as ui.Interactive
          Object.assign(terminal, {
            agent: { cfg: {} },
            model_cache: new Map(),
            wait: () => Effect.fail(error),
            say: (text: string) => shown.push(text)
          })
          yield* terminal.models()
          expect(shown.length).toBe(1)
          expect(JSON.stringify(shown)).not.toContain(PRIVATE)
        }).pipe(Effect.provide(cli_layer(tmp_path)))))
  }
})
