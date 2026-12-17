import { expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import * as Effect from "effect/Effect"
import { type Dict } from "../src/freehand/runtime/pycompat.ts"
import { ignores_case, SnapshotConflict, Snapshots } from "../src/freehand/snapshots.ts"
import { Controller } from "../src/freehand/control.ts"
import * as session from "../src/freehand/session.ts"
import { call as tool_call, developer_texts, FakeResponses, say } from "./fakes.ts"
import { started } from "./repl_driver.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { wait_until } from "./web.ts"

const git = (cwd: string, ...args: Array<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const swapcase = (text: string) => Array.from(text, (c) => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())
  .join("")

const live = (name: string, body: (tmp_path: string) => Effect.Effect<void, unknown>) =>
  it.live(name, () => in_tmp((tmp_path) => body(tmp_path)))

const snapshots = (session_dir: string, work: string) => Snapshots.make(session_dir, work)

const layer = (tmp_path: string) => cli_layer(tmp_path)

const read = (path: string) => readFileSync(path, "utf8")

live("test_ignores_case_matches_the_file_system", (tmp_path) =>
  Effect.gen(function*() {
    writeFileSync(join(tmp_path, "Foo.txt"), "x")
    expect(yield* ignores_case(tmp_path)).toBe(existsSync(join(tmp_path, "fOO.TXT")))
    unlinkSync(join(tmp_path, "Foo.txt"))
    expect(yield* ignores_case(tmp_path)).toBe(existsSync(join(dirname(tmp_path), swapcase(basename(tmp_path)))))
    expect(yield* ignores_case(join(tmp_path, "missing"))).toBe(false)
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_undo_keeps_a_file_renamed_only_in_case_where_the_work_tree_ignores_case", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    writeFileSync(join(work, "Foo.txt"), "keep me")
    if (!(yield* ignores_case(work))) return
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    expect(yield* snaps.checkpoint("rename")).toBeTruthy()
    git(work, `--git-dir=${snaps.git_dir}`, "config", "core.ignorecase", "false")
    renameSync(join(work, "Foo.txt"), join(work, "tmp.txt"))
    renameSync(join(work, "tmp.txt"), join(work, "foo.txt"))
    yield* snaps.undo()
    expect(readdirSync(work).map((p) => read(join(work, p)))).toEqual(["keep me"])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_undo_restores_modified_deleted_and_removes_added_files", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    writeFileSync(join(work, "a.txt"), "a1")
    writeFileSync(join(work, "b.txt"), "b1")
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    mkdirSync(join(tmp_path, "session"))
    expect(yield* snaps.checkpoint("edit things")).toBeTruthy()
    writeFileSync(join(work, "a.txt"), "a2")
    unlinkSync(join(work, "b.txt"))
    mkdirSync(join(work, "new", "deep"), { recursive: true })
    writeFileSync(join(work, "new", "deep", "c.txt"), "c")
    const changes = yield* snaps.changes_since(String((yield* snaps.entries()).at(-1)!.commit))
    expect([...changes].sort()).toEqual([["A", "new/deep/c.txt"], ["D", "b.txt"], ["M", "a.txt"]])
    const [last, done] = (yield* snaps.undo())!
    expect(last.label).toBe("edit things")
    expect(done).toHaveLength(3)
    expect([read(join(work, "a.txt")), read(join(work, "b.txt"))]).toEqual(["a1", "b1"])
    expect(existsSync(join(work, "new"))).toBe(false)
    expect(yield* snaps.entries()).toEqual([])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_a_diff_names_a_file_with_chinese_in_its_name_as_it_is", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(join(work, "docs"), { recursive: true })
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    expect(yield* snaps.checkpoint("write docs")).toBeTruthy()
    writeFileSync(join(work, "docs", "说明.md"), "这个文件\n")
    const d = yield* snaps.diff(String((yield* snaps.entries()).at(-1)!.commit))
    expect((d.files as Array<Dict>).map((f) => f.path)).toEqual(["docs/说明.md"])
    expect(String(d.patch)).toContain("b/docs/说明.md")
    expect(String(d.patch)).not.toContain("\\350")
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_snapshots_never_touch_the_projects_own_repository", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "repo")
    mkdirSync(work)
    git(work, "init", "-q")
    writeFileSync(join(work, ".gitignore"), "build/\n")
    writeFileSync(join(work, "a.txt"), "a1")
    git(work, "add", "-A")
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    writeFileSync(join(work, "staged.txt"), "s")
    git(work, "add", "staged.txt")
    const head = git(work, "rev-parse", "HEAD")
    const status = git(work, "status", "--porcelain")
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    yield* snaps.checkpoint("turn 1")
    mkdirSync(join(work, "build"))
    writeFileSync(join(work, "build", "out.bin"), "ignored output")
    writeFileSync(join(work, "a.txt"), "a2")
    yield* snaps.undo()
    expect(read(join(work, "a.txt"))).toBe("a1")
    expect(read(join(work, "build", "out.bin"))).toBe("ignored output")
    expect([git(work, "rev-parse", "HEAD"), git(work, "status", "--porcelain")]).toEqual([head, status])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_two_undos_go_back_two_turns", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    writeFileSync(join(work, "f.txt"), "v1")
    yield* snaps.checkpoint("one")
    writeFileSync(join(work, "f.txt"), "v2")
    yield* snaps.checkpoint("two")
    writeFileSync(join(work, "f.txt"), "v3")
    yield* snaps.undo()
    expect(read(join(work, "f.txt"))).toBe("v2")
    yield* snaps.undo()
    expect(read(join(work, "f.txt"))).toBe("v1")
    expect(yield* snaps.undo()).toBeNull()
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_undo_is_off_in_the_home_directory", (tmp_path) =>
  Effect.gen(function*() {
    const snaps = yield* snapshots(tmp_path, homedir())
    expect(snaps.disabled).toBeTruthy()
    expect(yield* snaps.checkpoint("x")).toBeNull()
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_undo_command_in_the_repl_restores_files_and_tells_the_model", (tmp_path) => {
  const work = join(tmp_path, "project")
  mkdirSync(work)
  writeFileSync(join(work, "keep.txt"), "original")
  const srv = new FakeResponses([[tool_call("bash", 1, { command: "echo changed > keep.txt && echo new > added.txt" })],
    [say("Done.")], [say("Understood.")]])
  return Effect.scoped(Effect.gen(function*() {
    const drv = yield* started(work, srv.url)
    yield* drv.turn("change the files")
    expect(read(join(work, "keep.txt"))).toBe("changed\n")
    drv.send("/undo\r")
    yield* drv.asked("Undo these changes?")
    expect(drv.out).toContain("Restore the files")
    drv.send("\x1b[B\r")
    yield* drv.said("Undone: 2 files restored")
    yield* drv.turn("what now?")
    yield* drv.quit()
    expect(read(join(work, "keep.txt"))).toBe("original")
    expect(existsSync(join(work, "added.txt"))).toBe(false)
    expect(drv.out).toMatch(/remove \(added\) +added\.txt/)
    expect(drv.out).toMatch(/restore +keep\.txt/)
    const notes = developer_texts(srv.requests[2]!.input as Array<Dict>)
    expect(notes.some((t) => t.includes("the user undid the file changes") && t.includes("keep.txt"))).toBe(true)
  })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
})

live("test_undo_in_the_repl_asks_before_overwriting_an_edit_and_the_next_undo_puts_it_back", (tmp_path) => {
  const work = join(tmp_path, "project")
  mkdirSync(work)
  writeFileSync(join(work, "keep.txt"), "original\n")
  const srv = new FakeResponses([[tool_call("bash", 1, { command: "echo changed > keep.txt" })], [say("Done.")],
    [say("Understood.")]])
  return Effect.scoped(Effect.gen(function*() {
    const drv = yield* started(work, srv.url)
    yield* drv.turn("change the file")
    writeFileSync(join(work, "keep.txt"), "mine\n")
    drv.send("/undo\r")
    yield* drv.asked("Undo these changes?")
    drv.send("\x1b[B\r")
    yield* drv.asked("Overwrite those changes too?")
    expect(drv.out).toContain("keep.txt changed after the agent edited it, in the same places")
    drv.send("\x1b[B\r")
    yield* drv.said("Undone: 1 file restored")
    expect(read(join(work, "keep.txt"))).toBe("original\n")
    drv.send("/undo\r")
    yield* drv.asked("Put back your changes to keep.txt that the rewind replaced?")
    drv.send("\x1b[B\r")
    yield* drv.said("Put back 1 file")
    yield* drv.turn("what now?")
    yield* drv.quit()
    expect(read(join(work, "keep.txt"))).toBe("mine\n")
    const notes = developer_texts(srv.requests[2]!.input as Array<Dict>)
    expect(notes.some((t) => t.includes("put back their own changes to these files: keep.txt"))).toBe(true)
  })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
})

live("test_large_files_and_what_can_be_made_again_are_left_out_and_stay_out", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(join(work, "node_modules", "x"), { recursive: true })
    writeFileSync(join(work, "node_modules", "x", "index.js"), "module")
    writeFileSync(join(work, "data [1].bin"), "x".repeat(5000))
    writeFileSync(join(work, "code.py"), "print(1)")
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    snaps.max_file_bytes = 1000
    const commit = (yield* snaps.checkpoint("first"))!
    const tracked = git(tmp_path, `--git-dir=${snaps.git_dir}`, "ls-tree", "-r", "--name-only", commit).split(/\s+/)
      .filter((x) => x)
    expect(tracked).toEqual(["code.py"])
    writeFileSync(join(work, "data [1].bin"), "small now")
    writeFileSync(join(work, "code.py"), "print(2)")
    expect(yield* snaps.changes_since(commit)).toEqual([["M", "code.py"]])
    yield* snaps.undo()
    expect([read(join(work, "data [1].bin")), read(join(work, "code.py"))]).toEqual(["small now", "print(1)"])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_a_nested_repository_with_no_commit_yet_is_left_out_and_undo_stays_on", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(join(work, "docs"), { recursive: true })
    git(join(work, "docs"), "init", "-q")
    writeFileSync(join(work, "docs", "notes.md"), "draft")
    mkdirSync(join(work, "lib"))
    git(join(work, "lib"), "init", "-q")
    writeFileSync(join(work, "lib", "a.txt"), "a")
    git(join(work, "lib"), "add", "a.txt")
    git(join(work, "lib"), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "one")
    writeFileSync(join(work, "code.py"), "print(1)")
    mkdirSync(join(tmp_path, "session"))
    const snaps = yield* snapshots(join(tmp_path, "session"), work)
    const commit = yield* snaps.checkpoint("first")
    expect(commit).toBeTruthy()
    expect(snaps.disabled).toBeNull()
    const tracked = git(tmp_path, `--git-dir=${snaps.git_dir}`, "ls-tree", "-r", "--name-only", commit!).split(/\s+/)
      .filter((x) => x)
    expect(tracked).toEqual(["code.py", "lib"])
    writeFileSync(join(work, "code.py"), "print(2)")
    writeFileSync(join(work, "docs", "notes.md"), "edited")
    mkdirSync(join(work, "fresh"))
    git(join(work, "fresh"), "init", "-q")
    writeFileSync(join(work, "fresh", "f.txt"), "f")
    expect(yield* snaps.changes_since(commit!)).toEqual([["M", "code.py"]])
    expect(yield* snaps.checkpoint("second")).toBeTruthy()
    expect(snaps.disabled).toBeNull()
    yield* snaps.undo()
    yield* snaps.undo()
    expect(read(join(work, "code.py"))).toBe("print(1)")
    expect([read(join(work, "docs", "notes.md")), read(join(work, "lib", "a.txt"))]).toEqual(["edited", "a"])
    expect(read(join(work, "fresh", "f.txt"))).toBe("f")
  }).pipe(Effect.provide(layer(tmp_path))))

const objects_in = (git_dir: string): number => {
  let n = 0
  const walk = (dir: string) => {
    let entries: Array<Dirent> = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(dir, entry.name))
      else if (entry.isFile() && basename(dir).length === 2) n += 1
    }
  }
  walk(join(git_dir, "objects"))
  return n
}

live("test_sessions_in_one_folder_share_one_store_and_a_repository_lends_its_objects", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "repo")
    mkdirSync(work)
    git(work, "init", "-q")
    for (let k = 0; k < 20; k++) writeFileSync(join(work, `f${k}.py`), `print(${k})\n`.repeat(50))
    git(work, "add", "-A")
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init")
    const project_objects = objects_in(join(work, ".git"))
    writeFileSync(join(work, "f0.py"), "changed\n")
    const status = git(work, "status", "--porcelain")
    const [one, two] = [join(tmp_path, "s1"), join(tmp_path, "s2")]
    mkdirSync(one)
    mkdirSync(two)
    const a = yield* snapshots(one, work)
    const b = yield* snapshots(two, work)
    expect(a.git_dir).toBe(b.git_dir)
    expect(existsSync(join(one, "snapshots.git"))).toBe(false)
    expect(yield* a.checkpoint("first")).toBeTruthy()
    expect(read(join(a.git_dir, "objects", "info", "alternates")).trim()).toBe(join(work, ".git", "objects"))
    const stored = objects_in(a.git_dir)
    expect(stored).toBeLessThanOrEqual(4)
    expect(yield* b.checkpoint("second session")).toBeTruthy()
    expect(objects_in(a.git_dir)).toBeLessThanOrEqual(stored + 1)
    expect(objects_in(join(work, ".git"))).toBe(project_objects)
    writeFileSync(join(work, "f1.py"), "broken\n")
    yield* b.undo()
    expect(git(work, "status", "--porcelain")).toBe(status)
    expect(read(join(work, "f1.py"))).toBe("print(1)\n".repeat(50))
    expect(read(join(work, "f0.py"))).toBe("changed\n")
    expect((yield* a.entries()).map((e) => e.label)).toEqual(["first"])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_a_session_from_before_the_shared_store_keeps_its_own", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    writeFileSync(join(work, "a.txt"), "a1")
    const old = join(tmp_path, "old")
    mkdirSync(join(old, "snapshots.git"), { recursive: true })
    git(tmp_path, `--git-dir=${join(old, "snapshots.git")}`, "init", "-q")
    const snaps = yield* snapshots(old, work)
    expect(snaps.git_dir).toBe(join(old, "snapshots.git"))
    expect(yield* snaps.checkpoint("old style")).toBeTruthy()
    writeFileSync(join(work, "a.txt"), "a2")
    yield* snaps.undo()
    expect(read(join(work, "a.txt"))).toBe("a1")
  }).pipe(Effect.provide(layer(tmp_path))))

const turns = (tmp_path: string, files: Record<string, string>) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    const sess = join(tmp_path, "home", "sessions", "s1")
    mkdirSync(work)
    mkdirSync(sess, { recursive: true })
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text)
    const snaps = yield* snapshots(sess, work)
    const turn = (label: string, edits: Record<string, string | null>) =>
      Effect.gen(function*() {
        const commit = (yield* snaps.checkpoint(label))!
        for (const [path, text] of Object.entries(edits)) {
          if (text === null) unlinkSync(join(work, path))
          else writeFileSync(join(work, path), text)
        }
        yield* snaps.finish(commit, String((yield* snaps.diff(commit, null, 0)).to))
        return commit
      })
    return { work, snaps, turn }
  })

const LINES = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("")

const edit = (path: string, from: string, to: string) => writeFileSync(path, read(path).replace(from, to))

live("test_rewind_takes_back_only_the_turns_lines_and_keeps_edits_made_between_them", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, turn } = yield* turns(tmp_path, { "a.txt": LINES, "b.txt": "b0\n" })
    const c1 = yield* turn("turn 1", { "a.txt": LINES.replace("line 1\n", "agent 1\n") })
    edit(join(work, "a.txt"), "line 8\n", "mine 8\n")
    yield* turn("turn 2", { "b.txt": "b1\n" })
    edit(join(work, "a.txt"), "line 5\n", "mine 5\n")
    const preview = Object.fromEntries((yield* snaps.preview_restore_to(c1)).map((f) => [f.path, f]))
    expect(preview["a.txt"]!.kept).toBe(true)
    expect(preview["a.txt"]!.conflict).toBe(false)
    expect([preview["a.txt"]!.added, preview["a.txt"]!.deleted]).toEqual([1, 1])
    expect(preview["b.txt"]!.kept).toBe(false)
    yield* snaps.restore_to(c1, true)
    expect(read(join(work, "a.txt"))).toBe(LINES.replace("line 8", "mine 8").replace("line 5", "mine 5"))
    expect(read(join(work, "b.txt"))).toBe("b0\n")
    expect(yield* snaps.entries()).toEqual([])
    expect(snaps.overwritten).toBeNull()
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_rewind_keeps_edits_to_other_files_when_the_turn_touched_a_name_git_reads_as_a_glob", (tmp_path) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    const sess = join(tmp_path, "home", "sessions", "s1")
    mkdirSync(join(work, "sub"), { recursive: true })
    writeFileSync(join(work, "*.txt"), "star0\n")
    writeFileSync(join(work, "sub", "b.txt"), "b0\n")
    mkdirSync(sess, { recursive: true })
    const snaps = yield* snapshots(sess, work)
    const c1 = (yield* snaps.checkpoint("turn 1"))!
    writeFileSync(join(work, "*.txt"), "star-agent\n")
    yield* snaps.finish(c1, String((yield* snaps.diff(c1, null, 0)).to))
    writeFileSync(join(work, "sub", "b.txt"), "b-human\n")
    yield* snaps.restore_to(c1, true)
    expect(read(join(work, "*.txt"))).toBe("star0\n")
    expect(read(join(work, "sub", "b.txt"))).toBe("b-human\n")
  }).pipe(Effect.provide(layer(tmp_path))))

const human_edited_between_turns = (tmp_path: string) =>
  Effect.gen(function*() {
    const { work, snaps, turn } = yield* turns(tmp_path, { "a.txt": "a0\n", "b.txt": "b0\n", "notes.txt": "n0\n" })
    const c1 = yield* turn("turn 1", { "a.txt": "a1-agent\n" })
    writeFileSync(join(work, "a.txt"), "a1-human\n")
    writeFileSync(join(work, "notes.txt"), "n1-human\n")
    yield* turn("turn 2", { "b.txt": "b1-agent\n" })
    return { work, snaps, c1 }
  })

live("test_the_same_lines_changed_between_turns_stop_the_rewind_until_forced_and_can_be_put_back", (tmp_path) =>
  Effect.gen(function*() {
    const { snaps, c1 } = yield* human_edited_between_turns(tmp_path)
    const preview = Object.fromEntries((yield* snaps.preview_restore_to(c1)).map((f) => [f.path, f.conflict]))
    expect(preview).toEqual({ "a.txt": true, "b.txt": false })
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_the_same_lines_changed_between_turns_stop_the_rewind (unforced)", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, c1 } = yield* human_edited_between_turns(tmp_path)
    const stopped = yield* Effect.flip(snaps.restore_to(c1, true))
    expect(stopped).toBeInstanceOf(SnapshotConflict)
    expect(stopped.message).toMatch(/a\.txt changed after the agent edited it/)
    expect((stopped as SnapshotConflict).paths).toEqual(["a.txt"])
    expect([read(join(work, "a.txt")), read(join(work, "b.txt"))]).toEqual(["a1-human\n", "b1-agent\n"])
    expect(yield* snaps.entries()).toHaveLength(2)
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_the_same_lines_changed_between_turns_rewind_when_forced_and_can_be_put_back (forced)", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, c1 } = yield* human_edited_between_turns(tmp_path)
    yield* snaps.restore_to(c1, true, true)
    expect(["a.txt", "b.txt", "notes.txt"].map((p) => read(join(work, p)))).toEqual(["a0\n", "b0\n", "n1-human\n"])
    const [before, paths] = snaps.overwritten!
    expect(paths).toEqual(["a.txt"])
    yield* snaps.restore_paths(before, paths)
    expect([read(join(work, "a.txt")), read(join(work, "b.txt"))]).toEqual(["a1-human\n", "b0\n"])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_undo_keeps_a_later_edit_elsewhere_in_the_file", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, turn } = yield* turns(tmp_path, { "a.txt": LINES })
    yield* turn("turn 1", { "a.txt": LINES.replace("line 2\n", "agent 2\n") })
    edit(join(work, "a.txt"), "line 7\n", "mine 7\n")
    yield* snaps.undo(true)
    expect(read(join(work, "a.txt"))).toBe(LINES.replace("line 7", "mine 7"))
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_files_whose_lines_cannot_be_merged_are_conflicts", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, turn } = yield* turns(tmp_path, { "pic.bin": "\0one", "keep.txt": "k\n" })
    const c1 = yield* turn("turn 1", { "pic.bin": "\0two", "new.txt": "agent\n" })
    writeFileSync(join(work, "pic.bin"), "\0three")
    writeFileSync(join(work, "new.txt"), "agent\nmine\n")
    const stopped = yield* Effect.flip(snaps.restore_to(c1, true))
    expect((stopped as SnapshotConflict).paths).toEqual(["new.txt", "pic.bin"])
    yield* snaps.restore_to(c1, true, true)
    expect(read(join(work, "pic.bin"))).toBe("\0one")
    expect(existsSync(join(work, "new.txt"))).toBe(false)
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_a_file_the_person_already_put_back_is_left_alone", (tmp_path) =>
  Effect.gen(function*() {
    const { work, snaps, turn } = yield* turns(tmp_path, { "a.txt": "a0\n" })
    const c1 = yield* turn("turn 1", { "a.txt": "a1\n" })
    writeFileSync(join(work, "a.txt"), "a0\n")
    expect(yield* snaps.preview_restore_to(c1)).toEqual([])
    expect(yield* snaps.restore_to(c1, true)).toEqual([])
  }).pipe(Effect.provide(layer(tmp_path))))

live("test_the_first_model_call_does_not_wait_for_the_snapshot_but_commands_do", (tmp_path) => {
  const fake = new FakeResponses([[tool_call("bash", 1, { command: "echo new > made.txt" })], [say("made")]])
  return Effect.scoped(Effect.gen(function*() {
    const work = join(tmp_path, "project")
    mkdirSync(work)
    yield* session.save_setting("api_base", fake.url)
    const d = yield* session.create(work, { interactive: true })
    const c = yield* Controller.make(d, work)
    const real = c.snaps.checkpoint.bind(c.snaps)
    let taken = 0
    c.snaps.checkpoint = (label) =>
      Effect.gen(function*() {
        yield* Effect.sleep("1 second")
        const commit = yield* real(label)
        taken = Date.now()
        return commit
      })
    const asked: Array<number> = []
    c.agent.observer = (kind) => {
      if (kind === "model_call") asked.push(Date.now())
    }
    yield* c.send("make a file")
    yield* wait_until(() => !c.busy, 10)
    expect(asked[0]!).toBeLessThan(taken)
    expect(existsSync(join(work, "made.txt"))).toBe(true)
    expect((yield* c.undo()).files).toEqual([{ status: "A", path: "made.txt" }])
    expect(existsSync(join(work, "made.txt"))).toBe(false)
    yield* c.close()
  })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, { OPENAI_API_KEY: "sk-test" })))
})
