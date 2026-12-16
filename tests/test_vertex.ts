import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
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
