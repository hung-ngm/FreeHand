import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as google from "../src/freehand/google.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { FakeAnthropic, FakeChat, text } from "./fake_providers.ts"
import { make_session, meta, run_agent } from "./fakes.ts"

const ROOT = "/v1/projects/my-project/locations/global"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-vertex-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const with_tokens = (tokens: ReadonlyArray<string>) => {
  const given = [...tokens]
  const asked: Array<boolean> = []
  const google: auth.GoogleSignIn = {
    installed: true,
    token: (force_refresh) =>
      Effect.sync(() => {
        asked.push(force_refresh)
        return given.shift()!
      })
  }
  return { asked, provide: Effect.provideService(auth.GoogleCredentials, google) }
}

it.effect("test_gemini_on_vertex_gets_the_google_token_as_a_bearer_and_a_new_one_when_it_is_refused", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([["error", 401, { error: { message: "token expired" } }], { content: "vertex ok" }])
      const h = make_session(tmp_path, srv.url + ROOT + "/endpoints/openapi", {
        provider: providers.CHAT,
        auth: "google",
        model: "google/gemini-4-neon",
        pricing_per_token: null
      })
      const google = with_tokens(["stale-token", "fresh-token"])
      expect(yield* run_agent(h, srv.client).pipe(google.provide)).toBe(0)
      expect(meta(h).finish_summary).toBe("vertex ok")
      expect(google.asked).toEqual([false, true])
      const chat = ROOT + "/endpoints/openapi/chat/completions"
      expect(srv.paths).toEqual([chat, chat])
      expect(srv.headers.map((headers) => headers.authorization)).toEqual(["Bearer stale-token", "Bearer fresh-token"])
      expect(srv.requests[1]!.model).toBe("google/gemini-4-neon")
    })
  ))

it.effect("test_claude_on_vertex_goes_through_the_sdks_vertex_client_with_the_model_in_the_path", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([[text("claude on vertex ok")]])
      const h = make_session(tmp_path, srv.url + ROOT, {
        provider: providers.ANTHROPIC,
        auth: "google",
        model: "claude-opus-5-5",
        pricing_per_token: null
      })
      const google = with_tokens(["google-token"])
      expect(yield* run_agent(h, srv.client).pipe(google.provide)).toBe(0)
      expect(meta(h).finish_summary).toBe("claude on vertex ok")
      expect(srv.paths[0]!.startsWith(ROOT + "/publishers/anthropic/models/claude-opus-5-5:")).toBe(true)
      expect(srv.headers[0]!.authorization).toBe("Bearer google-token")
      expect(Object.hasOwn(srv.headers[0]!, "x-api-key")).toBe(false)
      expect(srv.requests[0]!.anthropic_version).toBe("vertex-2023-10-16")
      expect(Object.hasOwn(srv.requests[0]!, "model")).toBe(false)
    })
  ))

it.effect("test_the_runtime_alone_has_no_google_sign_in_and_says_so", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "never sent" }])
      const h = make_session(tmp_path, srv.url + ROOT + "/endpoints/openapi", {
        provider: providers.CHAT,
        auth: "google",
        model: "google/gemini-4-neon"
      })
      expect(yield* run_agent(h, srv.client)).toBe(1)
      expect(srv.requests.length).toBe(0)
      expect(meta(h).status).toBe("error")
      expect(meta(h).finish_summary).toBe(auth.GOOGLE_INSTALL)
    })
  ))

class Creds implements google.Credentials {
  token: string | null = null
  valid = false
  refreshed = 0
  fail: Error | null = null
  readonly expire = () => {
    this.valid = false
  }
  readonly getAccessToken = async () => {
    if (!this.valid || !this.token) {
      if (this.fail) throw this.fail
      this.refreshed += 1
      this.token = `token-${this.refreshed}`
      this.valid = true
    }
    return { token: this.token }
  }
}

const fake_google = (missing = false) => {
  const creds = new Creds()
  const asked: Array<ReadonlyArray<string>> = []
  const library: google.Library = {
    find: async (scopes) => {
      asked.push([...scopes])
      if (missing) throw new Error("Could not load the default credentials.")
      return creds
    }
  }
  return { creds, asked, signin: google.make(library) }
}

const refused = (message: string) => Object.assign(new Error(message), { response: { status: 400 } })

it.effect("test_a_token_is_read_once_and_refreshed_when_it_has_expired_or_was_refused", () =>
  Effect.gen(function*() {
    const { creds, asked, signin } = fake_google()
    expect(yield* signin.token(false)).toBe("token-1")
    expect(yield* signin.token(false)).toBe("token-1")
    expect(asked).toEqual([["https://www.googleapis.com/auth/cloud-platform"]])
    creds.valid = false
    expect(yield* signin.token(false)).toBe("token-2")
    expect(yield* signin.token(true)).toBe("token-3")
    expect(asked.length).toBe(1)
  }))

it.effect("test_no_sign_in_or_a_revoked_one_asks_for_gcloud_and_an_unreachable_google_is_worth_retrying", () =>
  Effect.gen(function*() {
    const none = yield* Effect.flip(fake_google(true).signin.token(false))
    expect(none._tag).toBe("NeedLogin")
    expect(none.message).toMatch(/gcloud auth application-default login/)
    const { creds, asked, signin } = fake_google()
    creds.fail = new Error("offline")
    const offline = yield* Effect.flip(signin.token(false))
    expect(offline._tag).toBe("AuthError")
    creds.fail = refused("revoked")
    const revoked = yield* Effect.flip(signin.token(false))
    expect(revoked._tag).toBe("NeedLogin")
    expect(revoked.message).toMatch(/revoked/)
    creds.fail = null
    expect(yield* signin.token(false)).toBe("token-1")
    expect(asked.length).toBe(2)
    const runtime_only = yield* Effect.flip(auth.google_token())
    expect(runtime_only.message).toMatch(/freehand-ai\[vertex\]/)
  }))

it.effect("test_the_sign_in_is_looked_for_where_gcloud_keeps_it", () =>
  temporary((tmp_path) => {
    const gcloud = join(tmp_path, "gcloud")
    const env = (extra: Record<string, string> = {}) =>
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: tmp_path, CLOUDSDK_CONFIG: gcloud, ...extra } }))
    const installed = Effect.provideService(auth.GoogleCredentials, {
      installed: true,
      token: () => Effect.succeed("")
    })
    return Effect.gen(function*() {
      expect(yield* auth.google_problem.pipe(installed, Effect.provide(env()))).toBe(auth.GOOGLE_LOGIN)
      mkdirSync(gcloud, { recursive: true })
      writeFileSync(join(gcloud, "application_default_credentials.json"), "{}")
      expect(yield* auth.google_problem.pipe(installed, Effect.provide(env()))).toBe(null)
      const named = env({ GOOGLE_APPLICATION_CREDENTIALS: join(tmp_path, "missing.json") })
      expect(yield* auth.google_problem.pipe(installed, Effect.provide(named))).toMatch(/does not exist/)
      expect(yield* auth.google_problem.pipe(Effect.provide(named))).toBe(auth.GOOGLE_INSTALL)
    }).pipe(Effect.provide(BunFileSystem.layer))
  }))
