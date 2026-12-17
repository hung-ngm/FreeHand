import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, FakeResponses, make_session, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const OPENAI = "sk-openai-made-up"
const ANTHROPIC = "sk-ant-made-up"
const OTHER = "sk-other-made-up"
const KEYS = { OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC, OTHER_API_KEY: OTHER }

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-key-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it.effect("test_a_chat_address_set_by_hand_is_not_sent_the_openai_key", () =>
  Effect.forEach(["environment", "saved"], (where) =>
    temporary((tmp_path) => {
      const srv = new FakeChat([{ content: "ok" }])
      const h = make_session(tmp_path, srv.url, { provider: "openai-chat", model: "some-model", api_key_env: null })
      const home = join(tmp_path, "home")
      mkdirSync(home, { recursive: true })
      const saved = JSON.stringify({ api_keys: { OPENAI_API_KEY: OPENAI } })
      if (where === "saved") writeFileSync(join(home, "auth.json"), saved)
      const env: Record<string, string> = where === "environment" ? { OPENAI_API_KEY: OPENAI } : {}
      return Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(h)
        yield* agent.start()
        expect(yield* agent.submit("hi")).toEqual(["replied", "ok"])
        expect("authorization" in srv.headers[0]!).toBe(false)
        expect(dumps(srv.headers).includes(OPENAI)).toBe(false)
        expect(JSON.parse(readFileSync(join(h, "config.json"), "utf8")).api_key_env).toBe(null)
      }).pipe(Effect.provide(agent_layer(h, srv.client, env)))
    })))

it("test_chat_completions_has_no_address_of_its_own_so_no_key_of_its_own", () => {
  const chat = providers.get(providers.CHAT)
  expect(providers.key_env({ api_base: "https://api.openai.com/v1" }, chat)).toBe(null)
  expect(providers.key_env({}, chat)).toBe(null)
})

interface Fake {
  readonly url: string
  readonly headers: Array<Record<string, string>>
  readonly client: HttpClient.HttpClient
}

const turn = (tmp_path: string, srv: Fake, cfg: Dict, edit: (cfg: Dict) => void = () => {}) => {
  const h = make_session(tmp_path, srv.url, cfg)
  const saved = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
  edit(saved)
  writeFileSync(join(h, "config.json"), JSON.stringify(saved))
  return Effect.gen(function*() {
    const agent = yield* runtime.Agent.make(h)
    yield* agent.start()
    return [h, yield* agent.submit("hi")] as const
  }).pipe(Effect.provide(agent_layer(h, srv.client, KEYS)))
}

const chat = { provider: "openai-chat", model: "some-model", api_key_env: null }

it.effect("test_the_key_named_for_an_address_is_the_one_it_is_sent", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{ content: "ok" }])
    return Effect.gen(function*() {
      yield* turn(tmp_path, srv, { ...chat, api_key_env: "OTHER_API_KEY" })
      expect(srv.headers[0]!.authorization).toBe(`Bearer ${OTHER}`)
    })
  }))

it.effect("test_openai_key_named_on_purpose_for_another_address_is_sent", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{ content: "ok" }])
    return Effect.gen(function*() {
      yield* turn(tmp_path, srv, { ...chat, api_key_env: "OPENAI_API_KEY" })
      expect(srv.headers[0]!.authorization).toBe(`Bearer ${OPENAI}`)
    })
  }))

it.effect("test_a_responses_address_set_by_hand_is_not_sent_the_openai_key", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[say("ok")]])
    return Effect.gen(function*() {
      const [h, result] = yield* turn(tmp_path, srv, { api_key_env: null })
      expect(result).toEqual(["replied", "ok"])
      expect(srv.headers.filter((headers) => "authorization" in headers)).toEqual([])
      expect(JSON.parse(readFileSync(join(h, "config.json"), "utf8")).api_key_env).toBe(null)
    })
  }))

it.effect("test_a_session_saved_by_an_older_version_without_a_key_name_does_not_fall_back_to_the_openai_key", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{ content: "ok" }])
    return Effect.gen(function*() {
      yield* turn(tmp_path, srv, chat, (cfg) => {
        delete cfg.api_key_env
      })
      expect("authorization" in srv.headers[0]!).toBe(false)
    })
  }))

it.effect("test_a_rejected_request_that_carried_no_key_says_how_to_name_one", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([["error", 401, { error: { message: "missing bearer token" } }]])
    return Effect.gen(function*() {
      const [, [status, said]] = yield* turn(tmp_path, srv, chat)
      expect(status).toBe("error")
      expect(said).toContain("none was sent")
      expect(said).toContain("--api-key-env")
      expect(said).not.toContain("OPENAI_API_KEY")
      expect(said).not.toContain("did not accept")
    })
  }))

describe("test_the_providers_own_address_keeps_its_own_key", () => {
  for (const [name, key_env] of [["openai-responses", "OPENAI_API_KEY"], ["anthropic", "ANTHROPIC_API_KEY"]] as const) {
    it.live(name, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const prov = providers.get(name)
          for (const cfg of [{}, { api_base: prov.api_base }, { api_base: prov.api_base + "/" }]) {
            expect(providers.key_env(cfg, prov)).toBe(key_env)
          }
          const gateway = "https://gateway.example/v1"
          expect(providers.key_env({ api_base: gateway }, prov)).toBe(null)
          expect(providers.key_env({ api_base: gateway, api_key_env: "GATEWAY_KEY" }, prov)).toBe("GATEWAY_KEY")
          const own = yield* session.new_config(tmp_path, { interactive: true, overrides: { provider: name } })
          expect(own.api_key_env).toBe(key_env)
          const other = yield* session.new_config(tmp_path, {
            interactive: true,
            overrides: { provider: name, api_base: gateway }
          })
          expect(other.api_key_env).toBe(null)
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})
