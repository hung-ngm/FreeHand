import { expect, it } from "@effect/vitest"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import * as connections from "../src/freehand/connections.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { FakeAuth, signed_in_store } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, run_cli } from "./headless.ts"

const CHATGPT = { provider: "openai-responses", auth: "chatgpt" }

const stepping = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const running = yield* Effect.forkChild(effect)
    for (let step = 0; step < 300 && running.pollUnsafe() === undefined; step++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
      yield* TestClock.adjust("100 millis")
    }
    return yield* Fiber.join(running)
  })

const slow_auth = <A, E, R>(use: (tmp_path: string, srv: FakeAuth) => Effect.Effect<A, E, R>) =>
  in_tmp((tmp_path) => {
    const srv = new FakeAuth({ rotate_refresh_tokens: true, refresh_delay: 5.5 })
    return Effect.gen(function*() {
      yield* signed_in_store(freehand_home(tmp_path), { expires_in: 10 })
      yield* stepping(use(tmp_path, srv))
      yield* assert_sign_in_survived(srv)
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client, { FREEHAND_AUTH_BASE: srv.url })))
  })

const assert_sign_in_survived = (srv: FakeAuth) =>
  Effect.gen(function*() {
    const token = yield* stepping(Effect.result((yield* auth.Store.make()).access_token()))
    expect(token._tag === "Success" ? token.success : token.failure._tag).toBe("access-1")
    expect(srv.issued).toBe(1)
  })

it.effect("test_settings_check_does_not_sign_the_person_out_on_a_slow_token_endpoint", () =>
  slow_auth((tmp_path) =>
    Effect.gen(function*() {
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd, { recursive: true })
      const saved = yield* connections.mutate({ name: "Work", config: CHATGPT })
      const hub = new server.Hub(cwd)
      yield* Effect.exit(hub.workbench.post("connection-models", { id: saved.id }))
    })
  ))

it.effect("test_new_session_picker_does_not_sign_the_person_out_on_a_slow_token_endpoint", () =>
  slow_auth((tmp_path) =>
    Effect.gen(function*() {
      yield* connections.mutate({ name: "Work", config: CHATGPT, default: true })
      yield* Effect.exit(ui.models_reply(yield* session.new_config(tmp_path, { interactive: true })))
    })
  ))

it.effect("test_freehand_models_does_not_sign_the_person_out_on_a_slow_token_endpoint", () =>
  slow_auth((tmp_path) =>
    Effect.gen(function*() {
      expect((yield* run_cli(["models"], tmp_path)).rc).toBe(0)
    })
  ))
