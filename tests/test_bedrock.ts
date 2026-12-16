import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as providers from "../src/freehand/runtime/providers.ts"
import { FakeAnthropic, FakeChat, text } from "./fake_providers.ts"
import { make_session, meta, run_agent } from "./fakes.ts"

const KEY = "bedrock-key-never-shown"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-bedrock-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it.effect("test_claude_on_bedrock_gets_the_key_as_the_anthropic_sdk_sends_it_and_the_model_id_verbatim", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([[text("bedrock ok")]])
      const h = make_session(tmp_path, srv.url + "/anthropic", {
        provider: "anthropic",
        api_key_env: "AWS_BEARER_TOKEN_BEDROCK",
        model: "global.anthropic.claude-opus-5-5",
        pricing_per_token: null
      })
      expect(yield* run_agent(h, srv.client, { AWS_BEARER_TOKEN_BEDROCK: KEY })).toBe(0)
      expect(meta(h).finish_summary).toBe("bedrock ok")
      expect(srv.paths[0]!.startsWith("/anthropic/v1/messages")).toBe(true)
      expect(srv.headers[0]!["x-api-key"]).toBe(KEY)
      expect(srv.requests[0]!.model).toBe("global.anthropic.claude-opus-5-5")
    })
  ))

it.effect("test_gpt_oss_on_bedrock_gets_the_key_as_a_bearer_token_and_the_model_id_with_its_colon", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "chat ok" }])
      const h = make_session(tmp_path, srv.url + "/openai/v1", {
        provider: providers.CHAT,
        api_key_env: "AWS_BEARER_TOKEN_BEDROCK",
        model: "openai.gpt-oss-120b-1:0",
        pricing_per_token: null
      })
      expect(yield* run_agent(h, srv.client, { AWS_BEARER_TOKEN_BEDROCK: KEY })).toBe(0)
      expect(meta(h).finish_summary).toBe("chat ok")
      expect(srv.paths[0]).toBe("/openai/v1/chat/completions")
      expect(srv.headers[0]!.authorization).toBe(`Bearer ${KEY}`)
      expect(srv.requests[0]!.model).toBe("openai.gpt-oss-120b-1:0")
    })
  ))
