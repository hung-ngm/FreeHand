import { expect, it } from "@effect/vitest"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as mcp from "../src/freehand/mcp.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { alive } from "./fakes.ts"
import { cli_layer, type CliServices, in_tmp, run_cli } from "./headless.ts"
import { CRASHABLE_SERVER, in_process, PYTHON, script, stop_daemon } from "./mcp_fakes.ts"
import { wait_until } from "./web.ts"

const parse_pid_count = (text: string): [number, number] => {
  const parts = Object.fromEntries(text.trim().split(/\s+/).map((item) => item.split("=", 2) as [string, string]))
  return [Number(parts.pid), Number(parts.n)]
}

const crashable = (use: (tmp_path: string, spec: Dict, sock: string) => Effect.Effect<void, unknown, CliServices>) =>
  in_tmp((tmp_path) =>
    in_process(Effect.gen(function*() {
      const path = script(tmp_path, "crashable_mcp.py", CRASHABLE_SERVER)
      expect((yield* run_cli(["mcp", "add", "crashy", "--persistent", "--", PYTHON, path], tmp_path)).rc).toBe(0)
      const spec = mcp.servers(yield* session.load_settings).crashy!
      const sock = yield* mcp._socket_path("crashy", spec)
      yield* use(tmp_path, spec, sock).pipe(Effect.ensuring(existsSync(sock) ? stop_daemon(sock) : Effect.void))
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  )

const call = (tmp_path: string, tool: string) => run_cli(["mcp", "call", "crashy", tool, "--timeout", "10"], tmp_path)

const ping_pid = (tmp_path: string) =>
  Effect.map(call(tmp_path, "ping_pid"), (r) => {
    expect(r.rc).toBe(0)
    return parse_pid_count(r.out)
  })

it.live("test_persistent_server_restarts_after_crashing_during_a_call", () =>
  crashable((tmp_path, _spec, sock) =>
    Effect.gen(function*() {
      const [pid1, n1] = yield* ping_pid(tmp_path)
      expect(n1).toBe(1)
      expect(yield* ping_pid(tmp_path)).toEqual([pid1, 2])
      const crashed = yield* call(tmp_path, "crash")
      expect(crashed.rc).toBe(1)
      expect(crashed.err).toContain("the server stopped")
      const [pid2, n_after] = yield* ping_pid(tmp_path)
      expect(pid2).not.toBe(pid1)
      expect(n_after).toBe(1)
      expect(yield* ping_pid(tmp_path)).toEqual([pid2, 2])
      expect(existsSync(sock)).toBe(true)
    })
  ))

it.live("test_persistent_server_restarts_after_child_exits_while_idle", () =>
  crashable((tmp_path) =>
    Effect.gen(function*() {
      const [pid1, n1] = yield* ping_pid(tmp_path)
      expect(n1).toBe(1)
      process.kill(pid1, "SIGKILL")
      yield* wait_until(() => !alive(pid1), 5)
      const [pid2, n2] = yield* ping_pid(tmp_path)
      expect(pid2).not.toBe(pid1)
      expect(n2).toBe(1)
    })
  ))

it.live("test_persistent_daemon_exits_promptly_when_child_dies_while_idle", () =>
  crashable((_tmp_path, spec, sock) =>
    Effect.gen(function*() {
      const daemon = yield* Effect.forkChild(mcp.serve_daemon("crashy", spec, 60.0))
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (existsSync(sock) && (yield* Effect.isSuccess(mcp._sock_call(sock, { op: "ping" }, 2.0)))) break
        yield* Effect.sleep("50 millis")
      }
      const res = yield* mcp._sock_call(sock, { op: "call", tool: "ping_pid", arguments: {} }, 5.0)
      const [pid1] = parse_pid_count(yield* mcp.result_text(res.result as Dict))
      process.kill(pid1, "SIGKILL")
      const ended = yield* Effect.timeoutOption(Fiber.await(daemon), "5 seconds")
      expect(Option.isSome(ended)).toBe(true)
      expect(existsSync(sock)).toBe(false)
    })
  ))

it.live("test_normal_tool_error_keeps_persistent_server_alive", () =>
  crashable((tmp_path) =>
    Effect.gen(function*() {
      const [pid1, n1] = yield* ping_pid(tmp_path)
      expect(n1).toBe(1)
      const r = yield* call(tmp_path, "no_such_tool")
      expect(r.rc).toBe(1)
      expect(r.err).toContain("Unknown tool: no_such_tool")
      expect(yield* ping_pid(tmp_path)).toEqual([pid1, 2])
    })
  ))

it.live("test_unlink_socket_keeps_a_replacement_file_at_the_same_path", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const path = join(tmp_path, "server.sock")
      const other = join(tmp_path, "replacement.sock")
      writeFileSync(path, "old")
      const old_id = yield* mcp._socket_id(path)
      writeFileSync(other, "new")
      renameSync(other, path)
      expect(yield* mcp._socket_id(path)).not.toBe(old_id)
      yield* mcp._unlink_socket(path, old_id)
      expect(readFileSync(path, "utf8")).toBe("new")
      yield* mcp._unlink_socket(path, yield* mcp._socket_id(path))
      expect(existsSync(path)).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
