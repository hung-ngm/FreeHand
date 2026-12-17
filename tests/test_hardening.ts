import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, utf8_decode } from "../src/freehand/runtime/pycompat.ts"
import * as shellenv from "../src/freehand/runtime/shellenv.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { Snapshots } from "../src/freehand/snapshots.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, FakeResponses, make_session, run_agent, say } from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"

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
