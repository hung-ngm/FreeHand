import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FiberSet from "effect/FiberSet"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { now } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import {
  type Dict,
  dumps,
  environ,
  exception_str,
  expanduser,
  field,
  float_,
  isDict,
  latin1_decode,
  loads,
  path_join,
  py_float,
  py_head,
  py_len,
  py_strip,
  sha256_hex,
  truthy,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const TIMEOUT_S = 30
export const MAX_FILE_BYTES = 1024 * 1024
export const ALWAYS_LEFT_OUT = ["node_modules/", ".venv/", "venv/", "__pycache__/", "*.pyc", ".mypy_cache/",
  ".pytest_cache/", ".ruff_cache/", ".tox/", ".DS_Store"]
export const GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"] as const
export const IDENTITY = ["-c", "user.name=freehand", "-c", "user.email=freehand@localhost", "-c",
  "commit.gpgsign=false"] as const
const LOCK_POLL = Duration.millis(50)

export type Services = session.Services

export class SnapshotError extends Data.TaggedError("SnapshotError")<{ readonly message: string }> {}

export class SnapshotTimeout extends SnapshotError {}

export class SnapshotConflict extends SnapshotError {
  readonly paths: Array<string>

  constructor(paths: Array<string>) {
    const shown = paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : "")
    super({
      message: `${shown} changed after the agent edited ${paths.length > 1 ? "them" : "it"}, in the same ` +
        "places. Nothing was restored, so those changes are kept."
    })
    this.paths = paths
  }
}

export type Version = readonly [string, string] | Uint8Array | null
export type Step = readonly [path: string, how: string, result: Version, source: string]
export type Change = readonly [status: string, path: string]

const parent_of = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at <= 0 ? "/" : path.slice(0, at)
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const by_code_point = (left: string, right: string): number => {
  const a = [...left]
  const b = [...right]
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = a[i]!.codePointAt(0)! - b[i]!.codePointAt(0)!
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

const swapcase = (text: string): string =>
  Array.from(text, (c) => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()).join("")

const missing = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag === "NotFound" || error.reason._tag === "BadResource"

const same_bytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i])

export const same = (a: Version, b: Version): boolean => {
  if (a === null || b === null) return a === b
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && same_bytes(a, b)
  }
  return a[0] === b[0] && a[1] === b[1]
}

const bytes_of = <E, R>(stream: Stream.Stream<Uint8Array, E, R>): Effect.Effect<Uint8Array, E, R> =>
  Effect.map(Stream.runCollect(stream), (chunks) => {
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  })

export interface Ran {
  readonly code: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
}

export const git_env: Effect.Effect<Record<string, string>> = Effect.map(environ, (env) =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("GIT_"))))

export const run = (
  argv: ReadonlyArray<string>,
  cwd: string | undefined,
  env: Record<string, string>,
  seconds: number = TIMEOUT_S
): Effect.Effect<Option.Option<Ran>, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(argv[0]!, argv.slice(1), {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    }))
    const [stdout, stderr, code] = yield* Effect.all(
      [bytes_of(handle.stdout), bytes_of(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" }
    )
    return { code: Number(code), stdout, stderr }
  })).pipe(Effect.timeoutOption(Duration.seconds(seconds)))

export const store_for = (workdir: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const resolved = yield* session.resolve(workdir)
    const key = sha256_hex(utf8_encode(resolved)).slice(0, 16)
    return path_join(path_join(yield* auth.home, "snapshots"), `${name_of(resolved) || "root"}-${key}`)
  })

export const ignores_case = (folder: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const names = yield* Effect.option(fs.readDirectory(folder))
    if (Option.isNone(names)) return false
    for (const path of [...names.value.slice(0, 200).map((n) => path_join(folder, n)), folder]) {
      const name = name_of(path)
      const swapped = swapcase(name)
      if (swapped === name) continue
      const own = yield* Effect.option(fs.lstat(path))
      if (Option.isNone(own)) continue
      const other = yield* Effect.option(fs.lstat(path_join(parent_of(path), swapped)))
      if (Option.isNone(other)) return false
      return own.value.dev === other.value.dev &&
        Option.getOrUndefined(own.value.ino) === Option.getOrUndefined(other.value.ino)
    }
    return false
  })

const Held = Context.Reference<ReadonlySet<Snapshots>>("freehand/snapshots/Held", { defaultValue: () => new Set() })

export class Snapshots {
  readonly git_dir: string
  readonly index: string
  readonly workdir: string
  disabled: string | null = null
  _permanent_disabled = false
  _consecutive_timeouts = 0
  overwritten: readonly [string, Array<string>] | null = null
  readonly lock = Semaphore.makeUnsafe(1)
  _flocked = false
  _ignore_case: boolean | null = null
  left_out = 0
  max_file_bytes = MAX_FILE_BYTES

  constructor(git_dir: string, index: string, workdir: string) {
    this.git_dir = git_dir
    this.index = index
    this.workdir = workdir
  }

  static make(session_dir: string, workdir: string): Effect.Effect<Snapshots, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const own = path_join(session_dir, "snapshots.git")
      const kept = yield* fs.exists(path_join(own, "HEAD")).pipe(Effect.orElseSucceed(() => false))
      const snaps = new Snapshots(kept ? own : yield* store_for(workdir), path_join(session_dir, "snapshots.json"), workdir)
      const home = yield* session.resolve(yield* expanduser("~"))
      const resolved = yield* session.resolve(workdir)
      if (resolved === home || resolved === "/") {
        snaps.disabled = `undo is off when working directly in ${workdir}`
        snaps._permanent_disabled = true
      }
      return snaps
    })
  }

  _clear_stale_index_lock(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      yield* Effect.ignore(fs.remove(path_join(this.git_dir, "index.lock")))
    })
  }

  _file_lock(fs: FileSystem.FileSystem): Effect.Effect<boolean, never, Scope.Scope> {
    const path = path_join(this.git_dir, "freehand.pid")
    return Effect.gen(function*() {
      while (true) {
        const taken = yield* Effect.uninterruptible(
          fs.writeFileString(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 }).pipe(
            Effect.andThen(Effect.addFinalizer(() => Effect.ignore(fs.remove(path)))),
            Effect.as("taken" as const),
            Effect.catch((error) =>
              Effect.succeed(error.reason._tag === "AlreadyExists" ? "busy" as const : "unavailable" as const)
            )
          )
        )
        if (taken !== "busy") return taken === "taken"
        const state = yield* auth._lock_state(fs, path, false)
        if (state === "stale") yield* Effect.ignore(fs.remove(path))
        if (state === "held") yield* Effect.sleep(LOCK_POLL)
      }
    })
  }

  _locked<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const held = yield* Held
      if (held.has(this)) return yield* effect
      return yield* this.lock.withPermit(Effect.scoped(Effect.gen({ self: this }, function*() {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(this.git_dir, { recursive: true }).pipe(Effect.orDie)
        const flocked = yield* this._file_lock(fs)
        this._flocked = flocked
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            this._flocked = false
          })
        )
        if (flocked) yield* this._clear_stale_index_lock()
        return yield* Effect.provideService(effect, Held, new Set([...held, this]))
      })))
    })
  }

  _git(args: ReadonlyArray<string>, check = true): Effect.Effect<string, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const env = yield* git_env
      if (this._ignore_case === null) this._ignore_case = yield* ignores_case(this.workdir)
      const case_ = this._ignore_case ? ["-c", "core.ignorecase=true"] : []
      const argv = [...GIT, ...case_, `--git-dir=${this.git_dir}`, `--work-tree=${this.workdir}`, ...IDENTITY, ...args]
      const out = yield* this._locked(Effect.gen({ self: this }, function*() {
        const got = yield* Effect.option(run(argv, this.workdir, env))
        if (Option.isNone(got)) {
          this._permanent_disabled = true
          return yield* Effect.fail(new SnapshotError({ message: "git is not installed" }))
        }
        if (Option.isNone(got.value)) {
          if (this._flocked) yield* this._clear_stale_index_lock()
          return yield* Effect.fail(
            new SnapshotTimeout({ message: `snapshot took longer than ${TIMEOUT_S}s (too many files?)` })
          )
        }
        return got.value.value
      }))
      const stdout = utf8_decode(out.stdout, "replace")
      if (check && out.code !== 0) {
        const stderr = utf8_decode(out.stderr, "replace")
        return yield* Effect.fail(new SnapshotError({ message: py_head(py_strip(stderr || stdout), 500) }))
      }
      return stdout
    })
  }

  entries(): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const text = yield* Effect.option(fs.readFileString(this.index))
      if (Option.isNone(text)) return []
      try {
        const found = loads(text.value)
        return Array.isArray(found) ? found as Array<Dict> : []
      } catch {
        return []
      }
    })
  }

  _save(entries: ReadonlyArray<Dict>): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(this.index, dumps(entries, { indent: 1 }) + "\n").pipe(Effect.orDie)
    })
  }

  _commit(message: string): Effect.Effect<string, SnapshotError, Services> {
    return this._locked(Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      if (!(yield* fs.exists(path_join(this.git_dir, "HEAD")).pipe(Effect.orElseSucceed(() => false)))) {
        yield* this._git(["init", "-q"])
        const info = path_join(this.git_dir, "info")
        yield* fs.makeDirectory(info, { recursive: true }).pipe(Effect.orDie)
        yield* fs.writeFileString(path_join(info, "exclude"), ALWAYS_LEFT_OUT.join("\n") + "\n", { flag: "a" })
          .pipe(Effect.orDie)
        yield* fs.writeFileString(path_join(this.git_dir, "workdir"), (yield* session.resolve(this.workdir)) + "\n")
          .pipe(Effect.orDie)
        yield* this._borrow_objects()
      }
      const unborn: Array<string> = []
      for (const p of yield* this._leave_out_large()) {
        if (!(yield* this._has_commit(p))) unborn.push(p)
      }
      yield* this._git(["add", "-A", "--", ".", ...unborn.map((p) => `:(exclude,literal)${p.replace(/\/+$/, "")}`)])
      yield* this._git(["commit", "-q", "--allow-empty", "--no-verify", "-m", message])
      return py_strip(yield* this._git(["rev-parse", "HEAD"]))
    }))
  }

  _borrow_objects(): Effect.Effect<void, never, Services> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const got = yield* Effect.option(run([...GIT, "rev-parse", "--git-common-dir"], this.workdir, yield* git_env))
      if (Option.isNone(got) || Option.isNone(got.value)) return
      const out = got.value.value
      const common = out.code === 0 ? py_strip(utf8_decode(out.stdout, "replace")) : ""
      if (!common) return
      const objects = path_join(
        yield* session.resolve(common.startsWith("/") ? common : path_join(this.workdir, common)),
        "objects"
      )
      const info = yield* Effect.option(fs.stat(objects))
      if (Option.isNone(info) || info.value.type !== "Directory") return
      if ((yield* session.resolve(objects)) === (yield* session.resolve(path_join(this.git_dir, "objects")))) return
      yield* fs.makeDirectory(path_join(this.git_dir, "objects/info"), { recursive: true }).pipe(Effect.orDie)
      yield* fs.writeFileString(path_join(this.git_dir, "objects/info/alternates"), objects + "\n").pipe(Effect.orDie)
    })
  }

  _has_commit(path: string): Effect.Effect<boolean, never, Services> {
    return Effect.gen({ self: this }, function*() {
      const got = yield* Effect.option(
        run([...GIT, "rev-parse", "--verify", "-q", "HEAD"], path_join(this.workdir, path), yield* git_env)
      )
      return Option.isSome(got) && Option.isSome(got.value) && got.value.value.code === 0
    })
  }

  _leave_out_large(): Effect.Effect<Array<string>, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const big: Array<string> = []
      const nested: Array<string> = []
      for (const path of (yield* this._git(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0")) {
        if (path.endsWith("/")) {
          nested.push(path)
          continue
        }
        if (!path) continue
        const info = yield* Effect.option(fs.stat(path_join(this.workdir, path)))
        if (Option.isSome(info) && Number(info.value.size) > this.max_file_bytes) big.push(path)
      }
      if (big.length) {
        yield* fs.writeFileString(
          path_join(this.git_dir, "info/exclude"),
          big.map((p) => "/" + _literal(p) + "\n").join(""),
          { flag: "a" }
        ).pipe(Effect.orDie)
      }
      this.left_out += big.length
      return nested
    })
  }

  checkpoint_async<R>(
    label: string,
    then: (commit: string | null) => Effect.Effect<void, never, R>,
    workers: FiberSet.FiberSet
  ): Effect.Effect<Deferred.Deferred<void>, never, R | Services> {
    return Effect.gen({ self: this }, function*() {
      const done = yield* Deferred.make<void>()
      const job = Effect.gen({ self: this }, function*() {
        const got = yield* Effect.exit(this.checkpoint(label))
        yield* then(Exit.isSuccess(got) ? got.value : null)
      }).pipe(Effect.ensuring(Deferred.done(done, Exit.void)))
      yield* FiberSet.run(workers, job)
      return done
    })
  }

  checkpoint(label: string): Effect.Effect<string | null, never, Services> {
    return Effect.gen({ self: this }, function*() {
      if (this._permanent_disabled) return null
      const got = yield* this._commit(`before: ${py_head(label, 200)}`).pipe(
        Effect.map((commit) => ({ commit, error: null })),
        Effect.catch((error) => Effect.succeed({ commit: null, error }))
      )
      if (got.error !== null) {
        if (got.error instanceof SnapshotTimeout) {
          this._consecutive_timeouts += 1
          if (this._consecutive_timeouts >= 2) {
            this._permanent_disabled = true
            this.disabled = `undo is off for this session: ${got.error.message}`
          } else {
            this.disabled = `undo is off until the next checkpoint succeeds: ${got.error.message}`
          }
          return null
        }
        this._consecutive_timeouts = 0
        const reason = this._permanent_disabled ? "for this session" : "until the next checkpoint succeeds"
        this.disabled = `undo is off ${reason}: ${got.error.message}`
        return null
      }
      this._consecutive_timeouts = 0
      this.disabled = null
      const entries = yield* this.entries()
      entries.push({
        commit: got.commit,
        label: py_head(label, 200),
        time: float_(yield* now),
        owner: name_of(parent_of(this.index))
      })
      yield* this._save(entries)
      return got.commit
    })
  }

  finish(commit: string, end: string): Effect.Effect<void, never, FileSystem.FileSystem> {
    return this._locked(Effect.gen({ self: this }, function*() {
      const entries = yield* this.entries()
      const at = float_(yield* now)
      for (const entry of entries) {
        if (entry.commit === commit) Object.assign(entry, { end, end_time: at })
      }
      yield* this._save(entries)
    }))
  }

  plan(
    entries: ReadonlyArray<Dict>
  ): Effect.Effect<readonly [string, Array<Step>] | null, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      if (!entries.length || !entries.every((e) => truthy(field(e, "end")))) return null
      const first = entries[0]!
      const last = entries.at(-1)!
      const fs = yield* FileSystem.FileSystem
      const root = parent_of(parent_of(this.index))
      const mine = new Set(entries.map((e) => e.commit))
      const workdir = yield* session.resolve(this.workdir)
      for (const name of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))) {
        const index = path_join(path_join(root, name), "snapshots.json")
        if (index === this.index) continue
        let others: unknown
        let cfg: unknown
        try {
          others = loads(yield* fs.readFileString(index).pipe(Effect.orElseSucceed(() => "\u0000")))
          cfg = loads(yield* fs.readFileString(path_join(path_join(root, name), "config.json"))
            .pipe(Effect.orElseSucceed(() => "\u0000")))
        } catch {
          continue
        }
        const raw = isDict(cfg) ? field(cfg, "workdir") : null
        if ((yield* session.resolve(truthy(raw) ? String(raw) : "/")) !== workdir) continue
        for (const other of Array.isArray(others) ? others as Array<Dict> : []) {
          if (field(other, "owner") !== name || mine.has(field(other, "commit"))) continue
          const started = py_float(field(other, "time", 0))
          const ended = Object.hasOwn(other, "end_time") ? py_float(other.end_time) : Number.POSITIVE_INFINITY
          if (started < py_float(last.end_time) && ended > py_float(first.time)) {
            return yield* Effect.fail(new SnapshotError({
              message: "Another session overlapped this turn in the same folder. Authorship is " +
                "ambiguous; review the diff and restore individual changes in Git, or use " +
                "separate worktrees for parallel work."
            }))
          }
        }
      }
      const now_commit = yield* this._commit("before safe restore")
      const touched = new Set<string>()
      for (const e of entries) {
        const out = yield* this._git(["diff", "--name-status", "--no-renames", "-z", String(e.commit), String(e.end)])
        for (const [, p] of Snapshots._pairs(out)) touched.add(p)
      }
      const owned = [...touched].sort(by_code_point)
      const trees = new Map<string, Map<string, readonly [string, string]>>()
      for (const c of [now_commit, ...entries.flatMap((e) => [String(e.commit), String(e.end)])]) {
        if (!trees.has(c)) trees.set(c, yield* this._tree(c, owned))
      }
      const at = (commit: string, path: string): Version => trees.get(commit)!.get(path) ?? null
      const out: Array<Step> = []
      for (const path of owned) {
        let result: Version = at(now_commit, path)
        let how = "restore"
        let source = now_commit
        for (const entry of [...entries].reverse()) {
          const before = at(String(entry.commit), path)
          const after = at(String(entry.end), path)
          if (same(before, after)) continue
          if (same(result, after)) {
            result = before
            source = String(entry.commit)
            continue
          }
          const merged = yield* this._merge(result, after, before)
          if (merged === null) {
            how = "conflict"
            source = String(first.commit)
            result = at(source, path)
            break
          }
          result = merged
          how = "kept"
        }
        const unchanged = same(result, at(now_commit, path)) ||
          (result instanceof Uint8Array && same(result, yield* this._text(at(now_commit, path))))
        if (!unchanged) out.push([path, how, result, source])
      }
      return [now_commit, out] as const
    })
  }

  _tree(
    commit: string,
    paths: ReadonlyArray<string>
  ): Effect.Effect<Map<string, readonly [string, string]>, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const wanted = new Set(paths)
      const found = new Map<string, readonly [string, string]>()
      for (let i = 0; i < paths.length; i += 200) {
        const out = yield* this._git(["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...paths.slice(i, i + 200)])
        for (const row of out.split("\0")) {
          const tab = row.indexOf("\t")
          const meta = tab < 0 ? row : row.slice(0, tab)
          const path = tab < 0 ? "" : row.slice(tab + 1)
          if (wanted.has(path)) {
            const [mode, , oid] = meta.split(" ")
            found.set(path, [mode!, oid!])
          }
        }
      }
      return found
    })
  }

  _blob(oid: string): Effect.Effect<Uint8Array, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const got = yield* run([...GIT, `--git-dir=${this.git_dir}`, "cat-file", "blob", oid], undefined, yield* git_env)
        .pipe(Effect.orDie)
      if (Option.isNone(got)) return yield* Effect.die(new Error(`git cat-file timed out after ${TIMEOUT_S} seconds`))
      if (got.value.code !== 0) {
        return yield* Effect.fail(
          new SnapshotError({ message: py_head(py_strip(utf8_decode(got.value.stderr, "replace")), 500) })
        )
      }
      return got.value.stdout
    })
  }

  _text(version: Version): Effect.Effect<Uint8Array | null, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      let data: Version = version
      if (data !== null && !(data instanceof Uint8Array)) {
        data = data[0] === "100644" || data[0] === "100755" ? yield* this._blob(data[1]) : null
      }
      return data instanceof Uint8Array && !data.includes(0) ? data : null
    })
  }

  _merge(ours: Version, base: Version, theirs: Version): Effect.Effect<Uint8Array | null, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const texts: Array<Uint8Array> = []
      for (const v of [ours, base, theirs]) {
        const t = yield* this._text(v)
        if (t === null) return null
        texts.push(t)
      }
      const env = yield* git_env
      return yield* Effect.scoped(Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "freehand-merge-" })
        const names: Array<string> = []
        for (const [i, name] of ["current", "turn-end", "turn-start"].entries()) {
          yield* fs.writeFile(path_join(tmp, name), texts[i]!)
          names.push(path_join(tmp, name))
        }
        const got = yield* run([...GIT, "merge-file", "-p", ...names], undefined, env)
        return Option.isSome(got) && got.value.code === 0 ? got.value.stdout : null
      })).pipe(Effect.orElseSucceed(() => null))
    })
  }

  changes_since(commit: string): Effect.Effect<Array<Change>, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const now_commit = yield* this._commit("now")
      return Snapshots._pairs(yield* this._git(["diff", "--name-status", "--no-renames", "-z", commit, now_commit]))
    })
  }

  diff(
    commit: string,
    to: string | null = null,
    max_chars = 400_000,
    path = "",
    paths: ReadonlyArray<string> | null = null
  ): Effect.Effect<Dict, SnapshotError, Services> {
    const spec = path ? ["--", path] : paths && paths.length ? ["--", ...paths.map((p) => `:(literal)${p}`)] : []
    return Effect.gen({ self: this }, function*() {
      const [end, files, patch] = yield* this._locked(Effect.gen({ self: this }, function*() {
        const end = to || (yield* this._commit("now"))
        const status = new Map<string, string>()
        const named = yield* this._git(["diff", "--name-status", "--no-renames", "-z", commit, end, ...spec])
        for (const [s, p] of Snapshots._pairs(named)) status.set(p, s)
        const files: Array<Dict> = []
        const numstat = yield* this._git(["diff", "--numstat", "--no-renames", "-z", commit, end, ...spec])
        for (const row of numstat.split("\0")) {
          const [added = "", deleted = "", ...rest] = row.split("\t")
          const file = rest.join("\t")
          if (file) {
            files.push({
              path: file,
              status: status.get(file) ?? "M",
              binary: added === "-",
              added: /^\d+$/.test(added) ? Number(added) : 0,
              deleted: /^\d+$/.test(deleted) ? Number(deleted) : 0
            })
          }
        }
        const patch = max_chars
          ? yield* this._git(["diff", "--no-renames", "--no-color", "--no-ext-diff", "--unified=3", commit, end, ...spec])
          : ""
        return [end, files, patch] as const
      }))
      const cut = py_len(patch) > max_chars
      return { commit, to: end, files, patch: py_head(patch, max_chars), cut }
    })
  }

  static _pairs(out: string): Array<Change> {
    const parts = out.split("\0").filter((p) => p)
    const pairs: Array<Change> = []
    for (let i = 0; i < parts.length - 1; i += 2) pairs.push([parts[i]!, parts[i + 1]!])
    return pairs
  }

  undo(
    require_end = false,
    force = false
  ): Effect.Effect<readonly [Dict, Array<Change>] | null, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const entries = yield* this.entries()
      if (!entries.length) return null
      const last = entries.at(-1)!
      const changes = yield* this._locked(Effect.gen({ self: this }, function*() {
        const planned = yield* this.plan([last])
        if (require_end && planned === null) {
          return yield* Effect.fail(new SnapshotError({
            message: "This checkpoint has no recorded turn end. Its authorship cannot be established; " +
              "inspect the diff and restore individual files in Git instead."
          }))
        }
        const changes = planned === null
          ? yield* this._restore(String(last.commit))
          : yield* this._apply(planned[0], planned[1], force)
        yield* this._save(entries.slice(0, -1))
        return changes
      }))
      return [last, changes] as const
    })
  }

  preview_restore_to(commit: string): Effect.Effect<Array<Dict>, SnapshotError, Services> {
    return this._locked(Effect.gen({ self: this }, function*() {
      const entries = yield* this.entries()
      const found = entries.findIndex((e) => e.commit === commit)
      const planned = yield* this.plan(entries.slice(found < 0 ? entries.length : found))
      if (planned === null) {
        return yield* Effect.fail(new SnapshotError({
          message: "These checkpoints have no recorded turn end. Use Git to restore reviewed files."
        }))
      }
      const [now_commit, steps] = planned
      const current = yield* this._tree(now_commit, steps.map(([path]) => path))
      yield* this._check_restore(steps.map(([path, , result]) => [_status(current.get(path) ?? null, result), path]))
      const stats = new Map<string, Dict>()
      const sources = [...new Set(steps.filter(([, , r]) => !(r instanceof Uint8Array)).map(([, , , s]) => s))]
      for (const source of sources) {
        const paths = steps.filter(([, , r, s]) => s === source && !(r instanceof Uint8Array)).map(([p]) => p)
        const files = (yield* this.diff(now_commit, source, 0, "", paths)).files as Array<Dict>
        for (const f of files) stats.set(String(f.path), f)
      }
      const files: Array<Dict> = []
      for (const [path, how, result] of steps) {
        const row: Dict = {
          path,
          status: _status(current.get(path) ?? null, result),
          kept: how === "kept",
          conflict: how === "conflict",
          binary: false,
          added: 0,
          deleted: 0
        }
        if (result instanceof Uint8Array) {
          const old = (yield* this._text(current.get(path) ?? null)) ?? new Uint8Array()
          const [added, deleted] = _counts(old, result)
          Object.assign(row, { added, deleted })
        } else if (stats.has(path)) {
          const s = stats.get(path)!
          Object.assign(row, { binary: s.binary, added: s.added, deleted: s.deleted })
        }
        files.push(row)
      }
      return files
    }))
  }

  restore_to(commit: string, require_end = false, force = false): Effect.Effect<Array<Change>, SnapshotError, Services> {
    return this._locked(Effect.gen({ self: this }, function*() {
      const entries = yield* this.entries()
      const found = entries.findIndex((e) => e.commit === commit)
      const at = found < 0 ? entries.length : found
      const planned = yield* this.plan(entries.slice(at))
      if (require_end && planned === null) {
        return yield* Effect.fail(new SnapshotError({
          message: "These checkpoints have no recorded turn end. Use Git to restore reviewed files."
        }))
      }
      const changes = planned === null
        ? yield* this._restore(commit)
        : yield* this._apply(planned[0], planned[1], force)
      yield* this._save(entries.slice(0, at))
      return changes
    }))
  }

  _apply(now_commit: string, steps: ReadonlyArray<Step>, force = false): Effect.Effect<Array<Change>, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const conflicts = steps.filter(([, how]) => how === "conflict").map(([path]) => path)
      if (conflicts.length && !force) return yield* Effect.fail(new SnapshotConflict(conflicts))
      const fs = yield* FileSystem.FileSystem
      const current = yield* this._tree(now_commit, steps.map(([path]) => path))
      const changes: Array<Change> = steps.map(([path, , result]) => [_status(current.get(path) ?? null, result), path])
      yield* this._check_restore(changes)
      const by_source = new Map<string, Array<string>>()
      for (const [path, , result, source] of steps) {
        if (result === null) {
          yield* this._remove(path)
        } else if (result instanceof Uint8Array) {
          yield* this._clear_dir(path)
          const target = path_join(this.workdir, path)
          yield* fs.makeDirectory(parent_of(target), { recursive: true }).pipe(Effect.orDie)
          yield* fs.writeFile(target, result).pipe(Effect.orDie)
        } else {
          yield* this._clear_dir(path)
          by_source.set(source, [...(by_source.get(source) ?? []), path])
        }
      }
      for (const [source, paths] of by_source) {
        for (let i = 0; i < paths.length; i += 200) {
          yield* this._git(["checkout", source, "--", ...paths.slice(i, i + 200).map((p) => `:(literal)${p}`)])
        }
      }
      this.overwritten = conflicts.length ? [now_commit, conflicts] : null
      return changes
    })
  }

  restore_paths(commit: string, paths: ReadonlyArray<string>): Effect.Effect<Array<Change>, SnapshotError, Services> {
    const wanted = new Set(paths)
    return this._locked(Effect.gen({ self: this }, function*() {
      const changes = (yield* this.changes_since(commit)).filter(([, p]) => wanted.has(p))
      return yield* this._restore(commit, changes)
    }))
  }

  restore(commit: string): Effect.Effect<Array<Change>, SnapshotError, Services> {
    return this._locked(this._restore(commit))
  }

  _check_restore(changes: ReadonlyArray<Change>): Effect.Effect<void, SnapshotError, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const workdir = this.workdir
      const unreadable = (error: unknown) =>
        new SnapshotError({
          message: `Cannot check restore paths: ${exception_str(error)}. No files were changed; checkpoints were kept.`
        })
      const check = (directory: string): Effect.Effect<void, SnapshotError> =>
        Effect.gen(function*() {
          const marker = yield* fs.lstat(path_join(directory, ".git")).pipe(
            Effect.as(true),
            Effect.catch((error) => missing(error) ? Effect.succeed(false) : Effect.fail(unreadable(error)))
          )
          if (!marker) return
          const path = directory.slice(workdir.length).replace(/^\/+/, "")
          return yield* Effect.fail(new SnapshotError({
            message: `Cannot restore files: nested Git repository at ${path}. ` +
              "The checkpoint does not contain its files or history. " +
              "No files were changed; checkpoints were kept. " +
              "Restore other files individually or use Git for this repository."
          }))
        })
      const walk = (directory: string): Effect.Effect<void, SnapshotError> =>
        Effect.gen(function*() {
          const names = yield* fs.readDirectory(directory).pipe(Effect.mapError(unreadable))
          yield* check(directory)
          for (const name of names) {
            const path = path_join(directory, name)
            const link = yield* Effect.option(fs.lstat(path))
            if (Option.isSome(link) && link.value.type === "Directory") yield* walk(path)
          }
        })
      const checked = new Set<string>()
      for (const [, path] of changes) {
        const target = path_join(workdir, path)
        for (let parent = parent_of(target); parent !== target; parent = parent_of(parent)) {
          if (parent === workdir || checked.has(parent)) break
          yield* check(parent)
          checked.add(parent)
          if (parent === "/") break
        }
        if (yield* is_real_dir(fs, target)) yield* walk(target)
      }
    })
  }

  _remove(path: string): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const target = path_join(this.workdir, path)
      if (yield* is_real_dir(fs, target)) {
        yield* fs.remove(target, { recursive: true }).pipe(Effect.catch((e) => missing(e) ? Effect.void : Effect.die(e)))
      } else {
        yield* fs.remove(target).pipe(Effect.catch((e) => missing(e) ? Effect.void : Effect.die(e)))
      }
      let parent = parent_of(target)
      while (parent !== this.workdir) {
        const info = yield* Effect.option(fs.stat(parent))
        if (Option.isNone(info) || info.value.type !== "Directory") break
        if ((yield* fs.readDirectory(parent).pipe(Effect.orDie)).length) break
        yield* fs.remove(parent).pipe(Effect.orDie)
        parent = parent_of(parent)
      }
    })
  }

  _clear_dir(path: string): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const target = path_join(this.workdir, path)
      if (yield* is_real_dir(fs, target)) yield* fs.remove(target, { recursive: true }).pipe(Effect.orDie)
    })
  }

  _restore(commit: string, given: ReadonlyArray<Change> | null = null): Effect.Effect<Array<Change>, SnapshotError, Services> {
    return Effect.gen({ self: this }, function*() {
      const changes = given === null ? yield* this.changes_since(commit) : [...given]
      yield* this._check_restore(changes)
      const to_checkout: Array<string> = []
      for (const [status, path] of changes) {
        if (status === "A") {
          yield* this._remove(path)
        } else {
          yield* this._clear_dir(path)
          to_checkout.push(path)
        }
      }
      for (let i = 0; i < to_checkout.length; i += 200) {
        yield* this._git(["checkout", commit, "--", ...to_checkout.slice(i, i + 200).map((p) => `:(literal)${p}`)])
      }
      return changes
    })
  }
}

const is_real_dir = (fs: FileSystem.FileSystem, path: string): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    const link = yield* Effect.option(fs.lstat(path))
    if (Option.isNone(link) || link.value.type === "SymbolicLink") return false
    return link.value.type === "Directory"
  })

export const _status = (current: Version, result: Version): string =>
  current === null ? "D" : result === null ? "A" : "M"

const byte_lines = (data: Uint8Array): Array<string> => {
  const lines: Array<string> = []
  let start = 0
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a || data[i] === 0x0d) {
      lines.push(latin1_decode(data.subarray(start, i)))
      if (data[i] === 0x0d && data[i + 1] === 0x0a) i += 1
      start = i + 1
    }
  }
  if (start < data.length) lines.push(latin1_decode(data.subarray(start)))
  return lines
}

const matching_blocks = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): Array<readonly [number, number, number]> => {
  const b2j = new Map<string, Array<number>>()
  b.forEach((line, j) => b2j.set(line, [...(b2j.get(line) ?? []), j]))
  const longest = (alo: number, ahi: number, blo: number, bhi: number): readonly [number, number, number] => {
    let [besti, bestj, bestsize] = [alo, blo, 0]
    let j2len = new Map<number, number>()
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>()
      for (const j of b2j.get(a[i]!) ?? []) {
        if (j < blo) continue
        if (j >= bhi) break
        const k = (j2len.get(j - 1) ?? 0) + 1
        next.set(j, k)
        if (k > bestsize) [besti, bestj, bestsize] = [i - k + 1, j - k + 1, k]
      }
      j2len = next
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      ;[besti, bestj, bestsize] = [besti - 1, bestj - 1, bestsize + 1]
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize += 1
    }
    return [besti, bestj, bestsize]
  }
  const queue: Array<readonly [number, number, number, number]> = [[0, a.length, 0, b.length]]
  const found: Array<readonly [number, number, number]> = []
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!
    const [i, j, k] = longest(alo, ahi, blo, bhi)
    if (k) {
      found.push([i, j, k])
      if (alo < i && blo < j) queue.push([alo, i, blo, j])
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi])
    }
  }
  found.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2])
  const blocks: Array<readonly [number, number, number]> = []
  let [i1, j1, k1] = [0, 0, 0]
  for (const [i2, j2, k2] of found) {
    if (i1 + k1 === i2 && j1 + k1 === j2) {
      k1 += k2
    } else {
      if (k1) blocks.push([i1, j1, k1])
      ;[i1, j1, k1] = [i2, j2, k2]
    }
  }
  if (k1) blocks.push([i1, j1, k1])
  blocks.push([a.length, b.length, 0])
  return blocks
}

export const _counts = (old: Uint8Array, data: Uint8Array): readonly [number, number] => {
  let added = 0
  let deleted = 0
  let [i, j] = [0, 0]
  for (const [ai, bj, size] of matching_blocks(byte_lines(old), byte_lines(data))) {
    deleted += ai - i
    added += bj - j
    ;[i, j] = [ai + size, bj + size]
  }
  return [added, deleted]
}

export const _literal = (path: string): string => {
  const out = Array.from(path, (ch) => "*?[]\\!#".includes(ch) ? "\\" + ch : ch).join("")
  return out.endsWith(" ") ? out.slice(0, -1) + "\\ " : out
}
