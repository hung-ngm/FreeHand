import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as connections from "../src/freehand/connections.ts"
import * as modelmetadata from "../src/freehand/modelmetadata.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import { type Dict, float_ } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { generate } from "../scripts/model-metadata.ts"
import { bench_get, bench_post, start } from "./web.ts"

const ROOT = join(import.meta.dirname, "..")

const catalog_entry = (context = 96000, output = 12000, extra: Dict = {}) => ({
  limit: { context, output },
  modalities: { input: ["text", "image"] },
  reasoning: true,
  ...extra
})

const with_bundle = <A, E, R>(models: Record<string, Dict>, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const real = modelmetadata.tools.bundled
      modelmetadata.tools.bundled = () => models
      return real
    }),
    () => effect,
    (real) =>
      Effect.sync(() => {
        modelmetadata.tools.bundled = real
      })
  )

const answering = (body: (url: URL) => unknown) =>
  HttpClient.make((request, url) => Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(body(url)))))

it("test_catalog_conflicts_are_conservative_deterministic_and_exact_ids_win", () => {
  const catalog = {
    a: {
      models: {
        same: catalog_entry(96000, 12000),
        "maker/same": catalog_entry(64000, 8000),
        "maker/other": catalog_entry(72000, 9000)
      }
    },
    b: { models: { same: catalog_entry(48000, 16000, { reasoning: false, modalities: { input: ["text"] } }) } }
  }
  const result = modelmetadata.build(catalog)
  expect(result).toEqual(modelmetadata.build(Object.fromEntries(Object.entries(catalog).reverse())))
  expect(result.same).toEqual({
    context_window: 48000,
    max_output_tokens: 12000,
    input_modalities: ["text"],
    reasoning: false
  })
  expect(result["maker/same"]!.context_window).toBe(64000)
  expect(result.other).toEqual(result["maker/other"])
})

describe("test_invalid_limits_are_not_suggested", () => {
  for (const bad of [null, "unknown", true, 0, -1, 1.5, 100_000_001, Number.NaN]) {
    it(String(bad), () => {
      expect(modelmetadata.build({ p: { models: { m: { limit: { context: bad, output: bad } } } } })).toEqual({})
      expect(modelmetadata.clean({ context_window: bad, max_output_tokens: bad })).toEqual({})
    })
  }
})

it("test_malformed_catalog_fields_and_private_fields_do_not_escape", () => {
  const catalog = {
    broken: null,
    "no-models": { models: [] },
    p: {
      models: {
        invalid: "bad",
        empty: { limit: [], modalities: [], reasoning: "true" },
        good: catalog_entry(96000, 12000, { api_key: "not-metadata", pricing: { input: 42 } })
      }
    }
  }
  const built = modelmetadata.build(catalog)
  expect(Object.keys(built)).toEqual(["good"])
  expect(new Set(Object.keys(built.good!))).toEqual(
    new Set(["context_window", "max_output_tokens", "input_modalities", "reasoning"])
  )
})

it("test_bundle_is_shipped_as_package_data_and_contains_only_valid_metadata", () => {
  const models = modelmetadata.bundled()
  expect(Object.keys(models).length).toBeGreaterThan(3900)
  for (const value of Object.values(models)) expect(value).toEqual(modelmetadata.clean(value))
  expect(readFileSync(join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8")).toContain("model-metadata.json")
  expect(modelmetadata.lookup("not-a-real-model-123")).toEqual({})
  const lines = readFileSync(join(ROOT, "src", "freehand", "model-metadata.json"), "utf8").split("\n")
  expect(lines.every((line) => line.length <= 120)).toBe(true)
})

it.live("test_cache_and_existing_tables_precede_bundle_and_sessions_respect_overrides", () =>
  in_tmp((tmp_path) =>
    with_bundle({
      "catalog-coder": { context_window: 96000, max_output_tokens: 12000, reasoning: true },
      "gpt-6-astra": { context_window: 999999 }
    }, Effect.gen(function*() {
      expect(yield* session.context_window("catalog-coder")).toBe(96000)
      expect(yield* session.context_window("vendor/catalog-coder")).toBe(96000)
      expect(yield* session.context_window("gpt-6-astra")).toBe(272000)
      expect((yield* session.model_metadata("catalog-coder")).max_output_tokens).toBe(12000)
      yield* session._atomic_write_json(join(yield* auth.home, "models.json"), {
        models: {
          "catalog-coder": { context_window: 42000, max_output_tokens: 4000, reasoning: false, secret: "omit" }
        }
      })
      expect(yield* session.model_metadata("catalog-coder")).toEqual({
        context_window: 42000,
        max_output_tokens: 4000,
        reasoning: false
      })
      const cfg = yield* session.new_config(tmp_path, { interactive: true, overrides: { model: "catalog-coder" } })
      expect(cfg.context_window).toBe(42000)
      const pinned = yield* session.new_config(tmp_path, {
        interactive: true,
        overrides: { model: "catalog-coder", context_window: 20000 }
      })
      expect(pinned.context_window).toBe(20000)
      ;(yield* session.model_metadata("catalog-coder")).reasoning = "changed"
      expect(modelmetadata.lookup("catalog-coder").reasoning).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_sync_uses_same_capabilities_and_keeps_price_support", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      expect(yield* session.sync_catalog()).toBe(1)
      expect(yield* session.model_metadata("metadata-test")).toEqual({
        context_window: 96000,
        max_output_tokens: 12000,
        input_modalities: ["image", "text"],
        reasoning: true
      })
      const cache = yield* session.models_cache
      expect(((cache.models as Dict)["metadata-test"] as Dict & { pricing: Dict }).pricing.input).toEqual(float_(2e-6))
    }).pipe(Effect.provide(cli_layer(
      tmp_path,
      answering(() => ({
        p: { models: { "metadata-test": catalog_entry(96000, 12000, { cost: { input: 2.0, output: 8.0 } }) } }
      }))
    )))
  ))

it.live("test_metadata_endpoint_is_local_read_only_and_discovery_keeps_its_id_list", () =>
  in_tmp((tmp_path) => {
    const asked: Array<string> = []
    const client = answering((url) => {
      asked.push(url.href)
      return { data: [{ id: "coder" }, { id: "unknown" }] }
    })
    return with_bundle({ coder: { context_window: 96000 } }, Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const before = yield* session.read_settings
      expect((yield* bench_get(s, "model-metadata", null, { model: "coder" })).data).toEqual({
        model: "coder",
        metadata: { context_window: 96000 }
      })
      expect((yield* bench_get(s, "model-metadata", null, { model: "unknown" })).data.metadata).toEqual({})
      expect((yield* bench_get(s, "model-metadata", null, { model: "x".repeat(501) })).status).toBe(400)
      expect(yield* session.read_settings).toEqual(before)
      expect(asked).toEqual([])
      const saved = yield* connections.mutate({
        name: "Work",
        config: { provider: "openai-chat", api_base: "https://work.example/v1", model: "custom" }
      })
      const result = (yield* bench_post(s, "connection-models", null, { id: saved.id })).data
      expect(result.models).toEqual(["coder", "unknown"])
      expect(result.metadata).toEqual({ coder: { context_window: 96000 }, unknown: {} })
      expect(asked).toEqual(["https://work.example/v1/models"])
    }))).pipe(Effect.provide(cli_layer(tmp_path, client)))
  }))

it("test_bundle_lookup_returns_independent_values_and_missing_snapshot_is_optional", () => {
  const real = modelmetadata.tools.bundled
  modelmetadata.tools.bundled = () => ({ m: { input_modalities: ["text"] } })
  try {
    ;(modelmetadata.lookup("m").input_modalities as Array<string>).push("image")
    expect(modelmetadata.lookup("m").input_modalities).toEqual(["text"])
  } finally {
    modelmetadata.tools.bundled = real
  }
})

it("test_generator_is_reproducible_offline_and_does_not_replace_snapshot_with_empty_catalog", () => {
  const raw = new TextEncoder().encode(JSON.stringify({ p: { models: { coder: catalog_entry() } } }))
  const first = generate(raw)
  expect(generate(raw)).toBe(first)
  const generated = JSON.parse(first!) as Dict
  expect(generated.source).toBe(session.DEFAULT_CATALOG_URL)
  expect(String(generated.sha256)).toHaveLength(64)
  expect(((generated.models as Dict).coder as Dict).max_output_tokens).toBe(12000)
  expect(generate(new TextEncoder().encode("{}"))).toBeNull()
})
