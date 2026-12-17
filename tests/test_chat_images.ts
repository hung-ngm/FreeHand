import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { Agent } from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, py_repr } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, make_session, meta, transcript } from "./fakes.ts"

const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII="
const URL = "data:image/png;base64," + DATA
const NATIVE = { type: "image_url", image_url: { url: URL } }
const MISSING_URL = "Failed to deserialize the JSON body into the target type: messages[1].content: missing field `url`"
const UNAVAILABLE = "[harness] image not sent: missing or invalid image URL or source."
const FORMS: ReadonlyArray<readonly [string, Dict]> = [
  ["native", NATIVE],
  ["nested", { type: "image_url", image_url: NATIVE }],
  ["deeply-nested", { type: "image_url", image_url: { image_url: NATIVE } }],
  ["bare-url", { type: "image_url", image_url: URL }],
  ["responses", { type: "input_image", image_url: URL }],
  ["anthropic-base64", { type: "image", source: { type: "base64", media_type: "image/png", data: DATA } }],
  ["anthropic-url", { type: "image", source: { type: "url", url: URL } }]
]

const copy = <A>(value: A): A => structuredClone(value)

const temporary = <A, E, R>(use: (tmp_path: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-chat-images-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const messages = (block: Dict): Array<Dict> => [
  { role: "user", content: [{ type: "text", text: "Keep the investigation." }, block] }
]

const parts = (items: ReadonlyArray<Dict>): Array<Dict> =>
  items.flatMap((item) => (Array.isArray(item.content) ? item.content as Array<Dict> : []))

const body = (items: Array<Dict>, config: Dict = {}): Array<Dict> =>
  (new providers.Chat().body({ items, cfg: { model: "deepseek-v4-pro", ...config }, prompt: "test", tools: [] })
    .messages as Array<Dict>).slice(1)

const edit_command = (additions: ReadonlyArray<Dict>) =>
  [
    "python3 - <<'PY'",
    "import json, os",
    "from pathlib import Path",
    "p = Path(os.environ['FREEHAND_SESSION']) / 'transcript.json'",
    "t = json.loads(p.read_text())",
    `t['items'].extend(json.loads(${py_repr(dumps(additions))}))`,
    "p.write_text(json.dumps(t))",
    "PY"
  ].join("\n")

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Dict)

const chat_session = (tmp_path: string, srv: FakeChat, config: Dict = {}) =>
  make_session(tmp_path, srv.url, { provider: "openai-chat", model: "fake", auth: "none", ...config })

const started = (h: string, additions: ReadonlyArray<Dict>) =>
  Effect.gen(function*() {
    const agent = yield* Agent.make(h)
    yield* agent.start()
    agent.items.push(...copy(additions))
    yield* agent.save_transcript()
    yield* agent.save_meta()
    return agent
  })

const ran = (h: string) => Effect.flatMap(Agent.make(h), (agent) => agent.run())

it("test_image_shapes_are_normalized_only_on_the_wire", () => {
  for (const [, block] of FORMS) {
    const items = messages(copy(block))
    const original = copy(items)
    expect(body(items)).toEqual(messages(NATIVE))
    expect(items).toEqual(original)
    expect(body(items)).toEqual(messages(NATIVE))
  }
})

it("test_responses_text_parts_are_normalized_on_the_wire", () => {
  const items = [{
    role: "user",
    content: [{ type: "input_text", text: "渲染检查：手册首屏截图" }, { type: "input_image", image_url: URL }]
  }]
  const original = copy(items)
  expect(body(items)).toEqual([{ role: "user", content: [{ type: "text", text: "渲染检查：手册首屏截图" }, NATIVE] }])
  expect(items).toEqual(original)
})

it("test_native_images_keep_urls_bytes_details_and_cache_markers", () => {
  for (
    const block of [
      { type: "image_url", image_url: { url: "https://example.invalid/a.png", detail: "low" } },
      { type: "image_url", image_url: { url: URL, detail: "high" }, cache_control: { type: "ephemeral" } }
    ]
  ) {
    const items = messages(block)
    const original = copy(items)
    expect(body(items)).toEqual(original)
    expect(items).toEqual(original)
  }
})

it("test_repaired_images_keep_detail_and_cache_control", () => {
  for (
    const block of [
      { type: "input_image", image_url: URL, detail: "high" },
      { type: "image_url", image_url: URL, detail: "high" },
      { type: "image_url", image_url: { type: "image_url", image_url: { url: URL, detail: "high" } } }
    ]
  ) {
    const items = messages({ ...block, cache_control: { type: "ephemeral" } })
    const original = copy(items)
    expect(parts(body(items)).at(-1)).toEqual({
      type: "image_url",
      image_url: { url: URL, detail: "high" },
      cache_control: { type: "ephemeral" }
    })
    expect(items).toEqual(original)
  }
})

it("test_unusable_images_become_text_without_changing_original_items", () => {
  for (
    const block of [
      { type: "image_url" },
      { type: "image_url", image_url: null },
      { type: "image_url", image_url: "" },
      { type: "image_url", image_url: [] },
      { type: "image_url", image_url: { url: 42 } },
      { type: "image_url", image_url: { url: "" } },
      { type: "image_url", image_url: { image_url: { image_url: [] } } },
      { type: "input_image", image_url: {} },
      { type: "image", source: null },
      { type: "image", source: [] },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
      { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "AAAA" } },
      { type: "image", source: { type: "url", url: 42 } }
    ]
  ) {
    const items = messages({ ...block, cache_control: { type: "ephemeral" } })
    const original = copy(items)
    expect(parts(body(items)).at(-1)).toEqual({ type: "text", text: UNAVAILABLE, cache_control: { type: "ephemeral" } })
    expect(items).toEqual(original)
  }
})

it("test_only_content_images_are_changed", () => {
  const items = [
    {
      role: "assistant",
      content: "",
      reasoning_content: "keep reasoning",
      tool_calls: [{ id: "call1", type: "function", function: { name: "bash", arguments: dumps(NATIVE) } }]
    },
    { role: "tool", tool_call_id: "call1", content: dumps({ type: "image_url" }) },
    {
      role: "user",
      content: [
        { type: "text", text: "keep text" },
        { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }
      ]
    }
  ]
  const original = copy(items)
  expect(body(items)).toEqual(original)
  expect(items).toEqual(original)
})

it("test_openrouter_cache_marking_follows_normalization_without_changing_items", () => {
  const items = messages({ type: "image_url", image_url: URL })
  const original = copy(items)
  const sent = body(items, { api_base: "https://openrouter.ai/api/v1", model: "anthropic/claude-opus-5-5" })
  expect(parts(sent).at(-1)).toEqual({ ...NATIVE, cache_control: { type: "ephemeral" } })
  expect(items).toEqual(original)
})

describe("test_strict_gateway_accepts_images_and_continue_after_restart", () => {
  for (const [form, block] of [...FORMS, ["unusable", { type: "image_url" }] as const]) {
    for (const edited of [false, true]) {
      it.effect(`${form} ${edited ? "edited" : "resumed"}`, () =>
        temporary((tmp_path) => {
          const additions = messages(copy(block))
          const strict = (request: Dict) => {
            for (const p of parts(request.messages as Array<Dict>)) {
              const unknown = p.type !== "text" && p.type !== "image_url"
              if (unknown || (p.type === "image_url" && dumps(p.image_url) !== dumps({ url: URL }))) {
                return ["error", 422, { error: { message: MISSING_URL } }] as const
              }
            }
            return { content: "accepted" }
          }
          const edit = { tool_calls: [["bash", { command: edit_command(additions) }]] as const }
          const srv = new FakeChat([...(edited ? [edit] : []), ...Array.from({ length: 5 }, () => strict)])
          const h = chat_session(tmp_path, srv, { model: "deepseek-v4-pro", max_turns: 5 })
          return Effect.gen(function*() {
            let agent = yield* Agent.make(h)
            yield* agent.start()
            if (!edited) {
              agent.items.push(...copy(additions))
              yield* agent.save_transcript()
              yield* agent.save_meta()
              agent = yield* Agent.make(h)
            }
            expect(yield* agent.run()).toBe(0)
            expect(yield* agent.submit("continue")).toEqual(["replied", "accepted"])
            agent = yield* Agent.make(h)
            yield* agent.start()
            expect(yield* agent.submit("continue after restart")).toEqual(["replied", "accepted"])
            expect(srv.requests.length).toBe(edited ? 4 : 3)
            expect(meta(h).status).toBe("idle")
            expect(parts(transcript(h))).toContainEqual(block)
            expect(journal(h).filter((e) => e.kind === "image_strip" || e.kind === "transcript_revert")).toEqual([])
            for (const request of srv.requests.slice(edited ? 1 : 0)) {
              const sent = parts(request.messages as Array<Dict>)
              expect(sent).toContainEqual({ type: "text", text: "Keep the investigation." })
              expect(sent).toContainEqual(block.image_url || block.source ? NATIVE : { type: "text", text: UNAVAILABLE })
            }
          }).pipe(Effect.provide(agent_layer(h, srv.client)))
        }))
    }
  }
})

it.effect("test_rejected_image_data_is_removed_even_when_transcript_uses_another_shape", () =>
  Effect.forEach(FORMS, ([, block]) =>
    temporary((tmp_path) => {
      const srv = new FakeChat([["error", 422, { error: { message: "invalid image data" } }], { content: "recovered" }])
      const h = chat_session(tmp_path, srv)
      return Effect.gen(function*() {
        const agent = yield* started(h, messages(copy(block)))
        expect(yield* agent.run()).toBe(0)
        expect(srv.requests.length).toBe(2)
        expect(meta(h).finish_summary).toBe("recovered")
        expect(parts(srv.requests[0]!.messages as Array<Dict>)).toContainEqual(NATIVE)
        expect(parts(transcript(h)).some((p) => ["image_url", "image", "input_image"].includes(String(p.type))))
          .toBe(false)
        expect(parts(srv.requests[1]!.messages as Array<Dict>)).toContainEqual({
          type: "text",
          text: providers.IMAGE_REMOVED
        })
        expect(journal(h).filter((e) => e.kind === "image_strip").length).toBe(1)
      }).pipe(Effect.provide(agent_layer(h, srv.client)))
    }), { discard: true }))

it.effect("test_422_content_schema_rejection_reverts_only_a_pending_edit", () =>
  Effect.forEach(
    [MISSING_URL, "messages[1].content: unknown variant `unsupported_attachment`"].flatMap((rejection) =>
      [false, true].map((resumed) => [rejection, resumed] as const)
    ),
    ([rejection, resumed]) =>
      temporary((tmp_path) => {
        const additions = messages({ type: "unsupported_attachment" })
        const edit = { tool_calls: [["bash", { command: edit_command(additions) }]] as const }
        const srv = new FakeChat([edit, ["error", 422, { error: { message: rejection } }], { content: "recovered" }])
        const h = chat_session(tmp_path, srv, { max_turns: resumed ? 1 : 5 })
        return Effect.gen(function*() {
          if (resumed) {
            expect(yield* ran(h)).toBe(0)
            expect(meta(h).transcript_edit_pending).toBeTruthy()
            const config = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
            writeFileSync(join(h, "config.json"), JSON.stringify({ ...config, max_turns: 5 }))
          }
          expect(yield* ran(h)).toBe(0)
          expect(srv.requests.length).toBe(3)
          expect(meta(h).finish_summary).toBe("recovered")
          expect(meta(h).transcript_edit_pending).toBeFalsy()
          expect(parts(transcript(h)).some((p) => p.type === "unsupported_attachment")).toBe(false)
          expect(journal(h).filter((e) => e.kind === "transcript_revert").length).toBe(1)
          expect(dumps(srv.requests.at(-1)!.messages)).toContain("HTTP 422")
        }).pipe(Effect.provide(agent_layer(h, srv.client)))
      }),
    { discard: true }
  ))

it.effect("test_422_missing_tool_call_id_restores_last_accepted_transcript", () =>
  temporary((tmp_path) => {
    const additions = [{ role: "tool", content: "result without an id" }]
    const edit = { tool_calls: [["bash", { command: edit_command(additions) }]] as const }
    const rejection = "Failed to deserialize the JSON body into the target type: messages[121]: " +
      "missing field `tool_call_id` at line 1 column 153954"
    const srv = new FakeChat([edit, ["error", 422, { error: { message: rejection } }], { content: "recovered" }])
    const h = chat_session(tmp_path, srv, { max_turns: 5 })
    return Effect.gen(function*() {
      expect(yield* ran(h)).toBe(0)
      expect(srv.requests.length).toBe(3)
      expect(meta(h).finish_summary).toBe("recovered")
      expect(meta(h).transcript_edit_pending).toBeFalsy()
      expect(transcript(h).some((item) => item.role === "tool" && !item.tool_call_id)).toBe(false)
      expect(journal(h).filter((e) => e.kind === "transcript_revert").length).toBe(1)
      expect(dumps(srv.requests.at(-1)!.messages)).toContain("HTTP 422")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_422_recovery_is_bounded_and_unrelated_errors_do_not_revert", () =>
  Effect.forEach([
    ["tools[0]: missing field `name`", false],
    ["reasoning_effort: invalid value", false],
    ["messages[1].content: exceeds the service size limit", false],
    ["missing field `url`", false],
    ["messages[1]: unknown variant `input_text`, expected one of `text`, `image_url`, `file`", true],
    [MISSING_URL, true]
  ] as const, ([message, reverted]) =>
    temporary((tmp_path) => {
      const edit = { tool_calls: [["bash", { command: edit_command(messages(NATIVE)) }]] as const }
      const error = ["error", 422, { error: { message } }] as const
      const srv = new FakeChat([edit, error, error, error])
      const h = chat_session(tmp_path, srv, { max_turns: 5 })
      return Effect.gen(function*() {
        expect(yield* ran(h)).toBe(1)
        expect(srv.requests.length).toBe(reverted ? 3 : 2)
        expect(parts(transcript(h)).some((p) => dumps(p) === dumps(NATIVE))).toBe(!reverted)
        expect(journal(h).filter((e) => e.kind === "transcript_revert").length).toBe(reverted ? 1 : 0)
        expect(journal(h).some((e) => e.kind === "image_strip")).toBe(false)
      }).pipe(Effect.provide(agent_layer(h, srv.client)))
    }), { discard: true }))

it.effect("test_a_schema_error_naming_image_url_is_not_an_image_rejection", () =>
  temporary((tmp_path) => {
    const message = "Failed to deserialize the JSON body into the target type: messages[1]: unknown variant " +
      "`input_text`, expected one of `text`, `image_url`, `file`"
    const error = ["error", 422, { error: { message } }] as const
    const srv = new FakeChat([error, error, error])
    const h = chat_session(tmp_path, srv, { max_turns: 5 })
    return Effect.gen(function*() {
      const agent = yield* started(h, messages(NATIVE))
      expect(yield* agent.run()).toBe(1)
      expect(srv.requests.length).toBe(1)
      expect(parts(transcript(h))).toContainEqual(NATIVE)
      expect(journal(h).filter((e) => e.kind === "image_strip")).toEqual([])
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))
