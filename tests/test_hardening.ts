import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { utf8_decode } from "../src/freehand/runtime/pycompat.ts"
import * as shellenv from "../src/freehand/runtime/shellenv.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, FakeResponses, make_session, say } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-hardening-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it("test_shell_environment_policy_filtering", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/tmp/u",
    OPENAI_API_KEY: "sk-1",
    MY_TOKEN: "t",
    AWS_SECRET_ACCESS_KEY: "s",
    NORMAL_VAR: "ok"
  }
  expect(shellenv.filter_env(base, null)).toEqual(base)
  const scrubbed = shellenv.filter_env(base, { inherit: "all", ignore_default_excludes: false })
  expect(Object.keys(scrubbed)).toContain("NORMAL_VAR")
  expect(Object.keys(scrubbed)).toContain("PATH")
  expect(Object.keys(scrubbed).filter((k) => ["OPENAI_API_KEY", "MY_TOKEN", "AWS_SECRET_ACCESS_KEY"].includes(k)))
    .toEqual([])
  const core = shellenv.filter_env(base, { inherit: "core", exclude: ["HOME"], set: { CUSTOM: "1" } })
  expect(core).toEqual({ PATH: "/usr/bin", CUSTOM: "1" })
  const only = shellenv.filter_env(base, { inherit: "all", include_only: ["NORMAL_*"] })
  expect(only).toEqual({ NORMAL_VAR: "ok" })
})

it.effect("test_tool_bash_validates_timeout_bounds", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const h = make_session(tmp_path, "http://127.0.0.1:1")
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      for (const [timeout_s, k] of [[0, 1], [-5, 2], [999999, 3]] as const) {
        expect(yield* agent.tool_bash({ command: "echo hi", timeout_s }, k)).toContain("between 1 and 86400")
      }
    }).pipe(Effect.provide(agent_layer(join(tmp_path, "session"), new FakeChat([]).client)))
  ))

const listen = (data: (socket: Bun.Socket, chunk: Uint8Array) => void) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data } })),
    (server) => Effect.sync(() => server.stop(true))
  )

it.effect("test_wsclient_connect_proxy_and_responses_fallback_on_network_error", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const seen_connect: Array<string> = []
      const target = yield* listen(() => undefined)
      const proxy = yield* listen((conn, chunk) => {
        seen_connect.push(utf8_decode(chunk))
        conn.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        conn.write("HELLO")
      })
      const hello = yield* Effect.scoped(Effect.flatMap(
        wsclient._connect("api.example.test", target.port, "wss", 5.0),
        (s) => s.recv(5)
      )).pipe(
        Effect.provide(Layer.merge(
          wsclient.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({
            env: { https_proxy: `http://user:pass@127.0.0.1:${proxy.port}` }
          }))
        ))
      )
      expect(utf8_decode(hello)).toBe("HELLO")
      expect(seen_connect[0]).toContain("CONNECT api.example.test:")
      expect(seen_connect[0]).toContain("Proxy-Authorization: Basic")

      const srv = new FakeResponses([[say("via-http")]])
      const h = make_session(tmp_path, srv.url, { mid_turn_steering: true })
      const blocked = Layer.succeed(wsclient.Dialer, {
        dial: () =>
          Effect.succeed(Socket.make({
            reader: Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketOpenError({ kind: "Unknown", cause: new Error("proxy blocked") })
              })
            ),
            writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void })
          }))
      })
      const agent = yield* runtime.Agent.make(h).pipe(Effect.provide(agent_layer(h, srv.client, {}, blocked)))
      agent.steerable = true
      expect(yield* agent.run().pipe(Effect.provide(agent_layer(h, srv.client, {}, blocked)))).toBe(0)
      expect(agent._ws_off).toBe(true)
      expect(srv.requests.length).toBe(1)
    }))
  ))
