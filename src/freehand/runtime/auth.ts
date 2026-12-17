import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { version } from "../../../package.json"
import {
  type Dict,
  dict_of,
  dumps,
  field,
  float_,
  getenv,
  isDict,
  json_loads,
  type JSONDecodeError,
  loads,
  path_join,
  pure_path,
  py_float,
  py_or,
  py_split,
  py_str,
  rstrip,
  truthy,
  user_home,
  utf8_encode
} from "./pycompat.ts"

export const USER_AGENT = `freehand/${version}`
export const RESOURCE = "https://api.openai.com/v1"
export const PLAN_SCOPE = "chatgpt.tokens.use.direct"
export const USAGE_URL = "https://chatgpt.com/settings/usage"
export const REFRESH_MARGIN_S = 300
export const TERMINAL_REFRESH_ERRORS: ReadonlySet<unknown> = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused"
])
export const LOCK_STALE_S = 120
const LOCK_POLL = Duration.millis(50)
const NOT_SIGNED_IN = "not signed in with ChatGPT; run `freehand login`"

export class AuthError extends Data.TaggedError("AuthError")<{ readonly message: string }> {}

export class NeedLogin extends Data.TaggedError("NeedLogin")<{ readonly message: string }> {}

export class HTTPError extends Data.TaggedError("HTTPError")<{ readonly code: number; readonly body: string }> {}

export class RequestFailed extends Data.TaggedError("RequestFailed")<{ readonly exception: string }> {}

const _PRIVATE_HOMES = new Set<string>()

export const home: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const configured = yield* getenv("FREEHAND_HOME")
  const path = pure_path(configured || path_join(pure_path(yield* user_home), ".freehand"))
  if (!_PRIVATE_HOMES.has(path)) {
    _PRIVATE_HOMES.add(path)
    const fs = yield* FileSystem.FileSystem
    yield* Effect.ignore(Effect.gen(function*() {
      yield* fs.makeDirectory(path, { recursive: true, mode: 0o700 })
      const info = yield* fs.stat(path)
      if (info.mode & 0o077 && Option.getOrUndefined(info.uid) === process.getuid?.()) yield* fs.chmod(path, 0o700)
    }))
  }
  return path
})

export const auth_base: Effect.Effect<string> = Effect.map(
  getenv("FREEHAND_AUTH_BASE"),
  (configured) => rstrip(configured || "https://auth.openai.com", "/")
)

export const error_code = (body: string): unknown => {
  let data: unknown
  try {
    data = loads(body)
  } catch {
    return null
  }
  if (!isDict(data)) return null
  const err = field(data, "error")
  if (isDict(err)) return py_or(field(err, "code"), field(err, "type"))
  return typeof err === "string" ? err : field(data, "code")
}

const _exception_name = (error: HttpClientError.HttpClientError): string => {
  const reason = error.reason
  if (reason._tag === "InvalidUrlError") return "ValueError"
  if (reason._tag === "DecodeError") return "ConnectionResetError"
  const cause = reason._tag === "TransportError" ? reason.cause : undefined
  const code = Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : ""
  if (code === "ETIMEDOUT" || code === "ConnectionTimeout" || code === "TimeoutError") return "TimeoutError"
  if (code === "ECONNRESET" || code === "ConnectionClosed" || code === "EPIPE") return "RemoteDisconnected"
  return "URLError"
}

export const post_form = (
  url: string,
  fields: Record<string, string>,
  timeout = 60
): Effect.Effect<unknown, HTTPError | RequestFailed, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ Accept: "application/json", "User-Agent": USER_AGENT }),
      HttpClientRequest.bodyUrlParams(fields)
    )
    const response = yield* client.execute(request)
    const raw = yield* response.text
    if (response.status < 200 || response.status >= 300) {
      return yield* new HTTPError({ code: response.status, body: raw })
    }
    if (!raw.trim()) return {}
    return yield* json_loads(raw).pipe(Effect.mapError(() => new RequestFailed({ exception: "JSONDecodeError" })))
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => new RequestFailed({ exception: _exception_name(error) })),
    Effect.timeoutOrElse({
      duration: Duration.seconds(timeout),
      orElse: () => Effect.fail(new RequestFailed({ exception: "TimeoutError" }))
    })
  )

export const get_json = (
  url: string,
  token: string | null = null,
  timeout = 60
): Effect.Effect<unknown, HTTPError | RequestFailed, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT }
    if (token) headers.Authorization = `Bearer ${token}`
    const response = yield* client.execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers)))
    const raw = yield* response.text
    if (response.status < 200 || response.status >= 300) {
      return yield* new HTTPError({ code: response.status, body: raw })
    }
    return yield* json_loads(raw).pipe(Effect.mapError(() => new RequestFailed({ exception: "JSONDecodeError" })))
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => new RequestFailed({ exception: _exception_name(error) })),
    Effect.timeoutOrElse({
      duration: Duration.seconds(timeout),
      orElse: () => Effect.fail(new RequestFailed({ exception: "TimeoutError" }))
    })
  )

const _now = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000)

const _alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(Predicate.hasProperty(error, "code") && error.code === "ESRCH")
  }
}

const _LOCKS = new Map<string, Semaphore.Semaphore>()

const _in_process = (path: string): Semaphore.Semaphore => {
  let lock = _LOCKS.get(path)
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1)
    _LOCKS.set(path, lock)
  }
  return lock
}

export type LockState = "free" | "held" | "stale"

export const _lock_state = (
  fs: FileSystem.FileSystem,
  path: string,
  live_owner_expires: boolean
): Effect.Effect<LockState> =>
  Effect.gen(function*() {
    const info = yield* Effect.option(fs.stat(path))
    if (Option.isNone(info)) return "free"
    const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""))
    const pid = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0
    if (pid > 0 && !_alive(pid)) return "stale"
    if (pid > 0 && !live_owner_expires) return "held"
    const mtime = Option.getOrUndefined(info.value.mtime)
    const age = (yield* Clock.currentTimeMillis) - (mtime?.getTime() ?? Number.POSITIVE_INFINITY)
    return age > LOCK_STALE_S * 1000 ? "stale" : "held"
  })

export const _take_lock = <E>(
  fs: FileSystem.FileSystem,
  path: string,
  held: Effect.Effect<void, E>,
  live_owner_expires: boolean
): Effect.Effect<void, E, Scope.Scope> =>
  Effect.gen(function*() {
    while (true) {
      const taken = yield* Effect.uninterruptible(
        fs.writeFileString(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 }).pipe(
          Effect.andThen(Effect.addFinalizer(() => Effect.ignore(fs.remove(path)))),
          Effect.as(true),
          Effect.catch((error) => error.reason._tag === "AlreadyExists" ? Effect.succeed(false) : Effect.die(error))
        )
      )
      if (taken) return
      const state = yield* _lock_state(fs, path, live_owner_expires)
      if (state === "stale") yield* Effect.ignore(fs.remove(path))
      if (state === "held") yield* held
    }
  })

export type LoadError = PlatformError.PlatformError | JSONDecodeError

export class Store {
  readonly root: string
  readonly path: string

  constructor(root: string) {
    this.root = root
    this.path = path_join(root, "auth.json")
  }

  static make(root: string | null = null): Effect.Effect<Store, never, FileSystem.FileSystem> {
    return Effect.map(root ? Effect.succeed(root) : home, (path) => new Store(path))
  }

  load(): Effect.Effect<Dict, LoadError, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(this.path).pipe(
        Effect.catch((error) => error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error))
      )
      const data = text === null ? {} : dict_of(yield* json_loads(text))
      if (!Object.hasOwn(data, "active")) data.active = null
      if (!Object.hasOwn(data, "accounts")) data.accounts = {}
      return data
    })
  }

  _write_private(path: string, text: string): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(this.root, { recursive: true, mode: 0o700 })
      const name = path.slice(path.lastIndexOf("/") + 1)
      const tmp = path_join(path.slice(0, path.lastIndexOf("/")) || "/", `.${name}.${process.pid}.tmp`)
      const file = yield* fs.open(tmp, { flag: "w", mode: 0o600 })
      yield* file.writeAll(utf8_encode(text))
      yield* file.sync
      yield* fs.rename(tmp, path)
      yield* fs.chmod(path, 0o600)
    })).pipe(Effect.orDie)
  }

  save(data: Dict): Effect.Effect<void, never, FileSystem.FileSystem> {
    return this._write_private(this.path, dumps(data, { indent: 1 }) + "\n")
  }

  active(): Effect.Effect<Dict | null, LoadError, FileSystem.FileSystem> {
    return Effect.map(this.load(), _active)
  }

  has_login(): Effect.Effect<boolean, LoadError, FileSystem.FileSystem> {
    return Effect.map(
      this.active(),
      (acct) => acct !== null && truthy(field(acct, "refresh_token")) && truthy(field(acct, "plan_usage"))
    )
  }

  api_keys(): Effect.Effect<Record<string, string>, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const loaded = yield* Effect.option(this.load())
      if (Option.isNone(loaded)) return {}
      const keys = field(loaded.value, "api_keys")
      if (!isDict(keys)) return {}
      const out: Record<string, string> = {}
      for (const [name, value] of Object.entries(keys)) if (typeof value === "string" && value) out[name] = value
      return out
    })
  }

  _locked<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | FileSystem.FileSystem> {
    const lock = path_join(this.root, "auth.json.lock")
    return Semaphore.withPermit(
      _in_process(lock),
      Effect.scoped(Effect.gen({ self: this }, function*() {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(this.root, { recursive: true, mode: 0o700 }).pipe(Effect.orDie)
        yield* _take_lock(fs, lock, Effect.sleep(LOCK_POLL), true)
        return yield* effect
      }))
    )
  }

  access_token(
    force_refresh = false,
    timeout = 60
  ): Effect.Effect<string, NeedLogin | AuthError, FileSystem.FileSystem | HttpClient.HttpClient> {
    return Effect.gen({ self: this }, function*() {
      const first = yield* Effect.orDie(this.active())
      if (first === null || !truthy(field(first, "refresh_token"))) {
        return yield* new NeedLogin({ message: NOT_SIGNED_IN })
      }
      if (!force_refresh && _expires_at(first) - REFRESH_MARGIN_S > (yield* _now)) return _access(first)
      const seen = field(first, "access_token")
      return yield* this._locked(Effect.gen({ self: this }, function*() {
        const data = yield* Effect.orDie(this.load())
        const acct = _active(data)
        if (acct === null || !truthy(field(acct, "refresh_token"))) {
          return yield* new NeedLogin({ message: NOT_SIGNED_IN })
        }
        const fresh = _expires_at(acct) - REFRESH_MARGIN_S > (yield* _now)
        if (fresh && (!force_refresh || field(acct, "access_token") !== seen)) return _access(acct)
        const token = yield* post_form(
          `${yield* auth_base}/api/accounts/oauth/token`,
          {
            grant_type: "refresh_token",
            client_id: py_str(_key(acct, "client_id")),
            refresh_token: py_str(_key(acct, "refresh_token")),
            resource: RESOURCE
          },
          timeout
        ).pipe(Effect.catchTags({
          HTTPError: (exc) =>
            Effect.gen({ self: this }, function*() {
              const code = error_code(exc.body)
              if (TERMINAL_REFRESH_ERRORS.has(code)) {
                _clear_tokens(acct)
                yield* this.save(data)
                return yield* new NeedLogin({
                  message: `the ChatGPT sign-in is no longer valid (${py_str(code)}); run \`freehand login\``
                })
              }
              const named = truthy(code) ? py_str(code) : "no error code"
              return yield* new AuthError({ message: `token refresh failed (HTTP ${exc.code}, ${named})` })
            }),
          RequestFailed: (exc) => Effect.fail(new AuthError({ message: `token refresh failed (${exc.exception})` }))
        }))
        yield* _apply_token_response(acct, token)
        yield* this.save(data)
        return _access(acct)
      }))
    })
  }
}

const _active = (data: Dict): Dict | null => {
  const subject = field(data, "active")
  if (!truthy(subject)) return null
  const acct = field(dict_of(data.accounts), py_str(subject))
  return acct === null ? null : dict_of(acct)
}

const _expires_at = (acct: Dict): number => py_float(py_or(field(acct, "expires_at"), 0))

const _key = (acct: Dict, name: string): unknown => {
  if (!Object.hasOwn(acct, name)) throw new Error(`KeyError: '${name}'`)
  return acct[name]
}

const _access = (acct: Dict): string => py_str(_key(acct, "access_token"))

const _clear_tokens = (acct: Dict): void => {
  for (const key of ["access_token", "refresh_token", "id_token", "expires_at"]) delete acct[key]
}

const _apply_token_response = (acct: Dict, response: unknown): Effect.Effect<void, AuthError> =>
  Effect.gen(function*() {
    const token = dict_of(response)
    for (const name of ["access_token", "refresh_token", "expires_in"]) {
      if (!truthy(field(token, name))) return yield* new AuthError({ message: `token response is missing ${name}` })
    }
    const granted = py_split(py_str(py_or(field(token, "scope"), "")))
    const scopes = granted.length > 0 ? granted : py_or(field(acct, "scopes"), [])
    const now = yield* Clock.currentTimeMillis
    acct.access_token = token.access_token
    acct.refresh_token = token.refresh_token
    acct.token_type = py_or(field(token, "token_type"), "Bearer")
    acct.expires_at = float_(now / 1000 + py_float(token.expires_in))
    acct.scopes = scopes
    acct.plan_usage = Array.isArray(scopes) || typeof scopes === "string" ? scopes.includes(PLAN_SCOPE) : false
    acct.saved_at = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")
    if (truthy(field(token, "id_token"))) acct.id_token = token.id_token
  })

export const GOOGLE_INSTALL = "Vertex AI needs Google's sign-in library: pip install 'freehand-ai[vertex]'"

export interface GoogleSignIn {
  readonly token: (force_refresh: boolean) => Effect.Effect<string, NeedLogin | AuthError>
}

export const GoogleCredentials = Context.Reference<GoogleSignIn>("freehand/auth/GoogleCredentials", {
  defaultValue: () => ({ token: () => Effect.fail(new NeedLogin({ message: GOOGLE_INSTALL })) })
})

export const google_token = (force_refresh = false): Effect.Effect<string, NeedLogin | AuthError> =>
  Effect.flatMap(Effect.service(GoogleCredentials), (google) => google.token(force_refresh))
