import { expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as TestClock from "effect/testing/TestClock"
import { SnapshotError, Snapshots } from "../src/freehand/snapshots.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const setup = (tmp_path: string) =>
  Effect.gen(function*() {
    const work = join(tmp_path, "work")
    const sess = join(tmp_path, "session")
    mkdirSync(work)
    mkdirSync(sess)
    writeFileSync(join(work, "a.txt"), "v1\n")
    return [work, yield* Snapshots.make(sess, work)] as const
  })

const read = (path: string) => readFileSync(path, "utf8")

const slow_adds = (snaps: Snapshots, hits: Array<Deferred.Deferred<void>>, on_add: () => void) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || !command.args.includes("add")) return real.spawn(command)
        on_add()
        return Effect.gen(function*() {
          writeFileSync(join(snaps.git_dir, "index.lock"), "")
          const hit = hits.shift()
          if (hit) yield* Deferred.succeed(hit, undefined)
          return yield* real.spawn(ChildProcess.make("sleep", ["3600"]))
        })
      }))
  )

const timing_out = (snaps: Snapshots, label: string, on_add: () => void = () => {}) =>
  Effect.gen(function*() {
    const hit = yield* Deferred.make<void>()
    const fiber = yield* Effect.forkChild(
      snaps.checkpoint(label).pipe(Effect.provide(slow_adds(snaps, [hit], on_add)))
    )
    yield* Deferred.await(hit)
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("30 seconds")
      yield* Effect.yieldNow
    }
    return yield* Fiber.join(fiber)
  })

it.live("test_stale_index_lock_is_cleaned_before_checkpoint", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [work, snaps] = yield* setup(tmp_path)
      expect(yield* snaps.checkpoint("first")).toBeTruthy()
      writeFileSync(join(snaps.git_dir, "index.lock"), "")
      const other_ref_lock = join(snaps.git_dir, "refs", "heads", "gc-other.lock")
      mkdirSync(join(snaps.git_dir, "refs", "heads"), { recursive: true })
      writeFileSync(other_ref_lock, "")
      writeFileSync(join(work, "a.txt"), "v2\n")
      expect(yield* snaps.checkpoint("second")).toBeTruthy()
      expect(snaps.disabled).toBeNull()
      expect(existsSync(join(snaps.git_dir, "index.lock"))).toBe(false)
      expect(existsSync(other_ref_lock)).toBe(true)
      writeFileSync(join(work, "a.txt"), "v3\n")
      yield* snaps.undo()
      expect(read(join(work, "a.txt"))).toBe("v2\n")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_index_lock_is_not_removed_when_flock_is_not_held", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [, snaps] = yield* setup(tmp_path)
      expect(yield* snaps.checkpoint("first")).toBeTruthy()
      const lock = join(snaps.git_dir, "index.lock")
      writeFileSync(lock, "")
      const no_locking = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fs) => ({
          ...fs,
          writeFileString: (path: string, data: string, options?: Parameters<typeof fs.writeFileString>[2]) =>
            path.endsWith("freehand.pid")
              ? Effect.fail(PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "writeFileString",
                description: "locking unavailable",
                pathOrDescriptor: path
              }))
              : fs.writeFileString(path, data, options)
        }))
      )
      yield* snaps._locked(Effect.sync(() => expect(existsSync(lock)).toBe(true))).pipe(Effect.provide(no_locking))
      expect(existsSync(lock)).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_stale_index_lock_is_cleaned_before_diff_and_undo", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [work, snaps] = yield* setup(tmp_path)
      const commit = (yield* snaps.checkpoint("first"))!
      expect(commit).toBeTruthy()
      writeFileSync(join(work, "a.txt"), "v2\n")
      writeFileSync(join(snaps.git_dir, "index.lock"), "")
      const diff = yield* snaps.diff(commit)
      expect((diff.files as Array<{ path: string }>).map((f) => f.path)).toEqual(["a.txt"])
      expect(existsSync(join(snaps.git_dir, "index.lock"))).toBe(false)
      writeFileSync(join(snaps.git_dir, "index.lock"), "")
      yield* snaps.undo()
      expect(read(join(work, "a.txt"))).toBe("v1\n")
      expect(existsSync(join(snaps.git_dir, "index.lock"))).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.effect("test_timeout_cleans_up_lock_and_recovers_on_next_checkpoint", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [work, snaps] = yield* setup(tmp_path)
      expect(yield* snaps.checkpoint("initial")).toBeTruthy()
      writeFileSync(join(work, "a.txt"), "v2\n")
      expect(yield* timing_out(snaps, "timed out")).toBeNull()
      expect(snaps.disabled).toContain("until the next checkpoint succeeds")
      expect(existsSync(join(snaps.git_dir, "index.lock"))).toBe(false)
      writeFileSync(join(work, "a.txt"), "v3\n")
      expect(yield* snaps.checkpoint("recovered")).toBeTruthy()
      expect(snaps.disabled).toBeNull()
      writeFileSync(join(work, "a.txt"), "v4\n")
      yield* snaps.undo()
      expect(read(join(work, "a.txt"))).toBe("v3\n")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.effect("test_repeated_timeouts_disable_snapshots_permanently", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [, snaps] = yield* setup(tmp_path)
      expect(yield* snaps.checkpoint("initial")).toBeTruthy()
      let calls = 0
      const counted = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
          ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.args.includes("add")) calls += 1
            return real.spawn(command)
          }))
      )
      const slow = (label: string) =>
        timing_out(snaps, label, () => {
          calls += 1
        })
      expect(yield* slow("slow 1")).toBeNull()
      expect(snaps.disabled).toContain("until the next checkpoint succeeds")
      expect(yield* slow("slow 2")).toBeNull()
      expect(snaps.disabled).toContain("for this session")
      expect(calls).toBe(2)
      expect(yield* snaps.checkpoint("slow 3").pipe(Effect.provide(counted))).toBeNull()
      expect(calls).toBe(2)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_transient_error_clears_disabled_once_resolved", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const [, snaps] = yield* setup(tmp_path)
      const real_commit = snaps._commit.bind(snaps)
      let fail_once = true
      snaps._commit = (message: string) => {
        if (!fail_once) return real_commit(message)
        fail_once = false
        return Effect.fail(new SnapshotError({ message: "temporary failure" }))
      }
      expect(yield* snaps.checkpoint("first")).toBeNull()
      expect(snaps.disabled).toContain("until the next checkpoint succeeds")
      expect(yield* snaps.checkpoint("second")).toBeTruthy()
      expect(snaps.disabled).toBeNull()
      const home_snaps = yield* Snapshots.make(join(tmp_path, "home-sess"), homedir())
      expect(home_snaps.disabled).toBeTruthy()
      expect(yield* home_snaps.checkpoint("nope")).toBeNull()
      expect(home_snaps.disabled).not.toBeNull()
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
