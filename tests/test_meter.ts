import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as meter from "../src/freehand/meter.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as style from "../src/freehand/style.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const P = style.PALETTES.dark!

const text = (rows: ReadonlyArray<ReadonlyArray<meter.Cell>>): Array<string> =>
  rows.map((r) => r.map((c) => c.ch).join(""))

it("test_slam_pulls_back_then_slams_to_the_new_level_and_settles", () => {
  const s = new meter.Slam(0.78, 0.16, "", 0)
  expect(s.edge(0)).toBe(78)
  expect(s.edge(meter.GO)).toBeGreaterThan(78)
  expect(Math.abs(s.edge(meter.HIT) - 16)).toBeLessThan(0.01)
  expect(Math.abs(s.edge(meter.END) - 16)).toBeLessThan(0.3)
  const total = 2 * meter.TRAVEL + meter.WAIT + meter.END + meter.HOLD
  expect(s.done((total - 1) / meter.FPS)).toBe(false)
  expect(s.done(total / meter.FPS)).toBe(true)
})

it("test_the_bar_at_rest_and_on_the_stage", () => {
  const rest = meter.footer(0.25, 20, P)
  expect(rest.filter((c) => c.ch === "━").length).toBe(20)
  expect(rest.slice(-4).map((c) => c.ch).join("")).toBe(" 25%")
  const fills = meter.footer(0.27, 20, P).slice(0, 20).map((c) => c.fg)
  expect(fills.slice(0, 5)).toEqual([0, 1, 2, 3, 4].map((k) => meter.gradient(P, k, 20)))
  expect(new Set(fills.slice(5))).toEqual(new Set([P.rule]))
  expect(meter.footer(0.01, 20, P).slice(0, 1).map((c) => c.fg)).toEqual([meter.gradient(P, 0, 20)])
  const s = new meter.Slam(0.78, 0.16, "48.2K → ≈9.6K tokens (-80%)", 0)
  const at = (f: number) => meter.stage(s, 80, P, [50, 12], f / meter.FPS)
  const rising = text(at(meter.TRAVEL / 2))
  expect(rising[2]!.indexOf("━")).toBeGreaterThan(10)
  expect(rising[2]!.indexOf("━")).toBeLessThan(50)
  expect([...rising[2]!].filter((ch) => ch === "━").length).toBe(12)
  expect(rising[1]).toContain("editing")
  const slam = meter.TRAVEL + meter.WAIT
  const waiting = at(meter.TRAVEL + Math.floor(meter.WAIT / 2))
  expect(text(waiting)[1]!.startsWith(" ")).toBe(true)
  expect("◇◈◆").toContain(text(waiting)[1]![1])
  expect(text(waiting)[1]).toContain("is editing")
  expect(new Set(waiting[1]!.slice(3).map((c) => c.fg)).size).toBeGreaterThan(3)
  const filled = waiting[2]!.filter((c) => c.fg && c.fg !== P.rule && c.ch === "━").length
  expect(Math.abs(filled - Math.round(0.78 * 12))).toBeLessThanOrEqual(1)
  const hit = text(at(slam + meter.HIT + 4))
  expect(hit[1]).toContain("edited its own context · 48.2K → ≈9.6K tokens (-80%)")
  expect(hit[2]).toContain("context")
  expect(hit.some((row) => [...row].some((ch) => "˙·.".includes(ch)))).toBe(true)
  expect(at(slam + meter.HIT + 2)[2]!.some((c) => c.bg)).toBe(false)
  expect(hit[2]!.indexOf("━")).toBe(10)
  expect([...hit[2]!].filter((ch) => ch === "━").length).toBe(12)
  expect(hit[2]!.slice(2, 9)).toBe("context")
  const held = at(slam + meter.END + meter.HOLD - 1)
  const line = s.line(P)
  expect(held[1]!.slice(0, line.length).map((c) => c.ch)).toEqual(line.map((c) => c.ch))
  expect(text(held)[2]!.indexOf("━")).toBe(10)
  expect(s.done((meter.TOTAL - 1) / meter.FPS)).toBe(false)
  expect(s.done(meter.TOTAL / meter.FPS)).toBe(true)
  expect(meter.bar_width(70)).toBe(0)
  expect(meter.bar_width(110)).toBe(24)
})

it("test_the_footer_gives_its_bar_up_while_the_stage_plays", () => {
  const area = new tui.InputArea({ busy: false, palette: P, footer_parts: () => ["gpt-6.1-sol · high", 0.5, ""] }, 100)
  expect(tui.plain(area.footer())).toContain("━")
  expect(area.stage()).toEqual([])
  area.slam = new meter.Slam(0.5, 0.1)
  expect(tui.plain(area.footer())).not.toContain("━")
  expect(area.stage().map(tui.plain).join("\n")).toContain("editing its own context")
})

const interactive = (tmp_path: string) =>
  Effect.gen(function*() {
    const out = { text: "" }
    const c = new tui.TextConsole((t) => {
      out.text += t
    }, 120)
    const d = yield* session.create(tmp_path, { interactive: true })
    const app = yield* ui.Interactive.make(d, tmp_path, { console: c })
    return [app, out] as const
  })

type Played = readonly [number, number, string, (() => void) | null]

const recording = (app: ui.Interactive): Array<Played> => {
  const played: Array<Played> = []
  app.area.play_slam = (a, b, note = "", _by_model = true, on_done = null) => {
    played.push([a, b, note, on_done])
  }
  return played
}

it.live("test_a_context_edit_plays_the_slam_and_the_bar_shows_the_estimate", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const [app] = yield* interactive(tmp_path)
      app.agent.cfg.context_window = 10_000
      app.agent.meta.last_context_tokens = 7_800
      const played = recording(app)
      const edit: Dict = {
        when: "mid-turn", before: 60, after: 20, bytes_before: 200_000, bytes_after: 40_000,
        tokens_before: 7_800, tokens_after_est: 1_560
      }
      app.observe("transcript_edit", edit)
      expect(played.length).toBe(1)
      expect(played[0]![0]).toBe(0.78)
      expect(Math.abs(played[0]![1] - 0.156)).toBeLessThan(1e-9)
      expect(played[0]![2]).toBe("7.8K → ≈1.6K tokens (-80%)")
      const printed: Array<string> = []
      app.renderer.observe = (kind) => {
        printed.push(kind)
      }
      app.observe("stream", { event: "response.output_text.delta", data: { delta: "next" } })
      expect(printed).toEqual([])
      played[0]![3]!()
      expect(printed).toEqual(["transcript_edit", "stream"])
      expect(app.held).toBeNull()
      const [head, level] = app.footer_parts()
      expect(head.endsWith(" high")).toBe(true)
      expect(Math.abs(level! - 0.156)).toBeLessThan(1e-9)
      app.agent.meta.last_context_tokens = 2_000
      expect(app.context_level()).toBe(0.2)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_context_edit_that_adds_images_moves_the_bar_by_tokens_not_bytes", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const [app] = yield* interactive(tmp_path)
      app.agent.cfg.context_window = 1_000_000
      app.agent.meta.last_context_tokens = 5_232
      const played = recording(app)
      app.observe("transcript_edit", {
        when: "mid-turn", before: 11, after: 11, bytes_before: 13_317, bytes_after: 1_248_446,
        tokens_before: 5_232, tokens_after_est: 8_280, images_before: 0, images_after: 2
      })
      expect(app.context_level()).toBeCloseTo(0.00828, 9)
      expect(played).toEqual([])
      expect(ui.edit_note({
        before: 11, after: 11, tokens_before: 5_232, tokens_after_est: 8_280, images_before: 0, images_after: 2
      })).toBe("5.2K → ≈8.3K tokens (+58%) · +2 images")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_model_viewing_images_shows_a_view_line_not_the_context_edit_stage", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const [app, out] = yield* interactive(tmp_path)
      app.agent.cfg.context_window = 100_000
      app.agent.meta.last_context_tokens = 5_232
      const played = recording(app)
      const start = out.text.length
      app.observe("transcript_edit", {
        when: "mid-turn", before: 11, after: 11, bytes_before: 13_317, bytes_after: 1_248_446,
        tokens_before: 5_232, tokens_after_est: 22_000, images_before: 0, images_after: 2,
        viewed: [{ kb: 420, w: 1400, h: 954 }, { kb: 400, w: 1400, h: 954 }]
      })
      expect(played).toEqual([])
      expect(app.context_level()).toBeCloseTo(0.22, 9)
      const printed = out.text.slice(start)
      expect(printed).toContain("◉ Viewed 2 images · 1400×954, 1400×954")
      expect(printed).toContain("≈+16.8K tokens")
      expect(printed).not.toContain("edited")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
