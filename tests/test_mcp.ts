import { expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { Controller } from "../src/freehand/control.ts"
import * as mcp from "../src/freehand/mcp.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { call as tool_call, FakeResponses, fetch_client, say, send_json, serve } from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"
import { failure, in_process, PYTHON, script, STDIO_SERVER, stop_daemon } from "./mcp_fakes.ts"
import { wait_until } from "./web.ts"

const ENV = { MY_SECRET: "secret-1" }

const add_files = (tmp_path: string) =>
  Effect.gen(function*() {
    const path = script(tmp_path, "fake_mcp.py", STDIO_SERVER)
    const added = yield* run_cli(
      ["mcp", "add", "files", "--env", "FAKE_TOKEN=${MY_SECRET}", "--", PYTHON, path],
      tmp_path
    )
    expect(added.rc).toBe(0)
    return path
  })

it.live("test_a_server_is_added_listed_and_removed_in_config_json", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const path = yield* add_files(tmp_path)
      expect(((yield* session.load_settings).mcp_servers as Dict).files).toEqual({
        command: PYTHON,
        args: [path],
        env: { FAKE_TOKEN: "${MY_SECRET}" }
      })
      const listed = yield* run_cli(["mcp"], tmp_path)
      expect(listed.rc).toBe(0)
      expect(listed.out).toContain(`files  ${PYTHON} ${path}`)
      expect((yield* run_cli(["mcp", "add", "both", "--url", "http://x", "--", "cmd"], tmp_path)).rc).toBe(2)
      expect((yield* run_cli(["mcp", "add", "bad name", "--url", "http://x"], tmp_path)).rc).toBe(2)
      expect((yield* run_cli(["mcp", "remove", "files"], tmp_path)).rc).toBe(0)
      expect((yield* session.load_settings).mcp_servers).toEqual({})
      const gone = yield* run_cli(["mcp", "tools", "files"], tmp_path)
      expect(gone.rc).toBe(2)
      expect(gone.err).toContain("No MCP server is called 'files'")
    }).pipe(Effect.provide(cli_layer(tmp_path, undefined, ENV)))
  ))

it.live("test_tools_are_listed_and_called_over_standard_input_and_output", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* add_files(tmp_path)
      const run = (...argv: Array<string>) => run_cli(argv, tmp_path)
      let r = yield* run("mcp", "tools", "files")
      expect([r.rc, r.out]).toEqual([0, "echo  Say it back.\nfail  Always fails.\n"])
      r = yield* run("mcp", "tools", "files", "echo")
      expect(r.rc).toBe(0)
      expect(r.out).toContain("Second line.")
      expect(r.out).toContain("\"required\": [\n  \"text\"\n ]")
      r = yield* run("mcp", "tools", "files", "nope")
      expect(r.rc).toBe(1)
      expect(r.err).toContain("it has: echo, fail")
      r = yield* run("mcp", "call", "files", "echo", "{\"text\": \"hi\"}")
      expect([r.rc, r.out]).toEqual([0, "hi | roots: -32601 | token: secret-1\n"])
      r = yield* run("mcp", "call", "files", "echo", "-").pipe(
        Effect.provide(cli_layer(tmp_path, undefined, ENV, "{\"text\": \"from stdin\"}"))
      )
      expect(r.rc).toBe(0)
      expect(r.out).toContain("from stdin |")
      r = yield* run("mcp", "call", "files", "fail")
      expect([r.rc, r.out]).toEqual([1, "it broke\n"])
      r = yield* run("mcp", "call", "files", "nope")
      expect(r.rc).toBe(1)
      expect(r.err).toContain("files: Unknown tool: nope")
      expect((yield* run("mcp", "call", "files", "echo", "[1]")).rc).toBe(2)
      expect((yield* run("mcp", "call", "files", "echo", "{not json")).rc).toBe(2)
    }).pipe(Effect.provide(cli_layer(tmp_path, undefined, ENV)))
  ))

it.live("test_a_server_that_does_not_start_or_dies_says_why", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const run = (...argv: Array<string>) => run_cli(argv, tmp_path)
      expect((yield* run("mcp", "add", "gone", "--", join(tmp_path, "no-such-command"))).rc).toBe(0)
      let r = yield* run("mcp", "tools", "gone")
      expect(r.rc).toBe(1)
      expect(r.err).toContain("gone: could not start")
      const dies = script(tmp_path, "dies.py", "import sys\nprint('missing API key', file=sys.stderr)\nsys.exit(3)\n")
      expect((yield* run("mcp", "add", "dies", "--", PYTHON, dies)).rc).toBe(0)
      r = yield* run("mcp", "tools", "dies")
      expect(r.rc).toBe(1)
      expect(r.err).toContain("dies: the server stopped")
      expect(r.err).toContain("missing API key")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_tools_are_listed_and_called_over_http_with_json_and_event_stream_answers", () =>
  in_tmp((tmp_path) =>
    Effect.flatMap(fetch_client, (client) =>
      Effect.scoped(Effect.gen(function*() {
        const seen: Array<Dict> = []
        const http = yield* serve(async (request) => {
          const m = await request.json() as Dict
          const auth = request.headers.get("Authorization")
          seen.push({
            method: m.method ?? null,
            auth,
            session: request.headers.get("Mcp-Session-Id"),
            version: request.headers.get("MCP-Protocol-Version")
          })
          if (auth !== "Bearer tok-9") return send_json(401, { error: "no" })
          if (m.method === "initialize") {
            return send_json(200, {
              jsonrpc: "2.0",
              id: m.id,
              result: { protocolVersion: "2025-03-26", capabilities: {} }
            }, { "Mcp-Session-Id": "s-1" })
          }
          if (!("id" in m)) return new Response(null, { status: 202 })
          if (m.method === "tools/list") {
            return send_json(200, {
              jsonrpc: "2.0",
              id: m.id,
              result: { tools: [{ name: "search", description: "Search the docs." }] }
            })
          }
          const q = ((m.params as Dict).arguments as Dict).q as string
          const events = [
            { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
            { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "found: " + q }] } }
          ]
          const body = events.map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`).join("")
          return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })
        })
        const url = `http://127.0.0.1:${http.port}/mcp`
        const run = (...argv: Array<string>) => run_cli(argv, tmp_path)
        const header = "Authorization=Bearer ${DOCS_TOKEN}"
        expect((yield* run("mcp", "add", "docs", "--url", url, "--header", header)).rc).toBe(0)
        let r = yield* run("mcp", "tools", "docs")
        expect(r.rc).toBe(1)
        expect(r.err).toContain("docs: the server answered HTTP 401")
        const with_token = cli_layer(tmp_path, client, { DOCS_TOKEN: "tok-9" })
        r = yield* run("mcp", "tools", "docs").pipe(Effect.provide(with_token))
        expect([r.rc, r.out]).toEqual([0, "search  Search the docs.\n"])
        r = yield* run("mcp", "call", "docs", "search", "{\"q\": \"sandbox\"}").pipe(Effect.provide(with_token))
        expect([r.rc, r.out]).toEqual([0, "found: sandbox\n"])
        expect(JSON.stringify(yield* session.load_settings)).not.toContain("tok-9")
        expect(seen.at(-1)).toMatchObject({ method: "tools/call", session: "s-1", version: "2025-03-26" })
      })).pipe(Effect.provide(cli_layer(tmp_path, client))))
    ))

it.live("test_a_tool_s_image_is_saved_and_its_path_is_what_the_model_gets", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
      const text = yield* mcp.result_text({
        content: [{ type: "text", text: "a chart" }, { type: "image", data: png, mimeType: "image/png" }]
      }, tmp_path)
      expect(text).toBe(`a chart\n[image (image/png) saved to ${join(tmp_path, "image-2.png")}]`)
      expect(readFileSync(join(tmp_path, "image-2.png")).subarray(0, 4)).toEqual(Buffer.from("\x89PNG", "latin1"))
      expect(yield* mcp.result_text({ content: [], structuredContent: { n: 1 } })).toBe("{\n \"n\": 1\n}")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_session_is_told_the_servers_names_and_how_bash_reaches_them", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      expect(yield* session.context_block(tmp_path)).not.toContain("<mcp_servers>")
      yield* session.save_setting("mcp_servers", { files: { command: "x" }, docs: { url: "http://y" }, broken: {} })
      const block = yield* session.context_block(tmp_path)
      expect(block).toContain("<mcp_servers>")
      expect(block).toContain("\n- files\n- docs\n</mcp_servers>")
      expect(block).not.toContain("broken")
      expect(block).toContain(`\`${yield* session.own_command} mcp call <server> <tool> '<JSON arguments>'\``)
      expect(yield* session.context_block(tmp_path, { project: false })).toContain("<mcp_servers>")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_the_model_reaches_a_server_with_a_command", () =>
  in_tmp((tmp_path) => {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    const steps: Array<Array<Dict>> = []
    const srv = new FakeResponses(steps)
    return Effect.scoped(Effect.gen(function*() {
      yield* add_files(tmp_path)
      const command = (yield* session.own_command) + " mcp call files echo '{\"text\": \"from the model\"}'"
      steps.push([tool_call("bash", 1, { command })], [say("Called it.")])
      yield* session.save_setting("api_base", srv.url)
      yield* session.set_trust(work, true)
      const d = yield* session.create(work, { interactive: true })
      const c = yield* Controller.make(d, work)
      expect(yield* c.send("use the echo tool")).toBe("started")
      yield* wait_until(() => !c.busy, 10)
      yield* c.close()
      const first = ((srv.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!.text as string
      expect(first).toContain("<mcp_servers>")
      expect(first).toContain("\n- files\n")
      expect((srv.requests[0]!.tools as Array<Dict>).map((t) => t.name)).toEqual(["bash"])
      const output = (srv.requests[1]!.input as Array<Dict>).find((i) => i.type === "function_call_output")!.output
      expect(output as string).toMatch(/^from the model \| roots: -32601 \| token: secret-1\n\[exit 0/)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, { ...ENV, OPENAI_API_KEY: "sk-test" })))
  }))

const SLOW = "import json, sys, time\n" +
  "for line in sys.stdin:\n" +
  "    m = json.loads(line)\n" +
  "    if m.get('method') == 'initialize':\n" +
  "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': '2025-06-18'}}), " +
  "flush=True)\n" +
  "    elif m.get('method') == 'tools/list':\n" +
  "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'tools': [{'name': 'wait'}]}}), " +
  "flush=True)\n" +
  "    elif m.get('method') == 'tools/call':\n" +
  "        time.sleep(5)\n" +
  "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], " +
  "'result': {'content': [{'type': 'text', 'text': 'done'}]}}), flush=True)\n"

const CLOSES = "import json, os, sys, time\n" +
  "n = 0\n" +
  "for line in sys.stdin:\n" +
  "    m = json.loads(line)\n" +
  "    if m.get('method') == 'initialize':\n" +
  "        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': '2025-06-18'}}), " +
  "flush=True)\n" +
  "    elif m.get('method') == 'tools/list':\n" +
  "        n += 1\n" +
  "        if n == 1:\n" +
  "            print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'tools': [{'name': 'echo'}]}}), " +
  "flush=True)\n" +
  "        else:\n" +
  "            os.close(1)\n" +
  "            time.sleep(15)\n"

it.live("test_persistent_server_timeout_and_closed_stdout_report_mcp_error", () =>
  in_tmp((tmp_path) =>
    in_process(Effect.gen(function*() {
      const run = (...argv: Array<string>) => run_cli(argv, tmp_path)
      const slow = script(tmp_path, "slow_mcp.py", SLOW)
      const closes = script(tmp_path, "closes_mcp.py", CLOSES)
      expect((yield* run("mcp", "add", "slow", "--persistent", "--", PYTHON, slow)).rc).toBe(0)
      expect((yield* run("mcp", "add", "closes", "--persistent", "--", PYTHON, closes)).rc).toBe(0)
      const known = mcp.servers(yield* session.load_settings)
      const socks = [yield* mcp._socket_path("slow", known.slow!), yield* mcp._socket_path("closes", known.closes!)]
      yield* Effect.gen(function*() {
        let r = yield* run("mcp", "tools", "slow", "--timeout", "5")
        expect(r.rc).toBe(0)
        expect(r.out).toContain("wait")
        r = yield* run("mcp", "call", "slow", "wait", "--timeout", "0.5")
        expect(r.rc).toBe(1)
        expect(r.err).toContain("slow: no answer from the server in 0.5 seconds")
        expect(yield* mcp._sock_call(socks[0]!, { op: "ping" }, 1.0)).toEqual({ ok: true })
        expect(yield* mcp._sock_call(socks[0]!, { op: "ping", timeout: true }, 1.0)).toEqual({ ok: true })
        r = yield* run("mcp", "tools", "closes", "--timeout", "5")
        expect(r.rc).toBe(0)
        expect(r.out).toContain("echo")
        r = yield* run("mcp", "tools", "closes", "--timeout", "2")
        expect(r.rc).toBe(1)
        expect(r.err).toContain("closes: the server closed its output before replying")
        r = yield* run("mcp", "tools", "closes", "--timeout", "5")
        expect(r.rc).toBe(0)
        expect(r.out).toContain("echo")
      }).pipe(Effect.ensuring(Effect.forEach(socks, (sock) => existsSync(sock) ? stop_daemon(sock) : Effect.void)))
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

const listen_once = (path: string, reply: Uint8Array): Promise<Server> =>
  new Promise((resolve) => {
    const srv = createServer((conn) => {
      conn.on("data", () => {})
      conn.on("end", () => conn.end(reply))
    })
    srv.listen(path, () => resolve(srv))
  })

it.live("test_sock_call_wraps_socket_and_decode_errors_as_mcp_error", () =>
  Effect.gen(function*() {
    const dir = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : process.env.TMPDIR ?? ".", "fh"))
    yield* Effect.gen(function*() {
      const missing = join(dir, "missing.sock")
      yield* failure(mcp._sock_call(missing, { op: "ping" }, 0.5))
      for (const bad of [0, -1.0, NaN, Infinity, true, false]) {
        expect(yield* failure(mcp._sock_call(missing, { op: "ping" }, bad as number))).toMatch(/positive finite/)
      }
      const cases: Array<[string, string]> = [["", "closed without answering"], ["not-json\n", "invalid reply"], [
        "[]\n",
        "invalid reply"
      ]]
      for (const [idx, [reply, pattern]] of cases.entries()) {
        const sock = join(dir, `bad-${idx}.sock`)
        const srv = yield* Effect.promise(() => listen_once(sock, new TextEncoder().encode(reply)))
        yield* Effect.gen(function*() {
          expect(yield* failure(mcp._sock_call(sock, { op: "ping" }, 1.0))).toMatch(pattern)
        }).pipe(Effect.ensuring(Effect.sync(() => srv.close())))
      }
    }).pipe(Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))))
  }))

