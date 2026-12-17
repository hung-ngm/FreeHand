import { createHash } from "node:crypto"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { VERSION } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import {
  type Dict,
  dumps,
  float_,
  getenv,
  isDict,
  loads,
  path_join,
  py_float,
  py_str,
  truthy,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as server from "./server.ts"
import * as session from "./session.ts"

export const START_TIMEOUT_S = 45.0

export class HTTPError extends Data.TaggedError("HTTPError")<{ readonly code: number }> {}

export class Unavailable extends Data.TaggedError("Unavailable")<{ readonly message: string }> {}

export class StartFailed extends Data.TaggedError("StartFailed")<{ readonly message: string }> {}

export const idle_s: Effect.Effect<number> = Effect.map(getenv("FREEHAND_WEB_IDLE_S"), (value) => {
  if (!value) return 600
  try {
    return py_float(value)
  } catch {
    return 600
  }
})

export const state_path: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  auth.home,
  (home) => path_join(home, "web.json")
)

const package_files = (root: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.orElseSucceed(() => []))
    const files: Array<string> = []
    for (const name of names) {
      const parts = name.split("/")
      if (parts.includes("__pycache__") || name.endsWith(".pyc")) continue
      const info = yield* Effect.option(fs.stat(path_join(root, name)))
      if (Option.isSome(info) && info.value.type === "File") files.push(name)
    }
    const order = (a: string, b: string) => {
      const x = a.split("/")
      const y = b.split("/")
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
      return x.length - y.length
    }
    return files.sort(order)
  })

export const build_id: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const given = yield* getenv("FREEHAND_WEB_BUILD")
  if (given) return given
  const fs = yield* FileSystem.FileSystem
  const h = createHash("sha256")
  if (Bun.isStandaloneExecutable) {
    h.update(yield* fs.readFile(process.execPath).pipe(Effect.orElseSucceed(() => new Uint8Array())))
  }
  const root = import.meta.dirname
  for (const name of yield* package_files(root)) {
    h.update(name)
    h.update(yield* fs.readFile(path_join(root, name)).pipe(Effect.orElseSucceed(() => new Uint8Array())))
  }
  return h.digest("hex").slice(0, 16)
})

export const read_state: Effect.Effect<Dict | null, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* Effect.option(fs.readFileString(yield* state_path))
  if (Option.isNone(text)) return null
  try {
    const state = loads(text.value)
    return isDict(state) && truthy(state.url) && truthy(state.token) ? state : null
  } catch {
    return null
  }
})

export const _call = (
  state: Dict,
  path: string,
  body: Dict | null = null,
  timeout = 3.0
): Effect.Effect<unknown, HTTPError | Unavailable, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const base = py_str(state.url).split("/?", 1)[0]!
    const headers = { Authorization: `Bearer ${py_str(state.token)}`, "Content-Type": "application/json" }
    const request = body === null
      ? HttpClientRequest.get(base + path).pipe(HttpClientRequest.setHeaders(headers))
      : HttpClientRequest.post(base + path).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyText(dumps(body), "application/json")
      )
    const duration = Duration.seconds(timeout)
    const timed_out = () => new Unavailable({ message: "timed out" })
    const response = yield* Effect.timeoutOrElse(client.execute(request), {
      duration,
      orElse: () => Effect.fail(timed_out())
    })
    if (response.status < 200 || response.status >= 300) return yield* new HTTPError({ code: response.status })
    const raw = yield* Stream.mkUint8Array(response.stream.pipe(
      Stream.catchReason("HttpClientError", "EmptyBodyError", () => Stream.empty)
    )).pipe(Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(timed_out()) }))
    const text = utf8_decode(raw, "replace")
    try {
      return loads(text || "{}")
    } catch (error) {
      return yield* new Unavailable({ message: error instanceof Error ? error.message : String(error) })
    }
  }).pipe(Effect.catchTag("HttpClientError", (error) => Effect.fail(new Unavailable({ message: error.message }))))

export const ping = (state: Dict): Effect.Effect<Dict | null, never, HttpClient.HttpClient> =>
  _call(state, "/api/ping").pipe(
    Effect.map((answer) => (isDict(answer) ? answer : null)),
    Effect.orElseSucceed(() => null)
  )

const now_s = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000)

export const ensure = (
  cwd: string
): Effect.Effect<Dict, StartFailed | HTTPError, session.Services | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const build = yield* build_id
    let state = yield* read_state
    const answer = state !== null ? yield* ping(state) : null
    if (state !== null && answer !== null) {
      if (answer.build === build) return { url: state.url, version: VERSION, reused: true, stale: false }
      const stale = { url: state.url, version: answer.version ?? null, reused: true, stale: true }
      if (truthy(answer.busy)) return stale
      const refused = yield* _call(state, "/api/shutdown", {}).pipe(
        Effect.as(null),
        Effect.catchTag("Unavailable", () => Effect.succeed(null)),
        Effect.catchTag("HTTPError", (error) => Effect.succeed(error))
      )
      if (refused !== null) {
        if (refused.code !== 409) return yield* refused
        return stale
      }
      const end = (yield* now_s) + 10
      while ((yield* now_s) < end && (yield* ping(state)) !== null) yield* Effect.sleep("100 millis")
    }
    const home = yield* auth.home
    yield* Effect.ignore(fs.makeDirectory(home, { recursive: true, mode: 0o700 }))
    const log_path = path_join(home, "web.log")
    const size = yield* Effect.option(fs.stat(log_path))
    if (Option.isSome(size) && Number(size.value.size) > 5_000_000) {
      yield* Effect.ignore(fs.rename(log_path, path_join(home, "web.log.1")))
    }
    const launch = yield* session.Launcher
    yield* Effect.ignore(launch(["web", "--daemon"], { cwd, log: log_path }))
    const end = (yield* now_s) + START_TIMEOUT_S
    while ((yield* now_s) < end) {
      state = yield* read_state
      if (state !== null && state.build === build && (yield* ping(state)) !== null) {
        return { url: state.url, version: VERSION, reused: false, stale: false }
      }
      yield* Effect.sleep("100 millis")
    }
    let detail = ""
    const log = yield* Effect.option(fs.readFile(log_path))
    if (Option.isSome(log)) {
      const tail = utf8_decode(log.value, "replace").trim().split(/\r\n|\n|\r/).slice(-5)
      if (tail.length && tail.some((line) => line)) detail = ": " + tail.join(" | ")
    }
    return yield* new StartFailed({ message: `the background server did not start; see ${log_path}${detail}` })
  })

const write_private = (path: string, text: string): Effect.Effect<void, unknown, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* fs.open(path, { flag: "w", mode: 0o600 })
    yield* file.write(new TextEncoder().encode(text))
    yield* file.sync
  }))

export const serve = (cwd: string): Effect.Effect<number, unknown, server.ServerServices> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* state_path
    const stop = yield* Deferred.make<void>()
    let token: unknown = null
    yield* Effect.scoped(Effect.gen(function*() {
      const { hub, port } = yield* server.make_server(cwd, 0)
      const build = yield* build_id
      hub.build = build
      token = hub.token
      const state = {
        url: server.address(port, hub),
        token: hub.token,
        pid: process.pid,
        build,
        version: VERSION,
        started: float_(yield* now_s)
      }
      const parent = path.slice(0, path.lastIndexOf("/"))
      yield* Effect.ignore(fs.makeDirectory(parent, { recursive: true, mode: 0o700 }))
      const tmp = path_join(parent, `.web.json.${process.pid}.tmp`)
      yield* write_private(tmp, dumps(state))
      yield* fs.rename(tmp, path)
      yield* fs.chmod(path, 0o600)
      const limit = yield* idle_s
      yield* Effect.forkScoped(Effect.gen(function*() {
        while (true) {
          yield* Effect.sleep(Duration.seconds(Math.min(30.0, limit / 4)))
          if ((yield* hub.idle_for()) >= limit) return yield* Deferred.succeed(stop, undefined)
        }
      }))
      hub.on_shutdown = () => {
        Deferred.doneUnsafe(stop, Effect.void)
      }
      const on_term = () => {
        Deferred.doneUnsafe(stop, Effect.void)
      }
      process.once("SIGTERM", on_term)
      yield* Effect.addFinalizer(() => Effect.sync(() => process.off("SIGTERM", on_term)))
      yield* Deferred.await(stop)
    }))
    const current = yield* read_state
    const ours = current !== null && current.pid === process.pid && current.token === token
    if (ours) yield* Effect.ignore(fs.remove(path))
    return 0
  })
