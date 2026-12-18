import { describe, expect, it } from "@effect/vitest"
import { createTestRenderer, ManualClock } from "@opentui/core/testing"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as screen from "../src/freehand/screen.ts"
import * as session from "../src/freehand/session.ts"
import * as style from "../src/freehand/style.ts"
import { TerminalTheme } from "../src/freehand/terminal_theme.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { fetch_client, say, send_sse, serve, stream_events } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { Driver, wait_until } from "./repl_driver.ts"

describe("test_background_replies", () => {
  for (const [reply, expected] of [
    ["rgb:0/0/0", "dark"], ["rgb:f/f/f", "light"],
    ["rgb:00/00/00", "dark"], ["rgb:ff/ff/ff", "light"],
    ["rgb:0000/0000/0000", "dark"], ["rgb:FFFF/FFFF/FFFF", "light"],
    ["\x1b]11;rgb:ffff/ffff/ffff\x07", "light"],
    ["\x1b]11;rgb:0000/0000/0000\x1b\\", "dark"],
    ["rgb:/0/0", null], ["rgb:gg/ff/ff", null], ["rgb:fffff/0/0", null], ["not a color", null]
  ] as const) {
    it(JSON.stringify(reply), () => {
      expect(style.background_theme(reply)).toBe(expected)
    })
  }
})

const keyboard = async () => {
  const clock = new ManualClock()
  const changes: Array<string> = []
  const keys: Array<string> = []
  const pasted: Array<string> = []
  const state = { theme: new TerminalTheme(null, (name) => changes.push(name)) }
  state.theme.set_auto(true)
  const setup = await createTestRenderer({
    width: 40,
    height: 4,
    clock,
    prependInputHandlers: [(sequence) => state.theme.report(sequence)]
  })
  setup.renderer.keyInput.on("keypress", (k) => {
    keys.push(k.name.length === 1 && !k.meta && !k.ctrl ? k.sequence : `${k.meta ? "meta+" : ""}${k.name}`)
  })
  setup.renderer.keyInput.on("paste", (event) => {
    pasted.push(new TextDecoder().decode(event.bytes))
  })
  const feed = (data: string) => setup.renderer.stdin.emit("data", Buffer.from(data))
  const reset = () => {
    changes.length = 0
    keys.length = 0
    pasted.length = 0
    state.theme = new TerminalTheme(null, (name) => changes.push(name))
    state.theme.set_auto(true)
  }
  return { clock, changes, keys, pasted, feed, reset, dispose: setup.dispose }
}

describe("test_reports_can_split_at_every_byte_without_becoming_keys", () => {
  for (const [report, expected] of [
    ["\x1b[?997;2n", ["light"]],
    ["\x1b[?2031;2$y", []],
    ["\x1b]11;rgb:ffff/ffff/ffff\x1b\\", ["light"]],
    ["\x1b]11;rgb:0/0/0\x07", ["dark"]]
  ] as const) {
    it(JSON.stringify(report), async () => {
      const kb = await keyboard()
      try {
        for (let split = 0; split <= report.length; split++) {
          kb.reset()
          kb.feed("before" + report.slice(0, split))
          if (split >= 3) kb.clock.advance(100)
          kb.feed(report.slice(split) + "after\x1b[D")
          kb.clock.advance(100)
          expect(kb.changes).toEqual(expected)
          expect(kb.keys.slice(0, -1).join("")).toBe("beforeafter")
          expect(kb.keys.at(-1)).toBe("left")
        }
      } finally {
        await kb.dispose()
      }
    })
  }
})

it("test_slow_reports_survive_escape_timeout_but_escape_and_alt_keys_still_work", async () => {
  const kb = await keyboard()
  try {
    kb.feed("\x1b[?997;")
    kb.clock.advance(100)
    expect(kb.keys).toEqual([])
    kb.feed("2n")
    kb.feed("\x1b")
    kb.clock.advance(100)
    kb.feed("\x1bp")
    kb.clock.advance(100)
    expect(kb.changes).toEqual(["light"])
    expect(kb.keys).toEqual(["escape", "meta+p"])
  } finally {
    await kb.dispose()
  }
})

describe("test_pasted_reports_remain_literal_text", () => {
  for (const chunk of [1, 3, 1000]) {
    it(`chunk_size=${chunk}`, async () => {
      const kb = await keyboard()
      try {
        const pasted = "hello\x1b[?997;2n\x1b]11;rgb:f/f/f\x07\nworld"
        const data = "\x1b[200~" + pasted + "\x1b[201~\x1b[?997;1n!"
        for (let i = 0; i < data.length; i += chunk) kb.feed(data.slice(i, i + chunk))
        kb.clock.advance(100)
        expect(kb.pasted).toEqual([pasted])
        expect(kb.keys).toEqual(["!"])
        expect(kb.changes).toEqual(["dark"])
      } finally {
        await kb.dispose()
      }
    })
  }
})

describe("test_negotiation_and_cleanup_restore_the_original_mode", () => {
  for (const mode of ["0", "1", "2", "3", "4", "9"]) {
    it(`mode=${mode}`, () => {
      const writes: Array<string> = []
      const changes: Array<string> = []
      const monitor = new TerminalTheme((text) => writes.push(text), (name) => changes.push(name))
      monitor.set_auto(true)
      expect(monitor.report(`\x1b[?2031;${mode}$y`)).toBe(false)
      monitor.refresh()
      expect(writes).toEqual(["\x1b]11;?\x1b\\"])
      expect(monitor.report("\x1b]11;rgb:f/f/f\x07")).toBe(true)
      expect(changes).toEqual(["light"])
      monitor.set_auto(false)
      monitor.report("\x1b[?997;1n")
      monitor.report("\x1b]11;rgb:0/0/0\x07")
      expect(changes).toEqual(["light"])
      monitor.set_auto(true)
      monitor.close()
      monitor.report("\x1b[?997;1n")
      expect(changes).toEqual(["light"])
      expect(writes).toEqual(["\x1b]11;?\x1b\\"])
    })
  }
})

it("test_late_capability_reply_does_not_override_explicit_theme", () => {
  const writes: Array<string> = []
  const changes: Array<string> = []
  const monitor = new TerminalTheme((text) => writes.push(text), (name) => changes.push(name))
  monitor.set_auto(true)
  monitor.set_auto(false)
  for (const report of ["\x1b[?2031;2$y", "\x1b[?997;2n", "\x1b]11;rgb:f/f/f\x07"]) monitor.report(report)
  expect(changes).toEqual([])
  expect(writes).toEqual([])
  monitor.set_auto(true)
  expect(monitor.report("\x1b[?997;8n")).toBe(true)
  expect(monitor.report("\x1b]11;rgb:bad\x07")).toBe(true)
  expect(changes).toEqual([])
  monitor.close()
})

const configure = (tmp_path: string, theme = "auto", api_base = "http://127.0.0.1:1") =>
  Effect.gen(function*() {
    for (const [key, value] of [["auth", "none"], ["api_base", api_base], ["theme", theme],
      ["session_titles", "off"]] as const) {
      yield* session.save_setting(key, value).pipe(Effect.orDie)
    }
    yield* session.set_trust(tmp_path, true).pipe(Effect.orDie)
    return yield* session.create(tmp_path, { interactive: true })
  })

const asked = (answer: string | null) =>
  Effect.acquireRelease(Effect.sync(() => style.asked.splice(0, style.asked.length, ...(answer ? [answer] : []))),
    () => Effect.sync(() => style.asked.splice(0, style.asked.length)))

it.live("test_notifications_preserve_a_draft_and_work_while_a_picker_is_open", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked("dark")
      const drv = yield* Driver.make(yield* configure(tmp_path), tmp_path)
      drv.send("draft text\x1b[D")
      yield* wait_until(() => drv.input.cursor === 9, "the cursor")
      drv.send("\x1b[?997;2n")
      yield* wait_until(() => drv.app.renderer.theme === "light", "the light palette")
      expect([drv.input.text, drv.input.cursor]).toEqual(["draft text", 9])
      drv.send("\x15\x05\x15/theme\r")
      yield* drv.asked("Theme")
      drv.send("\x1b[?997;1n")
      yield* wait_until(() => drv.app.renderer.theme === "dark", "the dark palette")
      expect(drv.app.asking).toBe("Theme")
      expect(drv.app.palette.dim!.toLowerCase()).toBe("#9c9ca1")
      drv.send("\x1b")
      yield* drv.back()
      drv.send("/theme light\r")
      yield* wait_until(() => drv.app.theme_setting === "light", "the light setting")
      drv.send("\x1b[?997;1nuntouched")
      yield* wait_until(() => drv.input.text === "untouched", "the typed text")
      expect(drv.app.renderer.theme).toBe("light")
      expect(drv.app.turns_started).toBe(0)
      drv.send("\x15")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_auto_requests_fresh_background_without_blocking_or_eating_typeahead", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked(null)
      const writes: Array<string> = []
      const drv = yield* Driver.make(yield* configure(tmp_path, "light"), tmp_path, 120, {
        write: (text) => writes.push(text)
      })
      for (const [rgb, expected] of [["f/f/f", "light"], ["0/0/0", "dark"]] as const) {
        const previous = drv.out.split("Theme: auto").length
        const queries = writes.length
        drv.send("/theme auto\r")
        yield* wait_until(() => drv.out.split("Theme: auto").length > previous, "Theme: auto")
        expect(writes.slice(queries)).toEqual(["\x1b]11;?\x1b\\"])
        drv.send(`\x1b]11;rgb:${rgb}\x1b\\draft`)
        yield* wait_until(() => drv.app.renderer.theme === expected && drv.input.text === "draft", expected)
        expect(yield* style.detect("auto")).toBe(expected)
        drv.send("\x15")
        yield* wait_until(() => drv.input.text === "", "an empty input")
      }
      expect(drv.app.turns_started).toBe(0)
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_exit_on_exception_disables_notifications_and_restores_parser", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked("dark")
      const c = new tui.TextConsole(() => {}, 80)
      const app = yield* ui.Interactive.make(yield* configure(tmp_path), tmp_path, { console: c })
      const theme = app.terminal_theme
      expect(theme.auto).toBe(true)
      app.banner = () => Effect.die(new Error("test failure"))
      const exit = yield* Effect.exit(app.run({ refresh: () => {} }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(theme.auto).toBe(false)
      theme.report("\x1b[?997;2n")
      expect(app.renderer.theme).toBe("dark")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_no_response_keeps_the_current_palette_and_input_usable", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked("dark")
      const drv = yield* Driver.make(yield* configure(tmp_path, "light"), tmp_path)
      drv.send("/theme auto\r")
      yield* drv.said("Theme: auto")
      drv.send("no terminal response")
      yield* wait_until(() => drv.input.text === "no terminal response", "the typed text")
      expect(drv.app.renderer.theme).toBe("light")
      expect(drv.app.turns_started).toBe(0)
      drv.send("\x15")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it("test_plain_text_output_and_non_vt_input_do_not_send_terminal_queries", () => {
  const changes: Array<string> = []
  const monitor = new TerminalTheme(null, (name) => changes.push(name))
  monitor.set_auto(true)
  monitor.refresh()
  monitor.close()
  expect(changes).toEqual([])
})

it.live("test_appearance_changes_while_the_model_works_do_not_interrupt_or_send_a_message", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked("dark")
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const requests: Array<Dict> = []
      const server = yield* serve(async (request) => {
        requests.push(await request.json() as Dict)
        Deferred.doneUnsafe(entered, Exit.void)
        await Effect.runPromise(Deferred.await(release).pipe(Effect.timeoutOption("10 seconds")))
        return send_sse(stream_events({
          id: "r1", status: "completed", model: "fake", output: [say("finished")], usage: {}
        }))
      })
      const client = yield* fetch_client
      yield* Effect.gen(function*() {
        const drv = yield* Driver.make(yield* configure(tmp_path, "auto", `http://127.0.0.1:${server.port}`),
          tmp_path)
        drv.send("work\r")
        yield* Deferred.await(entered)
        drv.send("next draft")
        yield* wait_until(() => drv.input.text === "next draft", "the draft")
        for (const [scheme, theme] of [[2, "light"], [1, "dark"], [2, "light"]] as const) {
          drv.send(`\x1b[?997;${scheme}n`)
          yield* wait_until(() => drv.app.renderer.theme === theme, theme)
          expect(drv.app.busy).toBe(true)
          expect(drv.input.text).toBe("next draft")
        }
        Deferred.doneUnsafe(release, Exit.void)
        yield* drv.wait_idle()
        expect(requests.length).toBe(1)
        expect(drv.app.turns_started).toBe(1)
        expect(drv.out).toContain("finished")
        expect(drv.input.text).toBe("next draft")
        drv.send("\x05\x15")
        yield* wait_until(() => drv.input.text === "", "an empty input")
        yield* Fiber.interrupt(drv.fiber!)
      }).pipe(Effect.provide(cli_layer(tmp_path, client)))
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_other_keyboard_mouse_and_cursor_input_is_unchanged", () => {
  for (const data of ["普通文字\x1b[A\x1b[Dend", "\x1b[1;1R\x1b[<0;2;3M", "\x1b[13;2u\x1b[3~", "\x1b]8;link\x07\x1bp",
    "\x1b[200~pasted text\x1b[201~"]) {
    it(JSON.stringify(data), async () => {
      const kb = await keyboard()
      const plain = await createTestRenderer({ width: 40, height: 4, clock: kb.clock })
      const expected: Array<string> = []
      const expected_paste: Array<string> = []
      plain.renderer.keyInput.on("keypress", (k) => {
        expected.push(k.name.length === 1 && !k.meta && !k.ctrl ? k.sequence : `${k.meta ? "meta+" : ""}${k.name}`)
      })
      plain.renderer.keyInput.on("paste", (event) => {
        expected_paste.push(new TextDecoder().decode(event.bytes))
      })
      try {
        for (let split = 0; split <= data.length; split++) {
          kb.reset()
          expected.length = 0
          expected_paste.length = 0
          for (const part of [data.slice(0, split), data.slice(split)]) {
            kb.feed(part)
            plain.renderer.stdin.emit("data", Buffer.from(part))
          }
          kb.clock.advance(100)
          expect(kb.keys).toEqual(expected)
          expect(kb.pasted).toEqual(expected_paste)
          expect(kb.changes).toEqual([])
        }
      } finally {
        await plain.dispose()
        await kb.dispose()
      }
    })
  }
})

it.live("test_repainting_history_preserves_scroll_selection_search_and_partial_stream", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* asked("dark")
      const log = new tui.ScreenLog(100, 40)
      const app = yield* ui.Interactive.make(yield* configure(tmp_path), tmp_path, { console: log, log })
      yield* app.banner()
      for (let n = 0; n < 40; n++) app.renderer.info(tui.text("dim", `history ${n}`))
      app.renderer.reply("```python\nprint('hello')\n```\n[link](https://example.com)")
      app.renderer.write("unfinished stream", "text")
      app.area.buffer.set_document("unfinished draft", 4)
      log.view(12)
      log.scroll(20)
      log.view(12)
      log.sel = [[log.top, 0], [log.top, 5]]
      log.query = "history"
      log.found = [log.top, 2]
      const old = log.text()
      const state = () => [app.area.buffer.text, app.area.buffer.cursor, log.top, log.offset, log.sel, log.query,
        log.found]
      const before = state()
      const drawn = () => log.lines().map((line) => screen.ansi(line, app.palette)).join("\n")
      const dark = drawn()
      for (const name of ["light", "dark", "light"]) {
        app.terminal_appearance(name)
        log.view(12)
        expect(state()).toEqual(before)
        expect(app.renderer.partial).toBe("unfinished stream")
        expect(app.agent.items).toEqual([])
      }
      expect(log.text()).toEqual(old)
      const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";")
      expect(drawn()).not.toBe(dark)
      expect(drawn()).toContain(rgb(style.PALETTES.light!.dim!))
      expect(drawn()).not.toContain(rgb(style.PALETTES.dark!.dim!))
      log.repaint = () => expect.fail("a duplicate report must not repaint")
      app.terminal_appearance("light")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
