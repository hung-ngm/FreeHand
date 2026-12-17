import { describe, expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync }
  from "node:fs"
import { join, relative } from "node:path"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import { type Change, SnapshotError, Snapshots, type Services } from "../src/freehand/snapshots.ts"
import { cli_layer, in_tmp } from "./headless.ts"

export const git = (cwd: string, ...args: Array<string>): string =>
  execFileSync("git", [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@localhost",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    ...args
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

export const repository = (path: string, git_dir: string | null = null): void => {
  mkdirSync(path, { recursive: true })
  git(path, "init", "-q", ...(git_dir ? [`--separate-git-dir=${git_dir}`] : []))
  writeFileSync(join(path, "tracked.txt"), "original\n")
  git(path, "add", "tracked.txt")
  git(path, "commit", "-qm", "initial")
}

export const advance = (path: string): void => {
  writeFileSync(join(path, "tracked.txt"), "local commit\n")
  git(path, "add", "tracked.txt")
  git(path, "commit", "-qm", "local-only commit")
  writeFileSync(join(path, "tracked.txt"), "uncommitted edit\n")
  writeFileSync(join(path, "draft.txt"), "untracked draft\n")
}

export const finish = (snaps: Snapshots, commit: string) =>
  Effect.flatMap(snaps.diff(commit, null, 0), (d) => snaps.finish(commit, String(d.to)))

export const contents = (path: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const info = lstatSync(full)
      if (info.isDirectory()) walk(full)
      else if (info.isFile()) out[relative(path, full)] = readFileSync(full, "latin1")
    }
  }
  walk(path)
  return out
}

const workspace = (tmp_path: string) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    const sess = join(tmp_path, "session")
    mkdirSync(work)
    mkdirSync(sess)
    writeFileSync(join(work, "a.txt"), "before\n")
    return yield* Snapshots.make(sess, work)
  })

const nested = /nested Git repository.*inner/

const case_ = (name: string, body: (tmp_path: string, snaps: Snapshots) => Effect.Effect<void, unknown, Services>) =>
  it.live(name, () =>
    in_tmp((tmp_path) =>
      Effect.flatMap(workspace(tmp_path), (snaps) => body(tmp_path, snaps)).pipe(
        Effect.provide(cli_layer(tmp_path))
      )
    ))

const refused = <R>(effect: Effect.Effect<unknown, SnapshotError, R>, pattern: RegExp) =>
  Effect.map(Effect.flip(effect), (error) => {
    expect(error).toBeInstanceOf(SnapshotError)
    expect(error.message).toMatch(pattern)
  })

describe("test_undo_checks_the_whole_plan_before_touching_any_files", () => {
  for (const change of ["advanced", "added"]) {
    for (const outer_git of [false, true]) {
      case_(`${change}-${outer_git ? "True" : "False"}`, (_, snaps) =>
        Effect.gen(function*() {
          const work = snaps.workdir
          if (outer_git) git(work, "init", "-q")
          const inner = join(work, "inner")
          if (change !== "added") repository(inner)
          const commit = (yield* snaps.checkpoint("edit the project and inner repository"))!
          expect(commit).toBeTruthy()
          writeFileSync(join(work, "a.txt"), "changed\n")
          writeFileSync(join(work, "added.txt"), "new outer file\n")
          if (change === "added") repository(inner)
          advance(inner)
          yield* finish(snaps, commit)
          const end = String((yield* snaps.entries()).at(-1)!.end)
          expect((yield* snaps._git(["ls-tree", end, "--", "inner"])).startsWith("160000 commit ")).toBe(true)
          const before = contents(work)
          const entries = yield* snaps.entries()
          const head = git(inner, "rev-parse", "HEAD")
          yield* refused(snaps.undo(true), nested)
          expect(contents(work)).toEqual(before)
          expect(git(inner, "rev-parse", "HEAD")).toBe(head)
          expect(yield* snaps.entries()).toEqual(entries)
        }))
    }
  }
})

describe("test_every_restore_entry_point_protects_the_repository", () => {
  for (const operation of ["restore", "restore_paths", "restore_to", "preview_restore_to"] as const) {
    case_(operation, (_, snaps) =>
      Effect.gen(function*() {
        const work = snaps.workdir
        repository(join(work, "inner"))
        const commit = (yield* snaps.checkpoint("change both"))!
        writeFileSync(join(work, "a.txt"), "changed\n")
        advance(join(work, "inner"))
        yield* finish(snaps, commit)
        const before = contents(work)
        const entries = yield* snaps.entries()
        const run = operation === "restore_paths"
          ? snaps.restore_paths(commit, ["a.txt", "inner"])
          : operation === "restore"
          ? snaps.restore(commit)
          : operation === "restore_to"
          ? snaps.restore_to(commit)
          : snaps.preview_restore_to(commit)
        yield* refused(run, nested)
        expect(contents(work)).toEqual(before)
        expect(yield* snaps.entries()).toEqual(entries)
      }))
  }
})

describe("test_ordinary_file_restore_does_not_block_an_unaffected_repository", () => {
  for (const selective of [false, true]) {
    case_(selective ? "True" : "False", (_, snaps) =>
      Effect.gen(function*() {
        const work = snaps.workdir
        git(work, "init", "-q")
        const inner = join(work, "inner")
        repository(inner)
        const commit = (yield* snaps.checkpoint("change ordinary files"))!
        writeFileSync(join(work, "a.txt"), "changed\n")
        if (selective) {
          advance(inner)
        } else {
          writeFileSync(join(inner, "tracked.txt"), "uncommitted edit\n")
          writeFileSync(join(inner, "draft.txt"), "untracked draft\n")
        }
        yield* finish(snaps, commit)
        const before = contents(inner)
        const entries = yield* snaps.entries()
        if (selective) {
          expect(yield* snaps.restore_paths(commit, ["a.txt"])).toEqual([["M", "a.txt"]] satisfies Array<Change>)
          expect(yield* snaps.entries()).toEqual(entries)
        } else {
          expect((yield* snaps.undo(true))![1]).toEqual([["M", "a.txt"]])
          expect(yield* snaps.entries()).toEqual([])
        }
        expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("before\n")
        expect(contents(inner)).toEqual(before)
      }))
  }
})

describe("test_git_files_and_linked_worktrees_are_also_protected", () => {
  for (const kind of ["gitfile", "worktree", "submodule"]) {
    case_(kind, (tmp_path, snaps) =>
      Effect.gen(function*() {
        const inner = join(snaps.workdir, "inner")
        const storage = join(tmp_path, "git-storage")
        if (kind === "gitfile") {
          repository(inner, storage)
        } else {
          repository(storage)
          if (kind === "worktree") {
            git(storage, "worktree", "add", "-qb", "inner-work", inner)
          } else {
            git(snaps.workdir, "init", "-q")
            git(snaps.workdir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", storage, "inner")
          }
        }
        expect(lstatSync(join(inner, ".git")).isFile()).toBe(true)
        const commit = (yield* snaps.checkpoint("edit inner"))!
        advance(inner)
        yield* finish(snaps, commit)
        const before = contents(inner)
        const stored = contents(storage)
        const entries = yield* snaps.entries()
        yield* refused(snaps.undo(true), nested)
        expect(contents(inner)).toEqual(before)
        expect(contents(storage)).toEqual(stored)
        expect(yield* snaps.entries()).toEqual(entries)
      }))
  }
})

case_("test_restoring_a_file_does_not_delete_a_directory_containing_a_repository", (_, snaps) =>
  Effect.gen(function*() {
    const work = snaps.workdir
    writeFileSync(join(work, "container"), "was a file\n")
    const commit = (yield* snaps.checkpoint("replace a file with a directory"))!
    unlinkSync(join(work, "container"))
    repository(join(work, "container", "deep", "inner"))
    const before = contents(work)
    const entries = yield* snaps.entries()
    yield* refused(snaps.restore_paths(commit, ["container"]), /nested Git repository.*container\/deep\/inner/)
    expect(contents(work)).toEqual(before)
    expect(yield* snaps.entries()).toEqual(entries)
  }))

case_("test_restoring_old_child_paths_does_not_write_into_a_new_repository", (_, snaps) =>
  Effect.gen(function*() {
    const work = snaps.workdir
    const inner = join(work, "inner")
    mkdirSync(inner)
    writeFileSync(join(inner, "old.txt"), "old content\n")
    const commit = (yield* snaps.checkpoint("replace a directory with a repository"))!
    unlinkSync(join(inner, "old.txt"))
    repository(inner)
    const before = contents(work)
    yield* refused(snaps.restore_paths(commit, ["inner/old.txt"]), nested)
    expect(contents(work)).toEqual(before)
  }))

case_("test_removing_a_symlink_to_a_repository_leaves_the_repository_alone", (tmp_path, snaps) =>
  Effect.gen(function*() {
    const work = snaps.workdir
    const outside = join(tmp_path, "outside")
    repository(outside)
    const commit = (yield* snaps.checkpoint("add symlinks"))!
    symlinkSync(outside, join(work, "link"), "dir")
    mkdirSync(join(work, "container"))
    symlinkSync(outside, join(work, "container", "link"), "dir")
    yield* finish(snaps, commit)
    const before = contents(outside)
    yield* snaps.undo(true)
    expect(existsSync(join(work, "link"))).toBe(false)
    expect(existsSync(join(work, "container"))).toBe(false)
    expect(contents(outside)).toEqual(before)
  }))

case_("test_an_unreadable_directory_aborts_the_plan_before_any_changes", (_, snaps) =>
  Effect.gen(function*() {
    const work = snaps.workdir
    writeFileSync(join(work, "container"), "was a file\n")
    const commit = (yield* snaps.checkpoint("replace a file with a directory"))!
    unlinkSync(join(work, "container"))
    mkdirSync(join(work, "container"))
    writeFileSync(join(work, "container", "keep.txt"), "keep this\n")
    writeFileSync(join(work, "added.txt"), "also keep this\n")
    const before = contents(work)
    const entries = yield* snaps.entries()
    const unreadable = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        readDirectory: (path: string, options?: Parameters<typeof fs.readDirectory>[1]) =>
          path === join(work, "container")
            ? Effect.fail(PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readDirectory",
              description: "cannot read container",
              pathOrDescriptor: path
            }))
            : fs.readDirectory(path, options)
      }))
    )
    yield* refused(
      snaps.restore_paths(commit, ["added.txt", "container"]).pipe(Effect.provide(unreadable)),
      /Cannot check restore paths/
    )
    expect(contents(work)).toEqual(before)
    expect(yield* snaps.entries()).toEqual(entries)
  }))

case_("test_repository_marker_uses_the_filesystems_case_rules", (_, snaps) =>
  Effect.gen(function*() {
    const inner = join(snaps.workdir, "inner")
    repository(inner)
    renameSync(join(inner, ".git"), join(inner, ".GIT"))
    if (!existsSync(join(inner, ".git"))) return
    const commit = (yield* snaps.checkpoint("edit inner with a case-insensitive marker"))!
    advance(inner)
    yield* finish(snaps, commit)
    const before = contents(inner)
    const entries = yield* snaps.entries()
    yield* refused(snaps.undo(true), nested)
    expect(contents(inner)).toEqual(before)
    expect(yield* snaps.entries()).toEqual(entries)
  }))
