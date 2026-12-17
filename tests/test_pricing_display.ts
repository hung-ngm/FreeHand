import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, py_float } from "../src/freehand/runtime/pycompat.ts"
import * as ui from "../src/freehand/ui.ts"
import { agent_layer, FakeResponses } from "./fakes.ts"

const charge = (model: string, usage: Dict, pricing: Dict | null = null) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-pricing-"))),
    (tmp_path) =>
      Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(join(tmp_path, "s"))
        agent.cfg = { ...agent.cfg, model, pricing_per_token: pricing }
        yield* agent.account({ usage })
        return agent.meta
      }).pipe(Effect.provide(agent_layer(join(tmp_path, "s"), new FakeResponses([]).client))),
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const usage = (inp: number, cached = 0, written = 0, out = 0): Dict => ({
  input_tokens: inp,
  output_tokens: out,
  input_tokens_details: { cached_tokens: cached, cache_write_tokens: written }
})

const approx = (value: unknown, expected: number) =>
  expect(Math.abs(py_float(value) - expected)).toBeLessThanOrEqual(1e-6 * Math.abs(expected))

it.effect("test_gpt_6_1_sol_bills_reads_writes_and_plain_input_separately", () =>
  Effect.gen(function*() {
    const m = yield* charge("gpt-6.1-sol", usage(100_000, 80_000, 15_000, 2_000))
    approx(m.cost_usd, 5_000 * 2e-6 + 80_000 * 0.1e-6 + 15_000 * 2.5e-6 + 2_000 * 10e-6)
    expect(m.cost_known).toBe(true)
    expect(m.cache_write_tokens).toBe(15_000)
  }))

it.effect("test_requests_above_272k_input_use_the_long_context_rates", () =>
  Effect.gen(function*() {
    const m = yield* charge("gpt-6-astra", usage(300_000, 200_000, 0, 1_000))
    approx(m.cost_usd, 100_000 * 20e-6 + 200_000 * 2e-6 + 1_000 * 75e-6)
  }))

it.effect("test_a_flat_price_without_cache_write_bills_writes_as_plain_input", () =>
  Effect.gen(function*() {
    const flat = { input: 1e-5, cached_input: 1e-6, output: 5e-5 }
    const m = yield* charge("gpt-6-astra", usage(10_000, 6_000, 3_000, 100), flat)
    approx(m.cost_usd, 4_000 * 1e-5 + 6_000 * 1e-6 + 100 * 5e-5)
  }))

const summary_events = function*(text: string): Generator<readonly [string, Dict]> {
  yield ["response.reasoning_summary_part.added", {}]
  for (let i = 0; i < text.length; i += 7) {
    yield ["response.reasoning_summary_text.delta", { delta: text.slice(i, i + 7) }]
  }
  yield ["response.reasoning_summary_part.done", {}]
  yield ["response.output_item.done", { item: { type: "reasoning" } }]
}

const rendered = (thinking = "titles") => {
  const out = { text: "" }
  const r = new ui.Renderer(new ui.TextConsole((t) => {
    out.text += t
  }, 120), { thinking })
  return [r, out] as const
}

describe("test_reasoning_summaries_by_mode", () => {
  for (const [mode, title, body] of [["titles", true, false], ["full", true, true], ["off", false, false]] as const) {
    it(mode, () => {
      const [r, out] = rendered(mode)
      const text = "**Exploring project requirements**\n\nI need to check Python 3.9 support."
      for (const [event, data] of summary_events(text)) {
        r.observe("stream", { event, data })
        if (event.endsWith("part.done")) {
          expect(out.text).toBe("")
          expect(r.title).toBe("Exploring project requirements")
        }
      }
      expect(out.text.includes("◇ Explored project requirements")).toBe(title)
      expect(out.text.includes("I need to check Python 3.9 support.")).toBe(body)
      expect(out.text).not.toContain("**")
    })
  }
})

it("test_a_summary_without_a_title_shows_its_first_line", () => {
  const [r, out] = rendered("titles")
  for (const [event, data] of summary_events("Checking the tests first.\nThen the server.")) {
    r.observe("stream", { event, data })
  }
  expect(out.text).toContain("◇ Checked the tests first.")
  expect(out.text).not.toContain("Then the server")
})

describe("test_finished_reasoning_titles_are_put_in_the_past_tense", () => {
  for (const [title, done] of [
    ["Clarifying terminal-bench4", "Clarified terminal-bench4"],
    ["Planning the fix", "Planned the fix"],
    ["Exploring caching options", "Explored caching options"],
    ["Reading and writing files", "Read and wrote files"],
    ["Rethinking the approach", "Rethought the approach"],
    ["Playing it safe", "Played it safe"],
    ["Agreeing on names", "Agreed on names"],
    ["Pricing details", "Pricing details"],
    ["Next steps", "Next steps"]
  ] as const) {
    it(title, () => expect(ui.past_tense(title)).toBe(done))
  }
})

it("test_an_interrupted_reasoning_step_keeps_its_title", () => {
  const [r, out] = rendered()
  r.observe("stream", { event: "response.reasoning_summary_text.delta", data: { delta: "**Checking the server**" } })
  r.interrupted()
  expect(out.text).toContain("◇ Checking the server")
})

it("test_context_edit_notice_reports_the_size_change", () => {
  const [r, out] = rendered()
  r.observe("transcript_edit", {
    when: "mid-turn",
    before: 61,
    after: 61,
    bytes_before: 186_000,
    bytes_after: 42_000,
    tokens_before: 48_200,
    tokens_after_est: 10_884
  })
  expect(out.text).toContain(" ◆ The model edited its own context · 48.2K → ≈10.9K tokens (-77%)")
})

it.effect("test_plan_sign_in_cost_is_labelled_as_api_equivalent", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-pricing-"))),
    (tmp_path) =>
      Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(join(tmp_path, "s"))
        Object.assign(agent.meta, { input_tokens: 1000, cost_usd: 0.42, auth: "chatgpt" })
        expect(ui.status_text(agent)).toContain("≈$0.42 at API prices")
        agent.meta.auth = "api_key"
        expect(ui.status_text(agent)).toContain("· $0.42")
        expect(ui.status_text(agent)).not.toContain("API prices")
      }).pipe(Effect.provide(agent_layer(join(tmp_path, "s"), new FakeResponses([]).client))),
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  ))
