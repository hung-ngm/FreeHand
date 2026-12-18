import { expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as brand from "../src/freehand/brand.ts"
import * as cli from "../src/freehand/cli.ts"
import { KEY_SERVICES } from "../src/freehand/cli.ts"
import * as meter from "../src/freehand/meter.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as style from "../src/freehand/style.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { PYTHON, script, STDIO_SERVER } from "./mcp_fakes.ts"
import { Driver, keys, wait_until } from "./repl_driver.ts"

const DARK = style.PALETTES.dark!
const LIGHT = style.PALETTES.light!
const GROUND: Record<string, string> = { dark: "#0B0B0C", light: "#F5F5F2" }

const contrast = (a: string, b: string): number => {
  const lum = (c: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const x = parseInt(c.slice(i, i + 2), 16) / 255
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!
  }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

const text_console = (width: number) => {
  const out = { text: "" }
  return [new tui.TextConsole((t) => {
    out.text += t
  }, width), out] as const
}

const renderer = (width = 100, live = false) => {
  const [c, out] = text_console(width)
  return [new ui.Renderer(c, { live }), out] as const
}

const interactive = (tmp_path: string, width = 120) =>
  Effect.gen(function*() {
    const [c, out] = text_console(width)
    const d = yield* session.create(tmp_path, { interactive: true })
    const app = yield* ui.Interactive.make(d, tmp_path, {
      console: c,
      key_names: Object.values(KEY_SERVICES).map((v) => v[2])
    })
    return [app, out] as const
  })

const plain_lines = (lines: tui.Lines): Array<string> => lines.map(tui.plain)

it("test_both_palettes_follow_the_logo_and_every_colour_can_be_read", () => {
  expect(meter.spectrum(DARK)).toEqual("#FFC42E #FF8A2A #FF4A4A #FF4D8D #D43DD0 #7A4DFF #3A78FF #22C3F3".split(" "))
  expect([DARK.accent, LIGHT.accent]).toEqual(["#A48BFF", "#6B3FF2"])
  expect([DARK.shell, LIGHT.shell]).toEqual(["#FF4D8D", "#D92A5E"])
  expect(Object.keys(DARK).sort()).toEqual(Object.keys(LIGHT).sort())
  for (const [name, p] of Object.entries(style.PALETTES)) {
    for (const role of ["text", "dim", "accent", "ok", "err", "warn", "code", "shell", "str", "num"]) {
      expect(contrast(p[role]!, GROUND[name]!)).toBeGreaterThanOrEqual(4.0)
      expect(contrast(p[role]!, p.band!)).toBeGreaterThanOrEqual(3.5)
    }
    expect(contrast(p.add!, p.add_bg!)).toBeGreaterThanOrEqual(4.0)
    expect(contrast(p.del!, p.del_bg!)).toBeGreaterThanOrEqual(4.0)
    expect(contrast(p.text!, p.add_bg!)).toBeGreaterThanOrEqual(7)
    expect(contrast(p.text!, p.del_bg!)).toBeGreaterThanOrEqual(7)
    expect(contrast(p.rule!, GROUND[name]!)).toBeGreaterThanOrEqual(1.5)
    expect(contrast(p.rule!, GROUND[name]!)).toBeLessThan(contrast(p.dim!, GROUND[name]!))
    for (const c of meter.spectrum(p)) expect(contrast(c, GROUND[name]!)).toBeGreaterThanOrEqual(2.0)
  }
})

it("test_the_spectrum_is_for_the_mark_and_the_context_bar_is_one_calm_colour", () => {
  const stops = meter.spectrum(DARK).map((c) => c.toLowerCase())
  expect(meter.ramp(stops, 0.5)).toBe(meter.blend(stops[3]!, stops[4]!, 0.5))
  expect(meter.ramp(stops, -1)).toBe(stops[0])
  expect(meter.ramp(stops, 2)).toBe(stops.at(-1))
  for (const p of [DARK, LIGHT]) {
    const bar = meter.footer(1.0, 24, p)
    expect(new Set(bar.slice(0, 24).map((c) => c.fg))).toEqual(new Set([p.accent!.toLowerCase()]))
    const half = meter.footer(0.5, 24, p)
    expect(new Set(half.slice(0, 12).map((c) => c.fg))).toEqual(new Set([p.accent!.toLowerCase()]))
    expect(new Set(half.slice(12, 24).map((c) => c.fg))).toEqual(new Set([p.rule]))
  }
})

it.live("test_the_welcome_is_the_logos_f_the_name_and_the_slogan", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const [app] = yield* interactive(tmp_path)
      const [wide, out] = text_console(80)
      yield* app.print_banner(wide)
      const lines = out.text.split("\n").slice(0, -1)
      expect(lines.length).toBe(brand.MARK.length)
      for (const line of lines) expect(tui.cell_len(line)).toBeLessThanOrEqual(80)
      brand.MARK.forEach((mark, i) => expect(lines[i]).toContain(mark))
      expect(lines[1]).toContain("Freehand  v")
      expect(lines[2]!.endsWith("Give the model a freehand!")).toBe(true)
      expect(lines[4]).toContain("gpt-6.1-sol")
      expect(lines[4]).not.toContain("sandbox")
      expect(lines[5]!.trim()).not.toBe("")
      brand.MARK.forEach((a, r) => {
        const b = brand.ALONG[r]!
        expect([...a].length).toBe([...b].length)
        expect([...a].map((x) => x === " ")).toEqual([...b].map((y) => y === " "))
      })
      const quiet = brand.slogan(DARK)
      expect(quiet.length).toBe(1)
      expect(quiet[0]![0].split(" ")).toContain("italic")
      expect(quiet[0]![0].toLowerCase()).toContain(`fg:${DARK.dim!.toLowerCase()}`)
      const styled = brand.mark(LIGHT)[3]!.filter(([s]) => s)
      expect(styled[0]![0]).toBe(`fg:${meter.ramp(meter.spectrum(LIGHT), 1 / 35)}`)
      expect(styled.at(-1)![0].toLowerCase()).toBe(`fg:${LIGHT.s8!.toLowerCase()}`)
      const [thin, narrow] = text_console(30)
      yield* app.print_banner(thin)
      const words = brand.banner(DARK, "1.0", [[["", "about"]]], false).map(tui.plain).join("\n")
      for (const text of [narrow.text, words]) {
        expect(text).toContain("Freehand")
        expect(text).toContain("Give the model a freehand!")
        for (const row of brand.MARK) for (const ch of row) if (ch !== " ") expect(text).not.toContain(ch)
      }
    })).pipe(Effect.provide(cli_layer(tmp_path, undefined, { OPENAI_API_KEY: "sk-in-the-environment" })))
  ))

it("test_a_failed_command_shows_the_end_of_its_output_and_a_long_one_says_how_to_see_the_rest", () => {
  const [r, out] = renderer(100, true)
  r.user("build it")
  const output = Array.from({ length: 30 }, (_, i) => `step ${i}`).join("\n") + "\nerror: linker failed"
  for (let n = 0; n < 5; n++) {
    const command = `make target${n}`
    r.observe("tool_start", { name: "bash", args: { command } })
    r.observe("tool_end", {
      name: "bash",
      args: { command },
      result: n < 4 ? (n === 0 ? output : "") + "\n[exit 2, 3.0s]" : "fine\n[exit 0, 0.1s]"
    })
  }
  r.close_turn([["", "done"]])
  const lines = out.text.split("\n")
  const at = lines.findIndex((line) => line.includes("Ran 5 shell commands · 4 failed"))
  expect(lines[at + 1]!.startsWith(" │    $ make target0")).toBe(true)
  expect(lines[at + 1]!.endsWith("exit 2 · 3.0s")).toBe(true)
  expect(lines[at + 2]).toBe(" │      … +24 earlier lines (ctrl+o for all of it)")
  expect(lines[at + 3]).toBe(" │      step 24")
  expect(lines[at + 9]).toBe(" │      error: linker failed")
  expect(lines[at + 10]!.startsWith(" │    $ make target1")).toBe(true)
  expect(lines[at + 11]!.startsWith(" │    $ make target2")).toBe(true)
  expect(lines[at + 12]).toBe(" │    … and 1 more failed (ctrl+o for every command)")
  expect(out.text).not.toContain("target4")
  expect(out.text).not.toContain("fine")
})

it("test_long_lines_wrap_beside_the_thread_in_a_narrow_terminal", () => {
  const [r, out] = renderer(44, true)
  r.user("look around")
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")
  const commands = ["rg -n one src", "cat a.txt", "ls -la", "python3 very_long_script_name.py --with --many --flags",
    "make one", "make two", "make three"]
  for (const command of commands) {
    r.observe("tool_start", { name: "bash", args: { command } })
    r.observe("tool_end", {
      name: "bash",
      args: { command },
      result: "pm".includes(command[0]!) ? long + "\n[exit 1, 0.1s]" : "fine\n[exit 0, 0.1s]"
    })
  }
  r.notice("The context is 91% full. The model sees this too and can trim its transcript.", "warn")
  r.close_turn([["", "The conversation no longer fits: too many tokens. /context opens the transcript."]])
  const lines = out.text.split("\n").slice(0, -1)
  for (const line of lines) expect(tui.cell_len(line)).toBeLessThanOrEqual(44)
  const summary = lines.slice(2).filter((line) => !line.startsWith(" │    ")).slice(0, 2)
  expect(summary[0]!.startsWith(" ├─ Searched for 1 pattern, read 1 file,")).toBe(true)
  expect(summary[1]!.startsWith(" │  ")).toBe(true)
  const cut = lines.find((line) => line.includes("very_long"))!
  expect(cut.startsWith(" │    $ python3 very_long_s")).toBe(true)
  expect(cut).toContain("…")
  expect(cut.endsWith("exit 1 · 0.1s")).toBe(true)
  expect(lines).toContain(" │      … +13 earlier lines (ctrl+o)")
  const more = lines.indexOf(" │    … and 1 more failed (ctrl+o for every")
  expect(more).toBeGreaterThanOrEqual(0)
  expect(lines[more + 1]).toBe(" │    command)")
  for (const line of lines) expect([" │", " ├─", " ╰─", " ›", "    "].some((p) => line.startsWith(p))).toBe(true)
  const closing = lines.slice(lines.findIndex((line) => line.startsWith(" ╰─")))
  expect(closing.length).toBeGreaterThan(1)
  for (const line of closing.slice(1)) expect(line.startsWith("    ")).toBe(true)
})

it("test_a_slash_command_is_echoed_without_starting_a_turn", () => {
  const [r, out] = renderer(100, true)
  r.command("/status")
  r.info(tui.text("", "Model  gpt"))
  r.command("/help")
  r.info(tui.text("", "commands"))
  r.user("hello")
  const lines = out.text.split("\n")
  expect(lines.slice(0, 5)).toEqual([" › /status", "  Model  gpt", "", " › /help", "  commands"])
  expect(out.text).not.toContain(" │")
  expect(lines[6]!.startsWith(" › hello")).toBe(true)
  r.command("/theme")
  r.info(tui.text("", "Theme: dark"))
  expect(out.text.split("\n").slice(0, -1).slice(-3)).toEqual([" │", " › /theme", " │  Theme: dark"])
})

it("test_code_blocks_use_the_palette_on_a_dark_and_on_a_light_terminal", () => {
  for (const [theme, p] of Object.entries(style.PALETTES)) {
    const log = new tui.ScreenLog(80, 24)
    const r = new ui.Renderer(log, { theme })
    r.write("```python\ndef f():\n    return 'x'  # why\n```\n", "text")
    r.close_line()
    const spans = log.lines().flat().map(([name, text]) => [style.look(name, p), text] as const)
    const coloured = (word: string) => spans.find(([, text]) => text.includes(word))![0]
    expect(coloured("def").fg).toBe(p.accent)
    expect(coloured("x").fg).toBe(p.str)
    expect(coloured("# why")).toEqual({ fg: p.dim, italic: true })
    expect(spans.some(([look]) => look.bg)).toBe(false)
  }
})

it.live("test_the_activity_line_names_the_running_command_and_times_it", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const [app] = yield* interactive(tmp_path, 60)
      const now = 1_000_000
      const shown = () => plain_lines(app.activity(now))
      app.turn_t0 = now - 75
      app.renderer.tool = ["bash", { command: "pytest -q tests\necho done" }]
      app.renderer.phase_t0 = now - 8
      app.queued = ["also look at the docs"]
      expect(shown()[0]).toBe(" ● Running…  1m 15s · esc to interrupt")
      expect(shown()[1]).toBe(" │  $ pytest -q tests · 8s")
      expect(shown()[2]).toBe(" │  ↳ also look at the docs · at the next step")
      app.renderer.tool = ["bash", { command: "python3 " + "x".repeat(200) }]
      for (const line of shown()) expect(tui.cell_len(line)).toBeLessThanOrEqual(60)
      app.renderer.tool = null
      app.renderer.title = "Clarifying the task"
      app.queued = []
      app.renderer.stream_chars = 4800
      expect(shown()).toEqual([" ● Clarifying the task…  1m 15s · ↓ 1.2k tokens"])
      app.renderer.title = "Working out which of the three failing tests share a cause and which do not"
      const cut = shown()[0]!
      expect(cut.startsWith(" ● Working out which of the three failing tests")).toBe(true)
      expect(cut.endsWith("…  1m 15s")).toBe(true)
      expect(cut).not.toContain("……")
      expect(tui.cell_len(cut)).toBeLessThanOrEqual(60)
      app.renderer.title = null
      app.renderer.phase = "writing"
      expect(shown()[0]!.startsWith(" ● Writing…")).toBe(true)
      expect(app.activity(meter.BREATH / 4)[0]![0]).toEqual([`fg:${meter.tint(DARK.dim!, DARK.accent!, 1.0)}`, " ● "])
      expect(app.activity(meter.BREATH * 3 / 4)[0]![0]).toEqual([
        `fg:${meter.tint(DARK.dim!, DARK.accent!, 0.35)}`,
        " ● "
      ])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

const input_area = (columns: number, footer: readonly [string, number | null, string], busy = false) =>
  new tui.InputArea({ busy, palette: DARK, footer_parts: () => footer }, columns)

it("test_the_footer_gives_up_the_least_important_first_as_the_terminal_narrows", () => {
  const parts = ["gpt-6.1-sol · high", 0.42, "≈$1.23"] as const
  const shown = (columns: number, busy = false) => tui.plain(input_area(columns, parts, busy).footer())
  const words = (text: string) => text.split(/\s+/).filter(Boolean)
  const area = input_area(160, parts)
  const wide = tui.plain(area.footer())
  expect(wide.startsWith("  gpt-6.1-sol · high   ? for shortcuts")).toBe(true)
  expect(wide.split("━").length - 1).toBe(meter.bar_width(160, area.bar_kind))
  expect(wide.trimEnd().endsWith("42%   ≈$1.23")).toBe(true)
  const at_100 = shown(100)
  expect(at_100.split("━").length - 1).toBeGreaterThanOrEqual(tui.BAR_MIN)
  expect(at_100.split("━").length - 1).toBeLessThan(meter.bar_width(100, area.bar_kind))
  expect(at_100).toContain("≈$1.23")
  expect(at_100).toContain("? for shortcuts")
  expect(words(shown(80)).slice(-4)).toEqual(["context", "━".repeat(16), "42%", "≈$1.23"])
  expect(words(shown(60))).toEqual(words("gpt-6.1-sol · high ? for shortcuts 42% context"))
  expect(words(shown(40))).toEqual(words("gpt-6.1-sol · high 42% context"))
  expect(words(shown(30))).toEqual(words("gpt-6.1-sol · high"))
  for (const columns of [160, 120, 100, 80, 60, 30, 20]) {
    const a = input_area(columns, parts)
    expect(tui.cell_len(tui.plain(a.footer()))).toBeLessThanOrEqual(columns)
    a.flash("Copied 120 characters")
    if (columns !== 20) expect(tui.plain(a.footer())).toContain("Copied 120 characters")
    expect(tui.cell_len(tui.plain(a.footer()))).toBeLessThanOrEqual(Math.max(columns, 23))
  }
  const busy = shown(120, true)
  expect(busy).toContain("enter queues a message")
  expect(busy).not.toContain("? for shortcuts")
})

it.live("test_status_names_the_credentials_and_counts_mcp_servers_and_skills", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const store = yield* auth.Store.make()
      yield* Effect.orDie(store.set_api_key("ANTHROPIC_API_KEY", "sk-ant-saved"))
      yield* session.save_setting("mcp_servers", { files: { command: "x" }, docs: { url: "http://127.0.0.1:9/mcp" } })
      const skill = join(freehand_home(tmp_path), "skills", "release")
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, "SKILL.md"), "---\nname: release\ndescription: Cut a release\n---\n")
      const [app, out] = yield* interactive(tmp_path)
      yield* app.status()
      expect(out.text).toContain("Credentials    ANTHROPIC_API_KEY saved · OPENAI_API_KEY in the environment")
      expect(out.text).not.toContain("Sandbox")
      expect(out.text).toContain("Extras         2 MCP servers (/mcp) · 1 skill (/skills)")
      expect(out.text).not.toContain("sk-ant-saved")
      expect(out.text).not.toContain("sk-from-the-environment")
    })).pipe(Effect.provide(cli_layer(tmp_path, undefined, { OPENAI_API_KEY: "sk-from-the-environment" })))
  ))

it("test_a_link_in_a_reply_reads_as_its_words_and_address_not_as_escape_codes", () => {
  const log = new tui.ScreenLog(80)
  log.print(new tui.Block(tui.markdown("See [the docs](https://example.com/docs) now.")))
  log.print(new tui.Block(tui.text("", "linked words")))
  const shown = log.text().map((line) => line.trimEnd()).filter((line) => line.trim())
  expect(shown).toEqual(["See the docs (https://example.com/docs) now.", "linked words"])
  expect(log.text().join("\n")).not.toContain("\x1b")
})

it("test_the_command_menu_and_the_shortcuts_fit_a_narrow_terminal", () => {
  let area = new tui.InputArea({ busy: false, palette: DARK, footer_parts: () => ["m", null, ""] }, 80)
  for (const columns of [60, 80, 120]) {
    area = new tui.InputArea({ busy: false, palette: DARK, footer_parts: () => ["m", null, ""] }, columns, {
      commands: ui.COMMANDS,
      rows: 40
    })
    area.buffer.set_document("/", 1)
    area.text_changed()
    const menu = area.menu_lines().map(tui.plain)
    expect(menu[0]!.startsWith(" ❯ /diff")).toBe(true)
    expect(menu[1]!.startsWith("   /undo")).toBe(true)
    expect(menu.length).toBe(tui.MENU_ROWS + 1)
    expect(menu.at(-1)!.startsWith(`   1 of ${Object.keys(ui.COMMANDS).length}`)).toBe(true)
    for (const line of menu) expect(tui.cell_len(line)).toBeLessThanOrEqual(columns)
    const keys = area.help_lines().map(tui.plain)
    for (const line of keys) expect(tui.cell_len(line)).toBeLessThanOrEqual(columns)
    expect(keys.length).toBe(({ 60: 9, 80: 9, 120: 6 } as Record<number, number>)[columns])
    const named = tui.SHORTCUTS.slice(0, 3).map(([key]) => key)
    expect(keys.reduce((n, line) => n + named.filter((key) => line.includes(key)).length, 0)).toBeGreaterThanOrEqual(3)
  }
  const selected = area.menu_lines().flat().filter(([, text]) => text.startsWith("/diff")).map(([s]) => s)
  expect(selected).toEqual(["suggest.selected"])
})

const in_work = (tmp_path: string): string => {
  const work = join(tmp_path, "work")
  mkdirSync(work, { recursive: true })
  return work
}

const opened = (cwd: string, overrides: Dict = {}) =>
  Effect.gen(function*() {
    const d = yield* session.create(cwd, { interactive: true, overrides })
    return yield* Driver.make(d, cwd, 120, { prompt: false })
  })

const with_model = (srv: FakeResponses) =>
  Effect.gen(function*() {
    yield* session.save_setting("api_base", srv.url)
    yield* session.save_setting("session_titles", "off")
  }).pipe(Effect.orDie)

const files_under = (dir: string): Array<string> =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)).filter((f) => statSync(f).isFile())

const other_service = "\x1b[B\x1b[B\x1b[B\r"

it("test_pickers_keep_their_labels_whole_and_wrap_what_they_ask_about", () => {
  const rows = [["Yes, proceed", "install them in this project"],
    ["Yes, and don't ask again for this command in this session", ""],
    ["No, and tell the model what to do differently", "type it after this closes"]] as const
  const command =
    "$ uv sync --extra dev && uv run pytest -q tests/test_runtime.py -k 'not slow' --maxfail=3 --timeout 600"
  for (const columns of [60, 80, 120]) {
    const lines = tui.picker_body("Install what the tests need", rows, [0, 1, 2], 1, columns, {
      subtitle: command,
      hint: "↑↓ move · enter select · esc cancel"
    })
    const text = plain_lines(lines).join("\n")
    for (const line of text.split("\n")) expect(tui.cell_len(line)).toBeLessThanOrEqual(columns)
    const flat = text.split(/\s+/).filter(Boolean).join(" ")
    for (const [label] of rows) expect(flat).toContain(label)
    expect(flat).not.toContain("…")
    expect(flat.split(command).length - 1).toBe(1)
    const chosen = lines.flat().filter(([, t]) => t.includes("don't ask again")).map(([s]) => s)
    expect(chosen).toEqual(["suggest.selected band"])
    expect(text).toContain(" ❯ ")
    expect(text.trimEnd().endsWith("esc cancel")).toBe(true)
  }
  const stacked = plain_lines(tui.picker_body("Set up", [
    ["Continue with ChatGPT", "your Plus or Pro plan; opens the browser"],
    ["Paste an OpenAI API key", "kept in auth.json, never shown"]
  ], [0, 1], 0, 50))
  expect(stacked[2]!.trimEnd()).toBe(" ❯ Continue with ChatGPT")
  expect(stacked[3]!.trim()).toBe("your Plus or Pro plan; opens the browser")
  const many = Array.from({ length: 30 }, (_, i) => [`model-${i}`, i === 3 ? "current" : ""] as const)
  const listing = plain_lines(tui.picker_body("Model", many, many.map((_, i) => i), 20, 60))
  expect(listing.filter((line) => line.includes("model-")).length).toBe(tui.PICKER_ROWS)
  expect(listing).toContain("   21 of 30")
  expect(tui.wrap_words("a".repeat(25) + " bb", 10)).toEqual(["a".repeat(10), "a".repeat(10), "a".repeat(5) + " bb"])
})

it.live("test_a_secret_is_typed_unseen_and_a_wait_can_be_given_up", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const ask = (raw: string) => {
        let got: string | null | undefined
        const question = new tui.Ask("OpenAI API key", { subtitle: "It is not shown.", hidden: true }, (text) => {
          got ??= text
        })
        const shown: Array<string> = []
        for (const key of raw) {
          keys(question, key)
          shown.push(plain_lines(question.lines(80)).join("\n"))
        }
        return [got, shown.join("\n")] as const
      }
      const [got, shown] = ask("sk-very-secret\r")
      expect(got).toBe("sk-very-secret")
      expect(shown).not.toContain("sk-very")
      expect(shown).toContain("OpenAI API key")
      const [typed, dots] = ask("sk-12345\r")
      expect(typed).toBe("sk-12345")
      expect(dots).toContain("••••••••")
      expect(dots).not.toContain("sk-1")
      const pasted = new tui.Ask("Key", { hidden: true }, () => {})
      keys(pasted, "\x1b[200~ sk-pasted\n\x1b[201~")
      let answer: string | null | undefined
      const asking = new tui.Ask("Key", { hidden: true }, (text) => {
        answer = text
      })
      keys(asking, "\x1b[200~ sk-pasted\n\x1b[201~\r")
      expect(answer).toBe("sk-pasted")
      expect(pasted.buffer.text).toBe("sk-pasted")
      expect(ask("sk-typed\x1b")[0]).toBe(null)
      expect(ask("\r")[0]).toBe(null)
      yield* session.set_trust(tmp_path, true)
      const [app] = yield* interactive(tmp_path)
      expect(yield* app.wait("Asking", Effect.succeed(42))).toEqual([true, 42])
      const failed = yield* Effect.flip(app.wait("Asking", Effect.fail(new Error("no"))))
      expect(failed.message).toBe("no")
      const waiting = yield* Effect.forkChild(app.wait("Asking", Effect.never))
      yield* wait_until(() => app.asking === "Asking", "the wait")
      keys(app.area, "\x1b")
      expect(yield* Fiber.join(waiting)).toEqual([false, null])
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_first_start_without_credentials_offers_the_ways_to_sign_in_and_takes_a_key_unseen", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const work = in_work(tmp_path)
      const first = yield* session.create(work, { interactive: true })
      const drv = yield* Driver.make(first, work, 120, { prompt: false })
      yield* drv.asked("Set up Freehand")
      drv.send("\x1b[B\x1b[B\r")
      yield* drv.asked("Anthropic API key")
      drv.send("sk-ant-never-shown\r")
      yield* drv.back()
      expect(yield* providers.api_key("ANTHROPIC_API_KEY")).toBe("sk-ant-never-shown")
      expect(statSync(join(freehand_home(tmp_path), "auth.json")).mode & 0o777).toBe(0o600)
      expect(drv.out).toContain("Anthropic API key saved in")
      expect(drv.out).toContain("New sessions use Anthropic")
      const cfg = drv.app.agent.cfg
      expect(cfg.provider).toBe("anthropic")
      expect(yield* session.credentials_problem(cfg)).toBe(null)
      expect(cfg.project_instructions).toBe(false)
      expect(drv.app.dir).not.toBe(first)
      expect(existsSync(first)).toBe(false)
      yield* drv.quit()
      for (const f of files_under(freehand_home(tmp_path))) {
        if (basename(f) !== "auth.json") expect(readFileSync(f, "latin1")).not.toContain("sk-ant-never-shown")
      }
      expect(drv.out).not.toContain("sk-ant-never-shown")
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_first_start_can_pick_a_service_like_deepseek_and_the_session_uses_it", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const drv = yield* opened(in_work(tmp_path))
      yield* drv.asked("Set up Freehand")
      drv.send(other_service)
      yield* drv.asked("Which service?")
      drv.send("deepseek\r")
      yield* drv.asked("DeepSeek API key")
      drv.send("sk-deepseek-never-shown\r")
      yield* drv.back()
      expect(yield* providers.api_key("DEEPSEEK_API_KEY")).toBe("sk-deepseek-never-shown")
      const cfg = drv.app.agent.cfg
      expect([cfg.provider, cfg.api_base]).toEqual(["openai-chat", "https://api.deepseek.com/v1"])
      expect(cfg.model).toBe(session.SERVICES.deepseek!.model)
      expect(yield* session.credentials_problem(cfg)).toBe(null)
      expect(drv.out).toContain("This session now uses")
      expect(drv.out).not.toContain("sk-deepseek-never-shown")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_first_start_can_pick_amazon_bedrock_and_name_its_region", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const drv = yield* opened(in_work(tmp_path))
      yield* drv.asked("Set up Freehand")
      drv.send(other_service)
      yield* drv.asked("Which service?")
      drv.send("amazon bedrock\r")
      yield* drv.asked("Amazon Bedrock region")
      drv.send("\x15eu-central-1\r")
      yield* drv.asked("Amazon Bedrock API key")
      drv.send("bedrock-key-never-shown\r")
      yield* drv.back()
      expect(yield* providers.api_key("AWS_BEARER_TOKEN_BEDROCK")).toBe("bedrock-key-never-shown")
      const cfg = drv.app.agent.cfg
      expect([cfg.provider, cfg.model]).toEqual(["anthropic", "global.anthropic.claude-opus-5-5"])
      expect(cfg.api_base).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic")
      expect(drv.out).not.toContain("bedrock-key-never-shown")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_first_start_can_pick_azure_openai_and_name_its_resource_and_deployment", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const drv = yield* opened(in_work(tmp_path))
      yield* drv.asked("Set up Freehand")
      drv.send(other_service)
      yield* drv.asked("Which service?")
      drv.send("azure openai\r")
      yield* drv.asked("Azure OpenAI resource")
      drv.send("contoso-ai\r")
      yield* drv.asked("Azure OpenAI deployment name")
      drv.send("\x15prod-gpt\r")
      yield* drv.asked("Azure OpenAI API key")
      drv.send("azure-key-never-shown\r")
      yield* drv.back()
      expect(yield* providers.api_key("AZURE_OPENAI_API_KEY")).toBe("azure-key-never-shown")
      const cfg = drv.app.agent.cfg
      expect([cfg.provider, cfg.model]).toEqual(["openai-responses", "prod-gpt"])
      expect(cfg.api_base).toBe("https://contoso-ai.openai.azure.com/openai/v1")
      expect(drv.out).not.toContain("azure-key-never-shown")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_first_start_can_pick_vertex_ai_and_only_its_project_is_asked_for", () =>
  in_tmp((tmp_path) => {
    const gcloud = join(tmp_path, "gcloud")
    mkdirSync(gcloud)
    writeFileSync(join(gcloud, "application_default_credentials.json"), "{}")
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* opened(in_work(tmp_path))
      yield* drv.asked("Set up Freehand")
      drv.send(other_service)
      yield* drv.asked("Which service?")
      drv.send("google vertex\r")
      yield* drv.asked("Google Vertex AI project")
      drv.send("my-project\r")
      yield* drv.back()
      const cfg = drv.app.agent.cfg
      expect([cfg.provider, cfg.auth, cfg.model]).toEqual(["openai-chat", "google", "google/gemini-4-neon"])
      expect(cfg.api_base).toBe(
        "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi"
      )
      expect(drv.out).not.toContain("API key")
      yield* drv.quit()
    })).pipe(
      Effect.provideService(auth.GoogleCredentials, { installed: true, token: () => Effect.succeed("google-token") }),
      Effect.provide(cli_layer(tmp_path, undefined, { CLOUDSDK_CONFIG: gcloud }))
    )
  }))

it.live("test_the_chatgpt_link_stands_alone_on_its_lines_and_ssh_says_how_to_come_back", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const url = "https://auth.example/authorize?" + Array.from({ length: 30 }, (_, i) => `p${i}=value${i}`).join("&")
      const copied: Array<string> = []
      const sign_in: ui.SignIn = {
        ...cli.sign_in,
        chatgpt: (_store, options) =>
          Effect.gen(function*() {
            options.notify!(`Continue with ChatGPT in your browser. If it does not open, visit:\n${url}`)
            expect(options.open_browser).toBeDefined()
            yield* options.open_browser!(url)
            return yield* Effect.fail(new auth.AuthError({ message: "stopped by the test" }))
          })
      }
      const d = yield* session.create(tmp_path, { interactive: true })
      const drv = yield* Driver.make(d, tmp_path, 120, { prompt: false, sign_in })
      drv.app.copier = (text) =>
        Effect.sync(() => {
          copied.push(text)
        })
      yield* drv.asked("Set up Freehand")
      drv.send("\r")
      yield* drv.said("Sign-in failed")
      const lines = drv.out.split("\n")
      const first = lines.findIndex((ln) => ln.startsWith("https://auth.example"))
      expect(lines.slice(first, first + 5).join("")).toContain(url)
      expect(copied).toEqual([url])
      expect(drv.out.split(/\s+/).join(" ")).toContain("ssh -L 1455:127.0.0.1:1455")
      drv.send("\x1b")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path, undefined, { SSH_CONNECTION: "10.0.0.2 50000 10.0.0.3 22" })))))

it.live("test_login_lists_the_ways_and_esc_leaves_everything_as_it_was", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const drv = yield* opened(tmp_path)
      yield* drv.asked("Set up Freehand")
      drv.send("\x1b")
      yield* drv.back()
      yield* drv.said("Nothing to sign requests with yet: /login brings the choices back.")
      drv.send("/login\r")
      yield* drv.asked("Set up Freehand")
      drv.send(other_service)
      yield* drv.asked("Which service?")
      drv.send("gateway\r")
      yield* drv.back()
      yield* drv.said("docs/gateway.md")
      drv.send("/login\r")
      yield* drv.asked("Set up Freehand")
      drv.send("\x1b[B\r")
      yield* drv.asked("OpenAI API key")
      drv.send("\x1b")
      yield* drv.back()
      yield* drv.said("No key given; nothing was saved.")
      expect(yield* Effect.flatMap(auth.Store.make(), (store) => store.api_keys())).toEqual({})
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_a_second_key_asks_before_it_changes_the_provider_of_new_sessions", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* Effect.flatMap(auth.Store.make(), (store) => store.set_api_key("OPENAI_API_KEY", "sk-openai"))
      const drv = yield* opened(tmp_path)
      yield* drv.back()
      drv.send("/login\r")
      yield* drv.asked("Sign in")
      drv.send("\x1b[B\x1b[B\r")
      yield* drv.asked("Anthropic API key")
      drv.send("sk-ant-second\r")
      yield* drv.asked("Use Anthropic for new sessions?")
      drv.send("\x1b[B\r")
      yield* drv.back()
      expect(yield* providers.api_key("ANTHROPIC_API_KEY")).toBe("sk-ant-second")
      expect("provider" in (yield* session.load_settings)).toBe(false)
      expect(drv.app.agent.cfg.provider).toBe("openai-responses")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_logout_removes_the_one_credential_or_asks_which", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const store = yield* auth.Store.make()
      yield* store.set_api_key("OPENAI_API_KEY", "sk-openai")
      yield* store.set_api_key("ANTHROPIC_API_KEY", "sk-ant")
      const drv = yield* opened(tmp_path)
      yield* drv.back()
      drv.send("/logout\r")
      yield* drv.asked("Remove which credential?")
      drv.send("\r")
      yield* drv.back()
      yield* drv.said("Removed the saved Anthropic API key.")
      expect(yield* store.api_keys()).toEqual({ OPENAI_API_KEY: "sk-openai" })
      drv.send("/logout\r")
      yield* drv.said("Removed the saved OpenAI API key.")
      yield* drv.said("This session has nothing to sign requests with now: /login.")
      expect(yield* store.api_keys()).toEqual({})
      drv.send("/logout\r")
      yield* drv.said("Nothing to remove: no ChatGPT sign-in and no saved API key.")
      yield* drv.back()
      yield* drv.quit()
      expect(drv.out).not.toContain("sk-openai")
      expect(drv.out).not.toContain("sk-ant")
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_every_command_is_in_a_help_group_and_in_the_usage_document", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const names = ui.COMMAND_GROUPS.flatMap(([, group]) => Object.keys(group))
      expect(new Set(names).size).toBe(names.length)
      expect(names.length).toBe(Object.keys(ui.COMMANDS).length)
      for (const name of ["/mcp", "/diff", "/copy"]) expect(names).toContain(name)
      expect(names).not.toContain("/sandbox")
      expect(ui.COMMAND_GROUPS.map(([title]) => title)).toEqual(["Conversation", "Session", "Model", "Setup"])
      for (const about of Object.values(ui.COMMANDS)) {
        expect(about.length > 0 && about[0] === about[0]!.toLowerCase() && !about.endsWith(".")).toBe(true)
      }
      const usage = readFileSync(join(import.meta.dirname, "..", "docs", "usage.md"), "utf8")
      expect(names.filter((name) => !usage.includes(`\`${name}\``))).toEqual([])
      for (const width of [60, 120]) {
        const [app, out] = yield* interactive(tmp_path, width)
        app.help()
        const lines = out.text.split("\n").filter((line, i, all) => i < all.length - 1 || line)
        for (const line of lines) expect(tui.cell_len(line)).toBeLessThanOrEqual(width)
        const heads = lines.filter((line) => line.startsWith("  ") && line.slice(2, 3).trim()).map((l) => l.trim())
        expect(heads).toEqual(["Conversation", "Session", "Model", "Setup", "Keys"])
        const servers = lines.findIndex((line) => line.includes("/mcp"))
        expect(lines.indexOf("  Setup")).toBeLessThan(servers)
        expect(servers).toBeLessThan(lines.indexOf("  Keys"))
        const key_lines = lines.slice(lines.indexOf("  Keys") + 1)
        expect(key_lines.length).toBe(width === 60 ? 10 : 7)
        expect(key_lines.join("\n")).toContain("esc esc")
      }
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_mcp_lists_the_servers_and_the_tools_of_the_one_picked", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const path = script(tmp_path, "fake_mcp.py", STDIO_SERVER)
      yield* session.save_setting("api_base", "http://127.0.0.1:9/v1")
      const drv = yield* opened(tmp_path)
      yield* drv.back()
      drv.send("/mcp\r")
      yield* drv.said("No MCP servers. Add one from a shell: `freehand mcp add NAME")
      yield* session.save_setting("mcp_servers", {
        files: { command: PYTHON, args: [path] },
        gone: { command: join(tmp_path, "no-such-server") }
      })
      drv.send("/mcp\r")
      yield* drv.asked("MCP servers")
      drv.send("\r")
      yield* drv.said("files · ")
      yield* drv.said("fail  Always fails.")
      expect(drv.out).toContain("· 2 tools")
      expect(drv.out).toContain("echo  Say it back.")
      expect(drv.out).not.toContain("Second line.")
      yield* drv.back()
      drv.send("/mcp gone\r")
      yield* drv.said("gone: could not start")
      drv.send("/mcp nope\r")
      yield* drv.said("No MCP server is called 'nope'; there are: files, gone.")
      yield* drv.back()
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_diff_shows_what_the_files_changed_since_the_last_message", () =>
  in_tmp((tmp_path) => {
    const work = in_work(tmp_path)
    writeFileSync(join(work, "main.py"), "print('hi')\nprint('bye')\n")
    writeFileSync(join(work, "old.txt"), "old\n")
    const srv = new FakeResponses([[call("bash", 1, {
      command: "printf \"print('hello')\\nprint('bye')\\n\" > main.py; echo notes > notes.md; rm old.txt"
    })], [say("Changed.")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* with_model(srv)
      const drv = yield* Driver.make(yield* session.create(work, { interactive: true }), work)
      drv.send("/diff\r")
      yield* drv.said("Nothing to compare with yet")
      yield* drv.turn("change the greeting")
      drv.send("/diff\r")
      yield* drv.said("-old")
      drv.send("/diff notes.md\r")
      yield* drv.said("1 file changed since your last message, “change the greeting” · +1 −0")
      drv.send("/diff README.md\r")
      yield* drv.said("No file changes since your last message, “change the greeting” in README.md.")
      yield* drv.wait_idle()
      yield* drv.quit()
      const shown = drv.out.split("3 files changed since your last message, “change the greeting” · +2 −2")[1]!
      const lines = shown.split("\n").map((line) => line.trimEnd())
      expect(lines.slice(1, 4).map((line) => line.split(/\s+/).filter(Boolean))).toEqual([
        ["M", "main.py", "+1", "−1"],
        ["A", "notes.md", "+1"],
        ["D", "old.txt", "−1"]
      ])
      expect(lines.slice(5, 10)).toEqual(
        ["  main.py", "  @@ -1,2 +1,2 @@", "  -print('hi')", "  +print('hello')", "   print('bye')"]
      )
      expect(lines).toContain("  +notes")
      expect(lines.join("\n")).not.toContain("index ")
      expect(lines.join("\n")).not.toContain("+++")
      expect(readFileSync(join(work, "main.py"), "utf8")).toBe("print('hello')\nprint('bye')\n")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_copy_puts_the_models_last_reply_on_the_clipboard", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("Let me look."), call("bash", 1, { command: "echo hi" })], [
      say("The **answer** is 42.")
    ]])
    return Effect.scoped(Effect.gen(function*() {
      const copied: Array<string> = []
      yield* with_model(srv)
      const drv = yield* Driver.make(yield* session.create(tmp_path, { interactive: true }), tmp_path)
      drv.app.copier = (text) =>
        Effect.sync(() => {
          copied.push(text)
        })
      drv.send("/copy\r")
      yield* drv.said("No reply to copy yet.")
      yield* drv.turn("what is it?")
      drv.send("/copy\r")
      yield* drv.said("Copied the model's last reply (21 characters).")
      yield* drv.quit()
      expect(copied).toEqual(["The **answer** is 42."])
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_a_new_session_keeps_the_folders_trust_and_a_mistyped_command_is_not_sent_to_the_model", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("never asked")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* with_model(srv)
      const d = yield* session.create(tmp_path, { interactive: true, overrides: { project_instructions: false } })
      const drv = yield* Driver.make(d, tmp_path)
      drv.send("/new\r")
      yield* drv.said("New session ")
      const cfg = JSON.parse(readFileSync(join(drv.app.dir, "config.json"), "utf8")) as Dict
      expect(drv.app.dir).not.toBe(d)
      expect(cfg.project_instructions).toBe(false)
      drv.send("/modle\r")
      yield* drv.said("No command /modle. Did you mean /model? /help lists them")
      yield* wait_until(() => drv.app.reading && drv.input.text === "/modle", "the typo")
      drv.send("\x15")
      yield* drv.quit()
      expect(srv.requests).toEqual([])
      expect(drv.app.turns_started).toBe(0)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))
