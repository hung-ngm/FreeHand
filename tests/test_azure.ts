import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as providers from "../src/freehand/runtime/providers.ts"
import { FakeAnthropic, text } from "./fake_providers.ts"
import { FakeResponses, make_session, meta, run_agent, say } from "./fakes.ts"

const KEY = "azure-key-never-shown"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-azure-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it.effect("test_azure_openai_gets_the_key_as_a_bearer_token_over_http_and_the_deployment_name", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("azure ok")]])
      const h = make_session(tmp_path, srv.url + "/openai/v1", {
        provider: providers.RESPONSES,
        auth: "auto",
        api_key_env: "AZURE_OPENAI_API_KEY",
        model: "prod-gpt",
        pricing_per_token: null
      })
      expect(yield* run_agent(h, srv.client, { AZURE_OPENAI_API_KEY: KEY })).toBe(0)
      expect(meta(h).finish_summary).toBe("azure ok")
      expect(srv.paths[0]).toBe("/openai/v1/responses")
      expect(srv.headers[0]!.authorization).toBe(`Bearer ${KEY}`)
      expect(srv.requests[0]!.model).toBe("prod-gpt")
      expect(srv.requests[0]!.store).toBe(false)
    })
  ))

it.effect("test_claude_in_foundry_gets_the_key_as_x_api_key_at_the_anthropic_path", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeAnthropic([[text("foundry ok")]])
      const h = make_session(tmp_path, srv.url + "/anthropic", {
        provider: providers.ANTHROPIC,
        api_key_env: "ANTHROPIC_FOUNDRY_API_KEY",
        model: "claude-opus-5-5",
        pricing_per_token: null
      })
      expect(yield* run_agent(h, srv.client, { ANTHROPIC_FOUNDRY_API_KEY: KEY })).toBe(0)
      expect(meta(h).finish_summary).toBe("foundry ok")
      expect(srv.paths[0]!.startsWith("/anthropic/v1/messages")).toBe(true)
      expect(srv.headers[0]!["x-api-key"]).toBe(KEY)
    })
  ))
