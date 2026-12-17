import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as modelicons from "../src/freehand/modelicons.ts"
import { utf8_decode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { call, start } from "./web.ts"

const CATALOG = {
  anthropic: {
    models: { "claude-opus-4-5": { family: "claude-opus" }, "claude-sonnet-4-5-20250929": { family: "claude-sonnet" } }
  },
  openai: {
    models: { "gpt-5.2": { family: "gpt" }, "o3-mini": { family: "o" }, "gpt-oss-120b": { family: "gpt-oss" } }
  },
  openrouter: {
    models: {
      "anthropic/claude-opus-4.5": { family: "claude-opus" },
      "openai/gpt-5.2": { family: "gpt" },
      "openai/o3-mini": { family: "o" },
      "meta-llama/llama-4-maverick": { family: "llama" },
      "x-ai/grok-4": { family: "grok" },
      "qwen/qwen3-coder": { family: "qwen3" },
      "mistralai/mistral-large": { family: "mistral-large" }
    }
  },
  vercel: {
    models: {
      "anthropic/claude-sonnet-4.5": { family: "claude-sonnet" },
      "meta/llama-3.3-70b": { family: "llama" },
      "xai/grok-4": { family: "grok" }
    }
  },
  groq: { models: { "llama-3.3-70b-versatile": { family: "llama" } } }
}
const ICONS = [
  "claude",
  "claude-color",
  "anthropic",
  "openai",
  "meta",
  "meta-color",
  "grok",
  "xai",
  "qwen",
  "qwen-color",
  "mistral",
  "mistral-color",
  "groq",
  "codex",
  "codex-color"
]
const SOURCE = join(import.meta.dirname, "..", "src", "freehand")

describe("test_a_model_name_gets_the_icon_of_its_family_or_maker", () => {
  const index = modelicons.build(CATALOG, ICONS, "1.0.0")
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["claude-opus-4-5", "claude-color"],
    ["claude-opus-9-1", "claude-color"],
    ["acme-dev-anthropic-claude-opus-4-5-20260101", "claude-color"],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-color"],
    ["gpt-5.2", "openai"],
    ["gpt-6.1-codex", "openai"],
    ["acme-gpt-6.1-sol", "openai"],
    ["o3-mini", "openai"],
    ["gpt-oss-120b", "openai"],
    ["llama-3.3-70b-versatile", "meta-color"],
    ["grok-4", "grok"],
    ["qwen3-coder-plus", "qwen-color"],
    ["mistral-large-latest", "mistral-color"],
    ["openrouter/anthropic/claude-opus-4.5", "claude-color"],
    ["totally-unknown-model", ""],
    ["", ""]
  ]
  for (const [name, icon] of cases) {
    it(name || "(empty)", () => {
      expect(modelicons.icon_for(name, index)).toBe(icon)
    })
  }
})

it("test_without_a_catalog_a_brand_named_in_the_model_name_is_used", () => {
  const index = modelicons.build({}, ICONS, "1.0.0")
  expect(modelicons.icon_for("claude-opus-4-5", index)).toBe("claude-color")
  expect(modelicons.icon_for("mystery-7b", index)).toBe("")
  expect(modelicons.icon_for("gpt-5", modelicons.build(CATALOG, [], "1.0.0"))).toBe("")
})

it.live("test_the_bundled_icons_are_served_to_the_page_without_the_network", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const source = readFileSync(join(SOURCE, "modelicons.ts"), "utf8")
      expect(/fetch|HttpClient|node:net|node:http|https?:\/\//.test(source)).toBe(false)
      const s = yield* start(tmp_path)
      const asked = yield* call(s, "/api/model-icons", {
        body: { models: ["claude-opus-4-5", "gpt-5.2", "nobody-1"] },
        headers: { Origin: s.base }
      })
      expect(asked.status).toBe(200)
      expect(asked.data.icons).toEqual({ "claude-opus-4-5": "claude-color", "gpt-5.2": "openai", "nobody-1": "" })
      const icon = yield* Effect.promise(() => fetch(`${s.base}/api/model-icons/claude-color.svg`))
      expect((yield* Effect.promise(() => icon.text())).startsWith("<svg")).toBe(true)
      expect(icon.headers.get("content-type")).toBe("image/svg+xml")
      expect(icon.headers.get("content-security-policy")).toContain("sandbox")
      expect((yield* call(s, "/api/model-icons/not-an-icon.svg")).status).toBe(404)
      expect((yield* call(s, "/api/model-icons/..%2Fauth.svg")).status).toBe(404)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_every_service_offered_has_a_bundled_brand", () => {
  const services = new Set(Object.keys(session.SERVICES).map((k) => k.replace(/-cn$/, "")))
  services.delete("kimi")
  services.delete("vertex")
  for (const word of ["openai", "claude", "moonshot", "ollama", "lmstudio", "vertexai", ...[...services].sort()]) {
    it(word, () => {
      const slug = modelicons.icon_for(word)
      expect(slug).toBeTruthy()
      expect(utf8_decode(modelicons.svg(slug)!).startsWith("<svg")).toBe(true)
    })
  }
})

it("test_every_icon_the_index_can_name_is_bundled_and_draws_nothing_but_shapes", () => {
  const data = modelicons.index()
  const icons = data.icons as Array<string>
  const svgs = data.svg as Record<string, string>
  expect(icons.length).toBeGreaterThan(0)
  expect(new Set(icons)).toEqual(new Set(Object.keys(svgs)))
  for (const body of Object.values(svgs)) {
    expect(body.startsWith("<svg")).toBe(true)
    expect(/<script|\son[a-z]+=|javascript:|<foreignObject/i.test(body)).toBe(false)
  }
  expect(readFileSync(join(SOURCE, "model-icons.LICENSE"), "utf8")).toContain("MIT License")
})
