import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import * as session from "../src/freehand/session.ts"
import { cli_layer, type CliServices, in_tmp } from "./headless.ts"

const saved_session = (cwd: string, content: unknown) =>
  Effect.gen(function*() {
    const saved = yield* session.create(cwd, { interactive: true })
    writeFileSync(join(saved, "messages.json"), '[{"time": 1, "text": "hello"}]')
    writeFileSync(join(saved, "transcript.json"), JSON.stringify({ items: [{ role: "user", content }] }))
    return saved
  })

const in_home = (name: string, use: (tmp_path: string) => Effect.Effect<void, unknown, CliServices>) =>
  it.effect(name, () => in_tmp((tmp_path) => use(tmp_path).pipe(Effect.provide(cli_layer(tmp_path)))))

describe("test_non_string_text_parts_are_ignored", () => {
  const bad: Array<[string, unknown]> = [["null", null], ["number", 42], ["bool", false], ["list", []], ["object", {}]]
  for (const with_valid_text of [false, true]) {
    for (const [name, bad_text] of bad) {
      in_home(`${name}-${with_valid_text ? "mixed-text" : "no-valid-text"}`, (tmp_path) =>
        Effect.gen(function*() {
          let content: Array<unknown> = [{ type: "text", text: bad_text }]
          if (with_valid_text) {
            content = [{ type: "text", text: "Hello " }, ...content, { type: "text", text: "world\nNext line" }]
          }
          const saved = yield* saved_session(tmp_path, content)
          const before = readFileSync(join(saved, "transcript.json"))
          expect(yield* session.first_user_text(saved)).toBe(with_valid_text ? "Hello world" : "")
          expect(readFileSync(join(saved, "transcript.json"))).toEqual(before)
        }))
    }
  }
})

describe("test_context_only_first_message_has_no_title", () => {
  const cases: Array<[string, unknown]> = [
    ["string", "<context>demo</context>"],
    ["trailing-whitespace", "<context>demo</context> \n\t"],
    ["parts", [{ type: "input_text", text: "<context>demo</context>" }]],
    ["parts-with-image", [
      { type: "text", text: "<context>demo</context>\n" },
      { type: "image_url", image_url: { url: "https://example.invalid/demo.png" } }
    ]]
  ]
  for (const [name, content] of cases) {
    in_home(name, (tmp_path) =>
      Effect.gen(function*() {
        expect(yield* session.first_user_text(yield* saved_session(tmp_path, content))).toBe("")
      }))
  }
})

describe("test_readable_first_message_titles_are_unchanged", () => {
  const cases: Array<[unknown, string]> = [
    ["First line\nSecond line", "First line"],
    ["<context>demo</context>\n  你好\nSecond line", "你好"],
    [[{ text: "<context>demo</context>\nHello " }, null, 7, {}, { text: "world" }], "Hello world"],
    [" \n\t", ""],
    [[], ""]
  ]
  cases.forEach(([content, expected], i) =>
    in_home(`case-${i}`, (tmp_path) =>
      Effect.gen(function*() {
        expect(yield* session.first_user_text(yield* saved_session(tmp_path, content))).toBe(expected)
      }))
  )
})

describe("test_edge_case_title_keeps_other_projects_listed_and_forks_without_changing_history", () => {
  const cases: Array<[string, unknown, string]> = [
    ["null-text", [{ text: null }], ""],
    ["mixed-text", [{ text: 42 }, { text: "Readable title" }], "Readable title"],
    ["context-string", "<context>demo</context>", ""],
    ["context-parts", [{ text: "<context>demo</context>\n" }], ""]
  ]
  for (const [name, content, expected] of cases) {
    in_home(name, (tmp_path) =>
      Effect.gen(function*() {
        const healthy_project = join(tmp_path, "healthy")
        const other_project = join(tmp_path, "other")
        mkdirSync(healthy_project)
        mkdirSync(other_project)
        const healthy = yield* saved_session(healthy_project, "Healthy")
        const saved = yield* saved_session(other_project, content)
        const before = readFileSync(join(saved, "transcript.json"))

        const rows = new Map((yield* session.all_sessions).map((row) => [row.id, row]))
        expect(new Set(rows.keys())).toEqual(new Set([basename(healthy), basename(saved)]))
        expect(rows.get(basename(healthy))!.title).toBe("Healthy")
        expect(rows.get(basename(saved))!.title).toBe(expected)
        expect((yield* session.for_cwd(healthy_project)).map((row) => row.id)).toEqual([basename(healthy)])

        const branch = yield* session.fork(saved)
        expect(branch).not.toBe(saved)
        expect((yield* session.info(branch)).title).toBe(`${expected || "Untitled"} (branch)`)
        expect(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8")))
          .toEqual(JSON.parse(before.toString("utf8")))
        expect(readFileSync(join(saved, "transcript.json"))).toEqual(before)
      }))
  }
})
