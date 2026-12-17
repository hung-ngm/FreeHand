import { expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { FakeChat } from "./fake_providers.ts"
import {
  agent_layer,
  alive,
  call,
  FakeResponses,
  fetch_client,
  group_alive,
  interrupt_fixture,
  make_session,
  meta,
  saved,
  say,
  send_json,
  serve,
  transcript,
  until
} from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-interactive-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const chat_session = (tmp_path: string, url: string, cfg: Dict = {}) =>
  make_session(tmp_path, url, { provider: "openai-chat", ...cfg })

const started = (h: string) => Effect.tap(runtime.Agent.make(h), (agent) => agent.start())

const interrupted_only = <A, E>(exit: Exit.Exit<A, E>) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)

const said_by_the_person = (h: string) =>
  transcript(h).filter((i) => i.role === "user" && !String(i.content).startsWith("[harness]")).map((i) => i.content)

it.effect("test_a_reply_without_tools_ends_the_turn_and_the_next_message_continues", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([
      { content: "Hi! What should I do?" },
      { tool_calls: [["bash", { command: "echo hello > hello.txt" }]] },
      { content: "Created hello.txt." }
    ])
    const h = chat_session(tmp_path, srv.url, { max_turns: null })
    return Effect.gen(function*() {
      const agent = yield* started(h)
      expect(yield* agent.submit("hello")).toEqual(["replied", "Hi! What should I do?"])
      expect(yield* agent.submit("create hello.txt")).toEqual(["replied", "Created hello.txt."])
      expect(readFileSync(join(tmp_path, "work", "hello.txt"), "utf8")).toBe("hello\n")
      expect(said_by_the_person(h)).toEqual(["hello", "create hello.txt"])
      const sent = srv.requests[1]!.messages as Array<Dict>
      expect(sent.some((m) => String(m.content).includes("no tool was called"))).toBe(false)
      expect(meta(h).status).toBe("idle")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_a_session_open_in_two_processes_takes_up_the_others_turns_and_counts", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[say("Hi.")], [say("noted")], [say("BANANA")], [say("again")]])
    const h = make_session(tmp_path, srv.url, { max_turns: null })
    return Effect.gen(function*() {
      const web = yield* runtime.Agent.make(h)
      const term = yield* runtime.Agent.make(h)
      yield* web.start()
      yield* web.submit("hello")
      yield* term.start()
      yield* term.submit("Remember the word BANANA.")
      expect(yield* web.submit("Which word?")).toEqual(["replied", "BANANA"])
      expect(yield* term.submit("And now?")).toEqual(["replied", "again"])
      const sent = JSON.stringify(srv.requests[2]!.input)
      expect(sent).toContain("Remember the word BANANA.")
      expect(sent).not.toContain("edited transcript.json")
      expect(readFileSync(join(h, "log", "journal.jsonl"), "utf8")).not.toContain('"transcript_edit"')
      expect(meta(h).model_calls).toBe(4)
      const users = transcript(h).filter((i) => i.role === "user").map((i) => (i.content as Array<Dict>)[0]!.text)
      expect(users).toEqual(["hello", "Remember the word BANANA.", "Which word?", "And now?"])
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_finish_is_not_a_tool_and_a_reply_ends_the_turn", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{ tool_calls: [["finish", { summary: "all done" }]] }, { content: "all done" }])
    const h = chat_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const agent = yield* started(h)
      expect(yield* agent.submit("go")).toEqual(["replied", "all done"])
      const tools = srv.requests[0]!.tools as Array<Dict>
      expect(tools.map((t) => (t.function as Dict).name)).toEqual(["bash"])
      expect(transcript(h).filter((i) => i.role === "tool").map((i) => i.content)).toEqual(["unknown tool finish"])
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_an_interrupt_closes_open_tool_calls_and_tells_the_model", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([
      { tool_calls: [["bash", { command: "echo one" }], ["bash", { command: "echo two" }]] },
      { content: "ok" }
    ])
    const h = chat_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const agent = yield* started(h)
      let turn: Fiber.Fiber<unknown, unknown> | undefined
      agent.observer = (kind, data) => {
        if (kind === "tool_start" && (data.args as Dict).command === "echo two") turn?.interruptUnsafe()
      }
      turn = yield* Effect.forkChild(agent.submit("run two commands"))
      expect(interrupted_only(yield* Fiber.await(turn))).toBe(true)
      expect(saved(h, tmp_path)).toEqual(interrupt_fixture("tool_start"))
      expect(meta(h).status).toBe("idle")
      agent.observer = null
      expect(yield* agent.submit("never mind")).toEqual(["replied", "ok"])
      const sent = srv.requests[1]!.messages as Array<Dict>
      const calls = sent.flatMap((m) => (m.tool_calls as Array<Dict> | undefined) ?? []).map((c) => c.id)
      const outputs = Object.fromEntries(sent.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]))
      expect(calls).toEqual(Object.keys(outputs))
      expect(outputs.call_0_1).toContain("interrupted by the user")
      expect(sent.some((m) => m.role === "user" && String(m.content).includes("interrupted your previous turn")))
        .toBe(true)
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_ctrl_c_during_a_command_kills_its_process_group", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo $$ > pid; sleep 30" }]] }])
    const h = chat_session(tmp_path, srv.url)
    const pid_file = join(tmp_path, "work", "pid")
    return Effect.gen(function*() {
      const agent = yield* started(h)
      const turn = yield* Effect.forkChild(agent.submit("sleep"))
      yield* until(() => existsSync(pid_file) && readFileSync(pid_file, "utf8").endsWith("\n"))
      const pid = Number(readFileSync(pid_file, "utf8"))
      expect(group_alive(pid)).toBe(true)
      yield* Fiber.interrupt(turn)
      expect(interrupted_only(yield* Fiber.await(turn))).toBe(true)
      expect(alive(pid)).toBe(false)
      expect(group_alive(pid)).toBe(false)
      expect(saved(h, tmp_path)).toEqual(interrupt_fixture("running_command"))
      expect(meta(h).status).toBe("idle")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

const sse = (chunks: ReadonlyArray<unknown>) =>
  utf8_encode(chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : dumps(chunk)}\n\n`).join(""))

const delta = (content: string) => ({ choices: [{ index: 0, delta: { role: "assistant", content } }] })

it.effect("an interrupt cuts a reply that is still streaming and the next message continues", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const cut = yield* Deferred.make<void>()
      const bodies: Array<Dict> = []
      const server = yield* serve(async (request) => {
        bodies.push(await request.json() as Dict)
        const headers = { "Content-Type": "text/event-stream" }
        if (bodies.length > 1) {
          const end = [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"]
          return new Response(sse([delta("complete"), ...end]), { headers })
        }
        request.signal.addEventListener("abort", () => Deferred.doneUnsafe(cut, Effect.void))
        return new Response(new ReadableStream({ start: (body) => body.enqueue(sse([delta("partial")])) }), { headers })
      })
      const h = chat_session(tmp_path, `http://127.0.0.1:${server.port}`)
      const client = yield* fetch_client
      yield* Effect.gen(function*() {
        const agent = yield* started(h)
        const streaming = yield* Deferred.make<void>()
        agent.stream_listener = (kind) => {
          if (kind === "response.output_text.delta") Deferred.doneUnsafe(streaming, Effect.void)
        }
        const turn = yield* Effect.forkChild(agent.submit("say something long"))
        yield* Deferred.await(streaming)
        yield* Fiber.interrupt(turn)
        expect(interrupted_only(yield* Fiber.await(turn))).toBe(true)
        yield* Deferred.await(cut)
        expect(saved(h, tmp_path)).toEqual(interrupt_fixture("mid_stream"))
        expect(meta(h).status).toBe("idle")
        agent.stream_listener = null
        expect(yield* agent.submit("again")).toEqual(["replied", "complete"])
        const sent = bodies[1]!.messages as Array<Dict>
        expect(sent.slice(1).map((m) => m.content)).toEqual([
          "say something long",
          "[harness] the user interrupted your previous turn.",
          "again"
        ])
      }).pipe(Effect.provide(agent_layer(h, client)))
    }))
  ))

it.effect("test_reasoning_items_rejected_after_a_model_switch_are_dropped", () =>
  temporary((tmp_path) => {
    const requests: Array<Dict> = []
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
        const body = JSON.parse(new TextDecoder().decode(raw)) as Dict
        requests.push(body)
        const rejected = (body.input as Array<Dict>).some((i) => i.type === "reasoning")
        return HttpClientResponse.fromWeb(
          request,
          rejected
            ? send_json(400, {
              error: {
                message: "The encrypted content could not be verified.",
                param: "input",
                code: "invalid_encrypted_content"
              }
            })
            : send_json(200, {
              id: "r",
              status: "completed",
              output: [say("fine")],
              usage: { input_tokens: 10, output_tokens: 1 }
            })
        )
      })
    )
    const h = make_session(tmp_path, "http://127.0.0.1:9", { stream: false })
    return Effect.gen(function*() {
      const agent = yield* started(h)
      agent.items.push({ type: "reasoning", id: "rs_old", summary: [], encrypted_content: "from-another-model" })
      expect(yield* agent.submit("hi")).toEqual(["replied", "fine"])
      expect(requests.length).toBe(2)
      expect(transcript(h).some((i) => i.type === "reasoning")).toBe(false)
    }).pipe(Effect.provide(agent_layer(h, client)))
  }))

it.effect("test_bash_tool_names_the_real_account", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      expect(runtime.TOOLS[0]!.description).toContain("as root in the workdir")
      const agent = yield* runtime.Agent.make(join(tmp_path, "s"))
      expect(agent.tools[0]!.description).toContain("as tester in the workdir")
    }).pipe(Effect.provide(agent_layer(join(tmp_path, "s"), new FakeChat([]).client)))
  ))

const config_of = (d: string): Dict => JSON.parse(readFileSync(join(d, "config.json"), "utf8"))

it.live("test_interactive_session_layout_and_user_settings", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* session.save_setting("model", "gpt-6.1-sol")
      yield* session.save_setting("reasoning_effort", "medium")
      const d = yield* session.create(tmp_path, { interactive: true })
      const cfg = config_of(d)
      expect([cfg.workdir, cfg.model, cfg.reasoning_effort]).toEqual([tmp_path, "gpt-6.1-sol", "medium"])
      expect(cfg.max_turns).toBe(null)
      expect(cfg.reasoning_summary).toBe("auto")
      expect(session.PROMPT).not.toContain("## Displaying images")
      expect(readFileSync(join(d, "prompt.md"), "utf8")).toBe(session.PROMPT + session.INTERACTIVE_NOTE)
      const web = yield* session.create(tmp_path, { interactive: true, web: true })
      expect(readFileSync(join(web, "prompt.md"), "utf8")).toBe(
        session.PROMPT + session.DISPLAY_NOTE + session.INTERACTIVE_NOTE
      )
      const headless = yield* session.create(tmp_path, { interactive: false })
      expect(readFileSync(join(headless, "prompt.md"), "utf8")).toBe(session.PROMPT)
      expect("max_turns" in config_of(headless)).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_print_mode_writes_the_summary_to_stdout", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "echo hi" })], [say("said hi")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const ran = yield* run_cli(["-p", "say hi", "--model", "test-model"], tmp_path)
      expect(ran.rc).toBe(0)
      expect(ran.out).toBe("said hi\n")
      expect(ran.err).toContain(" ├─ $ echo hi")
      expect(srv.requests[0]!.model).toBe("test-model")
      const first = (((srv.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!).text as string
      expect(first.endsWith("</context>\n\nsay hi\n")).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_project_instructions_from_repo_root_down_to_cwd", () =>
  in_tmp((tmp_path) => {
    const repo = join(tmp_path, "repo")
    const sub = join(repo, "pkg", "mod")
    mkdirSync(sub, { recursive: true })
    execFileSync("git", ["init", "-q", repo])
    writeFileSync(join(repo, "AGENTS.md"), "root rules")
    writeFileSync(join(repo, "pkg", "CLAUDE.md"), "pkg rules")
    writeFileSync(join(sub, "AGENTS.md"), "mod rules")
    writeFileSync(join(sub, "CLAUDE.md"), "ignored: AGENTS.md wins in the same directory")
    return Effect.gen(function*() {
      const files = yield* session.project_files(sub)
      expect(files.map((f) => readFileSync(f, "utf8"))).toEqual(["root rules", "pkg rules", "mod rules"])
      const block = yield* session.context_block(sub)
      expect(block.startsWith("<context>\n<environment>\ncwd: ")).toBe(true)
      expect(block).toContain("git repository:")
      expect(block.indexOf("root rules")).toBeLessThan(block.indexOf("pkg rules"))
      expect(block.indexOf("pkg rules")).toBeLessThan(block.indexOf("mod rules"))
      expect(block).not.toContain("ignored")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  }))

it.live("test_sessions_are_listed_per_directory_most_recent_first", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("one")], [say("two")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const first = yield* session.create(tmp_path, { interactive: true })
      const a = yield* started(first)
      yield* a.submit((yield* session.context_block(tmp_path)) + "first task")
      yield* Effect.sleep("50 millis")
      const second = yield* session.create(tmp_path, { interactive: true })
      const b = yield* started(second)
      yield* b.submit("second task")
      yield* session.create(tmp_path, { interactive: true })
      yield* session.create(join(tmp_path, "elsewhere"), { interactive: true })
      const found = yield* session.for_cwd(tmp_path)
      expect(found.map((s) => s.path)).toEqual([second, first])
      expect(found[1]!.title).toBe("first task")
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))
