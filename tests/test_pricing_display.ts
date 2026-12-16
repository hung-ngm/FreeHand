import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, py_float } from "../src/freehand/runtime/pycompat.ts"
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
