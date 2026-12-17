import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { type Agent, descriptor, exit_code } from "./runtime/agent.ts"
import {
  type Dict,
  dumps,
  exception_str,
  float_,
  format_g,
  isDict,
  py_float,
  py_strip,
  round_,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const EVENTS = ["on_session_start", "pre_bash", "post_bash", "post_turn"] as const
export const DEFAULT_TIMEOUT_S = 15.0
export const MAX_TIMEOUT_S = 120.0

export const configured = (event: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const raw = settings.hooks
    if (!isDict(raw)) return []
    let entries = raw[event]
    if (typeof entries === "string" || isDict(entries)) entries = [entries]
    if (!Array.isArray(entries)) return []
    const out: Array<Dict> = []
    for (const item of entries) {
      if (typeof item === "string" && py_strip(item)) {
        out.push({ command: py_strip(item), timeout_s: DEFAULT_TIMEOUT_S })
      } else if (isDict(item) && typeof item.command === "string" && py_strip(item.command)) {
        let t: number
        try {
          t = Math.max(1.0, Math.min(py_float(Object.hasOwn(item, "timeout_s") ? item.timeout_s : DEFAULT_TIMEOUT_S),
            MAX_TIMEOUT_S))
        } catch {
          t = DEFAULT_TIMEOUT_S
        }
        out.push({ command: py_strip(item.command), timeout_s: t })
      }
    }
    return out
  })

const _hook_reason = (fs: FileSystem.FileSystem, stderr: string, stdout: string): Effect.Effect<string> =>
  Effect.gen(function*() {
    for (const path of [stderr, stdout]) {
      const raw = yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => new Uint8Array()))
      const text = py_strip(utf8_decode(raw.subarray(0, 64 * 1024), "replace"))
      if (text) return Array.from(text).slice(0, 1000).join("")
    }
    return ""
  })

export type HookServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

type Outcome = { readonly code: number } | { readonly timeout: true } | { readonly error: string }

const run_one = (
  spec: Dict,
  body: Uint8Array,
  cwd: string | null,
  blocking: boolean
): Effect.Effect<readonly [Outcome, string], never, HookServices> =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const stdin = yield* fs.makeTempFileScoped()
    const stdout = yield* fs.makeTempFileScoped()
    const stderr = yield* fs.makeTempFileScoped()
    yield* fs.writeFile(stdin, body)
    const fd_in = yield* descriptor(yield* fs.open(stdin, { flag: "r" }))
    const fd_out = yield* descriptor(yield* fs.open(stdout, { flag: "w" }))
    const fd_err = yield* descriptor(yield* fs.open(stderr, { flag: "w" }))
    const dir = cwd !== null && (yield* fs.stat(cwd).pipe(Effect.map((i) => i.type === "Directory"),
      Effect.orElseSucceed(() => false)))
      ? cwd
      : undefined
    const outcome: Outcome = yield* Effect.gen(function*() {
      const handle = yield* spawner.spawn(ChildProcess.make("/bin/sh", ["-c", spec.command as string], {
        ...(dir === undefined ? {} : { cwd: dir }),
        stdin: fd_in,
        stdout: fd_out,
        stderr: fd_err
      }))
      yield* handle.unref
      const status = yield* handle.exitStatus.pipe(Effect.timeoutOption(Duration.seconds(spec.timeout_s as number)))
      if (Option.isSome(status)) return { code: exit_code(status.value) }
      yield* Effect.ignore(Effect.try(() => globalThis.process.kill(handle.pid, "SIGKILL")))
      yield* Effect.ignore(handle.exitStatus)
      return { timeout: true } as const
    }).pipe(Effect.catch((error) => Effect.succeed({ error: exception_str(error) })))
    const reason = blocking && "code" in outcome && outcome.code !== 0 ? yield* _hook_reason(fs, stderr, stdout) : ""
    return [outcome, reason] as const
  })).pipe(Effect.catch((error) => Effect.succeed([{ error: exception_str(error) }, ""] as const)))

export const run_event = (
  event: string,
  payload: Dict,
  cwd: string | null = null,
  blocking = false
): Effect.Effect<string | null, never, HookServices> =>
  Effect.gen(function*() {
    const specs = yield* configured(event)
    if (!specs.length) return null
    const body = utf8_encode(dumps({ event, ...payload }, { ensure_ascii: false }) + "\n")
    for (const spec of specs) {
      const [outcome, reason] = yield* run_one(spec, body, cwd, blocking)
      if ("timeout" in outcome) {
        if (blocking) return `hook timed out after ${format_g(spec.timeout_s as number)}s`
        continue
      }
      if ("error" in outcome) {
        if (blocking) return `hook could not run (${outcome.error})`
        continue
      }
      if (blocking && outcome.code !== 0) return reason || `hook exited with status ${outcome.code}`
    }
    return null
  })

export const attach = (agent: Agent, session_dir: string, cwd: string): Effect.Effect<void, never, HookServices> => {
  const sid = session_dir.slice(session_dir.lastIndexOf("/") + 1)
  agent.pre_bash_hook = (command) => run_event("pre_bash", { session: sid, cwd, command }, cwd, true)
  agent.post_bash_hook = (command, code, duration_s) =>
    Effect.asVoid(run_event("post_bash", {
      session: sid,
      cwd,
      command,
      exit_code: code,
      duration_s: float_(round_(duration_s, 3))
    }, cwd, false))
  return Effect.asVoid(run_event("on_session_start", { session: sid, cwd }, cwd, false))
}
