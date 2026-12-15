import { expect, it } from "@effect/vitest"
import * as c from "../src/freehand/runtime/compaction.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"

it("test_defaults_and_thresholds", () => {
  expect(c.settings({}).enabled).toBe(false)
  const compaction: Dict = { enabled: true }
  const cfg: Dict = { context_window: 200000, compaction }
  expect(c.threshold(cfg, c.settings(cfg))).toBe(183616)
  Object.assign(compaction, {
    threshold_tokens: 100000,
    model_overrides: { "anthropic/my-model": { threshold_tokens: 80000, keep_recent_tokens: 12000 } }
  })
  expect(c.threshold(cfg, c.settings(cfg))).toBe(100000)
  Object.assign(cfg, { provider: "anthropic", model: "my-model" })
  expect(c.threshold(cfg, c.settings(cfg))).toBe(80000)
  expect(c.settings(cfg).keep_recent_tokens).toBe(12000)
  expect(c.threshold({}, c.settings({}))).toBe(null)
  expect(c.threshold({}, c.settings({ compaction: { threshold_tokens: 1000 } }))).toBe(1000)
})

it("test_invalid_settings", () => {
  const values: Array<unknown> = [
    true,
    [],
    { enabled: "true" },
    { threshold_tokens: 0 },
    { keep_recent_tokens: -1 },
    { reserve_tokens: true },
    { threshold_tokens: 1.5 },
    { threshold_tokens: 2 ** 53 },
    { model_overrides: [] },
    { model_overrides: { bad: {} } },
    { model_overrides: { "p/m": { enabled: false } } },
    { typo: 1 }
  ]
  for (const value of values) expect(() => c.validate(value)).toThrow()
})
