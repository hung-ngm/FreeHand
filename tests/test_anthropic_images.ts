import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import { Agent, type AgentServices } from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, py_repr } from "../src/freehand/runtime/pycompat.ts"
import { type AnthropicEntry, FakeAnthropic, text, thinking, tool_use } from "./fake_providers.ts"
import { agent_layer, make_session, meta, transcript } from "./fakes.ts"

const PNG = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII=",
  "base64"
))
const MISSING_SOURCE =
  "Failed to deserialize the JSON body into the target type: messages[1].content: missing field `source`"
const ANTHROPIC_KEY = { FH_ANTHROPIC_KEY: "test-key" }

const latin1 = (text: string) => Uint8Array.from([...text], (char) => char.charCodeAt(0))
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64")
const copy = <A>(value: A): A => structuredClone(value)

const temporary = <A, E, R>(use: (tmp_path: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-anthropic-images-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const messages = (block: unknown, nested = false): Array<Dict> => {
  if (nested) {
    return [
      { role: "assistant", content: [tool_use("bash", 99, { command: "true" })] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_bash_99", content: [text("Keep this result."), block] }]
      }
    ]
  }
  return [{ role: "user", content: [text("Keep this message."), block] }]
}

const blocks = (items: ReadonlyArray<Dict>): Array<Dict> =>
  items.flatMap((item) => (Array.isArray(item.content) ? item.content as Array<Dict> : [])).flatMap((b) =>
    b.type === "tool_result" && Array.isArray(b.content) ? b.content as Array<Dict> : [b]
  )

const params = (items: Array<Dict>, workdir: string) =>
  Effect.map(
    new providers.Anthropic().params({ items, cfg: { model: "claude-opus-5-5", workdir }, prompt: "test", tools: [] }),
    (sent) => sent.messages as Array<Dict>
  )

const last_block = (items: Array<Dict>, workdir: string) =>
  Effect.map(params(items, workdir), (sent) => blocks(sent).at(-1)!)

const anthropic_session = (tmp_path: string, url: string) =>
  make_session(tmp_path, url, {
    provider: "anthropic",
    model: "claude-opus-5-5",
    api_key_env: "FH_ANTHROPIC_KEY",
    max_turns: 5
  })

const started = (h: string, additions: ReadonlyArray<Dict> | null) =>
  Effect.gen(function*() {
    const agent = yield* Agent.make(h)
    yield* agent.start()
    if (additions === null) return agent
    agent.items.push(...copy(additions))
    yield* agent.save_transcript()
    yield* agent.save_meta()
    return agent
  })

const with_key = <A, E>(h: string, srv: FakeAnthropic, effect: Effect.Effect<A, E, AgentServices>) =>
  effect.pipe(Effect.provide(agent_layer(h, srv.client, ANTHROPIC_KEY)))

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Dict)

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

const read_denied = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(Effect.service(FileSystem.FileSystem), (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      open: (path) =>
        Effect.fail(PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "open",
          pathOrDescriptor: path,
          cause: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", errno: -13, path })
        }))
    }))
).pipe(Layer.provide(BunFileSystem.layer))

const no_reads = FileSystem.layerNoop({
  stat: () => Effect.die("Native images and tool arguments must not read local files"),
  open: () => Effect.die("Native images and tool arguments must not read local files"),
  readFile: () => Effect.die("Native images and tool arguments must not read local files")
})

const IMAGES = [
  [PNG, "image/png"],
  [latin1("\xff\xd8\xff\xe0test"), "image/jpeg"],
  [latin1("GIF87atest"), "image/gif"],
  [latin1("GIF89atest"), "image/gif"],
  [latin1("RIFF\x00\x00\x00\x00WEBPtest"), "image/webp"]
] as const

it.effect("test_path_images_are_sniffed_and_materialized_without_editing_items", () =>
  Effect.forEach(
    [false, true].flatMap((nested) =>
      IMAGES.flatMap((image) => [false, true].map((relative) => [nested, image, relative] as const))
    ),
    ([nested, [data, mime], relative]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const path = join(tmp_path, "wrong-extension.txt")
          writeFileSync(path, data)
          const raw = relative ? "wrong-extension.txt" : path
          const items = messages({ type: "image", path: raw, cache_control: { type: "ephemeral" } }, nested)
          const original = copy(items)
          const sent = yield* params(items, tmp_path)
          expect(blocks(sent).at(-1)).toEqual({
            type: "image",
            source: { type: "base64", media_type: mime, data: b64(data) },
            cache_control: { type: "ephemeral" }
          })
          expect(items).toEqual(original)
          expect(yield* params(items, tmp_path)).toEqual(sent)
        })
      ),
    { discard: true }
  ).pipe(Effect.provide(BunFileSystem.layer)))

const MALFORMED: ReadonlyArray<unknown> = [
  null,
  {},
  [],
  "invalid",
  { type: "base64" },
  { type: "base64", media_type: "image/png", data: "" },
  { type: "base64", media_type: "image/png", data: 42 },
  { type: "base64", media_type: "image/svg+xml", data: "AAAA" },
  { type: "url" },
  { type: "url", url: "" },
  { type: "url", url: 42 }
]

it.effect("test_malformed_sources_are_converted_or_replaced", () =>
  Effect.forEach(
    MALFORMED.flatMap((source) => [false, true].map((has_path) => [source, has_path] as const)),
    ([source, has_path]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const path = join(tmp_path, "image.png")
          writeFileSync(path, PNG)
          const items = messages({ type: "image", source, ...(has_path ? { path } : {}) }, true)
          const original = copy(items)
          const sent = yield* last_block(items, tmp_path)
          if (has_path) {
            expect(sent.source).toEqual({ type: "base64", media_type: "image/png", data: b64(PNG) })
            expect(Object.hasOwn(sent, "path")).toBe(false)
          } else {
            expect(sent.type).toBe("text")
            expect(String(sent.text)).toMatch(/^\[harness\] image not sent:/)
            expect(String(sent.text)).toContain("source")
            expect(String(sent.text)).toContain("path")
          }
          expect(items).toEqual(original)
        })
      ),
    { discard: true }
  ).pipe(Effect.provide(BunFileSystem.layer)))

const UNUSABLE = [
  ["missing", "does not exist"],
  ["directory", "not a regular file"],
  ["nonimage", "not a supported"],
  ["empty", "not a supported"],
  ["bad-path", "no local image path"],
  ["nul-path", "NUL"]
] as const

it.effect("test_unusable_paths_become_explanatory_text", () =>
  Effect.forEach(
    [false, true].flatMap((nested) => UNUSABLE.map(([kind, reason]) => [nested, kind, reason] as const)),
    ([nested, kind, reason]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const path = join(tmp_path, "image.png")
          if (kind === "directory") mkdirSync(path)
          else if (kind === "nonimage") writeFileSync(path, "not an image")
          else if (kind === "empty") writeFileSync(path, "")
          const raw = kind === "bad-path" ? [] : kind === "nul-path" ? "\x00" : path
          const items = messages({ type: "image", path: raw, cache_control: { type: "ephemeral" } }, nested)
          const original = copy(items)
          const sent = yield* last_block(items, tmp_path)
          expect(sent.type).toBe("text")
          expect(String(sent.text)).toMatch(/^\[harness\] image not sent:/)
          expect(String(sent.text)).toContain(reason)
          expect(sent.cache_control).toEqual({ type: "ephemeral" })
          expect(items).toEqual(original)
        })
      ),
    { discard: true }
  ).pipe(Effect.provide(BunFileSystem.layer)))

it.effect("test_unreadable_image_is_a_note_not_an_exception", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const path = join(tmp_path, "image.png")
      writeFileSync(path, PNG)
      const sent = yield* last_block(messages({ type: "image", path }), tmp_path)
      expect(sent.type).toBe("text")
      expect(String(sent.text)).toContain("Permission denied")
    }).pipe(Effect.provide(read_denied))
  ))

it.effect("test_native_sources_and_unrelated_blocks_are_unchanged", () =>
  Effect.forEach([
    { type: "base64", media_type: "image/png", data: b64(PNG) },
    { type: "url", url: "https://example.invalid/image.png" }
  ], (source) =>
    temporary((tmp_path) =>
      Effect.gen(function*() {
        const items = messages({ type: "image", source, cache_control: { type: "ephemeral" } }, true)
        const call = items[0]!.content as Array<Dict>
        call.unshift(thinking("Keep this reasoning.", "valid-signature"))
        ;(call.at(-1)!.input as Dict).example = { type: "image", path: "tool-input-not-an-attachment.png" }
        items.push({ role: "user", content: "Keep this string." })
        ;((items.at(-2)!.content as Array<Dict>)[0]!).is_error = true
        const original = copy(items)
        expect(yield* params(items, tmp_path)).toEqual(original)
        expect(items).toEqual(original)
      })
    ), { discard: true }).pipe(Effect.provide(no_reads)))

it.effect("test_strict_gateway_accepts_path_images_without_rewriting_transcript", () =>
  Effect.forEach(
    [false, true].flatMap((nested) =>
      [false, true].flatMap((readable) => [false, true].map((edited) => [nested, readable, edited] as const))
    ),
    ([nested, readable, edited]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const path = join(tmp_path, "image.png")
          if (readable) writeFileSync(path, PNG)
          const additions = messages({ type: "image", path }, nested)
          const strict = (body: Dict): AnthropicEntry =>
            blocks(body.messages as Array<Dict>).some((b) => b.type === "image" && !Object.hasOwn(b, "source"))
              ? ["error", 422, { error: { message: MISSING_SOURCE } }]
              : [text("accepted")]
          const srv = new FakeAnthropic([
            ...(edited ? [[tool_use("bash", 1, { command: edit_command(additions) })]] : []),
            strict
          ])
          const h = anthropic_session(tmp_path, srv.url)
          const code = yield* with_key(h, srv, Effect.gen(function*() {
            const agent = yield* started(h, edited ? null : additions)
            return yield* (edited ? agent : yield* Agent.make(h)).run()
          }))
          expect(code).toBe(0)
          expect(srv.requests.length).toBe(edited ? 2 : 1)
          expect(meta(h).finish_summary).toBe("accepted")
          const sent = blocks(srv.requests.at(-1)!.messages as Array<Dict>)
          if (readable) {
            const images = sent.filter((b) => b.type === "image")
            expect(images.length).toBe(1)
            expect(Buffer.from(String((images[0]!.source as Dict).data), "base64")).toEqual(Buffer.from(PNG))
          } else {
            expect(sent.some((b) => b.type === "image")).toBe(false)
            expect(sent.some((b) => String(b.text ?? "").includes("does not exist"))).toBe(true)
          }
          expect(blocks(transcript(h))).toContainEqual({ type: "image", path })
        })
      ),
    { discard: true }
  ))

it.effect("test_image_rejection_is_stripped_and_retried", () =>
  Effect.forEach(
    [400, 422].flatMap((status) => [false, true].map((nested) => [status, nested] as const)),
    ([status, nested]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const srv = new FakeAnthropic([["error", status, { error: { message: "invalid image data" } }], [
            text("recovered")
          ]])
          const h = anthropic_session(tmp_path, srv.url)
          const source = { type: "base64", media_type: "image/png", data: "invalid-payload" }
          const invalid = { type: "image", source }
          expect(yield* with_key(h, srv, Effect.flatMap(started(h, messages(invalid, nested)), (a) => a.run()))).toBe(0)
          expect(srv.requests.length).toBe(2)
          expect(meta(h).finish_summary).toBe("recovered")
          expect(blocks(srv.requests[0]!.messages as Array<Dict>).some((b) => b.type === "image")).toBe(true)
          expect(blocks(srv.requests[1]!.messages as Array<Dict>).some((b) => b.type === "image")).toBe(false)
          expect(blocks(transcript(h)).some((b) => b.type === "image")).toBe(false)
          expect(dumps(srv.requests[1]!.messages)).toContain(`HTTP ${status}`)
          expect(journal(h).filter((item) => item.kind === "image_strip").length).toBe(1)
        })
      ),
    { discard: true }
  ))

it.effect("test_recovery_does_not_loop_or_strip_images_for_unrelated_422", () =>
  Effect.forEach(
    ["invalid image data", "tools[0]: missing field `name`", MISSING_SOURCE].flatMap((message) =>
      [false, true].map((has_image) => [message, has_image] as const)
    ),
    ([message, has_image]) =>
      temporary((tmp_path) =>
        Effect.gen(function*() {
          const error = ["error", 422, { error: { message } }] as const
          const srv = new FakeAnthropic([error, error, error])
          const h = anthropic_session(tmp_path, srv.url)
          const image = { type: "image", source: { type: "url", url: "https://example.invalid/image.png" } }
          const additions = has_image ? messages(image) : null
          expect(yield* with_key(h, srv, Effect.flatMap(started(h, additions), (agent) => agent.run()))).toBe(1)
          const stripped = has_image && message === "invalid image data"
          expect(srv.requests.length).toBe(stripped ? 2 : 1)
          expect(meta(h).status).toBe("error")
          expect(blocks(transcript(h)).some((b) => b.type === "image")).toBe(has_image && !stripped)
        })
      ),
    { discard: true }
  ))
