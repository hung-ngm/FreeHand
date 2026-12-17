import { expect } from "@effect/vitest"
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { conversation, finish, message } from "./repositories.ts"
import { call, live_project as live, post, type Served } from "./web.ts"

const sid_of = (c: Controller) => c.dir.slice(c.dir.lastIndexOf("/") + 1)

const preview = (s: Served, c: Controller, n = 0) =>
  Effect.map(call(s, `/api/sessions/${sid_of(c)}/rewind-preview?n=${n}`), (got) => {
    expect(got.status).toBe(200)
    return got.data
  })

const files_of = (cwd: string): Record<string, string> =>
  Object.fromEntries(readdirSync(cwd).filter((n) => statSync(join(cwd, n)).isFile())
    .map((n) => [n, readFileSync(join(cwd, n), "latin1")]))

const write = (c: Controller, name: string, text: string) => writeFileSync(join(c.cwd, name), text)
const read = (c: Controller, name: string) => readFileSync(join(c.cwd, name), "utf8")

live("test_preview_lists_owned_files_and_counts_without_changing_anything", (s) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    write(c, "notes.md", "keep\nold\n")
    write(c, "removed.py", "restore me\n")
    write(c, "personal.txt", "before\n")
    const commit = yield* message(c, "Revise the files")
    write(c, "notes.md", "keep\nnew\n")
    unlinkSync(join(c.cwd, "removed.py"))
    write(c, "new.py", "created\n")
    yield* finish(c.snaps, commit)
    write(c, "personal.txt", "my later edit\n")
    const before = files_of(c.cwd)
    const checkpoints = yield* c.snaps.entries()
    const items = [...c.agent.items]
    const data = yield* preview(s, c)
    const files = Object.fromEntries((data.files as Array<Dict>).map((f) => [f.path, f]))
    expect(new Set(Object.keys(files))).toEqual(new Set(["notes.md", "removed.py", "new.py"]))
    expect([files["notes.md"]!.added, files["notes.md"]!.deleted]).toEqual([1, 1])
    expect(files["new.py"]!.status).toBe("A")
    expect(files["removed.py"]!.status).toBe("D")
    expect(files_of(c.cwd)).toEqual(before)
    expect(yield* c.snaps.entries()).toEqual(checkpoints)
    expect(c.agent.items).toEqual(items)
    const got = yield* post(s, `/api/sessions/${sid_of(c)}/rewind`, { n: 0, what: "both" })
    expect([got.status, got.data.files]).toEqual([200, 3])
    expect(read(c, "notes.md")).toBe("keep\nold\n")
    expect(read(c, "removed.py")).toBe("restore me\n")
    expect(existsSync(join(c.cwd, "new.py"))).toBe(false)
    expect(read(c, "personal.txt")).toBe("my later edit\n")
  }))

live("test_preview_uses_the_selected_message_not_just_the_latest_turn", (s) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    const first = yield* message(c, "First")
    write(c, "first.txt", "first\n")
    yield* finish(c.snaps, first)
    const second = yield* message(c, "Second")
    write(c, "second.txt", "second\n")
    yield* finish(c.snaps, second)
    const paths = (data: Dict) => new Set((data.files as Array<Dict>).map((f) => f.path))
    expect(paths(yield* preview(s, c, 0))).toEqual(new Set(["first.txt", "second.txt"]))
    expect(paths(yield* preview(s, c, 1))).toEqual(new Set(["second.txt"]))
    expect((yield* call(s, `/api/sessions/${sid_of(c)}/rewind-preview?n=2`)).status).toBe(409)
  }))

live("test_preview_conflict_still_allows_conversation_only", (s) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    const commit = yield* message(c, "Change a file")
    write(c, "changed.txt", "model edit\n")
    yield* finish(c.snaps, commit)
    write(c, "changed.txt", "my later edit\n")
    const data = yield* preview(s, c)
    expect((data.files as Array<Dict>).map((f) => [f.path, f.conflict])).toEqual([["changed.txt", true]])
    expect(data.off).toBeFalsy()
    const got = yield* post(s, `/api/sessions/${sid_of(c)}/rewind`, { n: 0, what: "conversation" })
    expect(got.status).toBe(200)
    expect(read(c, "changed.txt")).toBe("my later edit\n")
  }))

live("test_a_conflict_stops_the_rewind_until_forced_and_the_change_can_be_put_back", (s) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    write(c, "changed.txt", "start\n")
    yield* message(c, "Before")
    const commit = yield* message(c, "Change a file")
    write(c, "changed.txt", "model edit\n")
    yield* finish(c.snaps, commit)
    write(c, "changed.txt", "my later edit\n")
    const at = `/api/sessions/${sid_of(c)}`
    let got = yield* post(s, at + "/rewind", { n: 1, what: "code" })
    expect(got.status).toBe(409)
    expect(String(got.data.error)).toContain("changed after the agent edited it")
    expect(read(c, "changed.txt")).toBe("my later edit\n")
    expect((yield* post(s, at + "/put-back")).status).toBe(409)
    got = yield* post(s, at + "/rewind", { n: 1, what: "code", force: true })
    expect([got.status, got.data.overwritten]).toEqual([200, ["changed.txt"]])
    expect(read(c, "changed.txt")).toBe("start\n")
    got = yield* post(s, at + "/put-back")
    expect(got.status).toBe(200)
    expect((got.data.files as Array<Dict>).map((f) => f.path)).toEqual(["changed.txt"])
    expect(read(c, "changed.txt")).toBe("my later edit\n")
    expect(c.agent.notes.at(-1)).toContain("put back their own changes to these files: changed.txt")
  }))

live("test_preview_reports_missing_unfinished_and_busy_checkpoints", (s) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    const commit = yield* message(c, "Change a file")
    write(c, "changed.txt", "edit\n")
    expect(String((yield* preview(s, c)).off)).toContain("no recorded turn end")
    c._last_snap = Deferred.makeUnsafe<void>()
    expect(String((yield* preview(s, c)).off)).toContain("still being saved")
    yield* Deferred.succeed(c._last_snap, undefined)
    yield* finish(c.snaps, commit)
    const other = yield* conversation(s)
    other.busy = true
    const data = yield* preview(s, c)
    expect(data.files).toEqual([])
    expect(String(data.off)).toContain("Another conversation")
    other.busy = false
    yield* c.save_messages([])
    expect(String((yield* preview(s, c)).off)).toContain("No saved file checkpoint")
  }))
