import { expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as auth from "../src/freehand/runtime/auth.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { SnapshotError } from "../src/freehand/snapshots.ts"
import * as workbench_state from "../src/freehand/workbench_state.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { bench_get as get, bench_post, call, create, git, post, type Served, start } from "./web.ts"

const client = (body: (s: Served, tmp_path: string) => Effect.Effect<void, unknown, any>) => () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd, { recursive: true })
      yield* session.set_trust(cwd, true)
      yield* body(yield* start(cwd), tmp_path)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  )

const read = (path: string) => readFileSync(path, "utf8")

it.live("test_state_survives_server_ports_and_merges_separate_drafts", client((s, tmp_path) =>
  Effect.gen(function*() {
    const changes = (value: Dict) => bench_post(s, "state", null, { changes: value })
    expect((yield* changes({ "freehand.drafts": { a: "first" }, "freehand.sideWidth": "333" })).status).toBe(200)
    expect((yield* changes({ "freehand.drafts": { b: "second" } })).status).toBe(200)
    expect((yield* changes({ "freehand.drafts": { a: "new" } })).status).toBe(200)
    const another = join(tmp_path, "another")
    mkdirSync(another)
    const other = yield* start(another)
    const data = (yield* get(other, "state")).data
    expect(JSON.parse(String(data["freehand.drafts"]))).toEqual({ a: "new", b: "second" })
    expect(data["freehand.sideWidth"]).toBe("333")
    expect(s.base).not.toBe(other.base)
    expect((yield* call(other, "/api/workbench/state", { token: false })).status).toBe(403)
    expect((yield* call(other, "/api/workbench/state", { body: { changes: {} }, headers: { Origin: "https://bad.test" } }))
      .status).toBe(403)
    expect((yield* bench_post(other, "state", null, { changes: { "not-a-preference": "x" } })).status).toBe(400)
    expect(statSync(join(yield* auth.home, "workbench.sqlite3")).mode & 0o777).toBe(0o600)
    expect((yield* changes({ "freehand.drafts": { a: null } })).status).toBe(200)
    expect(JSON.parse(String((yield* get(s, "state")).data["freehand.drafts"]))).toEqual({ b: "second" })
  })))

it.live("test_export_and_project_promotion_preserve_old_context", client((s, tmp_path) =>
  Effect.gen(function*() {
    const sid = yield* create(s, true)
    const c = yield* s.hub.controller(sid)
    writeFileSync(join(c.cwd, "a.txt"), "hello")
    const old_cfg = readFileSync(join(c.dir, "config.json"))
    yield* c.agent.save_transcript()
    const old_transcript = readFileSync(join(c.dir, "transcript.json"))
    const target = join(tmp_path, "copy.txt")
    expect((yield* bench_post(s, "save-as", sid, { path: "a.txt", destination: target })).status).toBe(200)
    expect(read(target)).toBe("hello")
    expect((yield* bench_post(s, "save-as", sid, { path: "a.txt", destination: target })).status).toBe(409)
    const project = join(tmp_path, "promoted")
    expect((yield* bench_post(s, "promote", sid, { destination: project })).status).toBe(200)
    expect(read(join(project, "a.txt"))).toBe("hello")
    expect(existsSync(join(c.cwd, "a.txt"))).toBe(true)
    expect(readFileSync(join(c.dir, "config.json"))).toEqual(old_cfg)
    expect(readFileSync(join(c.dir, "transcript.json"))).toEqual(old_transcript)
    expect(yield* session.trust(project)).toBe(null)
  })))

it.live("test_git_operations_and_isolated_worktree", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const cwd = s.hub.cwd
    git(cwd, "init", "-b", "main")
    writeFileSync(join(cwd, "a space.txt"), "first\n")
    expect((yield* bench_post(s, "git", sid, { action: "stage", paths: ["a space.txt"] })).status).toBe(200)
    expect(((yield* get(s, "git", sid)).data.files as Array<Dict>)[0]!.index).toBe("A")
    expect((yield* bench_post(s, "git", sid, { action: "unstage", paths: ["a space.txt"] })).status).toBe(200)
    expect(((yield* get(s, "git", sid)).data.files as Array<Dict>)[0]!.index).toBe("?")
    git(cwd, "add", ".")
    git(cwd, "commit", "-m", "initial")
    writeFileSync(join(cwd, "a space.txt"), "second\n")
    const diff = (yield* get(s, "git-diff", sid, { path: "a space.txt" })).data
    expect(String(diff.patch)).toContain("+second")
    expect(String(diff.patch)).toContain("-first")
    expect((yield* bench_post(s, "git", sid, { action: "discard", paths: ["a space.txt"] })).status).toBe(400)
    expect((yield* bench_post(s, "git", sid, { action: "discard", paths: ["a space.txt"], confirm: true })).status)
      .toBe(200)
    expect(read(join(cwd, "a space.txt"))).toBe("first\n")
    expect((yield* bench_post(s, "git", sid, { action: "stage", paths: ["../outside"] })).status).toBe(403)
    const made = yield* bench_post(s, "git", sid, { action: "worktree-add", branch: "task-isolated" })
    expect(made.status).toBe(200)
    const path = String(made.data.path)
    expect(statSync(path).isDirectory()).toBe(true)
    expect(path).not.toBe(cwd)
    writeFileSync(join(path, "a space.txt"), "isolated\n")
    expect(read(join(cwd, "a space.txt"))).toBe("first\n")
    expect((yield* bench_post(s, "git", sid, { action: "worktree-remove", path, confirm: true })).status).toBe(409)
    git(path, "restore", "a space.txt")
    expect((yield* bench_post(s, "git", sid, { action: "worktree-remove", path, confirm: true })).status).toBe(200)
    expect(existsSync(path)).toBe(false)
  })))

it.live("test_safe_undo_preserves_other_files_and_refuses_same_file_edit", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const c = yield* s.hub.controller(sid)
    const file = join(c.cwd, "mine.txt")
    writeFileSync(file, "before")
    let commit = yield* c.snaps.checkpoint("turn A")
    writeFileSync(file, "after A")
    yield* c.report_changes(commit)
    writeFileSync(join(c.cwd, "external.txt"), "not the model")
    expect((yield* post(s, `/api/sessions/${sid}/undo`)).status).toBe(200)
    expect(read(file)).toBe("before")
    expect(read(join(c.cwd, "external.txt"))).toBe("not the model")
    commit = yield* c.snaps.checkpoint("another A")
    writeFileSync(file, "A")
    yield* c.report_changes(commit)
    writeFileSync(file, "later editor")
    const got = yield* post(s, `/api/sessions/${sid}/undo`)
    expect(got.status).toBe(409)
    expect(String(got.data.error)).toContain("changed after")
    expect(read(file)).toBe("later editor")
  })))

it.live("test_safe_undo_refuses_ambiguous_overlapping_turns", client((s) =>
  Effect.gen(function*() {
    const a = yield* s.hub.controller(yield* create(s))
    const b = yield* s.hub.controller(yield* create(s))
    const ca = yield* a.snaps.checkpoint("A start")
    const cb = yield* b.snaps.checkpoint("B start")
    writeFileSync(join(a.cwd, "shared.txt"), "overlap")
    yield* b.report_changes(cb)
    yield* a.report_changes(ca)
    const undone = yield* Effect.exit(a.snaps.undo())
    expect(Exit.isFailure(undone)).toBe(true)
    if (Exit.isFailure(undone)) {
      const error = undone.cause.reasons.find((r) => r._tag === "Fail")
      expect(error && error._tag === "Fail" && error.error instanceof SnapshotError).toBe(true)
      expect(JSON.stringify(undone.cause)).toContain("overlapped")
    }
    expect(read(join(a.cwd, "shared.txt"))).toBe("overlap")
  })))

it.effect("test_out_of_order_unload_writes_cannot_replace_newer_draft", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const drafts = Effect.map(workbench_state.read, (data) => JSON.parse(String(data["freehand.drafts"])))
      yield* workbench_state.patch({ "freehand.drafts": { A: "new" } }, "tab", 2)
      yield* workbench_state.patch({ "freehand.drafts": { A: "old", B: "other" } }, "tab", 1)
      expect(yield* drafts).toEqual({ A: "new", B: "other" })
      yield* workbench_state.patch({ "freehand.drafts": { A: null } }, "tab", 3)
      yield* workbench_state.patch({ "freehand.drafts": { A: "new" } }, "tab", 2)
      expect(yield* drafts).toEqual({ B: "other" })
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_explicit_project_move_leaves_original_context_and_empty_folder", client((s, tmp_path) =>
  Effect.gen(function*() {
    const sid = yield* create(s, true)
    const c = yield* s.hub.controller(sid)
    writeFileSync(join(c.cwd, "a.txt"), "move me")
    const destination = join(tmp_path, "moved-project")
    expect((yield* bench_post(s, "promote", sid, { destination, move: true })).status).toBe(400)
    const got = yield* bench_post(s, "promote", sid, { destination, move: true, confirm: true })
    expect(got.status).toBe(200)
    expect(got.data.original_kept).toBe(false)
    expect(read(join(destination, "a.txt"))).toBe("move me")
    expect(statSync(c.cwd).isDirectory()).toBe(true)
    expect(readdirSync(c.cwd)).toEqual([])
    expect((yield* session.info(c.dir)).cwd).toBe(c.cwd)
  })))

it.live("test_legacy_or_unfinished_undo_is_not_assumed_to_be_this_sessions_work", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const c = yield* s.hub.controller(sid)
    yield* c.snaps.checkpoint("no recorded turn end")
    writeFileSync(join(c.cwd, "external.txt"), "unknown authorship")
    const got = yield* post(s, `/api/sessions/${sid}/undo`)
    expect(got.status).toBe(409)
    expect(String(got.data.error)).toContain("authorship")
    expect(read(join(c.cwd, "external.txt"))).toBe("unknown authorship")
  })))

it.live("test_git_commit_branch_remote_configuration_and_history", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const cwd = s.hub.cwd
    git(cwd, "init", "-b", "main")
    git(cwd, "config", "user.name", "Workbench test")
    git(cwd, "config", "user.email", "workbench@example.invalid")
    git(cwd, "config", "commit.gpgsign", "false")
    git(cwd, "config", "core.hooksPath", join(cwd, "no-hooks"))
    writeFileSync(join(cwd, "note.txt"), "hello\n")
    const act = (data: Dict) => Effect.map(bench_post(s, "git", sid, data), (got) => got.status)
    expect(yield* act({ action: "stage", paths: ["note.txt"] })).toBe(200)
    expect(yield* act({ action: "commit", message: "Workbench commit" })).toBe(200)
    const state = (yield* get(s, "git", sid)).data
    const sha = String(state.log).split("\t")[0]!
    expect(String((yield* get(s, "git-commit", sid, { commit: sha })).data.patch)).toContain("+hello")
    expect((yield* get(s, "git-commit", sid, { commit: "--help" })).status).toBe(400)
    expect(yield* act({ action: "branch", branch: "review" })).toBe(200)
    expect(yield* act({ action: "switch", branch: "main" })).toBe(200)
    expect(yield* act({ action: "branch-delete", branch: "review", confirm: true })).toBe(200)
    expect(yield* act({ action: "remote-add", name: "origin", url: "https://example.invalid/repo.git", confirm: true }))
      .toBe(200)
    expect((yield* get(s, "git", sid)).data.remotes).toEqual(["origin"])
    expect(yield* act({ action: "remote-remove", name: "origin", confirm: true })).toBe(200)
    expect((yield* get(s, "git", sid)).data.remotes).toEqual([])
    expect(yield* act({ action: "remote-add", name: "bad", url: "ext::echo bad", confirm: true })).toBe(400)
    expect(yield* act({ action: "push" })).toBe(400)
  })))

it.live("test_editor_argv_and_busy_folder_writes", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const c = yield* s.hub.controller(sid)
    writeFileSync(join(c.cwd, "a space.py"), "pass\n")
    const calls: Array<ReadonlyArray<string>> = []
    s.hub.workbench.run = (_cwd, args) =>
      Effect.sync(() => {
        calls.push(args)
        return ""
      })
    expect((yield* bench_post(s, "editor", sid, { editor: "code", path: "a space.py", line: 7 })).status).toBe(200)
    expect(calls).toEqual([["code", "--goto", join(c.cwd, "a space.py") + ":7"]])
    expect((yield* bench_post(s, "editor", sid, { editor: "arbitrary-executable" })).status).toBe(400)
    c.busy = true
    const got = yield* bench_post(s, "save-as", sid, { path: "a space.py", destination: join(dirname(c.cwd), "out") })
    c.busy = false
    expect(got.status).toBe(409)
  })))

const record = (d: string, text: string, when = 1) =>
  Effect.gen(function*() {
    writeFileSync(join(d, "messages.json"), JSON.stringify([{ text, time: when }]))
    yield* session.set_title(d, text)
  })

it.live("test_health_invalid_config_backup_and_no_model_calls", client((s) =>
  Effect.gen(function*() {
    writeFileSync(yield* session.settings_path, "{broken")
    const data = (yield* get(s, "health")).data
    expect([data.config_ok, Boolean(data.git)]).toEqual([false, true])
    expect((yield* post(s, "/api/sessions", { project: null })).status).toBe(409)
    const done = yield* bench_post(s, "repair-config", null, { confirm: true })
    expect(done.status).toBe(200)
    expect(read(String(done.data.backup))).toBe("{broken")
    expect(yield* session.read_settings).toEqual({})
    expect((yield* get(s, "health")).data.config_ok).toBe(true)
    expect((yield* get(s, "usage")).data.items).toEqual([])
    expect((yield* get(s, "tasks")).data.items).toEqual([])
    expect((yield* get(s, "not-a-route")).status).toBe(409)
  })))

it.live("test_app_inbox_keeps_outcomes_and_usage_is_local", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s, true)
    const c = yield* s.hub.controller(sid)
    yield* record(c.dir, "Failed task", 1)
    c.emit({ type: "turn_end", status: "error" })
    s.hub.controllers.delete(sid)
    const rows = (yield* get(s, "tasks")).data.items as Array<Dict>
    expect([rows[0]!.id, rows[0]!.status]).toEqual([sid, "error"])
    expect(((yield* get(s, "usage")).data.items as Array<Dict>)[0]!.id).toBe(sid)
  })))

it.live("test_compaction_settings_defaults_validation_and_current_session", client((s) =>
  Effect.gen(function*() {
    const sid = yield* create(s)
    const config = {
      enabled: true,
      threshold_tokens: 100000,
      reserve_tokens: 16384,
      keep_recent_tokens: 20000,
      model_overrides: { "anthropic/claude-opus-5-5": { threshold_tokens: 150000 } }
    }
    const compaction = () => Effect.map(s.hub.controller(sid), (c) => c.agent.cfg.compaction as Dict)
    expect((yield* compaction()).enabled).toBe(false)
    expect((yield* bench_post(s, "advanced", null, { values: { compaction: config } })).status).toBe(200)
    expect(((yield* get(s, "advanced")).data.values as Dict).compaction).toEqual(config)
    expect((yield* session.new_config(s.hub.cwd, { interactive: true })).compaction).toEqual(config)
    expect((yield* compaction()).enabled).toBe(false)
    for (const value of [true, { enabled: "true" }, { threshold_tokens: -1 }, { model_overrides: { x: {} } }]) {
      expect((yield* bench_post(s, "advanced", null, { values: { compaction: value } })).status).toBe(400)
      expect((yield* post(s, `/api/sessions/${sid}/config`, { key: "compaction", value })).status).toBe(409)
    }
    const set = yield* post(s, `/api/sessions/${sid}/config`, { key: "compaction", value: config })
    expect(set.status).toBe(200)
    expect((set.data.state as Dict).compaction).toEqual(config)
    const controller = yield* s.hub.controller(sid)
    expect(JSON.parse(read(join(controller.dir, "config.json"))).compaction).toEqual(config)
    controller.busy = true
    yield* controller.configure("compaction", { enabled: false }).pipe(
      Effect.ensuring(Effect.sync(() => {
        controller.busy = false
      }))
    )
    expect((controller.agent.cfg.compaction as Dict).enabled).toBe(true)
    expect(controller.pending.compaction).toEqual({ enabled: false })
    expect(controller.agent.meta.model_calls).toBe(0)
  })))
