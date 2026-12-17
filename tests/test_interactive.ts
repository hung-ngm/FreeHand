import { describe, expect, it } from "@effect/vitest"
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
import * as exporter from "../src/freehand/export.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as progress from "../src/freehand/runtime/progress.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { FakeChat } from "./fake_providers.ts"
import {
  agent_layer,
  alive,
  call,
  developer_texts,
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
import { Driver, started as started_terminal, wait_until } from "./repl_driver.ts"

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

const titled = (d: string): unknown => {
  try {
    return (JSON.parse(readFileSync(join(d, "session.json"), "utf8")) as Dict).title
  } catch {
    return null
  }
}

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

const rendered = (width: number, live = false) => {
  const out = { text: "" }
  const r = new ui.Renderer(new ui.TextConsole((t) => {
    out.text += t
  }, width), { live })
  return [r, out] as const
}

it("test_renderer_shows_text_commands_output_and_context_edits", () => {
  const [r, out] = rendered(100)
  r.observe("stream", { event: "response.output_text.delta", data: { delta: "Checking " } })
  r.observe("stream", { event: "response.output_text.delta", data: { delta: "the tests." } })
  r.observe("stream", { event: "response.output_item.done", data: {} })
  r.observe("tool_start", { name: "bash", args: { command: "pytest -q", timeout_s: 600 } })
  r.observe("tool_end", {
    name: "bash",
    args: {},
    result: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n[exit 1, 2.0s]"
  })
  r.observe("transcript_edit", { when: "mid-turn", before: 40, after: 12 })
  for (const shown of [" ├─ Checking the tests.", " ├─ $ pytest -q · timeout 10m 00s", " │    line 0", "… +15 lines",
    "line 19", "exit 1 · 2.0s", " ◆ The model edited its own context · 40 → 12 items"]) {
    expect(out.text).toContain(shown)
  }
})

it("test_live_commands_fold_into_one_summary_line_and_thinking_stays_out", () => {
  const [r, out] = rendered(100, true)
  r.observe("stream", {
    event: "response.reasoning_summary_text.delta",
    data: { delta: "**Looking around**\n\nI will list." }
  })
  r.observe("stream", { event: "response.reasoning_summary_part.done", data: {} })
  for (const [cmd, result] of [["cd /x && ls -la", "a\n[exit 0, 0.1s]"], ["cat a.txt", "hi\n[exit 0, 0.1s]"],
    ["pytest -q", "boom\n[exit 1, 2.0s]"]]) {
    r.observe("tool_start", { name: "bash", args: { command: cmd } })
    r.observe("tool_end", { name: "bash", args: { command: cmd }, result })
  }
  r.observe("stream", { event: "response.output_text.delta", data: { delta: "Done.\n" } })
  r.observe("stream", { event: "response.completed", data: {} })
  for (const hidden of ["Looking", "cat a.txt", "ls -la"]) expect(out.text).not.toContain(hidden)
  expect(out.text).toContain(" ├─ Read 1 file, listed 1 directory, ran 1 shell command · 1 failed")
  const failed = out.text.split("1 failed\n")[1]!.split("\n")
  expect(failed[0]!.startsWith(" │    $ pytest -q")).toBe(true)
  expect(failed[0]!.endsWith("exit 1 · 2.0s")).toBe(true)
  expect(failed[1]).toBe(" │      boom")
  expect(out.text.indexOf("ran 1 shell command")).toBeLessThan(out.text.indexOf("Done."))
  expect(ui.command_kind("rg -n foo src")).toBe("search")
  expect(ui.command_kind("python3 x.py")).toBe("run")
})

describe("test_a_command_that_writes_a_file_is_not_summed_up_as_reading_it", () => {
  for (const [command, kind] of [
    ["cat > calc.py << 'EOF'\ndef add(a, b):\n    return a + b\nEOF\n", "run"],
    ["cat a >> b", "run"],
    ["echo x | tee out.txt", "run"],
    ["sed -i '' 's/a/b/' f.py", "run"],
    ["find . -name '*.pyc' -delete", "run"],
    ["cat a.txt 2>/dev/null", "read"],
    ["head -5 f > /dev/null", "read"],
    ["grep -n x f 2>&1", "search"],
    ["sed -n 1,5p f.py", "run"],
    ["ls -la", "list"]
  ] as const) {
    it(command, () => expect(ui.command_kind(command)).toBe(kind))
  }
})

it.live("test_repl_sends_a_message_with_context_runs_a_command_and_quits", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("Hello from the model.")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: true })
      const drv = yield* Driver.make(d, tmp_path)
      yield* drv.turn("hello there")
      drv.send("/status\r")
      yield* wait_until(() => drv.out.includes("model calls 1"), "/status output")
      expect(yield* drv.quit()).toBe(0)
      const sent = srv.requests[0]!
      const first = (((sent.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!).text as string
      expect(first.startsWith("<context>\n<environment>")).toBe(true)
      expect(first.endsWith("</context>\n\nhello there")).toBe(true)
      expect((sent.instructions as string).endsWith(session.INTERACTIVE_NOTE + progress.PROMPT)).toBe(true)
      expect((sent.reasoning as Dict).summary).toBe("auto")
      expect(drv.out).toContain("Hello from the model.")
      expect(drv.out).toContain("Session saved")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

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

it("test_replies_render_as_markdown_blocks", () => {
  const [r, out] = rendered(80)
  const reply = "# Plan\nSome **bold** text and `code`.\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n" +
    "```python\nx = 1\n\ny = 2\n```\nafter"
  for (let i = 0; i < reply.length; i += 7) {
    r.observe("stream", { event: "response.output_text.delta", data: { delta: reply.slice(i, i + 7) } })
  }
  r.observe("stream", { event: "response.output_item.done", data: {} })
  const text = out.text
  expect(text).not.toContain("**")
  expect(text).not.toContain("`code`")
  expect(text).toContain("Some bold text and code.")
  for (const shown of [" │  - one", " │  - two", "Plan", "│ a │ b │", "├───┼───┤", "x = 1", "y = 2"]) {
    expect(text).toContain(shown)
  }
  expect(text).not.toContain("# Plan")
  expect(text).not.toContain("```")
  expect(text.indexOf("x = 1")).toBeLessThan(text.indexOf("y = 2"))
  expect(text.indexOf("y = 2")).toBeLessThan(text.indexOf("after"))
})

it.live("test_esc_esc_rewinds_the_conversation_and_the_files_to_before_a_message", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("one")], [call("bash", 1, { command: "echo hi > made.txt" })], [say("two")]])
    const work = join(tmp_path, "work")
    mkdirSync(work)
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started_terminal(work, srv.url)
      const d = drv.app.dir
      yield* drv.turn("first message")
      yield* drv.turn("second message")
      expect(existsSync(join(work, "made.txt"))).toBe(true)
      drv.send("\x1b\x1b")
      yield* drv.asked("Rewind")
      drv.send("\r")
      yield* drv.asked("Rewind to before “second message”")
      drv.send("\r")
      yield* wait_until(() => drv.app.reading && drv.input.text === "second message", "the message back in the input")
      const texts = drv.app.agent.items.map(ui.user_item_text)
      drv.send("\x15")
      expect(yield* drv.quit()).toBe(0)
      expect(existsSync(join(work, "made.txt"))).toBe(false)
      expect(texts.some((t) => t.includes("first message"))).toBe(true)
      expect(texts.some((t) => t.includes("second message"))).toBe(false)
      const users = (yield* exporter.timeline(d)).filter((e) => e.kind === "user").map((e) => e.text)
      expect(users).toEqual(["first message"])
      expect(drv.out).toContain("Rewound to before “second message”")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_the_terminal_names_a_session_after_its_first_exchange", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("Hello from the model.")], [say("Greeting the model")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: true })
      const drv = yield* Driver.make(d, tmp_path)
      yield* drv.turn("hello there")
      yield* wait_until(() => titled(d) === "Greeting the model", "the name")
      expect(yield* drv.quit()).toBe(0)
      expect(srv.requests.length).toBe(2)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_typing_while_the_model_works_is_delivered_at_its_next_step", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "sleep 1.5; echo slept" })], [say("Checked both.")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started_terminal(tmp_path, srv.url)
      drv.send("check a\r")
      yield* wait_until(() => drv.app.busy && srv.requests.length > 0, "the first model call")
      drv.send("also check b\r")
      yield* wait_until(() => drv.app.queued.length === 1 && drv.app.queued[0] === "also check b", "the queued message")
      yield* drv.wait_idle()
      expect(yield* drv.quit()).toBe(0)
      expect(srv.requests.length).toBe(2)
      const second = srv.requests[1]!.input as Array<Dict>
      const texts = second.filter((i) => i.role === "user")
        .flatMap((i) => (i.content as Array<Dict>).map((c) => String(c.text ?? "")))
      expect(texts.at(-1)).toBe("also check b")
      const out_at = Math.max(...second.flatMap((i, n) => (i.type === "function_call_output" ? [n] : [])))
      const user_at = Math.max(...second.flatMap((i, n) => (i.role === "user" ? [n] : [])))
      expect(user_at).toBeGreaterThan(out_at)
      expect(drv.out).toContain("Checked both.")
      expect(drv.out.indexOf("also check b")).toBeLessThan(drv.out.indexOf("Checked both."))
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_esc_stops_a_running_command_and_the_session_goes_on", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([
      [call("bash", 1, { command: "echo $$ > pid; sleep 30" })],
      [say("Stopped, as you asked.")]
    ])
    const pid_file = join(tmp_path, "pid")
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started_terminal(tmp_path, srv.url)
      drv.send("run the long job\r")
      yield* wait_until(() => existsSync(pid_file) && readFileSync(pid_file, "utf8").trim() !== "", "the command")
      const t0 = Date.now()
      drv.send("\x1b")
      yield* drv.wait_idle()
      expect(Date.now() - t0).toBeLessThan(5000)
      expect(drv.out).toContain("Interrupted")
      const pid = Number(readFileSync(pid_file, "utf8"))
      yield* wait_until(() => !alive(pid), "the command's process to exit")
      yield* drv.turn("ok, what happened?")
      expect(yield* drv.quit()).toBe(0)
      const sent = srv.requests[1]!.input as Array<Dict>
      expect(sent.filter((i) => i.type === "function_call_output").map((i) => i.output))
        .toEqual(["[interrupted by the user before this finished]"])
      expect(developer_texts(sent).some((t) => t.includes("interrupted your previous turn"))).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_ctrl_c_cuts_a_model_response_that_is_still_streaming", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      let asked = 0
      const server = yield* serve(async (request) => {
        await request.json()
        asked += 1
        const created = 'event: response.created\ndata: {"type": "response.created", "response": {}}\n\n'
        return new Response(new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode(created)) }), {
          headers: { "Content-Type": "text/event-stream" }
        })
      })
      const client = yield* fetch_client
      yield* Effect.gen(function*() {
        const drv = yield* started_terminal(tmp_path, `http://127.0.0.1:${server.port}`)
        drv.send("think hard\r")
        yield* wait_until(() => drv.app.busy && asked > 0, "the open response")
        const t0 = Date.now()
        drv.send("\x03")
        yield* drv.wait_idle()
        expect(Date.now() - t0).toBeLessThan(5000)
        expect(drv.out).toContain("Interrupted")
        expect(yield* drv.quit()).toBe(0)
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    }))
  ))
