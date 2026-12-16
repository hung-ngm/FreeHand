import { expect, it } from "@effect/vitest"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import { FakeAuth, signed_in_store } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-auth-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const signed_in = (home: string, fake: FakeAuth, env: Record<string, string> = {}) =>
  Layer.mergeAll(
    BunFileSystem.layer,
    Layer.succeed(HttpClient.HttpClient, fake.client),
    ConfigProvider.layer(ConfigProvider.fromEnv({
      env: { HOME: home, FREEHAND_HOME: home, FREEHAND_AUTH_BASE: fake.url, ...env },
      preserveEmptyStrings: true
    }))
  )

const saved = (home: string) => JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))

const active = (home: string) => {
  const data = saved(home)
  return data.accounts[data.active]
}

const sleeping = TestClock.testClockWith((clock) =>
  Effect.gen(function*() {
    while (clock.stateUnsafe().sleeps.length === 0) yield* Effect.yieldNow
  })
)

it.effect("test_refresh_rotates_tokens_without_sending_scope", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      yield* signed_in_store(home, { expires_in: 10 })
      const store = yield* auth.Store.make()
      expect(yield* store.access_token()).toBe("access-1")
      expect(fake.forms[0]).toEqual({
        grant_type: "refresh_token",
        client_id: "oaiapp_test",
        refresh_token: "refresh-0",
        resource: "https://api.openai.com/v1"
      })
      expect(active(home).refresh_token).toBe("refresh-1")
      expect(yield* store.access_token()).toBe("access-1")
      expect(fake.forms.length).toBe(1)
      expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_terminal_refresh_error_clears_tokens_but_keeps_the_registration", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    fake.refresh_error = "refresh_token_reused"
    return Effect.gen(function*() {
      yield* signed_in_store(home, { expires_in: 10 })
      const store = yield* auth.Store.make()
      const failed = yield* Effect.flip(store.access_token())
      expect(failed).toBeInstanceOf(auth.NeedLogin)
      expect(failed.message).toBe("the ChatGPT sign-in is no longer valid (refresh_token_reused); run `freehand login`")
      const acct = active(home)
      expect(Object.hasOwn(acct, "refresh_token")).toBe(false)
      expect(Object.hasOwn(acct, "access_token")).toBe(false)
      expect(acct.client_id).toBe("oaiapp_test")
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_a_chatgpt_sign_in_is_never_sent_to_another_address_or_over_a_named_key", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      yield* signed_in_store(home)
      const resp = { provider: "openai-responses", auth: "auto" }
      expect(yield* runtime.plan_signs(resp)).toBe(true)
      expect(yield* runtime.plan_signs({ ...resp, api_base: "https://api.openai.com/v1/" })).toBe(true)
      expect(yield* runtime.plan_signs({ ...resp, api_base: "http://127.0.0.1:18990/v1" })).toBe(false)
      expect(yield* runtime.plan_signs({ ...resp, api_key_env: "FAKEKEY" })).toBe(false)
      expect(yield* runtime.plan_signs({ ...resp, auth: "api_key" })).toBe(false)
      expect(yield* runtime.plan_signs({ ...resp, auth: "chatgpt", api_base: "http://127.0.0.1:1/v1" })).toBe(true)
      expect(yield* runtime.plan_signs({ provider: "anthropic", auth: "auto" })).toBe(false)
    }).pipe(Effect.provide(signed_in(home, fake, { FAKEKEY: "k" })))
  }))

it.effect("test_the_home_is_private_to_its_owner_even_if_an_older_version_left_it_open", () =>
  temporary((tmp_path) => {
    const fresh = join(tmp_path, "fresh")
    const old = join(tmp_path, "old")
    const at = (home: string) =>
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { FREEHAND_HOME: home }, preserveEmptyStrings: true }))
    return Effect.gen(function*() {
      expect(yield* auth.home.pipe(Effect.provide(at(fresh)))).toBe(fresh)
      expect(statSync(fresh).mode & 0o777).toBe(0o700)
      mkdirSync(old, { mode: 0o755 })
      chmodSync(old, 0o755)
      yield* auth.home.pipe(Effect.provide(at(old)))
      expect(statSync(old).mode & 0o777).toBe(0o700)
    }).pipe(Effect.provide(BunFileSystem.layer))
  }))

it.effect("test_concurrent_refreshes_rotate_the_refresh_token_once", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth({ rotate_refresh_tokens: true })
    return Effect.gen(function*() {
      yield* signed_in_store(home, { expires_in: 10 })
      const store = yield* auth.Store.make()
      const tokens = yield* Effect.all(
        [store.access_token(), store.access_token(), (yield* auth.Store.make()).access_token()],
        { concurrency: "unbounded" }
      )
      expect(tokens).toEqual(["access-1", "access-1", "access-1"])
      expect([fake.issued, fake.forms.length]).toEqual([1, 1])
      expect(active(home).refresh_token).toBe("refresh-1")
      expect(existsSync(join(home, "auth.json.lock"))).toBe(false)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_a_refresh_waits_for_the_lock_another_process_holds", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const lock = join(home, "auth.json.lock")
    const fake = new FakeAuth({ rotate_refresh_tokens: true })
    return Effect.gen(function*() {
      yield* signed_in_store(home, { expires_in: 10 })
      writeFileSync(lock, `${process.pid}\n`)
      const store = yield* auth.Store.make()
      const refreshing = yield* Effect.forkChild(store.access_token())
      yield* sleeping
      expect(fake.forms.length).toBe(0)
      yield* signed_in_store(home, { access: "access-from-the-other-process" })
      rmSync(lock)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(refreshing)).toBe("access-from-the-other-process")
      expect(fake.forms.length).toBe(0)
      expect(existsSync(lock)).toBe(false)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_a_lock_left_by_a_process_that_is_gone_or_stuck_is_taken_over", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const lock = join(home, "auth.json.lock")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      yield* signed_in_store(home, { expires_in: 10 })
      writeFileSync(lock, `${2 ** 22 + 1}\n`)
      const store = yield* auth.Store.make()
      expect(yield* store.access_token()).toBe("access-1")
      expect(existsSync(lock)).toBe(false)

      yield* TestClock.setTime(Date.now())
      writeFileSync(lock, `${process.pid}\n`)
      const long_ago = new Date(Date.now() - (auth.LOCK_STALE_S + 60) * 1000)
      utimesSync(lock, long_ago, long_ago)
      expect(yield* store.access_token(true)).toBe("access-2")
      expect(fake.forms.length).toBe(2)
      expect(existsSync(lock)).toBe(false)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))
