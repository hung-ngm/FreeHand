import { expect, it } from "@effect/vitest"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { FileIndex } from "../src/freehand/inputs.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { type Driver, started, wait_until } from "./repl_driver.ts"

const screen = (width = 100, height = 40) => {
  const log = new tui.ScreenLog(width, height)
  const r = new ui.Renderer(log, { live: true })
  r.logc = log
  r.live_blocks = true
  return [r, log] as const
}

const shown = (log: tui.ScreenLog) => log.lines().map(tui.plain).join("\n")

const pid_written = (tmp_path: string) => {
  const path = join(tmp_path, "pid")
  return existsSync(path) && readFileSync(path, "utf8").trim() !== ""
}

const clear = (drv: Driver) =>
  Effect.gen(function*() {
    drv.send("\x1b")
    yield* Effect.sleep("300 millis")
    drv.send("\x1b")
    yield* wait_until(() => drv.input.text === "", "the input to clear")
  })

const with_model = <A, E>(
  script: Array<Array<Dict>>,
  body: (drv: Driver, srv: FakeResponses, tmp_path: string) => Effect.Effect<A, E, any>,
  env: (tmp_path: string) => Record<string, string> = () => ({})
) =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses(script)
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      return yield* body(drv, srv, tmp_path)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env(tmp_path))))
  })

it("test_a_command_stopped_with_esc_reads_as_ran_and_stopped", () => {
  const [r, log] = screen()
  r.observe("model_call", { turn: 1 })
  r.observe("tool_start", { name: "bash", args: { command: "sleep 30; echo done" } })
  expect(shown(log)).toContain("Running 1 shell command…")
  r.interrupted()
  const text = shown(log)
  expect(text).toContain("Ran 1 shell command · stopped")
  expect(text).not.toContain("Running")
  expect(text).toContain("Interrupted")
})

it("test_a_paste_counts_its_lines_as_an_editor_does", () => {
  expect([ui.paste_lines("a\nb\n"), ui.paste_lines("a\nb"), ui.paste_lines("one")]).toEqual([2, 2, 1])
})

it("test_a_long_message_keeps_its_end_in_sight", () => {
  const [r, log] = screen()
  r.user(Array.from({ length: 1000 }, (_, i) => `log line ${i + 1}`).join("\n") + "\nHow many lines did I paste?")
  const text = shown(log)
  expect(text).toContain("log line 1")
  expect(text).toContain("How many lines did I paste?")
  expect(text).toContain("… 992 more lines")
})

it.live("test_at_suggestions_leave_out_what_tools_wrote", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      Bun.spawnSync(["git", "init", "-q"], { cwd: tmp_path })
      mkdirSync(join(tmp_path, "__pycache__"))
      writeFileSync(join(tmp_path, "__pycache__", "calc.cpython-312.pyc"), "\0")
      writeFileSync(join(tmp_path, "calc.py"), "x = 1\n")
      writeFileSync(join(tmp_path, "old.pyc"), "\0")
      expect(yield* new FileIndex(tmp_path).list()).toEqual(["calc.py"])
      renameSync(join(tmp_path, ".git"), join(tmp_path, "not-git"))
      const walked = yield* new FileIndex(tmp_path).list()
      expect(walked).toContain("calc.py")
      expect(walked.some((f) => f.includes(".pyc"))).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it("test_your_own_command_shows_most_of_its_output", () => {
  const [r, log] = screen(100, 40)
  r.shell("ls -la", 0, Array.from({ length: 8 }, (_, i) => `file ${i}`).join("\n"))
  const text = shown(log)
  for (let i = 0; i < 8; i++) expect(text).toContain(`file ${i}`)
  expect(text.split("ls -la")[1]).not.toContain("+")
  r.shell("seq 1 500", 0, Array.from({ length: 500 }, (_, i) => String(i + 1)).join("\n"))
  expect(shown(log)).toContain("… +473 lines")
})

it("test_a_command_typed_while_a_command_runs_leaves_its_line_to_finish", () => {
  const [r, log] = screen()
  r.observe("model_call", { turn: 1 })
  r.observe("tool_start", { name: "bash", args: { command: "sleep 15; echo step1" } })
  r.command("/model")
  r.info(tui.text("dim", "/model runs once the model is done"))
  r.observe("tool_end", { name: "bash", args: { command: "sleep 15; echo step1" }, result: "step1\n[exit 0 · 15.2s]" })
  r.close_turn([["", "Worked for 25s"]])
  const text = shown(log)
  expect(text).not.toContain("Running")
  expect(text.split("Ran 1 shell command").length - 1).toBe(1)
  expect(text.split("sleep 15").length - 1).toBeLessThanOrEqual(1)
})

it.live("test_esc_esc_clears_the_input_and_up_brings_it_back", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      drv.send("half a thought")
      yield* wait_until(() => drv.input.text === "half a thought", "the typing")
      yield* clear(drv)
      drv.send("\x1b[A")
      yield* wait_until(() => drv.input.text === "half a thought", "the cleared text to come back")
      yield* clear(drv)
      expect(yield* drv.quit()).toBe(0)
    })))

it.live("test_messages_a_stop_left_unsent_go_back_into_the_input_before_what_is_typed", () =>
  with_model([[call("bash", 1, { command: "echo $$ > pid; sleep 30" })]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      drv.send("run the long job\r")
      yield* wait_until(() => pid_written(tmp_path), "the command")
      drv.send("and then this\r")
      yield* wait_until(() => drv.app.queued.length === 1, "the message to queue")
      expect(drv.app.queued).toEqual(["and then this"])
      drv.send("typed meanwhile")
      yield* wait_until(() => drv.input.text === "typed meanwhile", "the typing")
      drv.send("\x1b")
      yield* drv.wait_idle()
      yield* wait_until(() => drv.input.text === "and then this\n\ntyped meanwhile", "the message to come back")
      expect(drv.out).toContain("back in the input")
      yield* clear(drv)
      expect(yield* drv.quit()).toBe(0)
    })))

it.live("test_up_on_an_empty_input_takes_back_a_queued_message_before_the_model_reads_it", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "echo $$ > pid; sleep 3" })], [say("done")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      drv.send("run the job\r")
      yield* wait_until(() => pid_written(tmp_path), "the command")
      drv.send("oops, not this\r")
      yield* wait_until(() => drv.app.queued.length === 1, "the message to queue")
      drv.send("\x1b[A")
      yield* wait_until(() => drv.input.text === "oops, not this", "the message to come back")
      expect(drv.app.queued).toEqual([])
      yield* drv.wait_idle()
      yield* clear(drv)
      expect(yield* drv.quit()).toBe(0)
      expect(srv.requests.length).toBe(2)
      expect(JSON.stringify(srv.requests[1]!.input)).not.toContain("oops, not this")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_ctrl_r_searches_what_was_sent_and_puts_the_pick_in_the_input", () =>
  with_model([[say("one")], [say("two")]], (drv) =>
    Effect.gen(function*() {
      yield* drv.turn("fix the parser")
      yield* drv.turn("write the docs")
      drv.send("half typed")
      yield* wait_until(() => drv.input.text === "half typed", "the typing")
      drv.send("\x12")
      yield* drv.asked("Search what you sent")
      drv.send("pars\r")
      yield* wait_until(() => drv.app.reading && drv.input.text === "fix the parser", "the pick")
      expect(drv.app.area.buffer.history.strings()).toContain("half typed")
      drv.send("\x12")
      yield* drv.asked("Search what you sent")
      drv.send("\x1b")
      yield* wait_until(() => drv.app.reading && drv.input.text === "fix the parser", "the input back")
      yield* clear(drv)
      yield* drv.quit()
    })))

it.live("test_ctrl_g_writes_the_message_in_the_editor_and_shift_enter_is_a_new_line", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      drv.send("draft")
      yield* wait_until(() => drv.input.text === "draft", "the typing")
      drv.send("\x07")
      yield* wait_until(() => drv.input.text === "first line\nwritten in the editor", "the editor's text")
      expect(drv.app.turns_started).toBe(0)
      drv.send("\x1b\x1b")
      yield* wait_until(() => drv.input.text === "", "the input to clear")
      for (const shift_enter of ["\x1b[13;2u", "\x1b[27;2;13~"]) {
        drv.send("a" + shift_enter + "b")
        yield* wait_until(() => drv.input.text === "a\nb", "a new line, not a send")
        drv.send("\x1b\x1b")
        yield* wait_until(() => drv.input.text === "", "the input to clear")
      }
      expect(drv.app.turns_started).toBe(0)
      expect(yield* drv.quit()).toBe(0)
    }), (tmp_path) => {
      const editor = join(tmp_path, "editor.sh")
      writeFileSync(editor, "#!/bin/sh\nprintf \"first line\\nwritten in the editor\\n\" > \"$1\"\n")
      chmodSync(editor, 0o755)
      return { VISUAL: editor }
    }))

const in_work = <A, E>(
  script: Array<Array<Dict>>,
  body: (drv: Driver, srv: FakeResponses, tmp_path: string) => Effect.Effect<A, E, any>,
  env: (tmp_path: string) => Record<string, string> = () => ({})
) =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses(script)
    const work = join(tmp_path, "work")
    mkdirSync(work)
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(work, srv.url)
      return yield* body(drv, srv, tmp_path)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env(tmp_path))))
  })

it.live("test_context_says_whether_it_was_edited", () =>
  in_work([[say("Hi.")]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      yield* drv.turn("hello")
      drv.send("/context\r")
      yield* wait_until(() => drv.out.includes("The context is unchanged."), "the unchanged note")
      expect(drv.out).not.toContain("Your edits are sent")
      writeFileSync(join(tmp_path, "editor.sh"), "#!/bin/sh\nprintf ' ' >> \"$1\"\n")
      drv.send("/context\r")
      yield* wait_until(() => drv.out.includes("Your edits are sent"), "the edited note")
      expect(yield* drv.quit()).toBe(0)
    }), (tmp_path) => {
      const editor = join(tmp_path, "editor.sh")
      writeFileSync(editor, "#!/bin/sh\ntrue\n")
      chmodSync(editor, 0o755)
      return { VISUAL: editor }
    }))

it.live("test_usage_tells_this_sessions_use_and_names_the_chatgpt_page_only_with_that_sign_in", () =>
  in_work([[say("Hi.")]], (drv) =>
    Effect.gen(function*() {
      yield* drv.turn("hello")
      drv.send("/usage\r")
      yield* wait_until(() => drv.out.includes("This session: 1 model call ·"), "the usage line")
      expect(drv.out).not.toContain("chatgpt.com")
      expect(yield* drv.quit()).toBe(0)
    })))

it.live("test_a_failing_command_is_said_and_a_typo_is_not_turned_into_another_command", () =>
  in_work([[say("hi")]], (drv, _srv, tmp_path) =>
    Effect.gen(function*() {
      yield* drv.turn("hello")
      for (const broken of ["/export /no/such/dir/x.html", `/export ${tmp_path}`, "/context"]) {
        drv.send(broken + "\r")
        const head = broken.split(" ")[0]!
        yield* wait_until(() => drv.out.split(head).at(-1)!.includes("failed,"), `${broken} to fail`)
        yield* wait_until(() => drv.app.reading, "the session to go on")
      }
      drv.send("/qiut\r")
      yield* wait_until(() => drv.out.includes("No command /qiut"), "the typo")
      yield* wait_until(() => drv.input.text === "/qiut", "the typo back to correct")
      drv.send("\x1b\x1b")
      yield* wait_until(() => drv.input.text === "", "the input to clear")
      const before = drv.app.agent
      drv.send("/clear\r")
      yield* wait_until(() => drv.app.agent !== before, "a new session")
      expect(yield* drv.quit()).toBe(0)
    }), () => ({ EDITOR: "no-such-editor-anywhere", VISUAL: "" })))

it.live("test_a_model_name_the_service_does_not_list_is_asked_about_not_saved", () =>
  in_work([], (drv) =>
    Effect.gen(function*() {
      drv.app.models = () => Effect.succeed(["gpt-5", "gpt-5-mini"])
      const before = drv.app.agent.cfg.model
      drv.send("/model gpt-5-mnii\r")
      yield* wait_until(() => drv.app.asking !== null, "the question")
      drv.send("\r")
      yield* wait_until(() => drv.app.agent.cfg.model === "gpt-5-mini", "the name meant")
      yield* drv.back()
      drv.send("/model bogus-xyz\r")
      yield* wait_until(() => drv.app.asking !== null, "the second question")
      drv.send("\x1b")
      yield* drv.back()
      expect(drv.app.agent.cfg.model).toBe("gpt-5-mini")
      expect((yield* session.load_settings).model).not.toBe("bogus-xyz")
      expect(before).not.toBe("bogus-xyz")
      expect(yield* drv.quit()).toBe(0)
    })))
