import { expect, it } from "@effect/vitest"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { CopilotClient, type CreateSessionOptions, RuntimeConnection } from "@microsoft/copilot-sdk"
import * as Effect from "effect/Effect"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as bridge from "../src/freehand/copilot_bridge.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import { serve } from "./fakes.ts"
import { in_tmp } from "./headless.ts"

it.live("test_pinned_sdk_still_has_the_device_code_api_the_adapter_uses", () =>
  in_tmp((tmp_path) =>
    Effect.promise(async () => {
      const client = new CopilotClient({
        mode: "empty",
        runtime: RuntimeConnection.forSpawnedStdio({ path: join(tmp_path, "absent"), baseDirectory: tmp_path })
      })
      const sent: Array<readonly [string, unknown]> = []
      Object.assign(client, {
        connection: {
          sendRequest: async (method: string, params: unknown) => {
            sent.push([method, params])
            return { flowId: "f", step: { kind: "awaiting" } }
          }
        }
      })
      expect(typeof client.start).toBe("function")
      expect(typeof client.getAuthStatus).toBe("function")
      const api = bridge.internal(client as unknown as bridge.Signs)
      expect(await api.begin({ host: "https://github.com" })).toEqual({ flowId: "f", step: { kind: "awaiting" } })
      await api.advance({ flowId: "f", allowPlaintext: true })
      await api.cancel({ flowId: "f" })
      await (client as unknown as bridge.Runtime).rpc.account.logoutCurrent()
      expect(sent).toEqual([
        ["account.deviceCodeLogin.begin", { host: "https://github.com" }],
        ["account.deviceCodeLogin.advance", { flowId: "f", allowPlaintext: true }],
        ["account.deviceCodeLogin.cancel", { flowId: "f" }],
        ["account.logoutCurrent", {}]
      ])
    })))

const runtime = process.env.FREEHAND_TEST_COPILOT_RUNTIME

it.live.skipIf(!runtime)("test_native_sdk_preserves_prompt_tools_history_and_one_call_per_turn", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const chat = new FakeChat([{ content: "Searching.", tool_calls: [["bash", { command: "pwd" }]] }, {
        content: "done"
      }])
      const server = yield* serve(async (request) =>
        chat.respond(
          {
            body: { _tag: "Uint8Array", body: new Uint8Array(await request.arrayBuffer()) },
            headers: {}
          } as unknown as HttpClientRequest.HttpClientRequest,
          new URL(request.url)
        )
      )
      mkdirSync(join(tmp_path, "runtime"))
      const env: Record<string, string> = { HOME: tmp_path, PATH: process.env.PATH ?? "" }
      const real = new CopilotClient({
        mode: "empty",
        github: { useLoggedInUser: false },
        runtime: RuntimeConnection.forSpawnedStdio({
          path: runtime!,
          baseDirectory: join(tmp_path, "runtime"),
          env
        })
      })
      const offline = (params: CreateSessionOptions): CreateSessionOptions => ({
        ...params,
        github: { capi: { enabled: false }, fetchManagedSettings: false },
        inference: {
          ...params.inference,
          defaultProvider: "offline",
          providers: [{
            name: "offline",
            type: "openai",
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            wireApi: "completions"
          }]
        },
        workingDirectory: tmp_path
      })
      const client: bridge.Client = {
        createSession: (config) => real.createSession(offline(config)) as Promise<never>,
        deleteSession: (id) => real.deleteSession(id),
        listModels: async () => []
      }
      yield* Effect.addFinalizer(() => Effect.promise(() => real.stop().catch(() => undefined)))
      const signin = yield* Effect.promise(() =>
        real.createSession({
          ...bridge.options(),
          github: { fetchManagedSettings: false },
          tools: { availableTools: [] },
          execution: { ...bridge.options().execution, maxToolTurns: 0 }
        })
      )
      expect(typeof signin.rpc.accounts.login.begin).toBe("function")
      yield* Effect.promise(() => real.deleteSession(signin.sessionId))
      const request: Dict = {
        model: "offline-model",
        prompt: "Exact Freehand prompt.",
        items: [{ role: "user", content: "Please inspect." }],
        tools: [{
          name: "bash",
          description: "Exact tool description.",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }
        }]
      }
      let output = yield* bridge.call(client, request, () => undefined).pipe(Effect.timeout("30 seconds"))
      expect(chat.requests.length).toBe(1)
      expect(chat.requests[0]!.messages).toEqual([
        { role: "system", content: request.prompt },
        ...(request.items as Array<Dict>)
      ])
      expect(chat.requests[0]!.tools).toEqual([{ type: "function", function: (request.tools as Array<Dict>)[0] }])
      ;(request.items as Array<Dict>).push(output.output as Dict, {
        role: "tool",
        tool_call_id: "call_0_0",
        content: "Edited tool result from Freehand"
      })
      output = yield* bridge.call(client, request, () => undefined).pipe(Effect.timeout("30 seconds"))
      expect(chat.requests.length).toBe(2)
      expect(output.output).toEqual({ role: "assistant", content: "done" })
      expect((chat.requests[1]!.messages as Array<Dict>).at(-1)).toEqual((request.items as Array<Dict>).at(-1))
      expect(((output.usage as Dict).input_tokens_details as Dict).cached_tokens).toBe(800)
    }))))
