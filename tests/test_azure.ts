import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as connections from "../src/freehand/connections.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { FakeAnthropic, text } from "./fake_providers.ts"
import { FakeResponses, make_session, meta, run_agent, say } from "./fakes.ts"
import { in_home, login as headless_login, new_config, presets } from "./headless.ts"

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

const login = (tmp_path: string, ...args: Array<string>) => headless_login(tmp_path, KEY + "\n", {}, ...args)

const current_service = (s: Dict) => server.Hub.prototype.current_service(s)

it.effect("test_login_azure_names_the_resource_and_the_deployment_the_model_is_called_by", () =>
  in_home((tmp_path) =>
    Effect.gen(function*() {
      const ran = yield* login(tmp_path, "azure", "--resource", "contoso-ai", "--deployment", "prod-gpt")
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("New sessions use Azure OpenAI")
      expect(ran.out).not.toContain(KEY)
      expect((yield* (yield* auth.Store.make()).api_keys()).AZURE_OPENAI_API_KEY).toBe(KEY)
      const cfg = yield* new_config(tmp_path)
      expect([cfg.provider, cfg.api_key_env]).toEqual([providers.RESPONSES, "AZURE_OPENAI_API_KEY"])
      expect([cfg.api_base, cfg.model]).toEqual(["https://contoso-ai.openai.azure.com/openai/v1", "prod-gpt"])
      expect(yield* session.credentials_problem(cfg)).toBe(null)
    })
  ))

it.effect("test_claude_in_foundry_offers_a_deployment_named_for_the_model", () =>
  in_home((tmp_path) =>
    Effect.gen(function*() {
      expect((yield* login(tmp_path, "azure-claude", "--resource", "contoso-ai")).rc).toBe(0)
      const cfg = yield* new_config(tmp_path)
      expect([cfg.provider, cfg.api_key_env]).toEqual([providers.ANTHROPIC, "ANTHROPIC_FOUNDRY_API_KEY"])
      expect(cfg.api_base).toBe("https://contoso-ai.services.ai.azure.com/anthropic")
      expect([cfg.model, cfg.context_window]).toEqual(["claude-opus-5-5", 1000000])
    })
  ))

describe("test_no_key_is_saved_without_a_resource_name_that_stays_on_azures_host", () => {
  for (const resource of ["", "evil.com/x", "contoso.evil", "-dash", "Contoso_AI"]) {
    it.effect(`resource=${resource}`, () =>
      in_home((tmp_path) =>
        Effect.gen(function*() {
          const ran = yield* login(tmp_path, "azure", ...(resource ? [`--resource=${resource}`] : []))
          expect(ran.rc).toBe(1)
          expect(ran.err).toContain("resource name like my-resource")
          expect(ran.err.includes("--resource")).toBe(!resource)
          expect(Object.hasOwn(yield* (yield* auth.Store.make()).api_keys(), "AZURE_OPENAI_API_KEY")).toBe(false)
        })
      ))
  }
})

it.effect("test_an_azure_connection_is_named_for_its_service_and_openais_own_address_is_still_openai", () =>
  in_home(() =>
    Effect.gen(function*() {
      const azure = {
        provider: providers.RESPONSES,
        api_key_env: "AZURE_OPENAI_API_KEY",
        api_base: "https://contoso-ai.openai.azure.com/openai/v1",
        model: "prod-gpt"
      }
      expect(connections.label(azure)).toBe("Azure OpenAI")
      expect(yield* current_service(azure)).toBe("azure")
      const claude = {
        provider: providers.ANTHROPIC,
        api_key_env: "ANTHROPIC_FOUNDRY_API_KEY",
        api_base: "https://contoso-ai.services.ai.azure.com/anthropic"
      }
      expect(connections.label(claude)).toBe("Azure Foundry Claude")
      expect(yield* current_service(claude)).toBe("azure-claude")
      expect(yield* current_service({ provider: providers.RESPONSES, auth: "api_key" })).toBe("openai")
      expect(session.service_of(providers.RESPONSES, "https://contoso-ai.openai.azure.com.evil.com/openai/v1"))
        .toBe(null)
      expect(yield* current_service({ ...azure, api_base: "https://gateway.example/v1" })).toBe(null)
    })
  ))

it.effect("test_the_page_asks_for_the_resource_and_the_deployment_and_refuses_an_address_left_open", () =>
  in_home(() =>
    Effect.gen(function*() {
      const azure = (yield* presets).azure!
      expect([azure.places!.resource!.value, azure.deployment]).toEqual(["", true])
      expect(azure.config.api_base).toBe("https://{resource}.openai.azure.com/openai/v1")
      expect(azure.address).toBe(azure.config.api_base)
      expect(Object.hasOwn(azure.config, "deployment")).toBe(false)
      expect(azure.config.model).toBe(session.DEFAULT_MODEL)
      expect((yield* Effect.flip(connections.validate(azure.config))).message).toMatch(/resource/)
      const saved = yield* connections.mutate({
        name: "Azure OpenAI",
        key: KEY,
        default: true,
        config: { ...azure.config, api_base: azure.address.replace("{resource}", "contoso-ai"), model: "prod-gpt" }
      })
      expect(saved.ok).toBe(true)
      expect((yield* (yield* auth.Store.make()).api_keys()).AZURE_OPENAI_API_KEY).toBe(KEY)
      const settings = yield* session.load_settings
      expect([settings.api_base, settings.model]).toEqual(["https://contoso-ai.openai.azure.com/openai/v1", "prod-gpt"])
    })
  ))

it.effect("test_a_key_saved_for_azure_without_its_resource_is_refused_before_anything_is_written", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(server.Hub.preset("azure"))
    expect(error.message).toContain("resource name")
  }))
