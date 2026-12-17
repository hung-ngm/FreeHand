import { describe, expect, it } from "@effect/vitest"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { CreateSessionOptions } from "@microsoft/copilot-sdk"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as cli from "../src/freehand/cli.ts"
import * as connections from "../src/freehand/connections.ts"
import * as bridge from "../src/freehand/copilot_bridge.ts"
import { Agent } from "../src/freehand/runtime/agent.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as copilot from "../src/freehand/runtime/copilot.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { fake, in_web } from "./connections.ts"
import { answering, fake_adapter, type FakeAdapter, signing_in, STATUS } from "./copilot_fakes.ts"
import { agent_layer, alive, FakeResponses, make_session, meta, run_agent, transcript } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, presets, run_cli } from "./headless.ts"
import { call, post, wait_until } from "./web.ts"

const NO_TOKENS = { COPILOT_GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_TOKEN: "" }

const BASH_REQUEST = { toolCallId: "c", name: "bash", arguments: { command: "pwd" } }

const copilot_session = (tmp_path: string) =>
  make_session(tmp_path, providers.get(providers.COPILOT).api_base, { provider: "copilot", model: "test" })

const with_adapter = <A, E, R>(fake: FakeAdapter | null, effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, copilot.Adapter, fake === null ? null : fake.argv)

const in_home = <A, E>(
  fake: FakeAdapter | null,
  use: (tmp_path: string) => Effect.Effect<A, E, any>,
  env: Record<string, string> = {}
) =>
  in_tmp((tmp_path) =>
    with_adapter(fake, use(tmp_path)).pipe(Effect.provide(cli_layer(tmp_path, undefined, { ...NO_TOKENS, ...env })))
  )

const status_file = (tmp_path: string): Dict =>
  JSON.parse(readFileSync(join(freehand_home(tmp_path), "copilot-status.json"), "utf8"))

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (exit._tag !== "Failure") throw new Error("expected a failure")
  const found = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  if (found === undefined || found._tag !== "Fail") throw new Error("expected a typed failure")
  return found.error
}

it.live("test_login_default_models_logout_without_copying_tokens", () => {
  const fake = answering(`if (request.operation === "login") {
    if (request.allow_plaintext !== true) throw new Error("no storage decision")
    send({ login: { url: "https://github.com/login/device", code: "TEST-CODE" } })
  }
  const status = ${STATUS}
  send({ result: request.operation === "models"
    ? { status, models: [{ slug: "test-model", name: "Test" }] }
    : status })`)
  return in_home(fake, (tmp_path) =>
    Effect.gen(function*() {
      yield* session.save_setting("model", "old-model")
      const signed = yield* run_cli(["login", "copilot", "--default", "--no-browser", "--allow-plaintext"], tmp_path)
      expect(signed.rc).toBe(0)
      expect(signed.out).toContain("TEST-CODE")
      const settings = yield* session.read_settings
      expect(settings.provider).toBe("copilot")
      expect(((settings.connections as Dict).current as Dict).config).toMatchObject({ model: "old-model" })
      expect(yield* session.credentials_problem({ provider: "copilot" })).toBe(null)
      expect(yield* (yield* auth.Store.make()).api_keys()).toEqual({})
      expect(existsSync(join(freehand_home(tmp_path), "auth.json"))).toBe(false)
      const listed = yield* run_cli(["models", "--provider", "copilot"], tmp_path)
      expect(listed.rc).toBe(0)
      expect(listed.out).toContain("test-model")
      const status = yield* run_cli(["status"], tmp_path)
      expect(status.rc).toBe(0)
      expect(status.out).toContain("GitHub Copilot")
      expect((yield* run_cli(["logout", "copilot"], tmp_path)).rc).toBe(0)
      expect(yield* copilot.ready).toBe(false)
      expect(fake.received().map((r) => r.operation)).toEqual(["login", "models", "logout"])
      expect(status_file(tmp_path)).toEqual({ authenticated: false, login: "octocat" })
    }))
})

it.live("test_missing_sdk_or_auth_has_actionable_error", () =>
  Effect.gen(function*() {
    const fake = answering(`send({ result: {} })`)
    yield* in_home(fake, () =>
      Effect.gen(function*() {
        expect(yield* session.credentials_problem({ provider: "copilot" })).toContain("freehand login copilot")
        expect(yield* with_adapter(null, session.credentials_problem({ provider: "copilot" }))).toBe(copilot.INSTALL)
        expect(copilot.INSTALL).toContain("Run `freehand` instead.")
        const exit = yield* Effect.exit(with_adapter(null, new copilot.Bridge().request("status")))
        expect(failure(exit).message).toBe(copilot.INSTALL)
      }))
    expect(fake.received()).toEqual([])
  }))

it.live("test_failed_login_does_not_change_default", () =>
  in_home(answering(`send({ error: "Authorization expired." })`), (tmp_path) =>
    Effect.gen(function*() {
      yield* session.save_setting("provider", "anthropic")
      const ran = yield* run_cli(["login", "copilot", "--default", "--no-browser", "--allow-plaintext"], tmp_path)
      expect(ran.rc).toBe(1)
      expect((yield* session.read_settings).provider).toBe("anthropic")
      expect(ran.err).toContain("Authorization expired")
    })))

describe("test_cli_login_asks_before_any_device_code_is_issued", () => {
  const cases: ReadonlyArray<readonly [boolean, string | null, boolean]> = [
    [true, "y", true],
    [true, "", false],
    [true, "no", false],
    [true, null, false],
    [false, "y", false]
  ]
  for (const [terminal, answer, started] of cases) {
    it.live(`terminal=${terminal} answer=${JSON.stringify(answer)}`, () => {
      const fake = answering(`send({ result: { authenticated: true, login: "octocat" } })`)
      return in_home(fake, (tmp_path) =>
        Effect.gen(function*() {
          const ran = yield* run_cli(["login", "copilot", "--no-browser"], tmp_path).pipe(
            Effect.provide(Stdio.layerTest({
              stdin: Stream.make(utf8_encode(answer === null ? "" : answer + "\n")),
              stdinIsTerminal: Effect.succeed(terminal)
            }))
          )
          expect(ran.rc).toBe(started ? 0 : 1)
          expect(ran.out).toContain(join(freehand_home(tmp_path), "copilot-sdk"))
          expect(ran.out).toContain("keychain turned off")
          expect(ran.out.includes("[y/N]")).toBe(terminal)
          expect(fake.received()).toEqual(started ? [{ operation: "login", allow_plaintext: true }] : [])
          expect(ran.err.includes("--allow-plaintext")).toBe(!terminal)
        }))
    })
  }
})

it.live("test_connection_and_model_discovery_use_copilot_not_http", () =>
  in_home(
    answering(`send({ result: { status: { authenticated: true, login: "octocat" },
      models: [{ slug: "claude-test", name: "Claude" }] } })`),
    (tmp_path) =>
      Effect.gen(function*() {
        ui._models_seen.clear()
        yield* copilot.remember({ authenticated: true, login: "octocat", token: "must-not-be-saved" })
        expect(yield* copilot.cached_status).not.toHaveProperty("token")
        const p = (yield* presets).copilot!
        const result = yield* connections.mutate({ name: (p as unknown as Dict).name, config: p.config, default: true })
        const config = yield* session.new_config(tmp_path, { interactive: true })
        expect([config.provider, config.model]).toEqual(["copilot", "auto"])
        expect((yield* connections.credential(config)).ready).toBe(true)
        expect(yield* ui.list_models(config)).toEqual(["claude-test"])
        ui._models_seen.clear()
        expect((yield* connections.models({ id: result.id }, tmp_path)).models).toEqual(["claude-test"])
      })
  ))

describe("test_copilot_connections_reject_other_routes", () => {
  const extras: ReadonlyArray<Dict> = [
    { auth: "none" },
    { auth: "chatgpt" },
    { auth: "api_key" },
    { api_base: "https://example.com" },
    { request_extra: { model: "bad" } },
    { gateway: { api_base: "https://example.com" } }
  ]
  for (const extra of extras) {
    it.effect(JSON.stringify(extra), () =>
      Effect.gen(function*() {
        const exit = yield* Effect.exit(connections.validate({ provider: "copilot", ...extra }))
        expect(exit._tag).toBe("Failure")
      }))
  }
})

it.effect("test_history_preserves_text_tools_images_and_edited_order", () =>
  Effect.gen(function*() {
    const items: Array<Dict> = [
      {
        role: "user",
        content: [{ type: "text", text: "look" }, {
          type: "image_url",
          image_url: { url: "data:image/png;base64,aW1hZ2U=" }
        }]
      },
      {
        role: "assistant",
        content: "working",
        tool_calls: [{ id: "call1", function: { name: "bash", arguments: "{\"command\":\"pwd\"}" } }]
      },
      { role: "tool", tool_call_id: "call1", content: "edited result" },
      { role: "user", content: "[harness] unchanged" }
    ]
    const original = structuredClone(items)
    const events = yield* bridge.history(items)
    expect(items).toEqual(original)
    expect(events.map((e) => e.type)).toEqual([
      "user.message",
      "assistant.message",
      "tool.execution_start",
      "tool.execution_complete",
      "user.message"
    ])
    const data = events.map((e) => e.data as Dict)
    expect(((data[0]!.attachments as Array<Dict>)[0]!).data).toBe("aW1hZ2U=")
    expect(((data[1]!.toolRequests as Array<Dict>)[0]!).arguments).toEqual({ command: "pwd" })
    expect((data[3]!.result as Dict).content).toBe("edited result")
    expect(((yield* bridge.history(items.slice(-1)))[0]!.data as Dict).content).toBe("[harness] unchanged")
  }))

it.effect("test_unsupported_image_url_is_not_silently_discarded", () =>
  Effect.gen(function*() {
    const exit = yield* Effect.exit(bridge.history([{
      role: "user",
      content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }]
    }]))
    expect(failure(exit).message).toContain("inline data URLs")
  }))

it.effect("test_stream_accumulates_tool_calls_and_usage_without_executing_them", () =>
  Effect.gen(function*() {
    const emitted: Array<Dict> = []
    const turn = new bridge.Turn((m) => emitted.push(m))
    turn.event({ type: "assistant.message", data: { content: "old imported answer" } })
    expect(turn.messages).toEqual([])
    turn.event({ type: "assistant.turn_start" })
    turn.event({ type: "assistant.usage", data: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4 } })
    turn.event({ type: "assistant.reasoning_delta", data: { deltaContent: "thinking" } })
    turn.event({ type: "assistant.message_delta", data: { deltaContent: "hello" } })
    turn.event({ type: "assistant.message", data: { content: "hello", chunkIndex: 0, chunkCount: 2 } })
    expect(turn.is_done).toBe(false)
    turn.event({
      type: "assistant.message",
      data: {
        content: " world",
        chunkIndex: 1,
        chunkCount: 2,
        toolRequests: [BASH_REQUEST]
      }
    })
    expect(turn.is_done).toBe(true)
    const result = yield* turn.result("test-model")
    const output = result.output as Dict
    expect(output.content).toBe("hello world")
    const calls = output.tool_calls as Array<Dict>
    expect(JSON.parse((calls[0]!.function as Dict).arguments as string).command).toBe("pwd")
    expect(((result.usage as Dict).input_tokens_details as Dict).cached_tokens).toBe(4)
    expect(emitted.at(-1)!.event).toBe("response.completed")
    expect(emitted.at(-2)!.event).toBe("response.output_item.done")
  }))

describe("test_service_errors_are_sanitized", () => {
  for (const error_type of ["service", "max_tool_turns"]) {
    for (const response_state of ["absent", "missing_usage", "partial_chunk"]) {
      it.effect(`${error_type}-${response_state}`, () =>
        Effect.gen(function*() {
          const turn = new bridge.Turn(() => undefined)
          if (response_state !== "absent") {
            turn.event({ type: "assistant.turn_start" })
            if (response_state === "partial_chunk") {
              turn.event({ type: "assistant.usage", data: { inputTokens: 2, outputTokens: 1 } })
            }
            turn.event({
              type: "assistant.message",
              data: { content: "unfinished", chunkIndex: 0, chunkCount: response_state === "partial_chunk" ? 2 : 1 }
            })
          }
          turn.event({
            type: "session.error",
            data: { message: "Bearer do-not-print", statusCode: 403, errorType: error_type }
          })
          const error = failure(yield* Effect.exit(turn.result("test")))
          expect(error.status).toBe(403)
          expect(error.message).not.toContain("do-not-print")
        }))
    }
  }
})

describe("test_sdk_session_is_disposable_one_turn_and_declaration_only", () => {
  for (const error_at of ["send", "policy"]) {
    for (const terminal_error of [null, "max_tool_turns", "service"]) {
      for (const supports_reasoning of [null, false, true]) {
        it.effect(`${error_at}-${terminal_error}-${supports_reasoning}`, () =>
          Effect.gen(function*() {
            const imported: Array<Dict> = []
            const created: Array<CreateSessionOptions> = []
            const cleanup: Array<string> = []
            let policy_calls = 0
            let callback: (event: unknown) => void = () => undefined
            const finish = (where: string) => {
              if (terminal_error !== null && error_at === where) {
                callback({ type: "session.error", data: { errorType: terminal_error, message: "do-not-print" } })
              }
            }
            const disposable: bridge.Session = {
              sessionId: "disposable",
              on: (handler) => {
                callback = handler
                return () => cleanup.push("unsubscribe")
              },
              abort: async () => cleanup.push("abort"),
              rpc: {
                managedSettings: {
                  get: async () => {
                    policy_calls += 1
                    if (policy_calls === 2) finish("policy")
                    return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false }
                  }
                },
                history: { importConversation: async (request) => imported.push(request) },
                sendMessages: async (request) => {
                  expect(request).toEqual({ messages: [], maxToolTurns: 1 })
                  callback({ type: "assistant.turn_start" })
                  callback({
                    type: "assistant.message",
                    data: { content: "", toolRequests: [BASH_REQUEST] }
                  })
                  callback({ type: "assistant.usage", data: { inputTokens: 2, outputTokens: 1 } })
                  finish("send")
                }
              }
            }
            const client: bridge.Client = {
              createSession: async (config) => {
                created.push(config)
                return disposable
              },
              deleteSession: async (id) => cleanup.push(id),
              listModels: async () => [{
                id: "test",
                capabilities: { supports: supports_reasoning === null ? null : { reasoningEffort: supports_reasoning } }
              }]
            }
            const request = {
              prompt: "unchanged prompt",
              model: "test",
              effort: "low",
              items: [{ role: "user", content: "hello" }],
              tools: [{ name: "bash", description: "unchanged description", parameters: { type: "object" } }]
            }
            const exit = yield* Effect.exit(bridge.call(client, request, () => undefined))
            if (terminal_error === "service") {
              expect(exit._tag).toBe("Failure")
            } else {
              if (exit._tag !== "Success") throw new Error("expected a result")
              expect((((exit.value.output as Dict).tool_calls as Array<Dict>)[0]!).id).toBe("c")
            }
            const params = created[0]!
            expect(params.inference).toEqual(supports_reasoning ? { reasoningEffort: "low" } : undefined)
            expect(params.systemMessage).toEqual({ mode: "replace", content: request.prompt })
            expect(params.tools!.availableTools).toEqual(["custom:bash"])
            const tool = params.tools!.definitions![0]!
            expect([tool.handler, tool.description]).toEqual([undefined, "unchanged description"])
            expect(params.execution!.maxToolTurns).toBe(1)
            expect(params.execution!.autopilot!.continuationEnabled).toBe(false)
            expect(params.state!.infiniteSessions!.enabled).toBe(false)
            expect(params.enableConfigDiscovery).toBe(false)
            expect(params.github!.fetchManagedSettings).toBe(true)
            expect(cleanup).toEqual(["unsubscribe", "abort", "disposable"])
            expect(((imported[0]!.events as Array<Dict>)[0]!.data as Dict).content).toBe("hello")
          }))
      }
    }
  }
})

it.live("test_provider_real_freehand_loop_executes_bash_and_sees_edited_transcript", () => {
  const fake = answering(`const tool = request.operation === "call" && request.tools[0].name === "bash"
  const answered = (request.items ?? []).some((i: any) => i.role === "tool" && i.content.includes("exit 0"))
  const output = answered ? { role: "assistant", content: "done" } : { role: "assistant", content: "",
    tool_calls: [{ id: "one", type: "function", function: { name: "bash",
      arguments: JSON.stringify({ command: "echo done > result.txt", description: "Write result" }) } }] }
  send(tool ? { result: { output, usage: { input_tokens: 30, output_tokens: 4 }, status: "completed" } }
    : { error: "unexpected request" })`)
  return in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const h = copilot_session(tmp_path)
      const rc = yield* run_agent(h, new FakeResponses([]).client, NO_TOKENS).pipe(
        Effect.provideService(copilot.Adapter, fake.argv),
        Effect.provideService(copilot.Idle, 0.05)
      )
      expect(rc).toBe(0)
      expect(readFileSync(join(tmp_path, "work", "result.txt"), "utf8")).toBe("done\n")
      expect([meta(h).bash_calls, meta(h).model_calls, meta(h).auth]).toEqual([1, 2, "copilot"])
      expect(transcript(h).some((i) => i.content === "done")).toBe(true)
      const sent = fake.received()
      expect(sent.length).toBe(2)
      expect(sent[0]!.prompt).toBe(sent[1]!.prompt)
    }))
})

it.effect("test_copilot_transcripts_convert_to_other_providers", () =>
  Effect.sync(() => {
    const items = [{ role: "user", content: "hello" }]
    for (const target of [providers.CHAT, providers.RESPONSES, providers.ANTHROPIC]) {
      const converted = providers.convert(items, providers.COPILOT, target)!
      expect(providers.convert(converted, target, providers.COPILOT)).toEqual(items)
    }
  }))

const statuses = () =>
  fake_adapter(`record({ started: process.pid })
for await (const line of console) {
  send({ result: { authenticated: true, login: "octocat", leaked: "COPILOT_PROVIDER_API_KEY" in process.env } })
}`)

it.live("test_adapter_protocol_reuses_process_and_scrubs_byok_environment", () => {
  const fake = statuses()
  return in_home(fake, () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      const first = (yield* b.request("status")) as Dict
      expect(first.login).toBe("octocat")
      const pid = b.process!.handle.pid
      expect(((yield* b.request("status")) as Dict).authenticated).toBe(true)
      expect(b.process!.handle.pid).toBe(pid)
      expect(fake.received().length).toBe(1)
      expect(first.leaked).toBe(false)
      yield* b.close
      yield* Effect.promise(() => until_dead(pid))
      expect(alive(pid)).toBe(false)
    }), { COPILOT_PROVIDER_API_KEY: "not-for-copilot" })
})

const until_dead = async (pid: number) => {
  for (let i = 0; i < 400 && alive(pid); i += 1) await Bun.sleep(5)
}

const sleeping = (prelude = "") => fake_adapter(`${prelude}record({ started: process.pid })\nawait Bun.sleep(30_000)`)

it.live("test_adapter_timeout_cancels_child_and_does_not_log_stderr", () =>
  in_home(sleeping(`console.error("sensitive diagnostics")\n`), () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      const exit = yield* Effect.exit(b.request("status", null, { timeout: 0.1 }))
      expect(failure(exit).message).toContain("timed out")
      expect(b.process).toBe(null)
    })))

it.live("test_adapter_cancellation_kills_child", () => {
  const fake = sleeping()
  return in_home(fake, () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      const fiber = yield* Effect.forkChild(b.request("status"))
      yield* Effect.promise(async () => {
        while (fake.received().length === 0) await Bun.sleep(5)
      })
      const pid = b.process!.handle.pid
      yield* Fiber.interrupt(fiber)
      expect(b.process).toBe(null)
      yield* Effect.promise(() => until_dead(pid))
      expect(alive(pid)).toBe(false)
    }))
})

it.live("test_web_device_login_exposes_only_verification_fields", () => {
  const fake = signing_in()
  return in_tmp((tmp_path) =>
    with_adapter(
      fake,
      in_web(tmp_path, new FakeResponses([]).client, (s) =>
        Effect.gen(function*() {
          for (const body of [{ service: "copilot" }, { service: "copilot", allow_plaintext: "true" }]) {
            const got = yield* post(s, "/api/login", body)
            expect(got.status).toBe(200)
            const signin = got.data.signin as Dict
            expect(signin.consent).toBe(yield* copilot.storage)
            expect(signin.code).toBe(null)
            expect(fake.received()).toEqual([])
            expect(s.hub.signin).toEqual({})
          }
          const got = yield* post(s, "/api/login", { service: "copilot", allow_plaintext: true })
          expect(got.status).toBe(200)
          expect((got.data.signin as Dict).code).toBe("TEST-CODE")
          expect(fake.received()).toEqual([{ operation: "login", allow_plaintext: true }])
          yield* wait_until(() => s.hub.signin.done === true)
          const settings = (yield* call(s, "/api/settings")).data
          const row = (settings.credentials as Array<Dict>).find((r) => r.id === "copilot")!
          expect([row.present, row.detail]).toEqual([true, "octocat"])
          expect((yield* post(s, "/api/provider", { service: "copilot" })).status).toBe(200)
          expect((yield* session.read_settings).provider).toBe("copilot")
          expect((yield* post(s, "/api/logout", { service: "copilot" })).status).toBe(200)
          expect(yield* copilot.ready).toBe(false)
        }), NO_TOKENS)
    ))
})

it.live("test_large_transcript_write_is_cancellable", () =>
  in_home(sleeping(), () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      const exit = yield* Effect.exit(b.request("call", { items: ["x".repeat(2_000_000)] }, { timeout: 0.1 }))
      expect(failure(exit).message).toContain("timed out")
      expect(b.process).toBe(null)
    })))

it.live("test_authentication_change_restarts_existing_sdk_process", () =>
  in_home(statuses(), () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      yield* b.request("status")
      const previous = b.process!.handle.pid
      yield* copilot.remember({ authenticated: true, login: "another-user" })
      yield* b.request("status")
      expect(b.process!.handle.pid).not.toBe(previous)
      yield* Effect.promise(() => until_dead(previous))
      expect(alive(previous)).toBe(false)
      yield* b.close
    })))

it.effect("test_refusal_does_not_execute_tool_calls", () =>
  Effect.gen(function*() {
    const turn = new bridge.Turn(() => undefined)
    turn.event({ type: "assistant.turn_start" })
    turn.event({ type: "assistant.usage", data: { contentFilterTriggered: true } })
    turn.event({
      type: "assistant.message",
      data: { content: "", toolRequests: [BASH_REQUEST] }
    })
    const result = yield* turn.result("test")
    expect([result.refusal, result.output]).toEqual([{ type: "content_filter" }, {}])
  }))

type Step = Dict | Error

const device_login = (steps: ReadonlyArray<Step>, allow_plaintext: boolean) => {
  const calls: Array<ReadonlyArray<unknown>> = []
  const emitted: Array<Dict> = []
  const pending = [...steps]
  const api: bridge.DeviceCodeLogin = {
    begin: async (request) => {
      calls.push(["begin", request.host])
      return {
        flowId: "flow",
        step: { kind: "device-code", verificationUri: "https://github.com/login/device", userCode: "TEST-CODE" }
      }
    },
    advance: async (request) => {
      calls.push(["advance", request.flowId, request.allowPlaintext ?? null])
      const next = pending.shift()!
      if (next instanceof Error) throw next
      return next
    },
    cancel: async (request) => {
      calls.push(["cancel", request.flowId])
    }
  }
  const client: bridge.Signs = {
    start: async () => undefined,
    getAuthStatus: async () => ({ isAuthenticated: true, login: "octocat" })
  }
  return Effect.map(
    Effect.exit(bridge.login(client, () => api, (message) => emitted.push(message), allow_plaintext)),
    (exit) => ({ exit, calls, emitted })
  )
}

const CONSENT = { kind: "completed", result: { status: "needs-plaintext-consent" } }
const DONE = { kind: "completed", result: { status: "completed" } }

it.live("test_sdk_device_login_stores_the_sign_in_only_after_consent", () =>
  in_home(null, () =>
    Effect.gen(function*() {
      const { exit, calls, emitted } = yield* device_login([CONSENT, DONE], true)
      expect(exit).toEqual(Exit.succeed({ authenticated: true, login: "octocat" }))
      expect(emitted).toEqual([{ login: { url: "https://github.com/login/device", code: "TEST-CODE" } }])
      expect(calls).toEqual([["begin", "https://github.com"], ["advance", "flow", null], ["advance", "flow", true]])
      expect((yield* device_login([DONE], true)).calls).toEqual([
        ["begin", "https://github.com"],
        ["advance", "flow", null]
      ])
    })))

it.live("test_sdk_device_login_without_consent_says_what_is_missing", () =>
  in_home(null, () =>
    Effect.gen(function*() {
      let { exit, calls } = yield* device_login([CONSENT, DONE], false)
      const error = failure(exit)
      expect(error).toBeInstanceOf(copilot.CopilotError)
      expect(error.message).toContain(yield* copilot.storage)
      expect(error.message).toContain("keychain turned off")
      expect(error.message).not.toContain("Check your system keychain")
      expect(calls).toEqual([["begin", "https://github.com"], ["advance", "flow", null], ["cancel", "flow"]])
      ;({ exit, calls } = yield* device_login([CONSENT, CONSENT, DONE], true))
      expect(failure(exit)).toBeInstanceOf(copilot.CopilotError)
      expect(calls.filter((c) => c[0] === "advance").map((c) => c[2])).toEqual([null, true])
    })))

describe("test_sdk_device_login_never_makes_other_decisions", () => {
  const cases: ReadonlyArray<readonly [Dict, string]> = [
    [{ kind: "error" }, "failed or expired"],
    [{ kind: "completed", result: { status: "declined" } }, "declined"],
    [{ kind: "completed", result: { status: "needs-account-selection" } }, "several GitHub accounts"],
    [{ kind: "input-required" }, "cannot answer"]
  ]
  for (const [ending, words] of cases) {
    it.live(words, () =>
      in_home(null, () =>
        Effect.gen(function*() {
          const { exit, calls } = yield* device_login([ending, DONE], true)
          const error = failure(exit)
          expect(error).toBeInstanceOf(copilot.CopilotError)
          expect(error.message).toContain(words)
          expect(calls).toEqual([["begin", "https://github.com"], ["advance", "flow", null], ["cancel", "flow"]])
        })))
  }
})

it.live("test_sdk_device_login_names_an_expired_code_without_repeating_the_runtime", () =>
  in_home(null, () =>
    Effect.gen(function*() {
      const expired = new Error("Request account.deviceCodeLogin.advance failed: Device code expired before " +
        "authorization completed secret-detail")
      const { exit, calls } = yield* device_login([expired], true)
      const error = failure(exit)
      expect(error).toBeInstanceOf(copilot.CopilotError)
      expect(error.message).toContain("device code expired")
      expect(error.message).not.toContain("secret-detail")
      expect(calls).toEqual([["begin", "https://github.com"], ["advance", "flow", null], ["cancel", "flow"]])
      const others = [[new Error("connection reset secret-detail")], [CONSENT, new Error("expired secret-detail")]]
      for (const steps of others) {
        const other = yield* device_login(steps, true)
        expect(failure(other.exit)).toBeInstanceOf(bridge.SdkError)
        expect(other.calls.at(-1)).toEqual(["cancel", "flow"])
      }
    })))

it.live("test_login_request_carries_the_storage_decision_to_the_adapter_process", () =>
  in_home(answering(`send({ result: { authenticated: true, login: JSON.stringify(request) } })`), () =>
    Effect.gen(function*() {
      const login = (data: Dict | null) =>
        Effect.map(copilot.invoke("login", { data }), (result) => JSON.parse((result as Dict).login as string) as Dict)
      const received = yield* login({ allow_plaintext: true })
      expect(received).toEqual({ operation: "login", allow_plaintext: true })
      expect(bridge.storage_decision(received)).toBe(true)
      expect(yield* login(null)).toEqual({ operation: "login" })
    })))

it.effect("test_adapter_passes_the_storage_decision_only_when_it_is_true", () =>
  Effect.sync(() => {
    expect(bridge.storage_decision({ operation: "login", allow_plaintext: true })).toBe(true)
    for (const other of [{}, { allow_plaintext: "yes" }, { allow_plaintext: 1 }, { allow_plaintext: false }]) {
      expect(bridge.storage_decision(other)).toBe(false)
    }
  }))

it.live("test_invalid_copilot_settings_never_start_the_adapter", () =>
  in_home(null, () =>
    Effect.gen(function*() {
      const agent = { cfg: { provider: "copilot", api_base: "https://example.com" } } as unknown as providers.SendAgent
      const provider = new providers.Copilot()
      const error = failure(yield* Effect.exit(provider.send(agent)))
      expect(error._tag).toBe("HTTPStatusError")
      expect((error as providers.HTTPStatusError).body).toContain("official SDK")
      expect(provider.bridge).toBe(null)
    })))

describe("test_organization_controls_fail_closed", () => {
  const snapshots: ReadonlyArray<unknown> = [
    null,
    {},
    { failClosed: true },
    { failClosed: false, managedKeys: ["permissions"] },
    { failClosed: false, managedKeys: ["sandbox"] },
    { failClosed: false, managedKeys: ["model"] },
    { failClosed: false, managedKeys: [], bypassPermissionsDisabled: true }
  ]
  for (const snapshot of snapshots) {
    it.effect(JSON.stringify(snapshot), () =>
      Effect.gen(function*() {
        expect(failure(yield* Effect.exit(bridge.check_policy(snapshot))).message).toContain("managed settings")
      }))
  }
})

describe("test_policy_change_during_inference_does_not_release_tool_calls", () => {
  for (const limit_first of [false, true]) {
    it.effect(`limit_first=${limit_first}`, () =>
      Effect.gen(function*() {
        const turn = new bridge.Turn(() => undefined)
        turn.event({ type: "assistant.turn_start" })
        turn.event({
          type: "assistant.message",
          data: { toolRequests: [BASH_REQUEST] }
        })
        turn.event({ type: "assistant.usage", data: { inputTokens: 2, outputTokens: 1 } })
        if (limit_first) turn.event({ type: "session.error", data: { errorType: "max_tool_turns" } })
        turn.event({
          type: "session.managed_settings_resolved",
          data: { failClosed: false, managedKeys: ["permissions"] }
        })
        if (!limit_first) turn.event({ type: "session.error", data: { errorType: "max_tool_turns" } })
        expect(turn.is_done).toBe(true)
        expect(failure(yield* Effect.exit(turn.result("test"))).message).toContain("managed settings")
      }))
  }
})

it.live("test_adding_api_key_does_not_replace_copilot_default", () =>
  in_home(answering(`send({ error: "not started" })`), () =>
    Effect.gen(function*() {
      yield* copilot.remember({ authenticated: true, login: "octocat" })
      yield* session.set_default_provider("copilot")
      const [, other_default] = yield* cli.save_key("OpenAI", "openai-responses", "OPENAI_API_KEY", "fixture-only")
      expect(other_default).toBe(true)
      expect((yield* session.read_settings).provider).toBe("copilot")
    }), { OPENAI_API_KEY: "" }))

it.live("test_idle_adapter_releases_native_runtime_memory", () =>
  in_home(statuses(), () =>
    Effect.gen(function*() {
      const b = new copilot.Bridge()
      yield* b.request("status")
      const pid = b.process!.handle.pid
      yield* Effect.promise(async () => {
        for (let i = 0; i < 400 && b.process !== null; i += 1) await Bun.sleep(5)
      })
      expect(b.process).toBe(null)
      yield* Effect.promise(() => until_dead(pid))
      expect(alive(pid)).toBe(false)
    }).pipe(Effect.provideService(copilot.Idle, 0.05))))

it.live("test_switching_away_from_copilot_closes_its_adapter", () => {
  const fake = fake_adapter(`record({ started: process.pid })
for await (const line of console) {
  send({ result: { output: { role: "assistant", content: "done" }, usage: { input_tokens: 3, output_tokens: 1 },
    status: "completed" } })
}`)
  return in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const h = copilot_session(tmp_path)
      const agent = yield* Agent.make(h)
      expect(yield* agent.run()).toBe(0)
      const pid = fake.received()[0]!.started as number
      expect(alive(pid)).toBe(true)
      yield* agent.switch_api("gpt-test", providers.RESPONSES)
      yield* Effect.promise(() => until_dead(pid))
      expect(alive(pid)).toBe(false)
    }).pipe(
      Effect.provideService(copilot.Adapter, fake.argv),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(agent_layer(join(tmp_path, "session"), new FakeResponses([]).client, NO_TOKENS))
    ))
})

it.effect("test_adapter_downloads_the_runtime_version_the_pinned_sdk_expects", () =>
  Effect.sync(() => {
    const sdk = JSON.parse(readFileSync(
      join(import.meta.dirname, "..", "node_modules", "@microsoft", "copilot-sdk", "package.json"),
      "utf8"
    )) as Dict
    expect(bridge.CLI_VERSION).toBe(sdk.copilotCliVersion)
  }))

const runtime_release = async (platform: string) => {
  const pair = `package/prebuilds/${platform}`
  const archive = new Bun.Archive({
    [`${pair}/copilot-runtime`]: "#!/bin/sh\n",
    [`${pair}/runtime.node`]: "native",
    [`${pair}/cli-native.node`]: "not needed",
    "package/sdk/index.js": "not needed"
  }, { compress: "gzip" })
  const tgz = await archive.bytes()
  return { tgz, sha: new Bun.CryptoHasher("sha256").update(tgz).digest("hex") }
}

const downloads = (tgz: Uint8Array, sha: string, base: string) =>
  fake((_request, url) => {
    if (url.href === `${base}/v${bridge.CLI_VERSION}/SHA256SUMS.txt`) {
      return new Response(`${"0".repeat(64)}  other.tgz\n${sha}  github-copilot-${bridge.CLI_VERSION}-` +
        `${bridge.runtime_platform()}.tgz\n`)
    }
    if (url.href.startsWith(`${base}/v${bridge.CLI_VERSION}/github-copilot-`)) return new Response(tgz)
    return new Response("missing", { status: 404 })
  })

it.live("test_runtime_is_downloaded_checked_and_cached_once", () =>
  Effect.gen(function*() {
    const platform = bridge.runtime_platform()
    const { tgz, sha } = yield* Effect.promise(() => runtime_release(platform))
    const base = "https://github.com/github/copilot-cli/releases/download"
    yield* in_tmp((tmp_path) => {
      const { asked, client } = downloads(tgz, sha, base)
      const root = join(freehand_home(tmp_path), "copilot-runtime", bridge.CLI_VERSION, "package")
      return Effect.gen(function*() {
        const path = yield* bridge.runtime_path
        expect(path).toBe(join(root, "prebuilds", platform, "copilot-runtime"))
        expect(statSync(path!).mode & 0o111).not.toBe(0)
        expect(readFileSync(join(root, "prebuilds", platform, "runtime.node"), "utf8")).toBe("native")
        expect(existsSync(join(root, "prebuilds", platform, "cli-native.node"))).toBe(false)
        expect(existsSync(join(root, "sdk"))).toBe(false)
        expect(asked.length).toBe(2)
        expect(yield* bridge.runtime_path).toBe(path)
        expect(asked.length).toBe(2)
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    })
    yield* in_tmp((tmp_path) => {
      const { client } = downloads(tgz, "f".repeat(64), base)
      return Effect.gen(function*() {
        const error = failure(yield* Effect.exit(bridge.runtime_path))
        expect(error.reason).toContain("checksum mismatch")
        expect(existsSync(join(freehand_home(tmp_path), "copilot-runtime", bridge.CLI_VERSION))).toBe(false)
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    })
    yield* in_tmp((tmp_path) => {
      const { asked, client } = downloads(tgz, sha, "https://mirror.example/copilot")
      return Effect.gen(function*() {
        expect(yield* bridge.runtime_path).toContain(join("prebuilds", platform, "copilot-runtime"))
        expect(asked.every((url) => url.startsWith("https://mirror.example/copilot/"))).toBe(true)
      }).pipe(Effect.provide(cli_layer(tmp_path, client, {
        COPILOT_CLI_DOWNLOAD_BASE_URL: "https://mirror.example/copilot/"
      })))
    })
    yield* in_tmp((tmp_path) => {
      const { asked, client } = downloads(tgz, sha, base)
      return Effect.gen(function*() {
        expect(failure(yield* Effect.exit(bridge.runtime_path)).reason).toContain("automatic downloads are disabled")
        expect(asked).toEqual([])
      }).pipe(Effect.provide(cli_layer(tmp_path, client, { COPILOT_SKIP_CLI_DOWNLOAD: "1" })))
    })
    yield* in_tmp((tmp_path) => {
      const { asked, client } = downloads(tgz, sha, base)
      return Effect.gen(function*() {
        expect(yield* bridge.runtime_path).toBe(undefined)
        expect(asked).toEqual([])
      }).pipe(Effect.provide(cli_layer(tmp_path, client, { COPILOT_CLI_PATH: "/opt/copilot-runtime" })))
    })
  }))

it.live("test_tui_copilot_login_is_offered_without_changing_other_choices", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const picked: Array<[unknown, unknown]> = []
      const asked: Array<string | undefined> = []
      const said: Array<string> = []
      const answers: Array<number | null> = [4, 0, 4, 1, 4, null]
      const fake_terminal = Object.create(ui.Interactive.prototype) as ui.Interactive
      Object.assign(fake_terminal, {
        agent: { cfg: { provider: "copilot" } },
        select: (title: string, rows: ReadonlyArray<readonly [string, string]>, options: { subtitle?: string }) =>
          Effect.sync(() => {
            if (title.includes("sign-in in a file")) {
              asked.push(options.subtitle)
              expect(rows.map((r) => r[0])).toEqual(["Continue", "Cancel"])
            } else {
              expect(rows[0]![0]).toBe("Continue with ChatGPT")
              expect(rows[4]![0]).toContain("Copilot")
            }
            return answers.shift()!
          }),
        adopt_credentials: () => Effect.succeed(true),
        say: (text: string) => said.push(text),
        sign_in: {
          ...cli.sign_in,
          login_copilot: (_output: unknown, args: { default: unknown; allow_plaintext: unknown }) =>
            Effect.sync(() => {
              picked.push([args.default, args.allow_plaintext])
              return 0
            })
        }
      })
      expect(yield* fake_terminal.login()).toBe(true)
      expect(picked).toEqual([[true, true]])
      expect(asked).toEqual([yield* copilot.storage_notice])
      for (let i = 0; i < 2; i++) yield* fake_terminal.login()
      expect(picked).toEqual([[true, true]])
      expect(asked.length).toBe(3)
      expect(said.slice(-2).every((s) => s.includes("nothing was saved"))).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path, undefined, NO_TOKENS)))))
