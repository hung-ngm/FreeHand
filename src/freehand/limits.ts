import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import { VERSION } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import { type Dict, dumps, exception_str, isDict, py_str, user_home, which } from "./runtime/pycompat.ts"

export const CODEX_TIMEOUT_S = 15
export const INSTALL_TIMEOUT_S = 300
export const CACHE_S = 60
export const CODEX_INSTALL = "npm install -g @openai/codex"
export const CODEX_LOGIN = "codex login"

export const _cache = new Map<string, readonly [number, Dict]>()

const runnable = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    return Option.isSome(info) && info.value.type !== "Directory" && (info.value.mode & 0o111) !== 0
  })

const node_dir = Effect.gen(function*() {
  const node = yield* which("node")
  if (!node) return null
  const fs = yield* FileSystem.FileSystem
  const real = yield* fs.realPath(node).pipe(Effect.orElseSucceed(() => node))
  return real.slice(0, real.lastIndexOf("/")) || "/"
})

const find_codex: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const found = yield* which("codex")
  if (found) return found
  const places = [`${yield* user_home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"]
  const beside = yield* node_dir
  if (beside) places.unshift(beside)
  for (const place of places) {
    if (yield* runnable(`${place}/codex`)) return `${place}/codex`
  }
  return null
})

const find_npm: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const found = yield* which("npm")
  if (found) return found
  const beside = yield* node_dir
  return beside && (yield* runnable(`${beside}/npm`)) ? `${beside}/npm` : null
})

export const tools = { find_codex, find_npm }

const tail_lines = (text: string, n: number): string => {
  const lines = text.trim().split(/\r\n|\r|\n/)
  return lines.slice(-n).join("\n")
}

const install_codex: Effect.Effect<Dict, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const npm = yield* tools.find_npm
  if (!npm) return { ok: false, detail: "npm was not found. Install Node.js first, then try again." }
  const done = yield* Effect.tryPromise(async () => {
    const proc = Bun.spawn([npm, ...CODEX_INSTALL.split(" ").slice(1)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    })
    let timed_out = false
    const timer = setTimeout(() => {
      timed_out = true
      proc.kill()
    }, INSTALL_TIMEOUT_S * 1000)
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited
    ])
    clearTimeout(timer)
    return { stdout, stderr, code, timed_out }
  }).pipe(Effect.result)
  if (done._tag === "Failure") {
    return { ok: false, detail: exception_str(done.failure.cause ?? done.failure).slice(0, 300) }
  }
  if (done.success.timed_out) return { ok: false, detail: "The installation did not finish in time." }
  const tail = tail_lines(done.success.stderr || done.success.stdout || "", 6).slice(0, 600)
  return { ok: done.success.code === 0 && (yield* tools.find_codex) !== null, detail: tail }
})

const _rpc = (
  command: ReadonlyArray<string>,
  calls: ReadonlyArray<readonly [string, Dict | null]>,
  timeout: number
): Effect.Effect<Array<Dict>, Error> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn([...command], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
      const timer = setTimeout(() => proc.kill(), timeout * 1000)
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let buffered = ""
      const next_line = async (): Promise<string | null> => {
        for (;;) {
          const at = buffered.indexOf("\n")
          if (at >= 0) {
            const line = buffered.slice(0, at)
            buffered = buffered.slice(at + 1)
            return line
          }
          const { value, done } = await reader.read()
          if (done) {
            if (!buffered) return null
            const line = buffered
            buffered = ""
            return line
          }
          buffered += decoder.decode(value, { stream: true })
        }
      }
      const send = (obj: Dict) => {
        proc.stdin.write(dumps(obj) + "\n")
        proc.stdin.flush()
      }
      const reply = async (want: number): Promise<Dict> => {
        for (;;) {
          const line = await next_line()
          if (line === null) throw new Error("the app server closed before it answered")
          let data: unknown
          try {
            data = JSON.parse(line)
          } catch {
            continue
          }
          if (isDict(data) && data.id === want) return data
        }
      }
      try {
        send({
          id: 0,
          method: "initialize",
          params: { clientInfo: { name: "freehand", title: "Freehand", version: VERSION } }
        })
        await reply(0)
        send({ method: "initialized" })
        const out: Array<Dict> = []
        for (const [n, [method, params]] of calls.entries()) {
          send({ id: n + 1, method, ...(params !== null ? { params } : {}) })
          out.push(await reply(n + 1))
        }
        return out
      } finally {
        clearTimeout(timer)
        proc.kill()
        await proc.exited
      }
    },
    catch: (error) => error instanceof Error ? error : new Error(String(error))
  })

const number = (value: unknown): value is number => typeof value === "number"

export const _codex_windows = (snapshot: Dict): Array<Dict> => {
  const windows: Array<Dict> = []
  for (const key of ["primary", "secondary"]) {
    const w = snapshot[key]
    if (!isDict(w) || !number(w.usedPercent)) continue
    const resets = w.resetsAt
    const minutes = w.windowDurationMins
    windows.push({
      id: key,
      used_percent: Math.max(0, Math.min(100, w.usedPercent)),
      minutes: number(minutes) && minutes > 0 ? Math.trunc(minutes) : null,
      resets_at: number(resets) && resets > 0 ? resets : null
    })
  }
  return windows
}

export const chatgpt: Effect.Effect<Dict, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const base = { source: "Codex CLI", manage: auth.USAGE_URL, service: "ChatGPT plan" }
  const codex = yield* tools.find_codex
  if (!codex) {
    return {
      ...base,
      state: "missing",
      install: CODEX_INSTALL,
      login: CODEX_LOGIN,
      can_install: (yield* tools.find_npm) !== null
    }
  }
  const replies = yield* _rpc([codex, "app-server"], [
    ["account/read", { refreshToken: true }],
    ["account/rateLimits/read", null]
  ], CODEX_TIMEOUT_S).pipe(Effect.result)
  if (replies._tag === "Failure") return { ...base, state: "error", detail: replies.failure.message.slice(0, 200) }
  const limits = replies.success[1]!
  if (Object.hasOwn(limits, "error")) {
    const error = limits.error
    const message = py_str((isDict(error) ? error.message : null) || "")
    const lower = message.toLowerCase()
    const signed_out = ["401", "unauthorized", "not logged in", "auth"].some((word) => lower.includes(word))
    return {
      ...base,
      state: signed_out ? "signed_out" : "error",
      login: CODEX_LOGIN,
      detail: message ? message.split(/\r\n|\r|\n/)[0]!.slice(0, 200) : ""
    }
  }
  const result = isDict(limits.result) ? limits.result : {}
  const by_id = isDict(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId : {}
  const picked = by_id.codex || result.rateLimits || {}
  const snapshot = isDict(picked) ? picked : {}
  const windows = _codex_windows(snapshot)
  if (!windows.length) return { ...base, state: "error", detail: "Codex returned no limits for this account." }
  return { ...base, state: "ok", plan: py_str(snapshot.planType || ""), windows }
})

export const READERS: Record<string, Effect.Effect<Dict, never, FileSystem.FileSystem>> = {
  chatgpt: Effect.suspend(() => chatgpt)
}

export const INSTALLERS: Record<string, Effect.Effect<Dict, never, FileSystem.FileSystem>> = {
  chatgpt: Effect.suspend(() => install_codex)
}

export const install = (service: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const installer = Object.hasOwn(INSTALLERS, service) ? INSTALLERS[service] : undefined
    if (installer === undefined) return { ok: false, detail: "Nothing to install for this service." }
    const result = yield* installer
    _cache.delete(service)
    return result
  })

export const read = (service: string, fresh = false): Effect.Effect<Dict | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const reader = Object.hasOwn(READERS, service) ? READERS[service] : undefined
    if (reader === undefined) return null
    const now = (yield* Clock.currentTimeMillis) / 1000
    const hit = _cache.get(service)
    if (hit && !fresh && now - hit[0] < CACHE_S) return hit[1]
    const value = { ...(yield* reader), checked: now }
    _cache.set(service, [now, value])
    return value
  })
