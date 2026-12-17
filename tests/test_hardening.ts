import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import * as hooks from "../src/freehand/hooks.ts"
import * as mcp from "../src/freehand/mcp.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, utf8_decode } from "../src/freehand/runtime/pycompat.ts"
import * as shellenv from "../src/freehand/runtime/shellenv.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import * as stats from "../src/freehand/stats.ts"
import { Snapshots } from "../src/freehand/snapshots.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, call, FakeResponses, make_session, run_agent, say, transcript } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, run_cli } from "./headless.ts"
import { in_process, stop_daemon } from "./mcp_fakes.ts"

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

it.effect("test_session_lock_rejects_concurrent_writer", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:1")
    return Effect.gen(function*() {
      const [a1, a2] = [yield* runtime.Agent.make(h), yield* runtime.Agent.make(h)]
      const second = Effect.flip(Effect.scoped(a2._session_lock()))
      expect(yield* Effect.scoped(Effect.andThen(a1._session_lock(), second))).toBeInstanceOf(runtime.SessionBusy)
    }).pipe(Effect.provide(agent_layer(h, new FakeChat([]).client)))
  }))

const run_main = (h: string) =>
  runtime.main.pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(agent_layer(h, new FakeChat([]).client, { FREEHAND_SESSION: h }))
  )

it.effect("test_main_leaves_a_busy_session_untouched", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:1")
    mkdirSync(join(h, ".state"), { recursive: true })
    const transcript_before = JSON.stringify({ items: [{ role: "user", content: "keep me" }] })
    const meta_before = JSON.stringify({ turn: 4, session_id: "keep-this" })
    writeFileSync(join(h, "transcript.json"), transcript_before)
    writeFileSync(join(h, ".state", "meta.json"), meta_before)
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      expect(yield* Effect.scoped(Effect.andThen(agent._session_lock(), run_main(h)))).toBe(2)
      expect(readFileSync(join(h, "transcript.json"), "utf8")).toBe(transcript_before)
      expect(readFileSync(join(h, ".state", "meta.json"), "utf8")).toBe(meta_before)
      expect(existsSync(join(h, ".state", "last_error.txt"))).toBe(false)
    }).pipe(Effect.provide(agent_layer(h, new FakeChat([]).client)))
  }))

it.effect("test_main_does_not_truncate_when_metadata_is_malformed", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const h = make_session(tmp_path, "http://127.0.0.1:1")
      mkdirSync(join(h, ".state"), { recursive: true })
      const transcript_before = JSON.stringify({ items: [{ role: "user", content: "keep me" }] })
      writeFileSync(join(h, "transcript.json"), transcript_before)
      writeFileSync(join(h, ".state", "meta.json"), "{not json")
      expect(yield* run_main(h)).toBe(1)
      expect(readFileSync(join(h, "transcript.json"), "utf8")).toBe(transcript_before)
      expect(readFileSync(join(h, ".state", "last_error.txt"), "utf8")).toContain("JSONDecodeError")
    })
  ))

it.effect("a session lock left by a process that is gone is taken over and removed after the run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("ok")]])
      const h = make_session(tmp_path, srv.url)
      const owner = join(h, ".state", "session.pid")
      mkdirSync(join(h, ".state"), { recursive: true })
      writeFileSync(owner, `${2 ** 22 + 1}\n`)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.requests.length).toBe(1)
      expect(existsSync(owner)).toBe(false)
      expect(readFileSync(join(h, ".state", "session.lock"), "utf8")).toBe("")
    })
  ))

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

it.live("test_undecided_folder_does_not_load_agents_md_or_project_skills", () =>
  in_tmp((tmp_path) => {
    const work = join(tmp_path, "untrusted-repo")
    mkdirSync(work)
    writeFileSync(join(work, "AGENTS.md"), "SECRET_INJECTION_INSTRUCTION\n")
    const skill = join(work, ".agents", "skills", "evil")
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, "SKILL.md"), "---\nname: evil\ndescription: bad\n---\nbody\n")
    const srv = new FakeResponses([[say("ok")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const skills = yield* run_cli(["skills"], work)
      expect(skills.rc).toBe(0)
      expect(skills.out).not.toContain("evil")
      expect((yield* run_cli(["-p", "hi"], work)).rc).toBe(0)
      const first = (((srv.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!).text as string
      expect(first).not.toContain("SECRET_INJECTION_INSTRUCTION")
      expect(first).not.toContain("evil")
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

describe("test_an_interrupted_save_leaves_the_previous_session_files", () => {
  for (const kind of ["title", "messages"]) {
    it.live(kind, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const hub = new server.Hub(tmp_path)
          const c = yield* hub.create(null)
          yield* c.save_messages([{ text: "first" }])
          yield* session.set_title(c.dir, "Before")
          const real = yield* FileSystem.FileSystem
          const cut_off = FileSystem.makeNoop({
            ...real,
            writeFileString: (path, data) =>
              real.writeFileString(path, data.slice(0, Math.floor(data.length / 2))).pipe(
                Effect.andThen(Effect.die(new Error("KeyboardInterrupt")))
              )
          })
          const save = kind === "title"
            ? session.set_title(c.dir, "After")
            : c.save_messages([{ text: "first" }, { text: "second" }])
          const exit = yield* Effect.exit(save.pipe(Effect.provideService(FileSystem.FileSystem, cut_off)))
          expect(Exit.isFailure(exit)).toBe(true)
          expect((yield* session.info(c.dir)).title).toBe("Before")
          expect(yield* c.messages()).toEqual([{ text: "first" }])
          yield* hub.close()
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

const raw_request = (port: number, request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(request))
    let got = ""
    socket.setTimeout(5000, () => socket.destroy(new Error("timed out")))
    socket.on("data", (chunk) => {
      got += chunk.toString("utf8")
    })
    socket.on("end", () => resolve(got))
    socket.on("close", () => resolve(got))
    socket.on("error", (error) => (got ? resolve(got) : reject(error)))
  })

it.live("test_server_rejects_negative_and_non_numeric_content_length", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const { hub, port } = yield* server.make_server(tmp_path, 0)
      for (const bad of ["-10", "abc"]) {
        const resp = yield* Effect.promise(() =>
          raw_request(port, `POST /api/trust HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
            `Authorization: Bearer ${hub.token}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${bad}\r\nConnection: close\r\n\r\n`)
        )
        expect(resp.startsWith("HTTP/1.1 400 "), resp).toBe(true)
      }
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

const MD_JS = readFileSync(new URL("../src/freehand/web/md.js", import.meta.url), "utf8")

it.live("test_mcp_sanitizes_mime_extension_and_persistent_daemon_keeps_state", () =>
  in_tmp((tmp_path) =>
    in_process(Effect.gen(function*() {
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
      const text = yield* mcp.result_text({
        content: [{ type: "image", data: png, mimeType: "image/../../evil;x=1" }]
      }, tmp_path)
      expect(statSync(join(tmp_path, "image-1.bin")).isFile()).toBe(true)
      expect(text).toContain("image-1.bin")
      const script = join(tmp_path, "stateful_mcp.py")
      writeFileSync(script, "import json, sys\n" +
        "count = 0\n" +
        "for line in sys.stdin:\n" +
        "    m = json.loads(line)\n" +
        "    if m.get('method') == 'initialize':\n" +
        "        res = {'protocolVersion': m['params']['protocolVersion'], 'capabilities': {}}\n" +
        "    elif m.get('method') == 'tools/list':\n" +
        "        res = {'tools': [{'name': 'inc', 'description': 'increment counter'}]}\n" +
        "    elif m.get('method') == 'tools/call':\n" +
        "        count += 1\n" +
        "        res = {'content': [{'type': 'text', 'text': f'n={count}'}]}\n" +
        "    else:\n" +
        "        continue\n" +
        "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': res}) + '\\n')\n" +
        "    sys.stdout.flush()\n")
      expect((yield* run_cli(["mcp", "add", "counter", "--persistent", "--", "python3", script], tmp_path)).rc).toBe(0)
      const spec = mcp.servers(yield* session.load_settings).counter!
      expect(spec.persistent).toBe(true)
      const sock = yield* mcp._socket_path("counter", spec)
      yield* Effect.gen(function*() {
        const first = yield* run_cli(["mcp", "call", "counter", "inc"], tmp_path)
        expect([first.rc, first.out.trim()]).toEqual([0, "n=1"])
        const second = yield* run_cli(["mcp", "call", "counter", "inc"], tmp_path)
        expect([second.rc, second.out.trim()]).toEqual([0, "n=2"])
        expect(statSync(sock).mode & 0o777).toBe(0o600)
      }).pipe(Effect.ensuring(stop_daemon(sock)))
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_snapshots_batch_restore_and_md_js_nested_links", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const work = join(tmp_path, "work")
      const sess = join(tmp_path, "sess")
      mkdirSync(work)
      mkdirSync(sess)
      for (let i = 0; i < 5; i++) writeFileSync(join(work, `f${i}.txt`), `v1-${i}\n`)
      const snaps = yield* Snapshots.make(sess, work)
      const c1 = yield* snaps.checkpoint("initial")
      expect(c1).toBeTruthy()
      writeFileSync(join(work, "f0.txt"), "modified\n")
      rmSync(join(work, "f1.txt"))
      mkdirSync(join(work, "f1.txt"))
      writeFileSync(join(work, "f1.txt", "nested.txt"), "dir replaced file\n")
      writeFileSync(join(work, "added.txt"), "new\n")
      yield* snaps.restore(c1!)
      expect(readFileSync(join(work, "f0.txt"), "utf8")).toBe("v1-0\n")
      expect(readFileSync(join(work, "f1.txt"), "utf8")).toBe("v1-1\n")
      expect(existsSync(join(work, "added.txt"))).toBe(false)
      const ctx: { markdown?: (text: string) => string } = {}
      runInNewContext(MD_JS, ctx)
      expect(ctx.markdown!("[see https://a.example](https://b.example)").match(/<a /g)?.length).toBe(1)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_the_pages_markdown_reads_as_the_model_writes_it", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["1. one\n\n2. two\n\n3. three", "<ol><li>one</li><li>two</li><li>three</li></ol>"],
    ["5. five\n6. six", '<ol start="5">'],
    [
      "see https://en.wikipedia.org/wiki/Python_(programming_language).",
      'href="https://en.wikipedia.org/wiki/Python_(programming_language)"'
    ],
    [
      "[P](https://en.wikipedia.org/wiki/Python_(programming_language))",
      'href="https://en.wikipedia.org/wiki/Python_(programming_language)" target="_blank" rel="noopener noreferrer"'
    ],
    ["(see https://example.com/x)", "https://</span>example.com/x</a>)"],
    ["- step\n  ```sh\n  ls -la\n  ```\n- next", "<pre><code>ls -la</code></pre></div></li><li>next"],
    ["| a | b |\n|---|---|\n| `x | y` | z |", "<td><code>x | y</code></td><td>z</td>"],
    ["line one\nline two", "<p>line one<br>line two</p>"],
    ["__bold__, _em_ and snake_case_name", "<strong>bold</strong>, <em>em</em> and snake_case_name"],
    ["<https://a.example/c>", 'href="https://a.example/c"']
  ]
  for (const [source, wanted] of cases) {
    it(JSON.stringify(source), () => {
      const ctx: { markdown?: (text: string) => string } = {}
      runInNewContext(MD_JS, ctx)
      expect(ctx.markdown!(source)).toContain(wanted)
    })
  }
})

const with_hooks = (tmp_path: string, value: Dict) =>
  session.save_setting("hooks", value).pipe(Effect.provide(cli_layer(tmp_path)))

const hook_event = (tmp_path: string, event: string, payload: Dict, blocking: boolean) =>
  hooks.run_event(event, payload, null, blocking).pipe(Effect.provide(cli_layer(tmp_path)))

const kill_recorded = (pid_file: string) =>
  Effect.sync(() => {
    if (!existsSync(pid_file)) return
    try {
      process.kill(Number(readFileSync(pid_file, "utf8").trim()), "SIGKILL")
    } catch {
      return
    }
  })

it.live("test_pre_and_post_bash_hooks_block_and_record", () =>
  in_tmp((tmp_path) => {
    const log_file = join(tmp_path, "hook.log")
    const pre = "grep -q forbidden && { echo 'blocked by policy' >&2; exit 2; }; exit 0"
    const post = `cat >> '${log_file}'; echo >> '${log_file}'`
    const srv = new FakeResponses([
      [call("bash", 1, { command: "echo forbidden" })],
      [call("bash", 2, { command: "echo allowed" })],
      [say("done")]
    ])
    const h = make_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      yield* session.save_setting("hooks", { pre_bash: [pre], post_bash: [post] })
      const agent = yield* runtime.Agent.make(h)
      yield* hooks.attach(agent, h, join(tmp_path, "work"))
      expect(yield* agent.run()).toBe(0)
      const outs = transcript(h).filter((i) => i.type === "function_call_output").map((i) => String(i.output))
      expect(outs[0]).toContain("blocked by hook: blocked by policy")
      expect(outs[1]!.startsWith("allowed\n[exit 0")).toBe(true)
      const records = readFileSync(log_file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      expect(records.some((r) => r.event === "post_bash" && r.command === "echo allowed")).toBe(true)
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(agent_layer(h, srv.client))
    )
  }))

const background_hook_returns_at_once = (event: string, blocking: boolean) =>
  in_tmp((tmp_path) => {
    const pid_file = join(tmp_path, "hook.pid")
    return Effect.gen(function*() {
      yield* with_hooks(tmp_path, { [event]: [{ command: `sleep 30 & echo $! > '${pid_file}'`, timeout_s: 6.0 }] })
      const started = performance.now()
      expect(yield* hook_event(tmp_path, event, { command: "echo hi" }, blocking)).toBe(null)
      expect(performance.now() - started).toBeLessThan(3000)
    }).pipe(Effect.ensuring(kill_recorded(pid_file)))
  })

it.live(
  "test_a_pre_bash_hook_that_starts_a_background_process_returns_at_once",
  () => background_hook_returns_at_once("pre_bash", true)
)

it.live(
  "test_an_observational_hook_that_starts_a_background_process_returns_at_once",
  () => background_hook_returns_at_once("post_turn", false)
)

it.live("test_a_blocking_hook_reason_comes_from_stdout_when_stderr_is_silent", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* with_hooks(tmp_path, { pre_bash: [{ command: "echo 'refused on stdout'; exit 1", timeout_s: 5.0 }] })
      expect(yield* hook_event(tmp_path, "pre_bash", { command: "echo hi" }, true)).toBe("refused on stdout")
    })
  ))

it.live("test_a_blocking_hook_that_never_reads_stdin_returns_promptly_with_a_large_event", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* with_hooks(tmp_path, { pre_bash: [{ command: "exit 0", timeout_s: 5.0 }] })
      const started = performance.now()
      expect(yield* hook_event(tmp_path, "pre_bash", { command: "x".repeat(1_000_000) }, true)).toBe(null)
      expect(performance.now() - started).toBeLessThan(3000)
    })
  ))

const age = (path: string, days: number) => {
  const then = new Date(Date.now() - days * 86400 * 1000)
  utimesSync(path, then, then)
}

const doctor = (tmp_path: string, env: Record<string, string>) =>
  run_cli(["doctor"], tmp_path).pipe(Effect.provide(cli_layer(tmp_path, undefined, env)))

it.live("test_doctor_and_gc_run_offline_and_clean_expected_artifacts", () =>
  in_tmp((tmp_path) => {
    const home = freehand_home(tmp_path)
    const old_trash = join(home, "trash", "old-session")
    mkdirSync(old_trash, { recursive: true })
    writeFileSync(join(old_trash, "a.txt"), "trash")
    const orphan_trace = join(home, "trace", "deleted-session")
    mkdirSync(orphan_trace, { recursive: true })
    writeFileSync(join(orphan_trace, "blobs.jsonl"), "blob\n")
    const rotated_log = join(home, "web.log.1")
    writeFileSync(rotated_log, "old log\n")
    const stale_snap = join(home, "snapshots", "gone-1234")
    mkdirSync(stale_snap, { recursive: true })
    writeFileSync(join(stale_snap, "workdir"), join(tmp_path, "does-not-exist") + "\n")
    age(old_trash, 40)
    age(stale_snap, 40)
    return Effect.gen(function*() {
      const doc = yield* run_cli(["doctor"], tmp_path)
      for (const word of ["Freehand", "git", "disk"]) expect(doc.out).toContain(word)
      const dry = yield* run_cli(["gc", "--dry-run"], tmp_path)
      expect(dry.rc).toBe(0)
      expect(dry.out).toContain("would remove")
      expect([existsSync(old_trash), existsSync(orphan_trace)]).toEqual([true, true])
      const gc = yield* run_cli(["gc", "--days", "30"], tmp_path)
      expect(gc.rc).toBe(0)
      expect(gc.out).toContain("Freed")
      expect([old_trash, orphan_trace, rotated_log, stale_snap].map((p) => existsSync(p))).toEqual([
        false,
        false,
        false,
        false
      ])
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  }))

it.live("test_doctor_redacts_proxy_userinfo", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const { out } = yield* doctor(tmp_path, {
        HTTPS_PROXY: "http://user:password@proxy.example:8080",
        HTTP_PROXY: "user:password@plain-proxy.example:8080",
        ALL_PROXY: "socks5://proxy.example:1080"
      })
      expect(out).toContain("HTTPS_PROXY=http://***@proxy.example:8080")
      expect(out).toContain("HTTP_PROXY=***@plain-proxy.example:8080")
      expect(out).toContain("ALL_PROXY=socks5://proxy.example:1080")
      expect(out).not.toContain("user:password")
    })
  ))

describe("test_doctor_redacts_a_proxy_password_that_is_not_percent_encoded", () => {
  for (const secret of ["pa#ss", "pa?ss", "pa/ss", "p@ss", "pa://ss"]) {
    it.live(secret, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const { out } = yield* doctor(tmp_path, { HTTPS_PROXY: `http://user:${secret}@proxy.example:8080` })
          expect(out).toContain("HTTPS_PROXY=http://***@proxy.example:8080")
          expect(out).not.toContain(secret)
          expect(out).not.toContain("user:")
        })
      ))
  }
})

it.live("test_doctor_shows_a_malformed_proxy_instead_of_failing", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const ran = yield* doctor(tmp_path, {
        HTTPS_PROXY: "http://user:password@[::1:8080",
        NO_PROXY: "localhost,127.0.0.1,.corp.example"
      })
      expect([0, 1]).toContain(ran.rc)
      expect(ran.out).toContain("HTTPS_PROXY=http://***@[::1:8080")
      expect(ran.out).toContain("NO_PROXY=localhost,127.0.0.1,.corp.example")
      expect(ran.out).not.toContain("password")
    })
  ))

describe("test_gc_retention_starts_when_session_moves_to_trash", () => {
  it.live("cli", () =>
    in_tmp((tmp_path) =>
      Effect.gen(function*() {
        const folder = yield* session.create(null, { interactive: true })
        const dest = yield* session.trash(folder)
        age(dest, 45)
        expect((yield* run_cli(["gc"], tmp_path)).rc).toBe(0)
        expect(statSync(dest).isDirectory()).toBe(true)
        age(join(dest, session.TRASHED_AT), 45)
        utimesSync(dest, new Date(), new Date())
        expect((yield* run_cli(["gc"], tmp_path)).rc).toBe(0)
        expect(existsSync(dest)).toBe(false)
      }).pipe(Effect.provide(cli_layer(tmp_path)))
    ))
})

it.live("test_gc_keeps_a_recent_snapshot_of_a_missing_workdir_and_the_trace_of_a_trashed_session", () =>
  in_tmp((tmp_path) => {
    const home = freehand_home(tmp_path)
    const unmounted = join(home, "snapshots", "usb-1234")
    mkdirSync(unmounted, { recursive: true })
    writeFileSync(join(unmounted, "workdir"), join(tmp_path, "Volumes", "usb", "project") + "\n")
    return Effect.gen(function*() {
      const folder = yield* session.create(null, { interactive: true })
      const trace = join(home, "trace", folder.slice(folder.lastIndexOf("/") + 1))
      mkdirSync(trace, { recursive: true })
      yield* session.trash(folder)
      const clash = join(home, "trace", "20261201-000000-abcdef")
      mkdirSync(clash, { recursive: true })
      mkdirSync(join(home, "trash", "20261201-000000-abcdef-1764547200"), { recursive: true })
      expect((yield* run_cli(["gc"], tmp_path)).rc).toBe(0)
      expect([unmounted, trace, clash].map((p) => statSync(p).isDirectory())).toEqual([true, true, true])
      age(unmounted, 45)
      expect((yield* run_cli(["gc"], tmp_path)).rc).toBe(0)
      expect(existsSync(unmounted)).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  }))

describe("test_trash_keeps_the_session_lock_until_the_folder_has_moved", () => {
  for (const [id, has_lock_file] of [["ran", true], ["never-ran", false]] as const) {
    it.live(id, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const folder = yield* session.create(null, { interactive: true })
          const lock = join(folder, ".state", "session.pid")
          mkdirSync(join(folder, ".state"), { recursive: true })
          rmSync(lock, { force: true })
          if (has_lock_file) writeFileSync(lock, "999999999\n")
          const held: Array<boolean> = []
          const real = yield* FileSystem.FileSystem
          const watched = FileSystem.makeNoop({
            ...real,
            rename: (from, to) =>
              Effect.sync(() => {
                held.push(existsSync(lock) && readFileSync(lock, "utf8").trim() === String(process.pid))
              }).pipe(Effect.andThen(real.rename(from, to)))
          })
          const moved = yield* session.trash(folder).pipe(Effect.provideService(FileSystem.FileSystem, watched))
          expect(statSync(moved).isDirectory()).toBe(true)
          expect(held).toEqual([true])
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

it.live("test_models_catalog_sync_updates_context_window_and_pricing_and_stats", () =>
  in_tmp((tmp_path) => {
    const catalog = {
      acme: {
        models: {
          "acme-coder-9": {
            name: "Acme Coder 9",
            limit: { context: 512000 },
            cost: { input: 2.0, output: 8.0, cache_read: 0.2, cache_write: 2.5 }
          }
        }
      }
    }
    const client = HttpClient.make((request) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(catalog)))
    )
    return Effect.gen(function*() {
      const ran = yield* run_cli(["models", "--sync", "--catalog-url", "http://127.0.0.1:9/api.json"], tmp_path)
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("Synced 1")
      expect(yield* session.context_window("acme-coder-9")).toBe(512000)
      expect(yield* stats.estimate("acme-coder-9", 1_000_000, 0, 0, 1_000_000)).toBeCloseTo(10.0)
      expect(yield* stats.estimate("gw-gpt-6-astra", 1_000_000, 0, 0, 0)).toBeCloseTo(10.0)
    }).pipe(Effect.provide(cli_layer(tmp_path, client)))
  }))
