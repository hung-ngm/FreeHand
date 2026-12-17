import { expect, it } from "@effect/vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as brand from "../src/freehand/brand.ts"
import { KEY_SERVICES } from "../src/freehand/cli.ts"
import * as meter from "../src/freehand/meter.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as session from "../src/freehand/session.ts"
import * as style from "../src/freehand/style.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"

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
