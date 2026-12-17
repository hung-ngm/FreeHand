import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { statfsSync } from "node:fs"
import * as attachments from "./attachments.ts"
import * as connections from "./connections.ts"
import type { Controller } from "./control.ts"
import * as gitflow from "./gitflow.ts"
import { suffix_of } from "./html_preview.ts"
import { type AgentServices, DEFAULT_CONFIG, VERSION } from "./runtime/agent.ts"
import * as limits from "./limits.ts"
import * as auth from "./runtime/auth.ts"
import * as compaction from "./runtime/compaction.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dumps,
  environ,
  expanduser,
  field,
  isDict,
  path_join,
  py_head,
  py_int,
  py_len,
  py_or,
  py_str,
  py_strip,
  py_tail,
  PyFloat,
  truthy,
  urlsplit,
  utf8_decode,
  which
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import { Terminal } from "./terminals.ts"
import * as ui from "./ui.ts"
import * as workbench_state from "./workbench_state.ts"

export class WorkbenchError extends Data.TaggedError("WorkbenchError")<{
  readonly message: string
  readonly status: number
  readonly code: string
}> {}

export const fail = (message: string, status = 400, code = "workbench"): Effect.Effect<never, WorkbenchError> =>
  Effect.fail(new WorkbenchError({ message, status, code }))

const terminal_error = (error: unknown): WorkbenchError =>
  new WorkbenchError({ message: error instanceof Error ? error.message : String(error), status: 400, code: "workbench" })

const base_name = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export class CsvError extends Error {}

export const csv_rows = (text: string, delimiter: string, most = 1000): Array<Array<string>> => {
  const rows: Array<Array<string>> = []
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let fields: Array<string> = []
  let field_text = ""
  let state = "start_record"
  const save = () => {
    if (field_text.length > 131072) throw new CsvError("field larger than field limit (131072)")
    fields.push(field_text)
    field_text = ""
  }
  const step = (c: string | null) => {
    const newline = c === "\n" || c === "\r"
    if (state === "start_record") {
      if (c === null) return
      if (newline) {
        state = "eat_crnl"
        return
      }
      state = "start_field"
    }
    if (state === "start_field") {
      if (newline || c === null) {
        save()
        state = c === null ? "start_record" : "eat_crnl"
      } else if (c === '"') state = "in_quoted"
      else if (c === delimiter) save()
      else {
        field_text += c
        state = "in_field"
      }
    } else if (state === "in_field") {
      if (newline || c === null) {
        save()
        state = c === null ? "start_record" : "eat_crnl"
      } else if (c === delimiter) {
        save()
        state = "start_field"
      } else field_text += c
    } else if (state === "in_quoted") {
      if (c === null) return
      if (c === '"') state = "quote_in_quoted"
      else field_text += c
    } else if (state === "quote_in_quoted") {
      if (c === '"') {
        field_text += c
        state = "in_quoted"
      } else if (c === delimiter) {
        save()
        state = "start_field"
      } else if (newline || c === null) {
        save()
        state = c === null ? "start_record" : "eat_crnl"
      } else {
        field_text += c
        state = "in_field"
      }
    } else if (state === "eat_crnl") {
      if (c === null) state = "start_record"
      else if (!newline) {
        throw new CsvError("new-line character seen in unquoted field - do you need to open the file with newline=''?")
      }
    }
  }
  let at = 0
  while (at < lines.length) {
    do {
      if (at >= lines.length) {
        if (fields.length || state !== "start_record") {
          save()
          state = "start_record"
        }
        break
      }
      for (const c of lines[at++]!) step(c)
      step(null)
    } while (state !== "start_record")
    rows.push(fields.slice(0, 100))
    fields = []
    if (rows.length > most) break
  }
  return rows
}

export const require = (condition: unknown, message: string, status = 400): Effect.Effect<void, WorkbenchError> =>
  condition ? Effect.void : fail(message, status)

const SHLEX_SPACE = " \t\r\n"

const shlex_split = (text: string): Array<string> => {
  const chars = Array.from(text)
  const out: Array<string> = []
  let token = ""
  let started = false
  let i = 0
  while (i < chars.length) {
    const c = chars[i]!
    if (SHLEX_SPACE.includes(c)) {
      if (started) out.push(token)
      token = ""
      started = false
      i += 1
    } else if (c === "\\") {
      if (i + 1 >= chars.length) throw new Error("No escaped character")
      token += chars[i + 1]
      started = true
      i += 2
    } else if (c === "'") {
      const close = chars.indexOf("'", i + 1)
      if (close < 0) throw new Error("No closing quotation")
      token += chars.slice(i + 1, close).join("")
      started = true
      i = close + 1
    } else if (c === "\"") {
      started = true
      i += 1
      while (true) {
        if (i >= chars.length) throw new Error("No closing quotation")
        const d = chars[i]!
        if (d === "\"") {
          i += 1
          break
        }
        if (d === "\\") {
          if (i + 1 >= chars.length) throw new Error("No escaped character")
          const next = chars[i + 1]!
          token += next === "\"" || next === "\\" ? next : d + next
          i += 2
          continue
        }
        token += d
        i += 1
      }
    } else {
      token += c
      started = true
      i += 1
    }
  }
  if (started) out.push(token)
  return out
}

export const parse_mcp = (
  command: string,
  pairs: string
): Effect.Effect<readonly [Array<string>, Record<string, string>], WorkbenchError> =>
  Effect.gen(function*() {
    let argv: Array<string>
    let entries: Array<string>
    try {
      argv = shlex_split(command)
      entries = shlex_split(pairs)
    } catch (error) {
      return yield* fail(`Check the quotes: ${error instanceof Error ? error.message : String(error)}`)
    }
    yield* require(entries.every((item) => item.includes("=") && item.split("=", 1)[0]),
      "Use NAME=VALUE for each entry.")
    const split = (item: string) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)] as const
    return [argv, Object.fromEntries(entries.map(split))] as const
  })

const within = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith("/") ? root : root + "/")

export const inside = (
  root: string,
  raw: unknown = ".",
  exists = true
): Effect.Effect<string, WorkbenchError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    yield* require(typeof raw === "string" && !Array.from(raw).some((c) => c.codePointAt(0)! < 32), "Invalid path.")
    const base = yield* session.resolve(root)
    const given = raw as string
    const path = yield* session.resolve(given.startsWith("/") ? given : path_join(base, given))
    yield* require(within(base, path), "That path is outside this working folder.", 403)
    const fs = yield* FileSystem.FileSystem
    yield* require(!exists || (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))),
      "That path no longer exists.", 404)
    return path
  })

const parent_of = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at <= 0 ? "/" : path.slice(0, at)
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const relative_to = (root: string, path: string): string => path === root ? "." : path.slice(root.length + 1)

const under = (root: string, path: string): boolean => path !== root && within(root, path)

export type Services = session.Services

const is_dir = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(Effect.option(fs.stat(path)), (info) => Option.isSome(info) && info.value.type === "Directory"))

const is_file = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(Effect.option(fs.stat(path)), (info) => Option.isSome(info) && info.value.type === "File"))

const is_link = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(Effect.option(fs.readLink(path)), Option.isSome))

const exists = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)))

const time_ns: Effect.Effect<bigint> = Clock.currentTimeNanos

export const run = (
  cwd: string,
  args: ReadonlyArray<string>,
  timeout = 20
): Effect.Effect<string, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const base = yield* environ
    const env: Record<string, string> = {
      ...Object.fromEntries(Object.entries(base).filter(([k]) => !k.startsWith("GIT_"))),
      GIT_LITERAL_PATHSPECS: "1",
      GIT_TERMINAL_PROMPT: "0"
    }
    const ran = yield* Effect.scoped(Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(args[0]!, args.slice(1), {
        cwd,
        env,
        extendEnv: false,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe"
      }))
      const [out, err, code] = yield* Effect.all([
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ], { concurrency: "unbounded" })
      return { out, err, code: Number(code) }
    })).pipe(
      Effect.timeoutOption(Duration.seconds(timeout)),
      Effect.catch(() => fail(`Could not start ${args[0]}. Is it installed?`, 409))
    )
    if (Option.isNone(ran)) {
      return yield* fail("The operation timed out. Check the terminal before trying it again.", 409)
    }
    const { out, err, code } = ran.value
    yield* require(code === 0, py_tail(err || out || "The operation failed.", 4000), 409)
    return py_head(out, 1_000_000)
  })

export const GIT = ["git", "-c", "core.fsmonitor=false", "-c", "credential.interactive=false"] as const

export const git = (cwd: string, ...args: Array<string>): Effect.Effect<string, WorkbenchError, Services> =>
  run(cwd, [...GIT, ...args])

export const git_slow = (
  cwd: string,
  timeout: number,
  ...args: Array<string>
): Effect.Effect<string, WorkbenchError, Services> => run(cwd, [...GIT, ...args], timeout)

const joined = (folder: string, name: string): string => name.startsWith("/") ? name : path_join(folder, name)

export const in_related_worktree = (cwd: string, path: string): Effect.Effect<boolean, never, Services> => {
  const identity = (folder: string) =>
    Effect.gen(function*() {
      const lines = session.splitlines(
        yield* git_slow(folder, 2, "rev-parse", "--show-toplevel", "--git-common-dir")
      )
      if (lines.length !== 2 || !lines.every((l) => l)) return null
      return [yield* session.resolve(joined(folder, lines[0]!)), yield* session.resolve(joined(folder, lines[1]!))]
    })
  return Effect.gen(function*() {
    const listing = yield* git_slow(cwd, 2, "worktree", "list", "--porcelain", "-z")
    if (!listing.endsWith("\0\0")) return false
    for (const block of listing.split("\0\0")) {
      const fields = new Map(block.split("\0").map((f) => {
        const at = f.indexOf(" ")
        return at >= 0 ? [f.slice(0, at), f.slice(at + 1)] as const : [f, ""] as const
      }))
      const raw = fields.get("worktree")
      if (!raw || fields.has("bare") || fields.has("prunable")) continue
      const root = yield* session.resolve(raw)
      if (!under(root, path)) continue
      const source = yield* identity(cwd)
      if (!source || root === source[0]) continue
      const found = yield* identity(root)
      return found !== null && found[0] === root && found[1] === source[1]
    }
    return false
  }).pipe(Effect.catch(() => Effect.succeed(false)))
}

export const git_root = (cwd: string): Effect.Effect<string, WorkbenchError, Services> =>
  Effect.flatMap(git(cwd, "rev-parse", "--show-toplevel"), (out) => session.resolve(py_strip(out)))

export const git_status = (cwd: string): Effect.Effect<Dict, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const root = yield* git_root(cwd)
    const fields = (yield* git(root, "status", "--porcelain=v1", "-z", "--untracked-files=normal")).split("\0")
    const rows: Array<Dict> = []
    while (fields.length) {
      const row = fields.shift()!
      if (!row) continue
      const old = "RC".includes(row[0]!) || "RC".includes(row[1] ?? "") ? fields.shift() ?? null : null
      rows.push({ index: row[0], worktree: row[1], path: row.slice(3), from: old })
    }
    const branch = py_strip(yield* git(root, "branch", "--show-current"))
    const branches = session.splitlines(yield* git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads"))
    const worktrees: Array<Dict> = []
    for (const block of py_strip(yield* git(root, "worktree", "list", "--porcelain")).split("\n\n")) {
      const entry: Dict = {}
      for (const line of session.splitlines(block)) {
        const at = line.indexOf(" ")
        entry[at >= 0 ? line.slice(0, at) : line] = at >= 0 ? line.slice(at + 1) : ""
      }
      if (truthy(entry.worktree)) worktrees.push(entry)
    }
    const log = branches.length ? yield* git(root, "log", "-30", "--format=%h%x09%an%x09%ar%x09%s") : ""
    let upstream = ""
    let ahead = 0
    let behind = 0
    yield* Effect.gen(function*() {
      upstream = py_strip(yield* git(root, "rev-parse", "--abbrev-ref", "@{upstream}"))
      const counts = (yield* git(root, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")).trim().split(/\s+/)
      ahead = Number(counts[0])
      behind = Number(counts[1])
    }).pipe(Effect.catchTag("WorkbenchError", () => Effect.void))
    return {
      root,
      branch,
      branches,
      files: rows,
      log,
      upstream,
      ahead,
      behind,
      worktrees,
      remotes: session.splitlines(yield* git(root, "remote")),
      stashes: session.splitlines(yield* git(root, "stash", "list"))
    }
  })

const LOOPBACK = ["127.0.0.1", "localhost", "::1"]

export const endpoint = (value: unknown): Effect.Effect<string, WorkbenchError> =>
  Effect.gen(function*() {
    yield* require(typeof value === "string", "An endpoint must be a URL.")
    const url = value as string
    const parts = urlsplit(url)
    const netloc = parts.netloc
    if (netloc.includes("[") !== netloc.includes("]")) return yield* fail("Invalid endpoint URL.")
    const at = netloc.lastIndexOf("@")
    const userinfo = at >= 0 ? netloc.slice(0, at) : null
    const colon = userinfo === null ? -1 : userinfo.indexOf(":")
    const username = userinfo === null ? null : colon < 0 ? userinfo : userinfo.slice(0, colon)
    const password = userinfo === null || colon < 0 ? null : userinfo.slice(colon + 1)
    const host = netloc.slice(at + 1)
    const name = host.startsWith("[")
      ? host.slice(1, host.includes("]") ? host.indexOf("]") : undefined)
      : host.split(":")[0]!
    const hostname = name === "" ? null : name.toLowerCase()
    const hash = url.indexOf("#")
    const fragment = hash >= 0 ? url.slice(hash + 1) : ""
    yield* require(
      (parts.scheme === "http" || parts.scheme === "https") && hostname && !username && !password && !parts.query &&
        !fragment,
      "Use an http(s) endpoint without credentials, query parameters or fragments."
    )
    yield* require(parts.scheme === "https" || LOOPBACK.includes(hostname!),
      "Remote endpoints must use HTTPS. HTTP is allowed only on loopback.")
    return url.replace(/\/+$/, "")
  })

export const scripts = (project: string | null): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const saved = field(settings, "project_scripts")
    const items = project && isDict(saved) ? field(saved, project) : null
    return Array.isArray(items) ? items.filter(isDict) : []
  })

export const save_scripts = (
  project: string,
  items: unknown
): Effect.Effect<Array<Dict>, WorkbenchError | session.SettingsError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    yield* require(Array.isArray(items) && items.length <= 30, "Save up to 30 scripts.")
    const clean: Array<Dict> = []
    for (const item of items as Array<unknown>) {
      yield* require(isDict(item), "Invalid script.")
      const name = py_strip(py_str(py_or(field(item as Dict, "name"), "")))
      const command = py_strip(py_str(py_or(field(item as Dict, "command"), "")))
      yield* require(
        name && command && py_len(name) <= 60 && py_len(command) <= 4000 && !command.includes("\n"),
        "Each script needs a name (up to 60 characters) and one command line."
      )
      clean.push({ name, command, setup: truthy(field(item as Dict, "setup")) })
    }
    const raw = field(yield* session.load_settings, "project_scripts")
    const saved: Dict = isDict(raw) ? { ...raw } : {}
    if (clean.length) saved[project] = clean
    else delete saved[project]
    yield* session.save_setting("project_scripts", saved)
    return clean
  })

export const ADVANCED = new Set([
  "provider",
  "model",
  "api_base",
  "api_key_env",
  "auth",
  "reasoning_effort",
  "gateway",
  "request_extra",
  "bash_timeout_s",
  "retry_budget_s",
  "shell_environment_policy",
  "request_max_retries",
  "stream_max_retries",
  "unbounded_connection_retries",
  "stream_idle_timeout_ms",
  "compaction",
  "context_window",
  "max_output_tokens",
  "image_max_bytes",
  "model_options",
  "service_tier"
])

const MODEL_OPTIONS = new Set([
  "context_window",
  "max_output_tokens",
  "image_max_bytes",
  "reasoning_effort",
  "request_extra",
  "service_tier"
])

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const is_int = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value)

const numeric = (value: unknown): number | null =>
  is_int(value) ? value : value instanceof PyFloat ? value.value : null

export const validate_advanced = (values: Dict): Effect.Effect<void, WorkbenchError> =>
  Effect.gen(function*() {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) continue
      if (key === "compaction") {
        compaction.validate(value)
      } else if (key === "api_base") {
        yield* endpoint(value)
      } else if (key === "gateway") {
        const allowed = ["api_base", "api_key_env", "accounts", "anthropic_api_base"]
        yield* require(isDict(value) && Object.keys(value).every((k) => allowed.includes(k)),
          "Gateway uses api_base, api_key_env, accounts and optional anthropic_api_base.")
        const gateway = value as Dict
        yield* endpoint(field(gateway, "api_base"))
        if (Object.hasOwn(gateway, "anthropic_api_base")) yield* endpoint(gateway.anthropic_api_base)
        const accounts = field(gateway, "accounts", {})
        yield* require(
          isDict(accounts) && Object.keys(accounts).length <= 100 &&
            Object.values(accounts).every((v) => typeof v === "string"),
          "Gateway accounts must map model prefixes to account names."
        )
        const key_env = field(gateway, "api_key_env", "OPENAI_API_KEY")
        yield* require(typeof key_env === "string" && ENV_NAME.test(key_env),
          "Choose the environment variable containing the gateway key.")
      } else if (key === "provider") {
        yield* require(typeof value === "string" && Object.hasOwn(providers.PROVIDERS, value), "Unknown provider.")
      } else if (key === "auth") {
        yield* require(["auto", "chatgpt", "api_key", "google", "none"].includes(value as string),
          "Unknown authentication method.")
      } else if (key === "api_key_env") {
        yield* require(typeof value === "string" && ENV_NAME.test(value),
          "Choose the environment variable containing the API key.")
      } else if (key === "service_tier") {
        yield* require(typeof value === "string" && py_len(value) > 0 && py_len(value) <= 100 && !/\s/u.test(value),
          "Service tier must be a nonempty name, or null to leave it unspecified.")
      } else if (key === "context_window" || key === "max_output_tokens") {
        yield* require(is_int(value) && 1 <= value && value <= 100_000_000, `Invalid ${key} token limit.`)
      } else if (key === "image_max_bytes") {
        yield* require(is_int(value) && attachments.OUTPUT_MIN <= value && value <= attachments.OUTPUT_MAX,
          "Invalid image byte limit.")
      } else if (key === "model_options") {
        yield* require(isDict(value) && Object.keys(value).length <= 200,
          "Model options must be an object of model IDs.")
        for (const [model, options] of Object.entries(value as Dict)) {
          yield* require(
            py_len(model) > 0 && py_len(model) <= 1000 && isDict(options) &&
              Object.keys(options).every((k) => MODEL_OPTIONS.has(k)),
            "Invalid model options."
          )
          yield* validate_advanced(options as Dict)
        }
      } else if (key === "request_extra" || key === "shell_environment_policy") {
        yield* require(isDict(value), `${key} must be a JSON object.`)
      } else if (key === "bash_timeout_s" || key === "retry_budget_s") {
        const n = numeric(value)
        yield* require(n !== null && 1 <= n && n <= 86400, `${key} must be 1–86400 seconds.`)
      } else if (key === "request_max_retries" || key === "stream_max_retries") {
        yield* require(is_int(value) && 0 <= value && value <= 100, `${key} must be 0–100 retries.`)
      } else if (key === "stream_idle_timeout_ms") {
        yield* require(is_int(value) && 1 <= value && value <= 86400000, `${key} must be 1–86400000 milliseconds.`)
      } else if (key === "unbounded_connection_retries") {
        yield* require(typeof value === "boolean", `${key} must be true or false.`)
      } else {
        yield* require(typeof value === "string" && py_len(value) <= 1000, `Invalid ${key}.`)
      }
    }
  })

export const locked = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.map(auth._lock_state(fs, path_join(path, ".state/session.pid"), false), (state) => state === "held"))

export const all_records = (trash = false): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = path_join(yield* auth.home, trash ? "trash" : "sessions")
    const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))
    const found: Array<Dict> = []
    for (const name of names) {
      const p = path_join(root, name)
      if (!(yield* is_dir(p)) || (yield* is_link(p)) || !(yield* is_file(path_join(p, "session.json")))) continue
      found.push({ ...(yield* session.info(p)), id: name, trash })
    }
    return found
  })

const copy_tree = (source: string, target: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(target).pipe(Effect.orDie)
    for (const name of (yield* fs.readDirectory(source).pipe(Effect.orDie)).sort()) {
      if (name === ".git") continue
      const from = path_join(source, name)
      const to = path_join(target, name)
      const link = yield* Effect.option(fs.readLink(from))
      if (Option.isSome(link)) yield* fs.symlink(link.value, to).pipe(Effect.orDie)
      else if (yield* is_dir(from)) yield* copy_tree(from, to)
      else yield* fs.copyFile(from, to).pipe(Effect.orDie)
    }
  })

const copy_symlinks = (source: string, target: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(target).pipe(Effect.orDie)
    for (const name of yield* fs.readDirectory(source).pipe(Effect.orDie)) {
      const from = path_join(source, name)
      const to = path_join(target, name)
      const link = yield* Effect.option(fs.readLink(from))
      if (Option.isSome(link)) yield* fs.symlink(link.value, to).pipe(Effect.orDie)
      else if (yield* is_dir(from)) yield* copy_symlinks(from, to)
      else yield* fs.copyFile(from, to).pipe(Effect.orDie)
    }
  })

const move = (source: string, target: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const renamed = yield* Effect.option(fs.rename(source, target))
    if (Option.isSome(renamed)) return
    if (yield* is_dir(source)) yield* copy_symlinks(source, target)
    else yield* fs.copyFile(source, target).pipe(Effect.orDie)
    yield* fs.remove(source, { recursive: true }).pipe(Effect.orDie)
  })

const disk_free = (path: string): number => {
  const info = statfsSync(path)
  return Number(info.bavail) * Number(info.bsize)
}

export const read_json = (path: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* Effect.option(fs.readFileString(path))
    if (Option.isNone(raw)) return {}
    try {
      const value = JSON.parse(raw.value)
      return isDict(value) ? value : {}
    } catch {
      return {}
    }
  })

export const inventory = (
  root: string
): Effect.Effect<readonly [number, number, boolean], never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    let size = 0
    let count = 0
    const walk = (folder: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
      Effect.gen(function*() {
        const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => [] as Array<string>))
        const dirs: Array<string> = []
        for (const name of names) {
          const path = path_join(folder, name)
          if (yield* is_link(path)) continue
          if (yield* is_dir(path)) {
            dirs.push(path)
            continue
          }
          const info = yield* Effect.option(fs.stat(path))
          if (Option.isSome(info)) {
            size += Number(info.value.size)
            count += 1
          }
          if (count >= 200_000) return true
        }
        for (const dir of dirs) {
          if (yield* walk(dir)) return true
        }
        return false
      })
    const cut = yield* walk(root)
    return [size, count, cut] as const
  })

const config_problem: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.suspend(() =>
  Effect.map(
    Effect.option(Effect.flip(session.read_settings)),
    (found) => Option.isSome(found) ? found.value.message : null
  )
)

export interface WorkbenchHub {
  readonly cwd: string
  readonly build: string
  busy(): boolean
  listed_sessions(): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem>
  row(s: Dict): Dict
  readonly controllers: ReadonlyMap<string, Controller>
  controller(sid: string): Effect.Effect<Controller, unknown, session.Services | AgentServices>
  projects(cwd: string | null, limit: number): Effect.Effect<Array<Dict>, never, session.Services>
  credentials(): Effect.Effect<Array<Dict>, never, session.Services>
  list_project(raw: unknown, listed: boolean): Effect.Effect<string, unknown, session.Services>
}

const UNLOCKED = new Set(["state", "endpoint-key", "advanced", "connection", "connection-models", "limits-install"])

const SESSION_NAME = /^[A-Za-z0-9_.-]+$/

const workdir_of = (c: Controller): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.flatMap(expanduser(py_str(py_or(field(c.agent.cfg, "workdir"), c.cwd))), session.resolve)

export class Workbench {
  readonly hub: WorkbenchHub
  readonly terminals = new Map<string, Terminal>()
  readonly started = Date.now() / 1000
  readonly lock = Semaphore.makeUnsafe(1)
  run: (cwd: string, args: ReadonlyArray<string>, timeout?: number) => Effect.Effect<string, WorkbenchError, Services> =
    run

  constructor(hub: WorkbenchHub) {
    this.hub = hub
  }

  terminals_running(): boolean {
    return [...this.terminals.values()].some((t) => t.poll() === null)
  }

  close(): Effect.Effect<void> {
    return Effect.promise(() => Promise.all([...this.terminals.values()].map((t) => t.close())))
  }

  context(data: Dict) {
    return Effect.gen({ self: this }, function*() {
      const sid = field(data, "session")
      yield* require(typeof sid === "string" && sid, "Open or create a conversation first.", 409)
      const c = yield* this.hub.controller(sid as string)
      const cwd = yield* workdir_of(c)
      yield* require(yield* is_dir(cwd),
        "The working folder is missing. Restore it or start a conversation in another folder.", 409)
      return [c, cwd] as const
    })
  }

  place(data: Dict) {
    return Effect.gen({ self: this }, function*() {
      if (field(data, "session")) {
        const [c, cwd] = yield* this.context(data)
        return [c, cwd, session.project_path(yield* session.info(c.dir))] as const
      }
      const raw = field(data, "folder")
      yield* require(typeof raw === "string" && raw, "Choose a project first.", 409)
      const folder = yield* session.resolve(yield* expanduser(raw as string))
      const listed = new Set<string>()
      for (const p of yield* this.hub.projects(this.hub.cwd, 10 ** 6)) {
        listed.add(yield* session.resolve(py_str(p.path)))
      }
      yield* require(listed.has(folder) && (yield* is_dir(folder)), "That folder is not a project of the sidebar.", 404)
      return [null, folder, folder] as const
    })
  }

  idle_folder(cwd: string, terminals = false) {
    return Effect.gen({ self: this }, function*() {
      const resolved = yield* session.resolve(cwd)
      if (terminals) {
        let open = false
        for (const t of this.terminals.values()) {
          if (t.poll() === null && (yield* session.resolve(t.cwd)) === resolved) open = true
        }
        yield* require(!open, "Close terminals in this working folder before moving or removing it.", 409)
      }
      for (const c of Array.from(this.hub.controllers.values())) {
        if ((yield* workdir_of(c)) === resolved) yield* c.idle()
      }
      for (const record of yield* all_records()) {
        if ((yield* session.resolve(py_str(py_or(field(record, "cwd"), "/")))) === resolved) {
          yield* require(!(yield* locked(py_str(record.path))), "A session is working in this folder.", 409)
        }
      }
    })
  }

  get(action: string, data: Dict) {
    return Effect.gen({ self: this }, function*() {
      if (action === "state") return yield* workbench_state.read
      if (action === "connections") return yield* connections.overview
      const home = yield* auth.home
      if (action === "health") {
        const problem = yield* config_problem
        return {
          version: VERSION,
          pid: process.pid,
          started: this.started,
          busy: this.hub.busy(),
          build: this.hub.build,
          home,
          git: (yield* which("git")) !== null,
          disk_free: disk_free(home),
          ui_bytes: yield* workbench_state.size,
          terminals: this.terminals.size,
          config_ok: problem === null,
          config_error: problem
        }
      }
      if (action === "trash") {
        return {
          items: (yield* all_records(true)).map((s) => ({
            id: s.id,
            title: field(s, "title"),
            cwd: field(s, "cwd"),
            updated: field(s, "updated")
          }))
        }
      }
      if (action === "workspaces") {
        const records = [...yield* all_records(), ...yield* all_records(true)]
        const resolved: Array<string> = []
        for (const s of records) resolved.push(yield* session.resolve(py_str(py_or(field(s, "cwd"), "/"))))
        const rows: Array<Dict> = []
        const root = path_join(home, "workspaces")
        const fs = yield* FileSystem.FileSystem
        const names = (yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))).sort()
        for (const name of names) {
          const path = path_join(root, name)
          if (!(yield* is_dir(path)) || (yield* is_link(path))) continue
          const [size, count, cut] = yield* inventory(path)
          const real = yield* session.resolve(path)
          const owners = records.filter((_, i) => resolved[i] === real)
            .map((s) => ({ id: s.id, title: field(s, "title"), trash: s.trash }))
          rows.push({ id: name, path, bytes: size, files: count, partial: cut, owners })
        }
        return { items: rows, free: disk_free(home) }
      }
      if (action === "usage" || action === "tasks") {
        const rows: Array<Dict> = []
        let seen: unknown
        try {
          seen = JSON.parse((yield* workbench_state.read)["freehand.seen"] ?? "{}")
        } catch {
          seen = {}
        }
        for (const s of yield* this.hub.listed_sessions()) {
          const row = this.hub.row(s)
          const dir = py_str(s.path)
          const meta = isDict(s.meta) ? s.meta : {}
          row.busy = truthy(row.busy) || (yield* locked(dir))
          const ended = yield* read_json(path_join(path_join(dir, ".state"), "workbench.json"))
          const outcome = field(ended, "outcome")
          let state = py_or(outcome, field(meta, "status", ""))
          if (!truthy(row.busy) && field(meta, "status") === "running") state = "interrupted"
          const config = yield* read_json(path_join(dir, "config.json"))
          const service = yield* ui.service_text(config, py_str(py_or(field(meta, "auth"), "")))
          Object.assign(row, {
            updated: s.updated,
            cost: field(meta, "cost_usd", 0),
            cost_known: field(meta, "cost_known", true),
            model: field(config, "model", ""),
            service,
            plan: (ui.PLAN_SERVICES as ReadonlyArray<string>).includes(service),
            input: field(meta, "input_tokens", 0),
            output: field(meta, "output_tokens", 0),
            status: state,
            seen: isDict(seen) ? field(seen, py_str(s.id), 0) : 0,
            summary: outcome === state ? py_str(py_or(field(ended, "summary"), "")) : ""
          })
          const c = this.hub.controllers.get(py_str(s.id))
          if (truthy(row.busy)) {
            const live = py_or(c ? c.agent.meta : null, meta) as Dict
            Object.assign(row, {
              since: py_or(c ? py_or(c.asked_at, c.elsewhere_since) : null, py_or(field(s, "asked"), s.updated)),
              doing: c && c.busy ? c.doing : null,
              steps: field(live, "model_calls", 0),
              commands: field(live, "bash_calls", 0)
            })
          }
          rows.push(row)
        }
        return { items: rows, note: "Local session estimates, not a provider bill or remaining subscription quota." }
      }
      if (action === "limits") {
        const rows: Array<Dict> = []
        for (const cred of yield* this.hub.credentials()) {
          const found = truthy(cred.present) ? yield* limits.read(py_str(cred.id), field(data, "fresh") === "1") : null
          if (found) rows.push({ id: cred.id, name: cred.name, ...found })
        }
        return { items: rows }
      }
      if (action === "model-metadata") {
        const model = field(data, "model", "")
        yield* require(typeof model === "string" && py_len(model) <= 500, "Invalid model ID.")
        return { model, metadata: yield* session.model_metadata(model as string) }
      }
      if (action === "advanced") {
        const settings = yield* session.read_settings.pipe(
          Effect.catchTag("SettingsError", (error) => fail(error.message))
        )
        return {
          values: Object.fromEntries(Object.entries(settings).filter(([k]) => ADVANCED.has(k))),
          defaults: { models: session.DEFAULT_MODELS, reasoning_effort: DEFAULT_CONFIG.reasoning_effort },
          providers: ["openai-responses", "openai-chat", "anthropic", "copilot"]
        }
      }
      if (action === "skills") {
        const root = path_join(home, "skills")
        const fs = yield* FileSystem.FileSystem
        const rows: Array<Dict> = []
        const names = (yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))).sort()
        for (const name of names) {
          const folder = path_join(root, name)
          const path = path_join(folder, "SKILL.md")
          if (!(yield* is_file(path)) || (yield* is_link(path)) || (yield* is_link(folder))) continue
          const info = yield* Effect.option(fs.stat(path))
          if (Option.isNone(info) || Number(info.value.size) > 1_000_000) continue
          rows.push({ name, text: utf8_decode(yield* fs.readFile(path).pipe(Effect.orDie)), path })
        }
        return { items: rows }
      }
      if (action === "git-summary" || action === "scripts") {
        const [, cwd, project] = yield* this.place(data)
        if (action === "scripts") return { items: yield* scripts(project), project }
        return yield* gitflow.summary(cwd, field(data, "pr") !== "0")
      }
      const [c, cwd] = yield* this.context(data)
      if (action === "files") {
        const base = field(data, "root") === "session" ? yield* session.resolve(c.dir) : cwd
        const folder = yield* inside(base, py_or(field(data, "path"), "."))
        const fs = yield* FileSystem.FileSystem
        yield* require(yield* is_dir(folder), "Select a directory.")
        const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => [] as Array<string>))
        const entries: Array<{ name: string; path: string; directory: boolean }> = []
        for (const name of names) {
          const path = path_join(folder, name)
          entries.push({ name, path, directory: yield* is_dir(path) })
        }
        entries.sort((a, b) =>
          a.directory !== b.directory
            ? (a.directory ? -1 : 1)
            : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0
        )
        const rows: Array<Dict> = []
        for (const entry of entries) {
          if (rows.length >= 2000) break
          if (entry.name === ".git" || !within(base, yield* session.resolve(entry.path))) continue
          const stat = yield* Effect.option(fs.stat(entry.path))
          if (Option.isNone(stat)) continue
          rows.push({
            name: entry.name,
            path: entry.path,
            directory: entry.directory,
            bytes: Number(stat.value.size),
            modified: (Option.getOrUndefined(stat.value.mtime)?.getTime() ?? 0) / 1000,
            symlink: yield* is_link(entry.path)
          })
        }
        return { root: base, folder, items: rows, cut: rows.length === 2000 }
      }
      if (action === "git") return yield* git_status(cwd)
      if (action === "git-commit") {
        const revision = field(data, "commit", "")
        yield* require(typeof revision === "string" && /^[a-fA-F0-9]{4,64}$/.test(revision), "Invalid commit ID.")
        const patch = yield* git(yield* git_root(cwd), "show", "--no-ext-diff", "--no-textconv", "--no-color",
          revision as string, "--")
        return { patch: py_head(patch, 400_000), cut: py_len(patch) > 400_000 }
      }
      if (action === "git-diff") {
        const root = yield* git_root(cwd)
        const path = relative_to(root, yield* inside(root, py_or(field(data, "path"), "."), false))
        const staged = field(data, "staged") === "1"
        let patch: string
        if (field(data, "untracked") === "1") {
          const file = yield* inside(root, path)
          const fs = yield* FileSystem.FileSystem
          const info = yield* Effect.option(fs.stat(file))
          yield* require(
            Option.isSome(info) && info.value.type === "File" && Number(info.value.size) <= 1_000_000,
            "This file is too large to show as a diff."
          )
          const bytes = yield* fs.readFile(file).pipe(Effect.orDie)
          try {
            patch = session.splitlines(utf8_decode(bytes)).map((line) => "+" + line).join("\n")
          } catch {
            patch = "Binary file. Open the file preview instead."
          }
        } else {
          patch = yield* git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-color",
            ...(staged ? ["--cached"] : []), "--", path)
        }
        return { patch: py_head(patch, 400_000), cut: py_len(patch) > 400_000, path }
      }
      if (action === "terminals") {
        const after = py_int(py_or(field(data, "after"), 0))
        const id = field(data, "id")
        return {
          items: [...this.terminals.values()].filter((t) => t.owner === base_name(c.dir) && (!truthy(id) || id === t.id))
            .map((t) => t.read(after))
        }
      }
      if (action === "csv") {
        const path = yield* inside(cwd, field(data, "path", ""))
        const fs = yield* FileSystem.FileSystem
        const info = yield* Effect.option(fs.stat(path))
        yield* require(Option.isSome(info) && info.value.type === "File" && Number(info.value.size) <= 2_000_000,
          "CSV preview is limited to 2 MB.")
        let text: string
        try {
          text = utf8_decode(yield* fs.readFile(path).pipe(Effect.orDie)).replace(/^\uFEFF/, "")
        } catch {
          return yield* fail("CSV must be UTF-8 encoded.")
        }
        const rows = csv_rows(text.replace(/\r\n?/g, "\n"), suffix_of(path).toLowerCase() === ".tsv" ? "\t" : ",")
        return { rows: rows.slice(0, 1000), cut: rows.length > 1000, path }
      }
      return yield* fail("Not found.", 404)
    })
  }

  post(action: string, data: Dict) {
    return UNLOCKED.has(action) ? this._post(action, data) : this.lock.withPermit(this._post(action, data))
  }

  _post(action: string, data: Dict) {
    return Effect.gen({ self: this }, function*() {
      if (action === "connection-models") return yield* connections.models(data, this.hub.cwd)
      if (action === "connection") return yield* connections.mutate(data)
      if (action === "limits-install") {
        yield* require(field(data, "confirm") === true, "Confirm the installation first.")
        return yield* limits.install(py_str(py_or(field(data, "service"), "")))
      }
      if (action === "state") {
        return yield* workbench_state.patch(field(data, "changes"), field(data, "client", ""), field(data, "seq", 0))
          .pipe(Effect.catchTag("InvalidState", (error) => fail(error.message)))
      }
      const fs = yield* FileSystem.FileSystem
      const home = yield* auth.home
      if (action === "restore") {
        const name = field(data, "id")
        yield* require(typeof name === "string" && SESSION_NAME.test(name), "Invalid trash entry.")
        const source = yield* inside(path_join(home, "trash"), name)
        yield* require((yield* is_dir(source)) && (yield* is_file(path_join(source, "session.json"))), "Not a session.")
        const target = path_join(yield* session.sessions_dir, name as string)
        yield* require(!(yield* exists(target)), "A session already has this name; nothing was overwritten.", 409)
        yield* move(source, target)
        return { id: name }
      }
      if (action === "cleanup") {
        const root = path_join(home, "workspaces")
        const path = yield* inside(root, field(data, "id", ""))
        yield* require(parent_of(path) === (yield* session.resolve(root)) && (yield* is_dir(path)),
          "Select a workspace.")
        yield* require(field(data, "confirm") === name_of(path), "Type the workspace ID to confirm removal.")
        let refs = 0
        for (const s of [...yield* all_records(), ...yield* all_records(true)]) {
          if ((yield* session.resolve(py_str(py_or(field(s, "cwd"), "/")))) === path) refs += 1
        }
        yield* require(!refs,
          "This workspace is still owned by sessions (including Trash). Restore or remove them first.", 409)
        yield* this.idle_folder(path, true)
        yield* fs.remove(path, { recursive: true }).pipe(Effect.orDie)
        return { ok: true }
      }
      if (action === "purge") {
        const name = field(data, "id")
        yield* require(typeof name === "string" && SESSION_NAME.test(name), "Invalid trash entry.")
        yield* require(field(data, "confirm") === name, "Type the session ID to permanently delete it.")
        const path = yield* inside(path_join(home, "trash"), name)
        yield* require(yield* is_file(path_join(path, "session.json")), "Not a session.")
        yield* fs.remove(path, { recursive: true }).pipe(Effect.orDie)
        return { ok: true }
      }
      if (action === "endpoint-key") {
        const name = field(data, "name")
        const key = field(data, "key")
        yield* require(typeof name === "string" && /^[A-Z_][A-Z0-9_]{0,100}$/.test(name),
          "Use an uppercase environment-variable name, such as CUSTOM_API_KEY.")
        yield* require(key === null || key === undefined ||
          (typeof key === "string" && py_len(py_strip(key)) > 0 && py_len(py_strip(key)) <= 20000), "Invalid API key.")
        yield* (yield* auth.Store.make()).set_api_key(name as string, truthy(key) ? py_strip(key as string) : null)
        return { ok: true }
      }
      if (action === "advanced") {
        const values = field(data, "values")
        yield* require(isDict(values) && Object.keys(values).every((k) => ADVANCED.has(k)),
          "Unknown advanced setting.")
        yield* require(py_len(dumps(values)) <= 100_000, "Settings are too large.")
        yield* validate_advanced(values as Dict)
        yield* Effect.scoped(Effect.gen(function*() {
          yield* session._settings_lock
          const settings = yield* session.read_settings
          for (const [key, value] of Object.entries(values as Dict)) {
            if (value === null) delete settings[key]
            else settings[key] = value
          }
          session.sync_connection(settings)
          yield* session.write_settings(settings)
        }))
        return { ok: true }
      }
      if (action === "skill") {
        const name = field(data, "name", "")
        yield* require(typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(name),
          "Use letters, numbers, dots, underscores or dashes for the skill name.")
        const root = path_join(home, "skills")
        const path = yield* inside(root, name, false)
        yield* require(parent_of(path) === (yield* session.resolve(root)) && !(yield* is_link(path)),
          "Invalid skill folder.")
        const target = path_join(path, "SKILL.md")
        yield* require(!(yield* is_link(target)), "A linked skill cannot be edited here.")
        if (truthy(field(data, "remove"))) {
          yield* require(field(data, "confirm") === true, "Confirm removal.")
          yield* fs.remove(target).pipe(Effect.orDie)
        } else {
          const text = field(data, "text")
          yield* require(
            typeof text === "string" && text.length > 0 && Buffer.byteLength(text, "utf8") <= 1_000_000,
            "Skill text is empty or too large."
          )
          yield* require(!(yield* exists(target)) || field(data, "replace") === true,
            "This skill exists. Confirm replacement.", 409)
          yield* fs.makeDirectory(path, { recursive: true }).pipe(Effect.orDie)
          const temp = path_join(path, ".SKILL.md.tmp")
          yield* fs.writeFileString(temp, text as string).pipe(Effect.orDie)
          yield* fs.rename(temp, target).pipe(Effect.orDie)
        }
        return { ok: true }
      }
      if (action === "repair-config") {
        const problem = yield* config_problem
        yield* require(field(data, "confirm") === true && problem, "Only an invalid config can be reset here.")
        const path = yield* session.settings_path
        const backup = path_join(parent_of(path), `config.recovery-${yield* time_ns}.json`)
        yield* fs.rename(path, backup).pipe(Effect.orDie)
        yield* session.write_settings({})
        return { backup }
      }
      if (action === "scripts") {
        const [, , project] = yield* this.place(data)
        yield* require(project, "Project scripts belong to a project; this conversation has none.", 409)
        return { items: yield* save_scripts(project!, field(data, "items")) }
      }
      const [c, cwd] = yield* this.context(data)
      if (action === "terminal") {
        const operation = field(data, "action")
        if (operation === "start") {
          yield* require(this.terminals.size < 12, "Close a terminal before opening another (maximum 12).", 409)
          const command = field(data, "command")
          const name = field(data, "name")
          yield* require(command === null || command === undefined ||
            (typeof command === "string" && Array.from(command).length <= 4000),
          "A script is one command line of up to 4000 characters.")
          const term = yield* Effect.try({
            try: () => new Terminal(cwd, base_name(c.dir)),
            catch: (error) => terminal_error(error)
          })
          term.name = typeof name === "string" ? Array.from(name).slice(0, 60).join("") : ""
          this.terminals.set(term.id, term)
          if (truthy(command)) {
            yield* Effect.try({ try: () => term.write(py_strip(command as string) + "\r"), catch: terminal_error })
          }
          return term.read()
        }
        const term = this.terminals.get(py_str(field(data, "id")))
        yield* require(term && term.owner === base_name(c.dir), "No such terminal in this session.", 404)
        if (operation === "input") {
          const text = field(data, "text")
          yield* require(typeof text === "string", "Terminal input must be text.")
          yield* Effect.try({ try: () => term!.write(text as string), catch: terminal_error })
        } else if (operation === "resize") {
          term!.resize(py_int(field(data, "rows", 30)), py_int(field(data, "cols", 100)))
        } else if (operation === "close") {
          yield* Effect.promise(() => term!.close())
          this.terminals.delete(term!.id)
        } else {
          return yield* fail("Unknown terminal operation.")
        }
        return { ok: true }
      }
      if (action === "open-folder") {
        yield* this.run(cwd, process.platform === "darwin" ? ["/usr/bin/open", cwd] : ["xdg-open", cwd])
        return { ok: true }
      }
      if (action === "editor") {
        const editor = py_or(field(data, "editor"), "code")
        yield* require(["code", "cursor", "windsurf", "zed"].includes(editor as string), "Choose a supported editor.")
        const target = yield* inside(cwd, py_or(field(data, "path"), "."))
        const line = py_int(py_or(field(data, "line"), 1))
        let args = [editor as string, target]
        if ((yield* is_file(target)) && editor !== "zed") args = [editor as string, "--goto", `${target}:${Math.max(1, line)}`]
        yield* this.run(cwd, args)
        return { ok: true }
      }
      if (action === "save-as" || action === "promote") return yield* this.save_as(action, data, c, cwd)
      if (action === "git") return yield* this.git_action(data, cwd)
      return yield* fail("Not found.", 404)
    })
  }

  save_as(action: string, data: Dict, c: Controller, cwd: string) {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle_folder(cwd)
      const source = yield* inside(cwd, py_or(field(data, "path"), "."))
      const raw = field(data, "destination")
      yield* require(typeof raw === "string" && (raw.startsWith("/") || raw.startsWith("~")),
        "Choose an absolute destination path.")
      const target = yield* session.resolve(yield* expanduser(raw as string))
      yield* require(!(yield* exists(target)),
        "The destination already exists. Choose a new name; nothing was overwritten.", 409)
      yield* require(yield* is_dir(parent_of(target)), "The destination's parent folder does not exist.")
      yield* require(target !== source && !under(source, target), "Choose a destination outside the source.")
      if (action === "promote") {
        yield* require(session.project_path(yield* session.info(c.dir)) === null,
          "Only No project workspaces can be moved here.")
        yield* require(source === cwd, "Move the whole workspace, not a subdirectory.")
      }
      const fs = yield* FileSystem.FileSystem
      if (action === "promote" && truthy(field(data, "move"))) {
        yield* this.idle_folder(cwd, true)
        yield* require(field(data, "confirm") === true,
          "Confirm moving the files; the old conversation stays in place.")
        let refs = 0
        for (const s of [...yield* all_records(), ...yield* all_records(true)]) {
          if ((yield* session.resolve(py_str(py_or(field(s, "cwd"), "/")))) === cwd) refs += 1
        }
        yield* require(refs === 1, "This workspace is shared with another conversation or Trash entry. " +
          "Copy it instead, so the other conversation keeps its files.", 409)
        yield* require(!(yield* is_file(path_join(cwd, ".git"))),
          "This is a linked worktree. Manage its location in Git instead.")
        yield* move(cwd, target)
        yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie)
        yield* this.hub.list_project(target, true)
        return { path: target, needs_trust: true, original_kept: false }
      }
      if (yield* is_dir(source)) yield* copy_tree(source, target)
      else yield* fs.copyFile(source, target).pipe(Effect.orDie)
      if (action === "promote") {
        yield* this.hub.list_project(target, true)
        return { path: target, needs_trust: true, original_kept: true }
      }
      return { path: target }
    })
  }

  git_action(data: Dict, cwd: string) {
    return Effect.gen({ self: this }, function*() {
      yield* this.idle_folder(cwd)
      const root = yield* git_root(cwd)
      const operation = field(data, "action")
      const given = py_or(field(data, "paths"), [])
      yield* require(Array.isArray(given) && given.every((p) => typeof p === "string"), "Invalid paths.")
      const paths: Array<string> = []
      for (const p of given as Array<string>) paths.push(relative_to(root, yield* inside(root, p, false)))
      const ref = py_str(py_or(field(data, "branch"), ""))
      let out: string
      if (operation === "stage" || operation === "unstage" || operation === "discard") {
        yield* require(paths.length, "Select at least one file.")
        if (operation === "stage") {
          out = yield* git(root, "add", "--", ...paths)
        } else if (operation === "unstage") {
          out = yield* git(root, "rev-parse", "--verify", "HEAD").pipe(
            Effect.andThen(git(root, "restore", "--staged", "--", ...paths)),
            Effect.catchTag("WorkbenchError", () => git(root, "rm", "--cached", "--", ...paths))
          )
        } else {
          yield* require(field(data, "confirm") === true, "Confirm discarding these unstaged changes.")
          out = yield* git(root, "restore", "--worktree", "--", ...paths)
        }
      } else if (
        operation === "commit-all" || operation === "commit-push" || operation === "push-auto" ||
        operation === "create-pr" || operation === "merge-back"
      ) {
        out = ""
        yield* require(operation === "commit-all" || field(data, "confirm") === true, "Confirm the push.")
        if (operation === "commit-all" || operation === "commit-push") {
          out = yield* gitflow.commit_all(root, field(data, "message"))
        }
        if (operation === "commit-push" || operation === "push-auto") out += yield* gitflow.push(root)
        if (operation === "create-pr") {
          const message = field(data, "message")
          if (typeof message === "string" && py_strip(message)) out = yield* gitflow.commit_all(root, message)
          return {
            ...(yield* gitflow.create_pr(root, py_str(py_or(field(data, "title"), "")),
              py_str(py_or(field(data, "body"), "")))),
            commit: out
          }
        }
        if (operation === "merge-back") return yield* gitflow.merge_back(root)
        return { output: out }
      } else if (operation === "commit") {
        const message = field(data, "message")
        yield* require(typeof message === "string" && py_strip(message), "Write a commit message.")
        out = yield* git_slow(root, 120, "commit", "-m", py_head(message as string, 10000))
      } else if (operation === "remote-add" || operation === "remote-remove") {
        const name = field(data, "name", "")
        yield* require(typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name),
          "Choose a valid remote name.")
        yield* require(field(data, "confirm") === true, "Confirm the remote configuration change.")
        if (operation === "remote-add") {
          const url = field(data, "url", "")
          yield* require(
            typeof url === "string" &&
              (url.startsWith("https://") || /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+$/.test(url)),
            "Use an HTTPS or user@host:repository Git URL."
          )
          if ((url as string).startsWith("https://")) yield* endpoint(url)
          out = yield* git(root, "remote", "add", name as string, url as string)
        } else {
          out = yield* git(root, "remote", "remove", name as string)
        }
      } else if (operation === "branch-delete") {
        yield* git(root, "check-ref-format", "--branch", ref)
        yield* require(field(data, "confirm") === true && !ref.startsWith("-"), "Confirm deleting the merged branch.")
        out = yield* git(root, "branch", "--delete", "--", ref)
      } else if (operation === "fetch" || operation === "pull" || operation === "push") {
        yield* require(field(data, "confirm") === true, "Confirm the remote operation.")
        let extra = operation === "pull" ? ["--ff-only"] : []
        if (operation === "push" && truthy(field(data, "upstream"))) {
          const remote = py_str(data.upstream)
          yield* require(session.splitlines(yield* git(root, "remote")).includes(remote) && !remote.startsWith("-"),
            "Choose a configured remote.")
          const branch = py_strip(yield* git(root, "branch", "--show-current"))
          yield* require(branch, "Switch to a branch before setting its upstream.")
          yield* require(!branch.startsWith("-"), "Invalid branch name.")
          extra = ["--set-upstream", "--", remote, branch]
        }
        out = yield* git_slow(root, 120, operation, ...extra)
      } else if (operation === "switch" || operation === "branch" || operation === "merge" ||
        operation === "worktree-add") {
        yield* git(root, "check-ref-format", "--branch", ref)
        yield* require(!ref.startsWith("-"), "Invalid branch.")
        if (operation === "worktree-add") {
          const parent = path_join(yield* auth.home, "worktrees")
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.orDie)
          const target = path_join(parent,
            py_head(ref.replace(/[^A-Za-z0-9_.-]/g, "-"), 60) + "-" + String(yield* time_ns))
          out = yield* git(root, "worktree", "add", "-b", ref, target)
          yield* this.hub.list_project(target, true)
          return { output: out, path: target }
        }
        const argv = { switch: ["switch", ref], branch: ["switch", "-c", ref], merge: ["merge", "--no-edit", ref] }
        out = yield* git_slow(root, 120, ...argv[operation])
      } else if (operation === "worktree-remove") {
        const raw = field(data, "path")
        yield* require(typeof raw === "string", "Select a worktree.")
        const target = yield* session.resolve(raw as string)
        let known = false
        for (const w of (yield* git_status(root)).worktrees as Array<Dict>) {
          if ((yield* session.resolve(py_str(w.worktree))) === target) known = true
        }
        yield* require(known, "Unknown worktree.")
        yield* require(target !== root, "Cannot remove the current worktree.")
        yield* require(field(data, "confirm") === true, "Confirm removing the clean worktree.")
        yield* this.idle_folder(target, true)
        for (const s of yield* all_records()) {
          yield* require((yield* session.resolve(py_str(py_or(field(s, "cwd"), "/")))) !== target,
            "Move active conversations to Trash before removing their worktree.", 409)
        }
        out = yield* git(root, "worktree", "remove", "--", target)
      } else if (operation === "stash" || operation === "stash-pop") {
        out = yield* git(root, "stash", ...(operation === "stash" ? ["push", "-u"] : ["pop"]))
      } else {
        return yield* fail("Unknown Git operation.")
      }
      return { output: out }
    })
  }
}
