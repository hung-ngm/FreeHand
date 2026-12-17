import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as daemon from "../src/freehand/daemon.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { fetch_client, send_json } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { in_process } from "./mcp_fakes.ts"

const cut_off = (): Response =>
  new Response(new ReadableStream({ start: (controller) => controller.error(new Error("incomplete read")) }))

const truncating = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.make((request, url) =>
    Effect.map(
      client.execute(request),
      (response) =>
        url.pathname === "/api/shutdown" ? HttpClientResponse.fromWeb(request, cut_off()) : response
    )
  )

const answering = (respond: (path: string) => Response): HttpClient.HttpClient =>
  HttpClient.make((request, url) => Effect.sync(() => HttpClientResponse.fromWeb(request, respond(url.pathname))))

const STATE = { url: "http://127.0.0.1:1/?token=t", token: "t" }

const write_state = (tmp_path: string) => {
  mkdirSync(freehand_home(tmp_path), { recursive: true })
  writeFileSync(`${freehand_home(tmp_path)}/web.json`, JSON.stringify(STATE))
}

const no_start: session.Launch = () =>
  Effect.die(new Error("must not start a second server when the old one refused to stop"))

const started_reused_replaced = (truncated_shutdown: boolean) =>
  in_tmp((tmp_path) =>
    Effect.flatMap(fetch_client, (real) => {
      const client = truncated_shutdown ? truncating(real) : real
      const env = (build: string) => cli_layer(tmp_path, client, { FREEHAND_WEB_BUILD: build })
      return in_process(Effect.gen(function*() {
        const first = yield* daemon.ensure(tmp_path)
        const state = (yield* daemon.read_state)!
        expect(first.reused).toBe(false)
        expect(state.build).toBe("build-a")
        expect(statSync(yield* daemon.state_path).mode & 0o777).toBe(0o600)
        expect(yield* daemon.ensure(tmp_path)).toEqual({ ...first, reused: true })
        expect((yield* daemon.ping(state))!.busy).toBe(false)
        const second = yield* daemon.ensure(tmp_path).pipe(Effect.provide(env("build-b")))
        expect(second.reused).toBe(false)
        expect(second.url).not.toBe(first.url)
        expect(yield* daemon.ping(state)).toBe(null)
        expect((yield* daemon.read_state)!.build).toBe("build-b")
      })).pipe(Effect.provide(env("build-a")))
    })
  )

describe("test_a_background_server_is_started_reused_and_replaced_by_a_newer_build", () => {
  it.live("truncated_shutdown=False", () => started_reused_replaced(false))
  it.live("truncated_shutdown=True", () => started_reused_replaced(true))
})

it.live("test_an_out_of_date_server_that_is_working_is_kept", () =>
  in_tmp((tmp_path) => {
    write_state(tmp_path)
    const client = answering((path) => {
      expect(path).toBe("/api/ping")
      return send_json(200, { build: "old", busy: true, version: "0.1" })
    })
    return Effect.gen(function*() {
      expect(yield* daemon.ensure(".")).toEqual({ url: STATE.url, version: "0.1", reused: true, stale: true })
    }).pipe(Effect.provideService(session.Launcher, no_start), Effect.provide(cli_layer(tmp_path, client)))
  }))

it.live("test_an_idle_background_server_ends_and_says_so", () =>
  in_tmp((tmp_path) =>
    Effect.flatMap(fetch_client, (client) =>
      in_process(Effect.gen(function*() {
        yield* daemon.ensure(tmp_path)
        const state = (yield* daemon.read_state)!
        const end = Date.now() + 10_000
        while (Date.now() < end && (yield* daemon.read_state) !== null) yield* Effect.sleep("50 millis")
        expect(yield* daemon.read_state).toBe(null)
        expect(yield* daemon.ping(state)).toBe(null)
        expect(state.pid).toBeTruthy()
      })).pipe(Effect.provide(cli_layer(tmp_path, client, { FREEHAND_WEB_IDLE_S: "1" })))
    )
  ))

it.live("test_ping_treats_an_incomplete_response_as_unavailable", () =>
  Effect.gen(function*() {
    expect(yield* daemon.ping(STATE)).toBe(null)
  }).pipe(Effect.provideService(HttpClient.HttpClient, answering(cut_off))))

const refused = (status: number) =>
  in_tmp((tmp_path) => {
    write_state(tmp_path)
    const client = answering((path) =>
      path === "/api/ping"
        ? send_json(200, { build: "old", busy: false, version: "0.1" })
        : (expect(path).toBe("/api/shutdown"), send_json(status, { error: "Refused" }))
    )
    return Effect.gen(function*() {
      const exit = yield* Effect.exit(daemon.ensure(tmp_path))
      if (status === 409) {
        expect(exit).toEqual(Exit.succeed({ url: STATE.url, version: "0.1", reused: true, stale: true }))
      } else {
        expect(Exit.isFailure(exit)).toBe(true)
        const error = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined
        expect((error as { error: Dict } | undefined)?.error.code).toBe(status)
      }
    }).pipe(Effect.provideService(session.Launcher, no_start), Effect.provide(cli_layer(tmp_path, client)))
  })

describe("test_a_refused_shutdown_never_starts_a_second_server", () => {
  it.live("status=409", () => refused(409))
  it.live("status=403", () => refused(403))
  it.live("status=500", () => refused(500))
})
