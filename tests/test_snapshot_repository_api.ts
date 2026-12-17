import { describe, expect } from "@effect/vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { advance, contents, conversation, message, repository } from "./repositories.ts"
import { call, live_project as live, post, type Served } from "./web.ts"

const sid_of = (c: Controller) => c.dir.slice(c.dir.lastIndexOf("/") + 1)

const nested_turn = (s: Served) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    writeFileSync(join(c.cwd, "homepage.html"), "<h1>Original homepage</h1>\n")
    repository(join(c.cwd, "tools", "helper"))
    const commit = yield* message(c, "Update the homepage and commit changes in tools/helper")
    writeFileSync(join(c.cwd, "homepage.html"), "<h1>Updated homepage</h1>\n")
    advance(join(c.cwd, "tools", "helper"))
    const changes = yield* c.snaps.diff(commit, null, 0)
    yield* c.snaps.finish(commit, String(changes.to))
    yield* c.agent.journal("changes", { files: changes.files, commit, to: changes.to })
    yield* c.mine()
    return c
  })

describe("test_restore_api_reports_the_protected_path_without_partial_changes", () => {
  const cases: Array<readonly [string, Dict]> = [
    ["undo", {}],
    ["rewind", { n: 0, what: "both" }],
    ["revert-files", { paths: ["homepage.html", "tools/helper"] }]
  ]
  for (const [route, body] of cases) {
    live(route, (s) =>
      Effect.gen(function*() {
        const c = yield* nested_turn(s)
        const before = contents(c.cwd)
        const entries = yield* c.snaps.entries()
        const messages = yield* c.messages()
        const transcript = [...c.agent.items]
        const notes = [...c.agent.notes]
        const got = yield* post(s, `/api/sessions/${sid_of(c)}/${route}`, body)
        expect(got.status).toBe(409)
        expect(String(got.data.error)).toContain("nested Git repository at tools/helper")
        expect(String(got.data.error)).toContain("No files were changed; checkpoints were kept")
        expect(String(got.data.error)).not.toContain("could not be read")
        expect(contents(c.cwd)).toEqual(before)
        expect(yield* c.snaps.entries()).toEqual(entries)
        expect(yield* c.messages()).toEqual(messages)
        expect(c.agent.items).toEqual(transcript)
        expect(c.agent.notes).toEqual(notes)
        expect(c.agent.meta.model_calls).toBe(0)
      }))
  }
})

live("test_rewind_preview_disables_file_restore_but_conversation_only_still_works", (s) =>
  Effect.gen(function*() {
    const c = yield* nested_turn(s)
    const before = contents(c.cwd)
    const entries = yield* c.snaps.entries()
    let got = yield* call(s, `/api/sessions/${sid_of(c)}/rewind-preview?n=0`)
    expect([got.status, got.data.files]).toEqual([200, []])
    expect(String(got.data.off)).toContain("nested Git repository at tools/helper")
    expect(contents(c.cwd)).toEqual(before)
    expect(yield* c.snaps.entries()).toEqual(entries)
    got = yield* post(s, `/api/sessions/${sid_of(c)}/rewind`, { n: 0, what: "conversation" })
    expect([got.status, got.data.conversation, got.data.files]).toEqual([200, true, 0])
    expect(contents(c.cwd)).toEqual(before)
    expect(yield* c.snaps.entries()).toEqual(entries)
  }))

live("test_selective_restore_still_works_after_a_blocked_undo", (s) =>
  Effect.gen(function*() {
    const c = yield* nested_turn(s)
    expect((yield* post(s, `/api/sessions/${sid_of(c)}/undo`)).status).toBe(409)
    const before = contents(join(c.cwd, "tools"))
    const entries = yield* c.snaps.entries()
    const got = yield* post(s, `/api/sessions/${sid_of(c)}/revert-files`, { paths: ["homepage.html"] })
    expect([got.status, got.data.files]).toEqual([200, [{ status: "M", path: "homepage.html" }]])
    expect(readFileSync(join(c.cwd, "homepage.html"), "utf8")).toBe("<h1>Original homepage</h1>\n")
    expect(contents(join(c.cwd, "tools"))).toEqual(before)
    expect(yield* c.snaps.entries()).toEqual(entries)
  }))
