import { expect, it } from "@effect/vitest"
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as inputs from "../src/freehand/inputs.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import { NetworkError } from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as style from "../src/freehand/style.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { call, clocked, FakeResponses, fetch_client, say } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { Driver, started, wait_until } from "./repl_driver.ts"

const DARK = style.PALETTES.dark!

const plain = (lines: tui.Lines): string => lines.map(tui.plain).join("\n")

const screen = (width = 100, height = 40) => {
  const log = new tui.ScreenLog(width, height)
  const r = new ui.Renderer(log, { live: true })
  r.logc = log
  r.live_blocks = true
  return [r, log] as const
}

const text_console = (width = 100) => {
  const out = { text: "" }
  return [new tui.TextConsole((t) => {
    out.text += t
  }, width), out] as const
}

const pid_written = (dir: string) =>
  existsSync(join(dir, "pid")) && readFileSync(join(dir, "pid"), "utf8").trim() !== ""

const with_model = <A, E>(
  script: Array<Array<Dict>>,
  body: (drv: Driver, srv: FakeResponses, tmp_path: string) => Effect.Effect<A, E, any>,
  settings: Dict = {}
) =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses(script)
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url, settings)
      return yield* body(drv, srv, tmp_path)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  })

const host = (footer: readonly [string, number | null, string] = ["m", null, ""]): tui.InputHost => ({
  busy: false,
  palette: DARK,
  footer_parts: () => footer
})

it.live("test_the_models_command_shows_the_end_of_its_output_while_it_runs_and_ctrl_o_all_of_it", () =>
  with_model([[call("bash", 1, { command: "for i in 1 2 3 4 5 6; do echo line$i; done; echo $$ > pid; sleep 30" })]],
    (drv, _srv, tmp_path) =>
      Effect.gen(function*() {
        drv.send("run it\r")
        yield* wait_until(() => pid_written(tmp_path), "the command")
        yield* wait_until(() => plain(drv.app.activity()).includes("line6"), "the live tail")
        const shown = plain(drv.app.activity())
        expect(shown).toContain("line3")
        expect(shown).not.toContain("line2")
        expect(drv.app.renderer.output_so_far().split("\n").slice(0, 2)).toEqual(["line1", "line2"])
        drv.send("\x1b")
        yield* drv.wait_idle()
        yield* drv.quit()
      })))

it("test_ctrl_o_shows_a_running_command_whole_with_every_line_of_a_heredoc", () => {
  const [r, log] = screen()
  const out = join(tmpdir(), `fh-tail-${process.pid}.txt`)
  const command = "cat > notes.md << 'EOF'\nfirst line\nsecond line\nEOF\nwc -l notes.md"
  writeFileSync(out, `$ ${command}\n3 notes.md\n`)
  try {
    r.expanded = true
    r.observe("model_call", { turn: 1 })
    r.observe("tool_start", { name: "bash", args: { command }, output: out })
    r.group!.block!.changed()
    const text = plain(log.lines())
    expect(text).toContain("running")
    expect(text).toContain("3 notes.md")
    for (const line of ["first line", "second line", "EOF"]) expect(text).toContain(line)
  } finally {
    unlinkSync(out)
  }
})

it.live("test_your_own_command_streams_its_output_to_the_screen", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const chunks: Array<Uint8Array> = []
      const stop = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkScoped(inputs.run_shell("echo first; sleep 1; echo second", tmp_path, 100_000,
        stop, chunks))
      yield* wait_until(() => inputs.shown_so_far(chunks).includes("first"), "the first line, before the end")
      expect(fiber.pollUnsafe()).toBeUndefined()
      const ran = yield* Fiber.join(fiber)
      expect(ran.rc).toBe(0)
      expect(inputs.shown_so_far(chunks).split(/\s+/).filter(Boolean)).toEqual(["first", "second"])
      expect(inputs.shown_so_far([utf8_encode("50%\r75%\r100%\ndone\n")])).toBe("100%\ndone\n")

      const app = yield* ui.Interactive.make(yield* session.create(tmp_path, { interactive: true }), tmp_path,
        { console: text_console(80)[0] })
      const release = yield* Deferred.make<void>()
      const waiting = yield* Effect.forkScoped(app.wait("Running x", Deferred.await(release), () => "one\ntwo"))
      yield* wait_until(() => app.asking === "Running x", "the wait")
      const body = plain(app.area.question!.lines(80, 40))
      expect(body).toContain("one")
      expect(body).toContain("ctrl+o all of it")
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(waiting))[0]).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_picker_open_during_a_turn_is_drawn_again_as_the_log_grows", () =>
  with_model([[call("bash", 1, { command: "echo $$ > pid; sleep 30" })]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      drv.send("work\r")
      yield* wait_until(() => pid_written(tmp_path), "the command")
      drv.send("/theme\r")
      yield* drv.asked("Theme")
      const seen: Array<number> = []
      drv.app.view = { refresh: () => seen.push(1) }
      drv.app.observe("stream", { event: "response.output_text.delta", data: { delta: "more of the log\n" } })
      expect(seen.length).toBeGreaterThan(0)
      expect(drv.app.asking).toBe("Theme")
      drv.send("\x1b")
      yield* drv.back()
      drv.send("\x1b")
      yield* drv.wait_idle()
      yield* drv.quit()
    })))

it.live("test_backspace_takes_a_paste_placeholder_out_whole_and_the_history_keeps_the_text", () =>
  with_model([[say("30")]], (drv) =>
    Effect.gen(function*() {
      const buffer = drv.input
      const pasted = Array.from({ length: 30 }, (_, i) => String(i + 1)).join("\n") + "\n"
      drv.send("\x1b[200~" + pasted + "\x1b[201~")
      yield* wait_until(() => buffer.text === "[Pasted text #1 +30 lines] ", "the placeholder")
      drv.send("\x7f")
      drv.send("\x7f")
      yield* wait_until(() => buffer.text === "", "the placeholder gone whole")
      drv.send("\x1b[200~" + pasted + "\x1b[201~")
      yield* wait_until(() => buffer.text.startsWith("[Pasted text #2"), "the second paste")
      buffer.cursor = 10
      drv.send("\x1b[3~")
      yield* wait_until(() => buffer.text === " ", "deleted forward whole")
      drv.send("\x7f\x1b[200~" + pasted + "\x1b[201~count")
      yield* drv.turn("")
      const strings = buffer.history.strings()
      expect(strings.at(-1)!.startsWith("1\n2\n3")).toBe(true)
      expect(strings.at(-1)).toContain("30\n count")
      expect(strings.at(-1)).not.toContain("[Pasted text")
      yield* drv.quit()
    })))

it("test_a_retry_counts_down_and_says_what_the_service_said", () => {
  const r = new ui.Renderer(text_console()[0], { live: true })
  r.observe("model_call", { turn: 1 })
  r.observe("retry", { reason: "HTTP 429", status: 429, wait_s: 8, attempt: 1,
    detail: "Rate limit reached for requests" })
  const doing = r.doing()
  expect(doing.startsWith("Retrying in 8s · HTTP 429: Rate limit reached") || doing.startsWith("Retrying in 7s"))
    .toBe(true)
  r.retry_until = Date.now() / 1000 - 1
  expect(r.doing().startsWith("Retrying now")).toBe(true)
  r.observe("model_call", { turn: 1 })
  expect(r.doing()).toBe("Thinking")
  r.phase_t0 = Date.now() / 1000 - 30
  r.server = "127.0.0.1:4000"
  expect(r.doing()).toBe("Waiting for 127.0.0.1:4000 to answer")
  r.observe("stream", { event: "response.created", data: {} })
  expect(r.doing()).toBe("Thinking")
})

it("test_transport_fallback_is_shown_once_without_a_retry_count", () => {
  const [c, out] = text_console(160)
  const r = new ui.Renderer(c, { live: false })
  r.observe("model_call", { turn: 1 })
  r.observe("stream", { event: "response.output_text.delta", data: { delta: "unfinished output" } })
  r.observe("transport_fallback", { message: "Falling back from WebSockets to HTTPS transport.",
    detail: "The connection closed." })
  const shown = out.text
  expect(shown.split("Falling back").length - 1).toBe(1)
  expect(shown).toContain("The connection closed.")
  expect(shown).not.toContain("attempt")
  expect(shown).not.toContain("retrying in")
  expect(r.partial).toBe("")
  expect(r.retrying ?? "").not.toContain("attempt")
})

it.effect("test_a_refused_connection_to_this_machine_is_said_soon_with_what_to_start", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
      const port = listener.port
      listener.stop(true)
      const client = yield* fetch_client
      return yield* Effect.gen(function*() {
        const d = yield* session.create(tmp_path, { interactive: true, overrides: {
          provider: "openai-chat", api_base: `http://127.0.0.1:${port}/v1`, model: "m", api_key_env: null } })
        const a = yield* runtime.Agent.make(d)
        a.log_to_stderr = false
        yield* a.start()
        const [exit, waits] = yield* clocked(a.call_model())
        expect(waits.length).toBe(runtime.LOCAL_REFUSED_TRIES - 1)
        const failed = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null
        expect(failed).toBeInstanceOf(runtime.ModelError)
        const text = a.failure_text(failed as runtime.ModelError)
        expect(text).toContain(`nothing is listening at 127.0.0.1:${port}`)
        expect(text).toContain("start the server")
        const refused = new NetworkError({ kind: "refused", text: "Connection refused" })
        expect(runtime.refused_here(refused, "http://localhost:1")).toBe(true)
        expect(runtime.refused_here(refused, "https://api.openai.com/v1")).toBe(false)
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    })))

it.live("test_a_refused_key_is_fixed_with_login_in_the_terminal", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const a = yield* runtime.Agent.make(yield* session.create(tmp_path, { interactive: true }))
      yield* a.start()
      const err = new runtime.ModelError({ status: 401, body: dumps({ error: { message: "bad key" } }) })
      expect(a.failure_text(err)).toContain("`freehand login`")
      a.login_hint = "/login"
      expect(a.failure_text(err)).toContain("/login")
      expect(a.failure_text(err)).not.toContain("freehand login")
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_resumed_session_reads_as_it_did_live", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("one")], [call("bash", 1, { command: "echo $$ > pid; sleep 30" })],
      [say("three")]])
    return Effect.gen(function*() {
      const d = yield* Effect.scoped(Effect.gen(function*() {
        const drv = yield* started(tmp_path, srv.url)
        yield* drv.turn("first")
        drv.send("second\r")
        yield* wait_until(() => pid_written(tmp_path), "the command")
        drv.send("\x1b")
        yield* drv.wait_idle()
        yield* drv.turn("third")
        const d = drv.app.dir
        yield* drv.quit()
        return d
      }))
      const [c, out] = text_console(100)
      const app = yield* Effect.scoped(ui.Interactive.make(d, tmp_path, { console: c }))
      yield* app.banner()
      const text = out.text
      expect(text.split("╰─ ✓ Worked for").length - 1).toBe(2)
      expect(text).toContain("╰─ Interrupted")
      expect(text).toContain("Ran 1 shell command · stopped")
      const resumed = text.split("\n").filter((line) => line.includes("Resumed ·"))
      expect(resumed.length).toBeGreaterThan(0)
      expect(resumed[0]!.startsWith("  Resumed")).toBe(true)
      expect(text.indexOf("╰─ ✓ Worked")).toBeLessThan(text.indexOf("› second"))
      expect(text.indexOf("› second")).toBeLessThan(text.indexOf("› third"))
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

const long_session = (tmp_path: string, turns: number) =>
  Effect.gen(function*() {
    const d = yield* session.create(tmp_path, { interactive: true })
    const t = Date.now() / 1000 - 1000
    mkdirSync(join(d, "log"), { recursive: true })
    const lines: Array<string> = []
    for (let i = 0; i < turns; i++) {
      lines.push(dumps({ ts: t + 10 * i, kind: "user", text: `message ${i}` }))
      lines.push(dumps({ ts: t + 10 * i + 3, kind: "assistant", text: `reply ${i}` }))
    }
    writeFileSync(join(d, "log", "journal.jsonl"), lines.join("\n") + "\n")
    writeFileSync(join(d, "transcript.json"), dumps({ items: [{ role: "user", content: "message 0" }] }))
    mkdirSync(join(d, ".state"), { recursive: true })
    writeFileSync(join(d, ".state", "meta.json"), dumps({ turn: turns, status: "idle" }))
    return d
  })

it.live("test_a_long_session_shows_its_last_steps_and_ctrl_o_draws_the_rest", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const d = yield* long_session(tmp_path, 24)
      const [c, out] = text_console(100)
      const app = yield* ui.Interactive.make(d, tmp_path, { console: c })
      yield* app.banner()
      expect(app.hidden_steps).toBe(8)
      expect(out.text).toContain("… 8 earlier steps · ctrl+o shows them")
      expect(out.text).not.toContain("message 3")
      expect(out.text).toContain("message 4")
      out.text = ""
      yield* app.replay(false, true)
      expect(out.text).toContain("message 0")
      expect(app.hidden_steps).toBe(0)

      const log = new tui.ScreenLog(100, 40)
      const full = yield* ui.Interactive.make(d, tmp_path, { console: log, log })
      yield* full.banner()
      expect(plain(log.lines())).not.toContain("message 3")
      expect(full.hidden_steps).toBe(8)
      yield* full.expand_last()
      expect(plain(log.lines())).toContain("message 0")
      expect(full.hidden_steps).toBe(0)
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_images_are_counted_in_words", () =>
  Effect.gen(function*() {
    const [c, out] = text_console(80)
    const r = new ui.Renderer(c, { live: true })
    yield* r.replay({ kind: "user", text: "look", images: 1 })
    yield* r.replay({ kind: "user", text: "look", images: 2 })
    expect(out.text).toContain("1 image")
    expect(out.text).toContain("2 images")
    expect(out.text).not.toContain("image(s)")
    expect([ui.size_text(512), ui.size_text(2048), ui.size_text(3 << 20)]).toEqual(["512 bytes", "2 KB", "3.0 MB"])
  }).pipe(Effect.provide(cli_layer(tmpdir()))))

it.live("test_new_starts_on_a_clean_page_and_keeps_this_processes_model_and_effort", () =>
  with_model([[say("hi")]], (drv) =>
    Effect.gen(function*() {
      Object.assign(drv.app.overrides, { reasoning_effort: "low", model: "fake-small" })
      yield* drv.turn("hello")
      drv.send("/new\r")
      yield* drv.said("New session")
      expect(drv.app.agent.cfg.reasoning_effort).toBe("low")
      expect(drv.app.agent.cfg.model).toBe("fake-small")
      const after = drv.out.split("› /new").slice(1).join("› /new")
      expect(after).toContain("─".repeat(50))
      expect(after).toContain("Freehand")
      yield* drv.quit()
    })))

it("test_rows_with_wide_characters_line_up_in_pickers_and_the_menu", () => {
  const rows = [["中文名字的会话", "5m ago"], ["plain title", "1h ago"], ["emoji 🎉 party", "2d ago"],
    ["x", "a"], ["y", "b"], ["z", "c"], ["w", "d"]] as const
  const text = plain(tui.picker_body("Resume", rows, rows.map((_, i) => i), 1, 80))
  const cols = new Set(text.split("\n").filter((line) => line.includes(" ago"))
    .map((line) => tui.cell_len(line.slice(0, line.indexOf(" ago")).replace(/\S+$/, ""))))
  expect(cols.size).toBe(1)
  const area = new tui.InputArea(host(), 60, { commands: { "/中文": "wide", "/ab": "narrow" } })
  area.buffer.set_document("/", 1)
  area.text_changed()
  const lines = plain(area.menu_lines()).split("\n")
  expect(new Set(lines.map((line) => tui.cell_len(line.split("wide")[0]!.split("narrow")[0]!))).size).toBe(1)
})

it.live("test_the_editor_opens_at_the_end_of_what_is_typed", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const opened = (text: string, visual: string) =>
        ui.editor_command("/tmp/x.md", text).pipe(Effect.provide(cli_layer(tmp_path, undefined, { VISUAL: visual })))
      for (const [name, arg] of [["nano", "+2,6"], ["vim", "+normal! G$"], ["emacs", "+2:6"], ["vi", "+2"]] as const) {
        const exe = join(tmp_path, name)
        writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 })
        expect(yield* opened("first\nabcde", exe)).toEqual([exe, arg, "/tmp/x.md"])
      }
      expect(yield* opened("a", "code --wait")).toEqual(["code", "--wait", "/tmp/x.md"])
    })))

it("test_the_footer_keeps_the_cost_and_the_hint_before_the_bar_and_shell_mode_has_one_mark", () => {
  const footer = (columns: number) => {
    const area = new tui.InputArea(host(["gpt-6.1-sol · high", 0.42, "≈$1.23"]), columns)
    return [area, tui.plain(area.footer())] as const
  }
  const [, at_70] = footer(70)
  expect(at_70).toContain("? for shortcuts")
  expect(at_70).toContain("≈$1.23")
  expect(at_70).toContain("42% context")
  expect(at_70).not.toContain("━")
  const [area] = footer(80)
  area.buffer.set_document("!ls", 3)
  const shown = tui.plain(area.input_lines()[0]!)
  expect(shown.startsWith("! ls")).toBe(true)
  expect(shown).not.toContain("›")
  expect(shown).not.toContain("! !")
})

it("test_esc_leaves_the_key_question_at_once", () => {
  const box: Array<string | null> = []
  const question = new tui.Ask("Key", { hidden: true }, (answer) => box.push(answer))
  question.press({ name: "escape", ctrl: false, meta: false, shift: false, sequence: "\x1b" })
  expect(box).toEqual([null])
})

it.live("test_status_names_the_key_in_use_the_way_the_credentials_list_does", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const store = yield* auth.Store.make()
      yield* store.set_api_key("GATEWAY_KEY", "sk-gw-test")
      yield* store.set_api_key("ANTHROPIC_API_KEY", "sk-ant-test")
      const d = yield* session.create(tmp_path, { interactive: true, overrides: {
        provider: "anthropic", api_base: "http://127.0.0.1:4000", api_key_env: "GATEWAY_KEY",
        model: "claude-haiku-4-5" } })
      const app = yield* ui.Interactive.make(d, tmp_path, { console: text_console(120)[0] })
      expect(yield* ui.plan_text(app.agent)).toBe("Anthropic API via 127.0.0.1:4000 · GATEWAY_KEY saved")
      const creds = yield* app.credentials()
      expect(creds).toContain("GATEWAY_KEY saved (in use)")
      expect(creds).toContain("ANTHROPIC_API_KEY saved")
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_diff_all_covers_the_whole_session_and_says_which_range", () =>
  in_tmp((tmp_path) => {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    const srv = new FakeResponses([[call("bash", 1, { command: "echo one > a.txt" })], [say("ok")],
      [call("bash", 2, { command: "echo two > b.txt" })], [say("ok")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(work, srv.url)
      yield* drv.turn("make a")
      yield* drv.turn("make b")
      drv.send("/diff\r")
      yield* drv.said("1 file changed since your last message, “make b” (/diff all: the whole session)")
      drv.send("/diff all\r")
      yield* drv.said("2 files changed since your first message, “make a”")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_theme_auto_asks_the_terminal_at_every_start", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([])
    return Effect.scoped(Effect.gen(function*() {
      yield* Effect.acquireRelease(Effect.sync(() => style.asked.splice(0, style.asked.length, "light")),
        () => Effect.sync(() => style.asked.splice(0, style.asked.length)))
      const drv = yield* started(tmp_path, srv.url)
      drv.send("/theme auto\r")
      yield* drv.said("Theme: auto")
      expect((yield* session.load_settings).theme).toBe("auto")
      expect(drv.app.renderer.theme).toBe("light")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_undo_asks_with_keeping_the_files_first", () =>
  with_model([[call("bash", 1, { command: "echo x > made.txt" })], [say("made")]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      yield* drv.turn("make a file " + "with a long description ".repeat(5))
      drv.send("/undo\r")
      yield* drv.asked("Undo these changes?")
      drv.send("\r")
      yield* drv.said("Kept.")
      expect(existsSync(join(tmp_path, "made.txt"))).toBe(true)
      expect(drv.out).toContain("…”")
      yield* drv.quit()
    })))

it.live("test_ctrl_d_while_the_model_works_asks_in_a_flash_not_in_the_conversation", () =>
  with_model([[call("bash", 1, { command: "echo $$ > pid; sleep 30" })]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      drv.send("work\r")
      yield* wait_until(() => pid_written(tmp_path), "the command")
      drv.send("\x04")
      yield* wait_until(() => drv.app.area.flash_text.includes("Ctrl-D again"), "the flash")
      expect(drv.out).not.toContain("The model is working")
      expect(drv.app.busy).toBe(true)
      drv.send("\x04")
      expect(yield* Fiber.join(drv.fiber!)).toBe(0)
    })))

it.live("test_folders_are_offered_after_an_at_sign", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      mkdirSync(join(tmp_path, "src", "deep"), { recursive: true })
      writeFileSync(join(tmp_path, "src", "deep", "app.py"), "x")
      writeFileSync(join(tmp_path, "readme.md"), "x")
      const found = yield* new inputs.FileIndex(tmp_path).matches("src")
      for (const f of ["src/", "src/deep/", "src/deep/app.py"]) expect(found).toContain(f)
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_the_history_puts_this_folders_messages_first", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const path = join(tmp_path, "history")
      yield* inputs.store_history(path, join(tmp_path, "a"), "from a")
      yield* inputs.store_history(path, join(tmp_path, "b"), "from b")
      appendFileSync(path, "\n# 2025-01-01 00:00:00\n+old entry\n")
      const newest_first = (yield* inputs.load_history(path, join(tmp_path, "a"))).reverse()
      expect(newest_first).toEqual(["from a", "old entry", "from b"])
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_the_headless_summary_is_one_line_the_terminal_wraps", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("done")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: false })
      let buf = ""
      yield* ui.run_headless(d, { console: (text) => {
        buf += text
      }, message: "go" })
      const last = buf.split("\n").filter((line) => line.includes("session "))
      expect(last.length).toBeGreaterThan(0)
      expect(last.at(-1)!.endsWith(d)).toBe(true)
      expect(last.at(-1)!.trimEnd().endsWith("·")).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_a_backslash_before_the_cursor_starts_a_new_line", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      drv.send("ab\\cd")
      yield* wait_until(() => drv.input.text === "ab\\cd", "the typing")
      drv.send("\x1b[D\x1b[D\r")
      yield* wait_until(() => drv.input.text === "ab\ncd", "the new line")
      expect(drv.app.turns_started).toBe(0)
      drv.send("\x1b\x1b")
      yield* drv.quit()
    })))

it.live("test_the_model_picker_takes_a_name_it_does_not_list", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      drv.app.model_cache.set(dumps([drv.app.agent.cfg.provider ?? null, drv.app.agent.cfg.api_base ?? null]),
        ["gpt-5", "gpt-5-mini"])
      drv.send("/model\r")
      yield* drv.asked("Model")
      drv.send("my-own-model\r")
      yield* wait_until(() => drv.app.agent.cfg.model === "my-own-model", "the typed name")
      yield* drv.back()
      drv.send("\x1bp")
      yield* drv.asked("Model")
      drv.send("\x1b")
      yield* drv.back()
      yield* drv.quit()
    })))

it.live("test_fork_goes_on_in_a_copy_and_leaves_the_session_as_it_was", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("first reply")], [say("second reply")]])
    return Effect.gen(function*() {
      const [before, items, after] = yield* Effect.scoped(Effect.gen(function*() {
        const drv = yield* started(tmp_path, srv.url)
        yield* drv.turn("remember 42")
        const before = drv.app.dir
        const items = drv.app.agent.items.length
        drv.send("/branch\r")
        yield* drv.said("Forked into")
        expect(drv.app.dir).not.toBe(before)
        expect(drv.app.agent.items.length).toBe(items)
        yield* drv.turn("what was it?")
        yield* drv.quit()
        return [before, items, drv.app.dir] as const
      }))
      expect(dumps(srv.requests[1]!.input)).toContain("remember 42")
      const saved = (d: string) => (JSON.parse(readFileSync(join(d, "transcript.json"), "utf8")).items as Array<Dict>)
      expect(saved(before).length).toBe(items)
      expect(String((yield* session.info(after)).title).endsWith("(branch)")).toBe(true)
      const copy = yield* session.fork(before)
      expect(copy).not.toBe(before)
      expect(saved(copy).length).toBe(items)
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_vim_keys_in_the_input", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      const buffer = drv.input
      drv.send("/vim\r")
      yield* drv.said("Vim keys in the input")
      expect(drv.app.area.vim).toBe(true)
      expect((yield* session.load_settings).editor_mode).toBe("vim")
      drv.send("hello world")
      yield* wait_until(() => buffer.text === "hello world", "the typing")
      drv.send("\x1b")
      drv.send("0xx")
      yield* wait_until(() => buffer.text === "llo world", "normal-mode edits")
      drv.send("A!")
      yield* wait_until(() => buffer.text === "llo world!", "typing again")
      drv.send("\x1b")
      yield* Effect.sleep("300 millis")
      drv.send("\x1b")
      yield* Effect.sleep("300 millis")
      drv.send("\x1b")
      yield* wait_until(() => buffer.text === "", "Esc Esc clears, from normal mode")
      drv.send("i/vim\r")
      yield* drv.said("The usual keys")
      expect(drv.app.area.vim).toBe(false)
      yield* drv.quit()
    })))

it.live("test_resume_lists_this_folder_then_every_folder_and_renames_and_deletes", () =>
  in_tmp((tmp_path) => {
    const other = join(tmp_path, "other")
    mkdirSync(other)
    const srv = new FakeResponses([[say("there")], [say("here")]])
    return Effect.gen(function*() {
      const theirs = yield* Effect.scoped(Effect.gen(function*() {
        const elsewhere = yield* started(other, srv.url)
        yield* elsewhere.turn("in the other folder")
        yield* elsewhere.quit()
        return elsewhere.app.dir
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const drv = yield* Driver.make(yield* session.create(tmp_path, { interactive: true }), tmp_path)
        drv.send("/resume\r")
        yield* drv.asked("Resume a session")
        drv.send("\x01")
        yield* drv.asked("Resume a session · every folder")
        drv.send("\x12")
        yield* drv.asked("Rename the session")
        drv.send("\x15renamed here\r")
        yield* drv.asked("Resume a session · every folder")
        expect((yield* session.info(theirs)).title).toBe("renamed here")
        drv.send("\r")
        yield* drv.back()
        expect(drv.app.dir).toBe(theirs)
        expect(drv.app.cwd).toBe(other)
        yield* drv.said("This session works in")
        drv.send("/new\r")
        yield* drv.said("New session")
        yield* drv.back()
        drv.send("/resume\r")
        yield* drv.asked("Resume a session")
        drv.send("\x04")
        yield* drv.asked("Delete “renamed here”?")
        drv.send("\x1b[B\r")
        yield* drv.said("No earlier sessions.")
        yield* drv.back()
        yield* drv.quit()
      }))
      expect(existsSync(theirs)).toBe(false)
      expect(existsSync(join(freehand_home(tmp_path), "trash", theirs.slice(theirs.lastIndexOf("/") + 1)))).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_commands_of_your_own_are_in_the_menu_and_send_their_text", () =>
  in_tmp((tmp_path) => {
    mkdirSync(join(freehand_home(tmp_path), "commands"), { recursive: true })
    writeFileSync(join(freehand_home(tmp_path), "commands", "explain.md"),
      "---\ndescription: explain a file\n---\nExplain $ARGUMENTS to me simply.\n")
    const srv = new FakeResponses([[say("ok")], [say("reviewed")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      const menu = yield* drv.app.menu_commands()
      expect(Object.keys(menu).slice(0, Object.keys(ui.COMMANDS).length)).toEqual(Object.keys(ui.COMMANDS))
      expect(menu["/explain"]).toBe("explain a file")
      expect(menu).toHaveProperty("/review")
      expect(menu).toHaveProperty("/init")
      yield* drv.turn("/explain main.py")
      expect(dumps(srv.requests[0]!.input)).toContain("Explain main.py to me simply.")
      expect(drv.out).toContain("› /explain main.py")
      yield* drv.turn("/review")
      expect(dumps(srv.requests[1]!.input)).toContain("Review my uncommitted changes")
      drv.send("/nosuchthing\r")
      yield* drv.said("No command /nosuchthing")
      drv.send("\x1b\x1b")
      yield* drv.quit()
      expect(srv.requests.length).toBe(2)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_copy_takes_an_earlier_reply_or_a_code_block", () =>
  with_model([[say("first answer")],
    [say("Two ways:\n\n```python\nprint(1)\n```\n\nor\n\n```sh\necho 2\n```")]], (drv) =>
    Effect.gen(function*() {
      const copied: Array<string> = []
      drv.app.copier = (text) => Effect.sync(() => copied.push(text))
      yield* drv.turn("one")
      yield* drv.turn("two")
      drv.send("/copy 2\r")
      yield* drv.said("Copied the model's reply 2 from the end")
      drv.send("/copy code\r")
      yield* drv.asked("Copy which code block?")
      drv.send("\x1b[B\r")
      yield* drv.said("Copied the model's code block from the last reply")
      drv.send("/copy 9\r")
      yield* drv.said("There are 2 replies to copy from.")
      yield* drv.quit()
      expect(copied).toEqual(["first answer", "echo 2"])
    })))

it.live("test_ctrl_r_searches_what_was_sent_while_the_model_works_and_ctrl_l_redraws", () =>
  with_model([[say("one")], [call("bash", 1, { command: "echo $$ > pid; sleep 30" })]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      yield* drv.turn("an earlier message")
      drv.send("work\r")
      yield* wait_until(() => pid_written(tmp_path), "the command")
      drv.send("\x0c")
      expect(drv.input.text).toBe("")
      drv.send("\x12")
      yield* drv.asked("Search what you sent")
      drv.send("earlier\r")
      yield* drv.back()
      yield* wait_until(() => drv.input.text === "an earlier message", "the pick")
      expect(drv.app.busy).toBe(true)
      drv.send("\x1b")
      yield* drv.wait_idle()
      drv.send("\x1b\x1b")
      yield* drv.quit()
    })))

it.live("test_leaving_says_the_tokens_and_the_cost", () =>
  with_model([[say("hi")]], (drv) =>
    Effect.gen(function*() {
      yield* drv.turn("hello")
      const bye = drv.app.goodbye()
      yield* drv.quit()
      expect(bye.startsWith("Session saved · 1.0K in · 50 out")).toBe(true)
      expect(bye).toContain("--resume")
    })))

class Stalls extends FakeResponses {
  override respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response {
    if (this.requests.length >= 1) return super.respond(request, url)
    const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
    this.requests.push(JSON.parse(new TextDecoder().decode(raw)) as Dict)
    const events = [
      { type: "response.created", response: { id: "r1", output: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: "Half of a " },
      { type: "response.output_text.delta", output_index: 0, delta: "reply" }
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8_encode(events.map((ev) => `event: ${ev.type}\ndata: ${dumps(ev)}\n\n`).join("")))
      }
    })
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  }
}

it.live("test_a_reply_stopped_midway_is_kept_for_the_model_as_in_the_browser", () =>
  in_tmp((tmp_path) => {
    const srv = new Stalls([[], [say("go on")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      drv.send("tell me\r")
      yield* wait_until(() => drv.app._said === "Half of a reply", "the start of the reply")
      drv.send("\x1b")
      yield* drv.wait_idle()
      yield* drv.turn("go on")
      yield* drv.quit()
      const again = srv.requests[1]!.input as Array<Dict>
      const said = again.filter((i) => i.role === "assistant")
      expect(said.length).toBeGreaterThan(0)
      expect(said.at(-1)!.content).toEqual([{ type: "output_text", text: "Half of a reply" }])
      expect(again.indexOf(said.at(-1)!)).toBeLessThan(again.length - 1)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_the_model_list_is_kept_and_fetched_again_behind_it_when_old", () =>
    in_tmp((tmp_path) => {
      const calls: Array<string> = []
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          calls.push(url.host)
          return HttpClientResponse.fromWeb(request, new Response(
            dumps({ object: "list", data: [{ id: `m${calls.length}`, object: "model" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          ))
        })
      )
      return Effect.gen(function*() {
        ui._models_seen.clear()
        const was = ui.warming.on
        ui.warming.on = false
        try {
          const cfg: Dict = { provider: "openai-chat", api_base: "https://example.test/v1", auth: "none" }
          expect(yield* ui.models_now(cfg)).toEqual(["m1"])
          expect(yield* ui.models_now(cfg)).toEqual(["m1"])
          expect(calls.length).toBe(1)
          yield* ui.warm_models(cfg)
          ui.warming.on = true
          const key = dumps(ui.models_key(cfg))
          ui._models_seen.set(key, [Date.now() / 1000 - ui.MODELS_FRESH_S - 1, ["m1"]])
          expect(yield* ui.models_now(cfg)).toEqual(["m1"])
          yield* wait_until(() => ui._models_seen.get(key)?.[1][0] === "m2", "the list fetched again")
          const other = { ...cfg, api_base: "https://other.test/v1" }
          yield* ui.warm_models(other)
          yield* wait_until(() => ui._models_seen.has(dumps(ui.models_key(other))), "the warm fetch")
          expect(calls.length).toBe(3)
        } finally {
          ui.warming.on = was
          ui._models_seen.clear()
        }
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    }))

const reversed = (line: tui.Line): string =>
  line.filter(([st]) => st.split(" ").includes("reverse")).map(([, t]) => t).join("")

it("test_a_copy_joins_what_was_wrapped_to_the_width_and_leaves_out_what_is_drawn_beside_it", () => {
  const [r, log] = screen(40)
  r.user("first line of a question long enough to wrap twice on a narrow screen\nsecond line")
  r.reply("A reply paragraph that goes on long enough to wrap, ending in averyveryverylongwordthatisfolded.")
  log.view(40)
  const rows = log.text()
  const asked = rows.findIndex((line) => line.includes("first line"))
  const said = rows.findIndex((line) => line.includes("A reply"))
  const last = rows.findLastIndex((line) => line.trim() !== "")
  expect(said - asked).toBeGreaterThan(3)
  expect(last - said).toBeGreaterThanOrEqual(2)
  log.press(asked, 0)
  log.drag(said - 2, 100)
  expect(log.selected()).toBe("first line of a question long enough to wrap twice on a narrow screen\nsecond line")
  log.press(said, 0)
  log.drag(last, rows[last]!.trimEnd().length - 1)
  expect(log.selected()).toBe(
    "A reply paragraph that goes on long enough to wrap, ending in averyveryverylongwordthatisfolded.")
  const shown = log.view(40)
  for (let n = said; n <= last; n++) {
    const lit = reversed(shown[n - log.top]!)
    const row = rows[n]!
    expect(lit).toBe(row.slice(row.indexOf(lit.slice(0, 3))).trimEnd().slice(0, lit.length))
    expect(lit.trim()).toBe(lit)
    expect(/[│├─]/.test(lit)).toBe(false)
  }
})

it.live("test_a_drag_copies_the_text_not_the_thread_and_a_double_click_takes_a_word", () =>
  Effect.gen(function*() {
    const [r, log] = screen()
    r.user("question")
    log.print(r.threaded([["", "Some reply text\nover two lines"]]))
    log.view(40)
    const start = log.text().findIndex((line) => line.includes("Some reply"))
    const copied: Array<string> = []
    log.on_copy = (text) => copied.push(text)
    log.press(start, 0)
    log.drag(start + 1, 40)
    expect(log.selected()).toBe("Some reply text\nover two lines")
    log.release()
    expect(copied).toEqual(["Some reply text\nover two lines"])
    log.press(start, 9)
    log.press(start, 9)
    expect(log.selected()).toBe("reply")
    yield* with_model([], (drv) =>
      Effect.gen(function*() {
        drv.send("/mouse\r")
        yield* drv.said("Mouse off")
        expect(tui.mouse_capture[0]).toBe(false)
        expect((yield* session.load_settings).mouse).toBe(false)
        drv.send("/mouse\r")
        yield* drv.said("Mouse on")
        expect(tui.mouse_capture[0]).toBe(true)
        yield* drv.quit()
      })).pipe(Effect.ensuring(Effect.sync(() => {
        tui.mouse_capture[0] = true
      })))
  }))

it("test_a_drag_takes_the_cell_it_ends_on_and_a_click_takes_nothing", () => {
  const [r, log] = screen()
  log.print(r.threaded([["", "words"]]))
  log.view(40)
  const n = log.text().findIndex((line) => line.includes("words"))
  const at = log.plain(n).indexOf("words")
  log.press(n, at)
  log.drag(n, at + 4)
  expect(log.selected()).toBe("words")
  log.press(n, at + 4)
  log.drag(n, at)
  expect(log.selected()).toBe("words")
  log.press(n, at + 2)
  expect(log.selected()).toBe("")
  expect(/[\u2062\u2063\u2064]/.test(log.plain(n))).toBe(false)
})

it("test_alt_up_and_down_move_between_your_messages_and_end_goes_to_the_newest", () => {
  const [r, log] = screen(100, 10)
  for (let i = 0; i < 4; i++) {
    r.user(`question ${i}`)
    for (let j = 0; j < 12; j++) log.print(new tui.Block(tui.text("", `answer ${i}.${j}`)))
    r.close_turn([["", "done"]])
  }
  log.view(10)
  expect(log.to_mark(-1)).toBe(true)
  expect(log.plain(log.lines().length - log.offset - 10).trim()).toBe("› question 3")
  log.view(10)
  expect(log.to_mark(-1)).toBe(true)
  log.view(10)
  expect(log.plain(log.top).trim()).toBe("› question 2")
  expect(log.to_mark(1)).toBe(true)
  log.view(10)
  expect(log.plain(log.top).trim()).toBe("› question 3")
  const area = new tui.InputArea(host(), 80, { log })
  area.press({ name: "end", ctrl: false, meta: false, shift: false, sequence: "\x1b[F" })
  expect(log.offset).toBe(0)
  log.view(10)
  area.press({ name: "up", ctrl: false, meta: true, shift: false, sequence: "\x1b\x1b[A" })
  log.view(10)
  expect(log.plain(log.top).trim()).toBe("› question 3")
})

it("test_resizing_while_scrolled_back_keeps_the_place", () => {
  const [, log] = screen(80, 20)
  for (let i = 0; i < 60; i++) log.print(new tui.Block(tui.text("", `line ${i} ` + "word ".repeat(12))))
  log.view(20)
  log.scroll(40)
  log.view(20)
  const top = log.plain(log.top)
  log.resize(60, 20)
  log.view(20)
  expect(log.offset).toBeGreaterThan(0)
  expect(log.plain(log.top)).toContain(top.split(" ")[1]!)
})

it("test_search_marks_the_matches_and_moves_between_them", () => {
  const [, log] = screen(100, 10)
  for (let i = 0; i < 30; i++) {
    log.print(new tui.Block(tui.text("", `row ${i}` + ([3, 12, 25].includes(i) ? " needle" : ""))))
  }
  log.view(10)
  expect(log.search("needle")).toEqual([3, 3])
  expect(log.found![0]).toBe(log.text().indexOf("row 25 needle"))
  expect(log.search("needle", -1)).toEqual([2, 3])
  expect(log.search("needle", -1)).toEqual([1, 3])
  expect(log.search("needle", -1)).toEqual([3, 3])
  expect(log.search("needle", 1)).toEqual([1, 3])
  const shown = log.view(10)
  expect(shown.some((line) => line.some(([st]) => st.includes("search")))).toBe(true)
  log.end_search()
  expect(log.query).toBe("")
  expect(log.search("nothing here")).toEqual([0, 0])
  log.end_search()
  const area = new tui.InputArea(host(), 80, { log })
  area.press({ name: "f", ctrl: true, meta: false, shift: false, sequence: "\x06" })
  area.paste("needle")
  expect(area.found).toEqual([3, 3])
  expect(tui.plain(area.footer())).toContain("3 of 3")
  area.step_find(-1)
  expect(area.found).toEqual([2, 3])
  area.press({ name: "escape", ctrl: false, meta: false, shift: false, sequence: "\x1b" })
  expect(area.finding).toBe(null)
  expect(log.query).toBe("")
})
