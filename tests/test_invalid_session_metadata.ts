import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const BAD: Array<[string, unknown]> = [["None", null], ["list", []], ["broken", "broken"], ["42", 42]]

const saved = (tmp_path: string, title: string | null = null) =>
  Effect.gen(function*() {
    const d = yield* session.create(tmp_path, { interactive: true })
    if (title !== null) yield* session.set_title(d, title)
    writeFileSync(join(d, "messages.json"), '[{"time": 1, "text": "hello"}]')
    return d
  })

describe("test_invalid_session_record_is_skipped_without_hiding_healthy_sessions", () => {
  for (const [name, bad] of BAD) {
    it.effect(name, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const healthy = yield* saved(tmp_path, "Healthy")
          const broken = join(yield* session.sessions_dir, "broken")
          mkdirSync(broken)
          writeFileSync(join(broken, "session.json"), JSON.stringify(bad))
          expect((yield* session.all_sessions).map((item) => item.id)).toEqual([basename(healthy)])
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

describe("test_invalid_runtime_metadata_keeps_the_session_available", () => {
  for (const [name, bad] of BAD) {
    it.effect(name, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const d = yield* saved(tmp_path, "Saved")
          mkdirSync(join(d, ".state"), { recursive: true })
          writeFileSync(join(d, ".state", "meta.json"), JSON.stringify(bad))
          const item = yield* session.info(d)
          expect(item.title).toBe("Saved")
          expect(item.meta).toEqual({})
          expect(item.has_messages).toBe(true)
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

it.effect("test_bare_list_transcript_keeps_title_and_forks", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const d = yield* saved(tmp_path)
      writeFileSync(join(d, "transcript.json"), JSON.stringify([{ role: "user", content: "hello from a bare list" }]))
      expect(yield* session.first_user_text(d)).toBe("hello from a bare list")
      const rows = yield* session.all_sessions
      expect(rows.map((r) => r.id)).toEqual([basename(d)])
      expect(rows[0]!.title).toBe("hello from a bare list")
      const branch = yield* session.fork(d)
      expect(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8"))).toEqual({
        items: [{ role: "user", content: "hello from a bare list" }]
      })
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_malformed_transcript_shape_does_not_crash_listing_or_fork", () => {
  const cases: Array<[string, unknown]> = [
    ["None", null],
    ["items-number", { items: 5 }],
    ["items-of-numbers", { items: [1] }],
    ["content-number", [{ role: "user", content: 123 }]]
  ]
  for (const [name, bad] of cases) {
    it.effect(name, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const d = yield* saved(tmp_path)
          writeFileSync(join(d, "transcript.json"), JSON.stringify(bad))
          expect(yield* session.first_user_text(d)).toBe("")
          const rows = yield* session.all_sessions
          expect(rows.map((r) => r.id)).toEqual([basename(d)])
          expect(rows[0]!.title).toBe("")
          const branch = yield* session.fork(d)
          const items = Array.isArray(bad) ? [{ role: "user", content: 123 }] : []
          expect(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8"))).toEqual({ items })
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})
