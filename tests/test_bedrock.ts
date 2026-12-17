import { expect, it } from "@effect/vitest"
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
import { FakeAnthropic, FakeChat, text } from "./fake_providers.ts"
import { make_session, meta, run_agent } from "./fakes.ts"
import { cli_layer as cli_env, in_home, login as headless_login, new_config, presets } from "./headless.ts"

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

const login = (tmp_path: string, env: Record<string, string>, ...args: Array<string>) =>
  headless_login(tmp_path, KEY + "\n", env, ...args)

const current_service = (s: Dict) => server.Hub.prototype.current_service(s)

const keys = Effect.flatMap(auth.Store.make(), (store) => store.api_keys())

it.effect("test_login_bedrock_saves_the_key_and_reaches_claude_in_the_region_named", () =>
  in_home((tmp_path) =>
    Effect.gen(function*() {
      const ran = yield* login(tmp_path, {}, "bedrock", "--region", "eu-west-1")
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("New sessions use Amazon Bedrock")
      expect(ran.out).not.toContain(KEY)
      expect((yield* keys).AWS_BEARER_TOKEN_BEDROCK).toBe(KEY)
      const cfg = yield* new_config(tmp_path)
      expect([cfg.provider, cfg.api_key_env]).toEqual(["anthropic", "AWS_BEARER_TOKEN_BEDROCK"])
      expect(cfg.api_base).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic")
      expect([cfg.model, cfg.context_window]).toEqual(["global.anthropic.claude-opus-5-5", 1000000])
    })
  ))

it.effect("test_the_region_comes_from_the_aws_tools_setting_and_a_wrong_one_saves_nothing", () =>
  in_home((tmp_path) =>
    Effect.gen(function*() {
      expect((yield* login(tmp_path, { AWS_REGION: "ap-southeast-2" }, "bedrock-openai")).rc).toBe(0)
      const cfg = yield* new_config(tmp_path).pipe(
        Effect.provide(cli_env(tmp_path, undefined, { AWS_REGION: "ap-southeast-2" }))
      )
      expect([cfg.provider, cfg.model]).toEqual(["openai-chat", "openai.gpt-oss-120b-1:0"])
      expect(cfg.api_base).toBe("https://bedrock-runtime.ap-southeast-2.amazonaws.com/openai/v1")
      const ignored = yield* session.service_settings("bedrock").pipe(
        Effect.provide(cli_env(tmp_path, undefined, { AWS_REGION: "not a region" }))
      )
      expect(ignored.api_base).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/anthropic")
      yield* (yield* auth.Store.make()).set_api_key("AWS_BEARER_TOKEN_BEDROCK", null)
      const ran = yield* login(tmp_path, {}, "bedrock", "--region", "evil.com/x")
      expect(ran.rc).toBe(1)
      expect(ran.err).toContain("not a region name")
      expect(Object.hasOwn(yield* keys, "AWS_BEARER_TOKEN_BEDROCK")).toBe(false)
      expect(yield* Effect.exit(session.service_settings("bedrock", { region: "us-east-1.evil.com" })))
        .toMatchObject({ _tag: "Failure" })
    })
  ))

it.effect("test_a_bedrock_connection_is_named_for_its_service_in_any_region_and_only_on_amazons_host", () =>
  in_home(() =>
    Effect.gen(function*() {
      const bedrock = {
        provider: "anthropic",
        api_key_env: "AWS_BEARER_TOKEN_BEDROCK",
        api_base: "https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic"
      }
      expect(connections.label(bedrock)).toBe("Amazon Bedrock")
      expect(yield* current_service(bedrock)).toBe("bedrock")
      const chat = {
        ...bedrock,
        provider: "openai-chat",
        api_base: "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1"
      }
      expect(yield* current_service(chat)).toBe("bedrock-openai")
      for (
        const base of [
          "https://bedrock-runtime.eu-central-1.amazonaws.com.evil.com/anthropic",
          "https://evil.com/bedrock-runtime.us-east-1.amazonaws.com/anthropic"
        ]
      ) {
        expect(session.service_of("anthropic", base)).toBe(null)
        expect(connections.label({ ...bedrock, api_base: base })).toBe("Current connection")
      }
      expect(session.service_of("anthropic", "https://api.anthropic.com")).toBe("anthropic")
      expect(session.service_of("openai-chat", "https://api.deepseek.com/v1")).toBe("deepseek")
    })
  ))

it.effect("test_the_page_offers_bedrock_with_a_region_and_refuses_an_address_left_unfilled", () =>
  in_home(() =>
    Effect.gen(function*() {
      const all = yield* presets
      const bedrock = all.bedrock!
      expect(bedrock.places!.region!.value).toBe("us-east-1")
      expect(bedrock.address.split("{region}").length).toBe(2)
      expect(bedrock.config.api_base).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/anthropic")
      expect(Object.hasOwn(bedrock.config, "region")).toBe(false)
      expect(yield* connections.validate(bedrock.config)).toBeTruthy()
      expect(Object.hasOwn(all.deepseek!, "places")).toBe(false)
      expect(Object.hasOwn(bedrock, "deployment")).toBe(false)
      const open = yield* Effect.flip(connections.validate({ ...bedrock.config, api_base: bedrock.address }))
      expect(open.message).toMatch(/region/)
      const saved = yield* connections.mutate({
        name: "Amazon Bedrock",
        key: KEY,
        default: true,
        config: { ...bedrock.config, api_base: bedrock.address.replace("{region}", "eu-north-1") }
      })
      expect(saved.ok).toBe(true)
      expect((yield* keys).AWS_BEARER_TOKEN_BEDROCK).toBe(KEY)
      expect((yield* session.load_settings).api_base).toBe("https://bedrock-runtime.eu-north-1.amazonaws.com/anthropic")
    })
  ))
