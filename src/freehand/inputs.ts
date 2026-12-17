import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import * as attachments from "./attachments.ts"
import { exit_code, truncate_middle } from "./runtime/agent.ts"
import { expanduser, path_join, pure_path, utf8_decode } from "./runtime/pycompat.ts"
import { GIT } from "./session.ts"

export const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache",
  ".pytest_cache", "dist", "build", ".tox", ".next", "target"])
export const MAX_FILES = 20000
export const GENERATED =
  /(^|\/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|node_modules)\/|\.py[co]$|\.DS_Store$/
export const IMAGE_RE = new RegExp(
  String.raw`'([^']+?\.(?:png|jpe?g|gif|webp))'|"([^"]+?\.(?:png|jpe?g|gif|webp))"|` +
    String.raw`((?:[^\s'"\\]|[\u00a0\u202f]|\\.)+\.(?:png|jpe?g|gif|webp))(?=$|[\s,.;:)!?])`,
  "giu"
)

export interface Captured {
  readonly code: number
  readonly stdout: Uint8Array
}

export const capture = (
  argv: ReadonlyArray<string>,
  cwd: string | undefined,
  seconds: number
): Effect.Effect<Captured | null, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(argv[0]!, argv.slice(1), {
      ...(cwd === undefined ? {} : { cwd }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    }))
    const [chunks, code] = yield* Effect.all([
      Stream.runCollect(handle.stdout),
      Effect.andThen(Stream.runDrain(handle.stderr), handle.exitCode)
    ], { concurrency: "unbounded" })
    return { code: Number(code), stdout: Buffer.concat(Array.from(chunks)) }
  })).pipe(
    Effect.timeoutOption(Duration.seconds(seconds)),
    Effect.map(Option.getOrNull),
    Effect.catch(() => Effect.succeed(null))
  )

export interface Native {
  readonly platform: string
  readonly wslpath: (raw: string) => Effect.Effect<Captured | null, never, ChildProcessSpawner.ChildProcessSpawner>
}

export const Native = Context.Reference<Native>("freehand/inputs/Native", {
  defaultValue: () => ({ platform: process.platform, wslpath: (raw) => capture(["wslpath", "-a", "-u", raw], undefined, 2) })
})

type Services = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

const is_file = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(path).pipe(Effect.map((info) => info.type === "File"), Effect.orElseSucceed(() => false)))

export const existing = (raw: string, cwd: string): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const given = pure_path(yield* expanduser(raw))
    const path = given.startsWith("/") ? given : pure_path(path_join(cwd, given))
    if (yield* is_file(path)) return path
    for (const [a, b] of [[" ", "\u202f"], ["\u202f", " "]] as const) {
      const other = path.replace(new RegExp(a + String.raw`(?=[AP]M\.[\p{L}\p{N}_]+$)`, "gu"), b)
      if (other !== path && (yield* is_file(other))) return other
    }
    return null
  })

const windows_absolute = (raw: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(raw) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(raw)

const _image_file = (raw: string, cwd: string, shell_escaped: boolean): Effect.Effect<string | null, never, Services> =>
  Effect.gen(function*() {
    const path = yield* existing(raw, cwd)
    if (path !== null) return path
    if (windows_absolute(raw)) {
      const native = yield* Native
      if (native.platform !== "linux") return null
      const out = yield* native.wslpath(raw)
      if (out === null) return null
      const translated = utf8_decode(out.stdout, "strict").replace(/[\r\n]+$/, "")
      if (out.code === 0 && translated.startsWith("/")) return yield* existing(translated, cwd)
      return null
    }
    if (shell_escaped) {
      const unescaped = raw.replace(/\\(.)/gu, "$1")
      if (unescaped !== raw) return yield* existing(unescaped, cwd)
    }
    return null
  })

export const walk = (
  root: string,
  skip: (name: string) => boolean,
  most: number
): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const found: Array<string> = []
    const pending = ["."]
    while (pending.length) {
      const rel = pending.shift()!
      const dir = rel === "." ? root : path_join(root, rel)
      const names = (yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as Array<string>))).sort()
      const dirs: Array<string> = []
      for (const name of names) {
        const at = rel === "." ? name : `${rel}/${name}`
        const link = Option.isSome(yield* Effect.option(fs.readLink(path_join(dir, name))))
        const info = yield* Effect.option(fs.stat(path_join(dir, name)))
        if (Option.isSome(info) && info.value.type === "Directory") {
          if (!link && !skip(name)) dirs.push(at)
        } else {
          found.push(at)
        }
      }
      if (found.length >= most) break
      pending.unshift(...dirs)
    }
    return found
  })

export class FileIndex {
  readonly root: string
  files: Array<string> = []
  dirs: Array<string> = []
  loaded = 0

  constructor(root: string) {
    this.root = root
  }

  list(): Effect.Effect<Array<string>, never, Services> {
    return Effect.gen({ self: this }, function*() {
      const now = Date.now() / 1000
      if (now - this.loaded > 15) {
        this.files = yield* this._scan()
        this.loaded = now
        const dirs = new Set<string>()
        for (const f of this.files) {
          const parts = f.split("/")
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/")
        }
        this.dirs = [...dirs].sort()
      }
      return this.files
    })
  }

  _scan(): Effect.Effect<Array<string>, never, Services> {
    return Effect.gen({ self: this }, function*() {
      const out = yield* capture([...GIT, "ls-files", "-z", "-co", "--exclude-standard"], this.root, 5)
      if (out !== null && out.code === 0) {
        return utf8_decode(out.stdout, "replace").split("\0").filter((f) => f && !GENERATED.test(f))
          .slice(0, MAX_FILES)
      }
      const found = yield* walk(this.root, (d) => SKIP_DIRS.has(d) || d.startsWith("."), MAX_FILES)
      return found.filter((p) => !GENERATED.test(p)).slice(0, MAX_FILES)
    })
  }

  matches(query: string, limit = 30): Effect.Effect<Array<string>, never, Services> {
    return Effect.gen({ self: this }, function*() {
      const q = query.toLowerCase()
      const rank = (path: string): number | null => {
        const p = path.toLowerCase()
        const base = p.slice(p.lastIndexOf("/") + 1)
        if (p.startsWith(q)) return 0
        if (base.startsWith(q)) return 1
        if (base.includes(q)) return 2
        if (p.includes(q)) return 3
        let at = 0
        for (const ch of q) {
          at = p.indexOf(ch, at)
          if (at < 0) return null
          at += ch.length
        }
        return 4
      }
      const files = yield* this.list()
      const scored: Array<readonly [number, number, string]> = []
      for (const p of [...files, ...this.dirs]) {
        const r = rank(p.replace(/\/+$/, ""))
        if (r !== null) scored.push([r, Array.from(p).length, p])
      }
      scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0))
      return scored.slice(0, limit).map(([, , p]) => p)
    })
  }
}

export const find_images = (
  text: string,
  cwd: string,
  max_bytes: number = attachments.OUTPUT_MAX,
  remaining: number = attachments.IMAGES_MAX
): Effect.Effect<readonly [Array<readonly [string, Uint8Array]>, Array<string>], never, Services> =>
  Effect.gen(function*() {
    const images: Array<readonly [string, Uint8Array]> = []
    const problems: Array<string> = []
    const seen = new Set<string>()
    for (const match of text.matchAll(IMAGE_RE)) {
      const raw = match[1] ?? match[2] ?? match[3]!
      const path = yield* _image_file(raw, cwd, match[3] !== undefined)
      if (path === null || seen.has(path)) continue
      seen.add(path)
      if (images.length >= remaining) {
        problems.push(`Only ${attachments.IMAGES_MAX} images can be attached per message.`)
        break
      }
      const prepared = yield* Effect.result(
        Effect.flatMap(attachments.read(path), (data) => attachments.prepare(data, max_bytes))
      )
      if (Result.isSuccess(prepared)) images.push([path, prepared.success])
      else problems.push(`${path} was not attached (${prepared.failure.message})`)
    }
    return [images, problems] as const
  })

export const image_path = (text: string, cwd: string): Effect.Effect<string | null, never, Services> => {
  let raw = text.trim()
  const quoted = raw.length > 1 && raw[0] === raw[raw.length - 1] && (raw[0] === "'" || raw[0] === '"')
  if (quoted) raw = raw.slice(1, -1)
  if (raw.includes("\n") || !/\.(png|jpe?g|gif|webp)$/i.test(raw)) return Effect.succeed(null)
  return _image_file(raw, cwd, !quoted)
}

export const shown_so_far = (chunks: ReadonlyArray<Uint8Array>, limit = 200_000): string => {
  const joined = Buffer.concat(chunks.slice(-200))
  const text = utf8_decode(joined.subarray(Math.max(0, joined.length - limit)), "replace").replaceAll("\r\n", "\n")
  return text.split("\n").map((line) => {
    const trimmed = line.replace(/\r+$/, "")
    return trimmed.slice(trimmed.lastIndexOf("\r") + 1)
  }).join("\n")
}

export interface ShellRun {
  readonly rc: number
  readonly output: string
  readonly stopped: boolean
}

const STOP = { killSignal: "SIGTERM", forceKillAfter: "2 seconds" } as const

export const run_shell = (
  command: string,
  cwd: string,
  max_chars: number,
  stop: Deferred.Deferred<void>
): Effect.Effect<ShellRun, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make("bash", ["-lc", command], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...STOP })
    ).pipe(Effect.orDie)
    yield* Effect.forkScoped(Effect.andThen(Deferred.await(stop), Effect.ignore(handle.kill(STOP))))
    const chunks: Array<Uint8Array> = []
    yield* Stream.runForEach(handle.all, (chunk) => Effect.sync(() => chunks.push(chunk))).pipe(Effect.ignore)
    const status = yield* handle.exitStatus.pipe(Effect.orDie)
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
    let at = 0
    for (const chunk of chunks) {
      joined.set(chunk, at)
      at += chunk.length
    }
    const rc = exit_code(status)
    return { rc, output: truncate_middle(utf8_decode(joined, "replace"), max_chars, null), stopped: rc < 0 }
  }))
