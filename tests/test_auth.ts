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
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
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

it.live("test_an_empty_lock_file_left_by_the_python_harness_is_taken_over", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const lock = join(tmp_path, "config.lock")
      writeFileSync(lock, "")
      const states = [yield* auth._lock_state(yield* FileSystem.FileSystem, lock, true)]
      utimesSync(lock, new Date(Date.now() - 2000), new Date(Date.now() - 2000))
      states.push(yield* auth._lock_state(yield* FileSystem.FileSystem, lock, true))
      expect(states).toEqual(["held", "stale"])
    }).pipe(Effect.provide(BunFileSystem.layer))
  ))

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

interface Browser {
  readonly client_id?: string | null
  readonly state?: string
  readonly seen?: Record<string, string>
  readonly nonce?: string
}

const browser = (fake: FakeAuth, options: Browser = {}) => (url: string) =>
  Effect.promise(async () => {
    const q = Object.fromEntries(new URL(url).searchParams)
    if (options.seen) Object.assign(options.seen, q)
    fake.nonce = options.nonce ?? q.nonce!
    const params: Record<string, string> = {
      code: "code-1",
      state: options.state ?? q.state!,
      scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke"
    }
    const client_id = options.client_id === undefined ? "oaiapp_test" : options.client_id
    if (client_id) params.client_id = client_id
    await (await fetch(`${q.redirect_uri}?${new URLSearchParams(params)}`)).text()
  })

const quiet = () => {}

const sign_in = (fake: FakeAuth, options: Browser = {}) =>
  Effect.flatMap(auth.Store.make(), (store) =>
    auth.login(store, { port: 0, open_browser: browser(fake, options), notify: quiet }))

const b64url_sha256 = (text: string) =>
  createHash("sha256").update(text).digest("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")

it.live("test_first_sign_in_registers_and_stores_credentials_privately", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      const seen: Record<string, string> = {}
      const [acct, first] = yield* sign_in(fake, { seen })
      const store = yield* auth.Store.make()
      expect(first && acct.client_id === "oaiapp_test" && acct.email === "dev@example.com").toBe(true)
      expect(acct.plan_usage).toBe(true)
      expect(yield* store.has_login()).toBe(true)
      expect(seen.client_id).toBe("dynamic_agent_client")
      expect(seen.agent_name_hint).toBe("Freehand")
      expect(seen.ext_agent_host_id!.startsWith("urn:uuid:")).toBe(true)
      expect(seen.ext_agent_host_id).toBe(yield* store.host_id())
      expect(seen.scope!.split(" ")).toEqual([
        "openid",
        "profile",
        "email",
        "offline_access",
        "resource.invoke",
        "chatgpt.tokens.use.direct"
      ])
      expect(seen.resource).toBe("https://api.openai.com/v1")
      expect(seen.code_challenge_method).toBe("S256")
      expect(seen.redirect_uri!.startsWith("http://127.0.0.1:")).toBe(true)
      expect(seen.redirect_uri!.endsWith("/auth/callback")).toBe(true)
      const form = fake.forms[0]!
      expect(form.grant_type).toBe("authorization_code")
      expect(form.client_id).toBe("oaiapp_test")
      expect(form.redirect_uri).toBe(seen.redirect_uri)
      expect(form.resource).toBe("https://api.openai.com/v1")
      expect(b64url_sha256(form.code_verifier!)).toBe(seen.code_challenge)
      expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600)
      const data = saved(home)
      expect(data.active).toBe("user-1")
      expect(data.accounts["user-1"].refresh_token).toBe("refresh-1")
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.live("test_wrong_state_is_ignored_and_the_real_callback_still_completes", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      const store = yield* auth.Store.make()
      const open_browser = (url: string) =>
        Effect.andThen(browser(fake, { state: "forged" })(url), browser(fake)(url))
      const [acct] = yield* auth.login(store, { port: 0, open_browser, notify: quiet })
      expect(acct.client_id).toBe("oaiapp_test")
      expect(fake.forms.length).toBe(1)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.live("test_registration_without_issued_client_id_is_incomplete", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      const error = yield* Effect.flip(sign_in(fake, { client_id: null }))
      expect(error.message).toMatch(/registration incomplete/)
      expect(fake.forms).toEqual([])
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.live("test_later_sign_in_reuses_the_issued_client_id", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      const store = yield* auth.Store.make()
      yield* sign_in(fake)
      yield* auth.logout(store)
      const seen: Record<string, string> = {}
      const [acct, first] = yield* sign_in(fake, { client_id: null, seen })
      expect(first).toBe(false)
      expect(acct.client_id).toBe("oaiapp_test")
      expect(seen.client_id).toBe("oaiapp_test")
      expect("agent_name_hint" in seen).toBe(false)
      expect(seen.login_hint).toBe("dev@example.com")
      expect(seen.ext_agent_host_id).toBe(yield* store.host_id())
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.live("test_nonce_mismatch_is_rejected", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      const error = yield* Effect.flip(sign_in(fake, { nonce: "another-sign-in" }))
      expect(error.message).toMatch(/nonce/)
      expect(yield* (yield* auth.Store.make()).active()).toBe(null)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.live("test_grant_without_plan_scope_disables_plan_usage", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth({ scope: "openid profile email offline_access" })
    return Effect.gen(function*() {
      const [acct] = yield* sign_in(fake)
      expect(acct.plan_usage).toBe(false)
      expect(yield* (yield* auth.Store.make()).has_login()).toBe(false)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_logout_revokes_the_refresh_token", () =>
  temporary((tmp_path) => {
    const home = join(tmp_path, "freehand-home")
    const fake = new FakeAuth()
    return Effect.gen(function*() {
      yield* signed_in_store(home)
      const store = yield* auth.Store.make()
      const host = yield* store.host_id()
      expect(yield* auth.logout(store)).toBe(true)
      expect(fake.revoked).toEqual([{ token: "refresh-0", token_type_hint: "refresh_token", client_id: "oaiapp_test" }])
      const acct = active(home)
      expect("refresh_token" in acct).toBe(false)
      expect(acct.client_id).toBe("oaiapp_test")
      expect(yield* store.host_id()).toBe(host)
    }).pipe(Effect.provide(signed_in(home, fake)))
  }))

it.effect("test_list_models_shows_only_listed_plan_models_and_reads_api_key_lists", () =>
  Effect.gen(function*() {
    const fake = new FakeAuth()
    const plan = yield* auth.list_models("t", fake.url + "/v1").pipe(
      Effect.provideService(HttpClient.HttpClient, fake.client)
    )
    expect(plan).toEqual([{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" }])
    const keyed = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ data: [{ id: "gpt-x" }, { object: "model" }] }))
      )
    )
    const listed = yield* auth.list_models("sk-test").pipe(Effect.provideService(HttpClient.HttpClient, keyed))
    expect(listed).toEqual([{ slug: "gpt-x", name: "gpt-x" }])
  }))
