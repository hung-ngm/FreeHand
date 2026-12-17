import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as PlatformError from "effect/PlatformError"
import type * as Scope from "effect/Scope"
import * as acp_mcp from "../src/freehand/acp_mcp.ts"
import * as mcp from "../src/freehand/mcp.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { http_server } from "./acp_fakes.ts"
import { alive, fetch_client } from "./fakes.ts"
import { cli_layer, type CliServices, in_tmp } from "./headless.ts"
import { PYTHON, script } from "./mcp_fakes.ts"
import { wait_until } from "./web.ts"

const live = <A, E>(
  body: (tmp_path: string) => Effect.Effect<A, E, CliServices | Scope.Scope>,
  env: Record<string, string> = {}
) =>
  in_tmp((tmp_path) =>
    Effect.flatMap(fetch_client, (client) =>
      Effect.scoped(body(tmp_path)).pipe(Effect.provide(cli_layer(tmp_path, client, env)))))

const remote = <A>(
  directory: string,
  use: (client: mcp.McpClient) => Effect.Effect<A, mcp.McpError, mcp.Services>,
  name = "host",
  timeout = 3
) =>
  Effect.scoped(Effect.gen(function*() {
    const known = yield* acp_mcp.servers(yield* session.load_settings, directory)
    return yield* use(yield* mcp.open_client(name, known[name]!, timeout))
  }))

const reason = <A, E>(exit: Exit.Failure<A, E>): string =>
  String((exit.cause.reasons[0] as { error?: { message?: string } }).error?.message)

const message = <A, E>(effect: Effect.Effect<A, E, mcp.Services>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    expect(Exit.isFailure(exit)).toBe(true)
    return Exit.isFailure(exit) ? reason(exit) : ""
  })

const files = (dir: string): Array<string> =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })

const broker = (directory: string, raw: Array<Dict>, cwd: string) =>
  Effect.flatMap(acp_mcp.validate(raw, cwd), (specs) => acp_mcp.Broker.make(directory, specs))

it.live("test_two_sessions_same_name_http_auth_and_session_ids_are_isolated", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const one = join(tmp_path, "one")
      const two = join(tmp_path, "two")
      mkdirSync(one)
      mkdirSync(two)
      const s1 = yield* http_server("one")
      const s2 = yield* http_server("two")
      const b1 = yield* broker(one, [s1.spec], tmp_path)
      const b2 = yield* broker(two, [s2.spec], tmp_path)
      yield* remote(one, (c1) =>
        remote(two, (c2) =>
          Effect.gen(function*() {
            expect((yield* c1.tools())[0]!.name).toBe("echo")
            expect((yield* c2.tools())[0]!.name).toBe("echo")
            expect(yield* mcp.result_text(yield* c1.call("echo", {}))).toBe("one")
            expect(yield* mcp.result_text(yield* c2.call("echo", {}))).toBe("two")
            expect(yield* mcp.result_text(yield* c1.call("echo", {}))).toBe("one")
          })))
      for (const [srv, label, directory] of [[s1, "one", one], [s2, "two", two]] as const) {
        expect(srv.seen.filter(([msg]) => msg.method === "initialize").length).toBe(1)
        const headers = srv.seen.at(-1)![1]
        expect(headers.get("Mcp-Session-Id")).toBe(label)
        expect(headers.get("Mcp-Protocol-Version")).toBe("2025-03-26")
        for (const path of files(directory)) {
          const text = readFileSync(path, "utf8")
          expect(text).not.toContain(s1.secret)
          expect(text).not.toContain(s2.secret)
        }
      }
      expect(existsSync(yield* session.settings_path)).toBe(false)
      yield* b1.close()
      yield* b2.close()
      expect(existsSync(b1.root)).toBe(false)
      expect(existsSync(b2.root)).toBe(false)
      expect(yield* message(remote(one, (stale) => stale.tools()))).toContain("reconnect")
    }), { LITERAL: "must-not-expand" }))

it.live("test_rebinding_changes_endpoint_and_removed_name_never_falls_back", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const old = yield* http_server("old")
      const next = yield* http_server("new")
      let b = yield* broker(tmp_path, [old.spec], tmp_path)
      expect(yield* remote(tmp_path, (c) => Effect.flatMap(c.call("echo", {}), (r) => mcp.result_text(r))))
        .toBe("old")
      yield* b.close()
      b = yield* broker(tmp_path, [next.spec], tmp_path)
      expect(yield* remote(tmp_path, (c) => Effect.flatMap(c.call("echo", {}), (r) => mcp.result_text(r))))
        .toBe("new")
      yield* b.close()
      b = yield* acp_mcp.Broker.make(tmp_path, new Map())
      yield* session.save_setting("mcp_servers", { host: { url: next.spec.url } })
      expect(yield* message(remote(tmp_path, (c) => c.tools()))).toContain("no longer")
      yield* b.close()
    })))

it.live("test_connection_errors_do_not_echo_host_secrets", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const srv = yield* http_server("bad", { fail: true })
      const b = yield* broker(tmp_path, [srv.spec], tmp_path)
      const text = yield* message(remote(tmp_path, (c) => c.call("echo", {})))
      expect(text).not.toContain(srv.secret)
      expect(text).not.toBe("undefined")
      yield* b.close()
    })))

it.live("test_cancel_stops_a_blocked_http_request_before_returning", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const srv = yield* http_server("slow", { slow: true })
      const b = yield* broker(tmp_path, [srv.spec], tmp_path)
      const worker = yield* Effect.forkChild(Effect.exit(remote(tmp_path, (c) => c.call("echo", {}))))
      yield* Effect.promise(() => srv.entered)
      expect(b.slots.host!.active).toBe(true)
      yield* b.cancel()
      expect(b.slots.host!.running).toBe(null)
      yield* wait_until(() => srv.aborted, 2)
      const exit = yield* Effect.timeoutOption(Fiber.join(worker), "2 seconds")
      expect(exit._tag).toBe("Some")
      if (exit._tag === "Some") expect(Exit.isFailure(exit.value)).toBe(true)
      yield* b.close()
    })))

it.live("test_stdio_processes_are_reaped_and_owner_cannot_be_stolen", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const path = script(tmp_path, "server.py", `import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" in msg:
        result = {"protocolVersion": "2025-03-26", "capabilities": {}} if msg["method"] == "initialize" else {
            "tools": [{"name": str(os.getpid()), "inputSchema": {"type": "object"}}]}
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
`)
      const b = yield* broker(tmp_path, [{ name: "host", command: PYTHON, args: [path], env: [] }], tmp_path)
      const child = Number((yield* remote(tmp_path, (c) => c.tools()))[0]!.name)
      const proc = b.slots.host!.proc
      expect(proc).not.toBe(null)
      const stolen = yield* Effect.exit(acp_mcp.Broker.make(tmp_path, new Map()))
      expect(Exit.isFailure(stolen)).toBe(true)
      if (Exit.isFailure(stolen)) {
        expect(reason(stolen)).toContain("already connected")
      }
      yield* b.close()
      yield* wait_until(() => !alive(proc!) && !alive(child), 1)
    })))

describe("test_invalid_configs_are_rejected_without_echoing_values", () => {
  const cases: Array<readonly [string, Dict]> = [
    ["bad_name", { name: "bad name", command: "x", args: [], env: [] }],
    ["sse", { name: "host", type: "sse", url: "http://localhost", headers: [] }],
    ["file_url", { name: "host", type: "http", url: "file:///etc/hosts", headers: [] }],
    ["userinfo", { name: "host", type: "http", url: "http://user:pass@localhost", headers: [] }],
    ["non_string_arg", { name: "host", command: "x", args: [7], env: [] }],
    ["env_name_with_equals", { name: "host", command: "x", args: [], env: [{ name: "x=y", value: "z" }] }]
  ]
  for (const [label, spec] of cases) {
    it.live(label, () =>
      live((tmp_path) =>
        Effect.gen(function*() {
          const exit = yield* Effect.exit(acp_mcp.validate([spec], tmp_path))
          expect(Exit.isFailure(exit)).toBe(true)
        })))
  }
})

it.live("test_global_collisions_and_invalid_binding_fail_closed", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      yield* session.save_setting("mcp_servers", { host: { command: "x" } })
      const exit = yield* Effect.exit(acp_mcp.validate([{ name: "host", command: "x", args: [], env: [] }], tmp_path))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(reason(exit)).toContain("shadow")
      }
      const marker = join(tmp_path, acp_mcp.MARKER)
      mkdirSync(join(tmp_path, ".state"))
      writeFileSync(marker, "not JSON")
      expect(yield* message(Effect.flatMap(session.load_settings, (s) => acp_mcp.servers(s, tmp_path))))
        .toContain("unreadable")
    })))

it.live("test_missing_binding_fails_closed_and_can_be_reconnected", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      let b = yield* broker(tmp_path, [{ name: "host", command: PYTHON, args: [], env: [] }], tmp_path)
      yield* b.close()
      unlinkSync(join(tmp_path, acp_mcp.MARKER))
      yield* session.save_setting("mcp_servers", { host: { command: "must-not-run" } })
      expect(yield* message(Effect.flatMap(session.load_settings, (s) => acp_mcp.servers(s, tmp_path))))
        .toContain("reconnect")
      b = yield* acp_mcp.Broker.make(tmp_path, new Map())
      expect(yield* message(remote(tmp_path, (c) => c.tools()))).toContain("no longer")
      yield* b.close()
    })))

it.live("test_multiline_env_is_literal_but_header_injection_is_rejected", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const value = "line-one\n${LITERAL}\r\nline-three"
      const spec = { name: "host", command: "x", args: [], env: [{ name: "MULTILINE", value }] }
      expect(((yield* acp_mcp.validate([spec], tmp_path)).get("host")!.env as Dict).MULTILINE).toBe(value)
      for (const [name, header] of [["Authorization", "one\r\nX-Injected: two"], ["Bad Name", "value"],
        ["Bad:Name", "x"]]) {
        const bad = { name: "host", type: "http", url: "http://localhost", headers: [{ name, value: header }] }
        expect(Exit.isFailure(yield* Effect.exit(acp_mcp.validate([bad], tmp_path)))).toBe(true)
      }
    })))

it.live("test_failed_broker_setup_releases_lease_and_private_socket", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const roots: Array<string> = []
      const state = { fail: true }
      const fs = yield* Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.makeNoop({
          ...real,
          makeTempDirectory: (options) =>
            Effect.tap(real.makeTempDirectory(options), (root) => Effect.sync(() => roots.push(root))),
          rename: (from, to) =>
            state.fail && to.endsWith(acp_mcp.MARKER)
              ? Effect.fail(PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                description: "disk write failed"
              }))
              : real.rename(from, to)
        }))
      const exit = yield* Effect.exit(
        acp_mcp.Broker.make(tmp_path, new Map()).pipe(Effect.provideService(FileSystem.FileSystem, fs))
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(roots.length).toBeGreaterThan(0)
      for (const root of roots) expect(existsSync(root)).toBe(false)
      state.fail = false
      const b = yield* acp_mcp.Broker.make(tmp_path, new Map())
      yield* b.close()
    })))
