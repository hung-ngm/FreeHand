import { BunHttpServer } from "@effect/platform-bun"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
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
  expanduser,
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
const UNOWNED_LOCK_MS = 1000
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
    return age > (pid > 0 ? LOCK_STALE_S * 1000 : UNOWNED_LOCK_MS) ? "stale" : "held"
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

  host_id(): Effect.Effect<string, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const fs = yield* FileSystem.FileSystem
      const path = path_join(this.root, "host_id")
      const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => null))
      if (text !== null && text.trim().startsWith("urn:uuid:")) return text.trim()
      const value = `urn:uuid:${crypto.randomUUID()}`
      yield* this._write_private(path, value + "\n")
      return value
    })
  }

  set_api_key(name: string, value: string | null): Effect.Effect<boolean, LoadError, FileSystem.FileSystem> {
    return this._locked(Effect.gen({ self: this }, function*() {
      const data = yield* this.load()
      const keys = isDict(data.api_keys) ? data.api_keys : {}
      if (value === null && !Object.hasOwn(keys, name)) return false
      if (value === null) delete keys[name]
      else keys[name] = value
      data.api_keys = keys
      yield* this.save(data)
      return true
    }))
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

export const GOOGLE_INSTALL = "Vertex AI needs Google's sign-in library, which the freehand executable includes " +
  "and the runtime alone does not"
export const GOOGLE_LOGIN = "Not signed in to Google Cloud. Run `gcloud auth application-default login`."
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/cloud-platform"] as const

export interface GoogleSignIn {
  readonly installed: boolean
  readonly token: (force_refresh: boolean) => Effect.Effect<string, NeedLogin | AuthError>
}

export const GoogleCredentials = Context.Reference<GoogleSignIn>("freehand/auth/GoogleCredentials", {
  defaultValue: () => ({ installed: false, token: () => Effect.fail(new NeedLogin({ message: GOOGLE_INSTALL })) })
})

const _is_file = (fs: FileSystem.FileSystem, path: string): Effect.Effect<boolean> =>
  fs.stat(path).pipe(Effect.map((info) => info.type === "File"), Effect.orElseSucceed(() => false))

export const google_credentials_file: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.gen(
  function*() {
    const named = yield* getenv("GOOGLE_APPLICATION_CREDENTIALS")
    if (named) return pure_path(yield* expanduser(named))
    const configured = yield* getenv("CLOUDSDK_CONFIG")
    const root = configured || path_join(path_join(pure_path(yield* user_home), ".config"), "gcloud")
    const found = path_join(root, "application_default_credentials.json")
    return (yield* _is_file(yield* FileSystem.FileSystem, found)) ? found : null
  }
)

export const google_installed: Effect.Effect<boolean> = Effect.map(
  Effect.service(GoogleCredentials),
  (google) => google.installed
)

export const google_problem: Effect.Effect<string | null, never, FileSystem.FileSystem> = Effect.gen(function*() {
  if (!(yield* google_installed)) return GOOGLE_INSTALL
  const file = yield* google_credentials_file
  if ((yield* getenv("GOOGLE_APPLICATION_CREDENTIALS")) && !(yield* _is_file(yield* FileSystem.FileSystem, file!))) {
    return `GOOGLE_APPLICATION_CREDENTIALS names ${file}, which does not exist.`
  }
  return file ? null : GOOGLE_LOGIN
})

export const google_token = (force_refresh = false): Effect.Effect<string, NeedLogin | AuthError> =>
  Effect.flatMap(Effect.service(GoogleCredentials), (google) => google.token(force_refresh))

export const AGENT_NAME = "Freehand"
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client"
export const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
export const CALLBACK_PATH = "/auth/callback"
export const DEFAULT_PORT = 1455

export const b64url = (data: Uint8Array): string => btoa(String.fromCharCode(...data)).replaceAll("+", "-")
  .replaceAll("/", "_").replace(/=+$/, "")

const token_urlsafe = (n: number): string => b64url(crypto.getRandomValues(new Uint8Array(n)))

export const jwt_claims = (token: string): Effect.Effect<Dict, AuthError> =>
  Effect.try({
    try: () => {
      const payload = token.split(".")[1]
      if (payload === undefined) throw new Error("list index out of range")
      const raw = atob(payload.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - payload.length % 4) % 4))
      const claims = loads(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))))
      if (!isDict(claims)) throw new Error("claims are not an object")
      return claims
    },
    catch: (error) =>
      new AuthError({ message: `malformed ID token (${error instanceof Error ? error.message : error})` })
  })

export const check_id_token = (id_token: string, client_id: string, nonce: string): Effect.Effect<Dict, AuthError> =>
  Effect.gen(function*() {
    const claims = yield* jwt_claims(id_token)
    const aud = field(claims, "aud")
    if (field(claims, "iss") !== (yield* auth_base)) {
      return yield* new AuthError({ message: "ID token issuer does not match" })
    }
    if (!(Array.isArray(aud) ? aud : [aud]).includes(client_id)) {
      return yield* new AuthError({ message: "ID token audience does not match the issued client ID" })
    }
    if (py_float(py_or(field(claims, "exp"), 0)) < (yield* _now) - 60) {
      return yield* new AuthError({ message: "ID token has expired" })
    }
    if (field(claims, "nonce") !== nonce) {
      return yield* new AuthError({ message: "ID token nonce does not match this sign-in" })
    }
    if (!truthy(field(claims, "sub"))) return yield* new AuthError({ message: "ID token has no subject" })
    return claims
  })

const _page = (status: number, text: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(
    "<!doctype html><meta charset=utf-8><title>Freehand</title>" +
      `<body style='font-family:system-ui;padding:3em'><p>${text}</p></body>`,
    { status, contentType: "text/html; charset=utf-8" }
  )

const _callback = (
  state: string,
  port: number
): Effect.Effect<{ readonly port: number; readonly result: Deferred.Deferred<Record<string, string>> }, never,
  Scope.Scope> =>
  Effect.gen(function*() {
    const result = yield* Deferred.make<Record<string, string>>()
    const listen = (at: number) =>
      Effect.exit(BunHttpServer.make({ hostname: "127.0.0.1", port: at, disablePreemptiveShutdown: true }))
    let started = yield* listen(port)
    if (Exit.isFailure(started) && port !== 0) started = yield* listen(0)
    if (Exit.isFailure(started)) return yield* Effect.die(Cause.squash(started.cause))
    const server = started.value
    const handler = Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, "http://127.0.0.1")
      if (url.pathname !== CALLBACK_PATH) return _page(404, "Not found.")
      let q: Record<string, string> = {}
      for (const [k, v] of url.searchParams) if (v && !Object.hasOwn(q, k)) q[k] = v
      if (q.state !== state) return _page(400, "This sign-in link does not match the pending Freehand sign-in.")
      let page: HttpServerResponse.HttpServerResponse
      if (q.error) page = _page(400, "ChatGPT was not connected. You can close this window.")
      else if (!q.code) {
        page = _page(400, "The callback did not contain an authorization code.")
        q = { error: "missing_code" }
      } else page = _page(200, "Signed in. You can close this window and return to the terminal.")
      yield* Deferred.succeed(result, q)
      return page
    })
    yield* Effect.forkScoped(server.serve(handler))
    const address = server.address
    return { port: address._tag === "UnixPathAddress" ? port : address.port, result }
  })

export interface LoginOptions {
  readonly new_account?: boolean
  readonly port?: number
  readonly open_browser: (url: string) => Effect.Effect<void>
  readonly notify?: (text: string) => void
  readonly timeout?: number
}

const _urlencode = (params: Record<string, string>): string =>
  Object.entries(params).map(([k, v]) => `${_quote_plus(k)}=${_quote_plus(v)}`).join("&")

const _quote_plus = (text: string): string =>
  Array.from(utf8_encode(text), (b) => {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9_.~-]/.test(c)) return c
    return c === " " ? "+" : "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }).join("")

export const login = (
  store: Store,
  options: LoginOptions
): Effect.Effect<readonly [Dict, boolean], AuthError, FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const notify = options.notify ?? ((text: string) => console.log(text))
    const host_id = yield* store.host_id()
    const existing = options.new_account ? null : yield* Effect.orDie(store.active())
    const reauth = existing !== null && truthy(field(existing, "client_id"))
    const client_id = reauth ? py_str(existing!.client_id) : DYNAMIC_CLIENT_ID
    const verifier = token_urlsafe(32)
    const state = token_urlsafe(32)
    const nonce = token_urlsafe(32)
    const challenge = b64url(new Uint8Array(yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    )))
    const [result, redirect_uri] = yield* Effect.scoped(Effect.gen(function*() {
      const cb = yield* _callback(state, options.port ?? DEFAULT_PORT)
      const redirect_uri = `http://127.0.0.1:${cb.port}${CALLBACK_PATH}`
      const params: Record<string, string> = {
        client_id,
        response_type: "code",
        redirect_uri,
        scope: SCOPE,
        resource: RESOURCE,
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        ext_agent_host_id: host_id
      }
      if (reauth) {
        if (truthy(field(existing!, "email"))) params.login_hint = py_str(existing!.email)
      } else params.agent_name_hint = AGENT_NAME
      const url = `${yield* auth_base}/api/accounts/authorize?${_urlencode(params)}`
      notify(`Continue with ChatGPT in your browser. If it does not open, visit:\n${url}`)
      yield* Effect.forkScoped(options.open_browser(url))
      const result = yield* Deferred.await(cb.result).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(options.timeout ?? 600),
          orElse: () => Effect.fail(new AuthError({ message: "timed out waiting for the browser sign-in" }))
        })
      )
      return [result, redirect_uri] as const
    }))
    if (result.error) {
      return yield* new AuthError({ message: `ChatGPT sign-in was not completed (${result.error})` })
    }
    let issued = result.client_id
    if (reauth) {
      if (issued && issued !== client_id) {
        return yield* new AuthError({
          message: "the callback returned a different client ID than this registration; not saved"
        })
      }
      issued = client_id
    } else if (!issued || issued === DYNAMIC_CLIENT_ID) {
      return yield* new AuthError({
        message: "registration incomplete: the callback did not contain an issued client ID"
      })
    }
    const token = dict_of(yield* post_form(`${yield* auth_base}/api/accounts/oauth/token`, {
      grant_type: "authorization_code",
      client_id: issued,
      code: result.code!,
      code_verifier: verifier,
      redirect_uri,
      resource: RESOURCE
    }).pipe(Effect.catchTags({
      HTTPError: (exc) => {
        const code = error_code(exc.body)
        return Effect.fail(new AuthError({
          message: `code exchange failed (HTTP ${exc.code}, ${truthy(code) ? py_str(code) : "no error code"}); ` +
            "run `freehand login` again"
        }))
      },
      RequestFailed: (exc) => Effect.die(new Error(exc.exception))
    })))
    if (!truthy(field(token, "id_token"))) {
      return yield* new AuthError({ message: "token response did not contain an ID token" })
    }
    const claims = yield* check_id_token(py_str(token.id_token), issued, nonce)
    if (reauth && truthy(field(existing!, "subject")) && claims.sub !== existing!.subject) {
      return yield* new AuthError({
        message: "signed in as a different account; use `freehand login --new-account` to add it"
      })
    }
    const data = yield* Effect.orDie(store.load())
    const accounts = dict_of(data.accounts)
    const sub = py_str(claims.sub)
    const acct = isDict(accounts[sub]) ? accounts[sub] as Dict : {}
    const first = !truthy(field(acct, "client_id"))
    Object.assign(acct, {
      subject: claims.sub,
      email: field(claims, "email"),
      issuer: field(claims, "iss"),
      client_id: issued,
      ext_agent_host_id: host_id
    })
    yield* _apply_token_response(acct, token)
    accounts[sub] = acct
    data.accounts = accounts
    data.active = claims.sub
    yield* store.save(data)
    return [acct, first] as const
  })

export const logout = (store: Store): Effect.Effect<boolean, never, FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const data = yield* Effect.orDie(store.load())
    const acct = _active(data)
    if (acct === null || !truthy(field(acct, "refresh_token"))) return true
    let revoked = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = yield* Effect.gen(function*() {
        const config = dict_of(yield* get_json(`${yield* auth_base}/.well-known/openid-configuration`))
        if (!Object.hasOwn(config, "revocation_endpoint")) return "retry"
        yield* post_form(py_str(config.revocation_endpoint), {
          token: py_str(acct.refresh_token),
          token_type_hint: "refresh_token",
          client_id: py_str(_key(acct, "client_id"))
        })
        return "revoked"
      }).pipe(
        Effect.catchTags({
          HTTPError: (exc) => Effect.succeed(exc.code < 500 ? "stop" : "retry"),
          RequestFailed: () => Effect.succeed("retry")
        })
      )
      if (outcome === "revoked") {
        revoked = true
        break
      }
      if (outcome === "stop") break
      yield* Effect.sleep(Duration.seconds(attempt + 1))
    }
    _clear_tokens(acct)
    yield* store.save(data)
    return revoked
  })

export const list_models = (
  token: string,
  api_base: string = RESOURCE,
  timeout = 5
): Effect.Effect<Array<Dict>, HTTPError | RequestFailed, HttpClient.HttpClient> =>
  Effect.map(get_json(`${rstrip(api_base, "/")}/models`, token, timeout), (raw) => {
    const data = dict_of(raw)
    if (Array.isArray(data.models)) {
      return data.models.filter((m): m is Dict =>
        isDict(m) && py_or(field(m, "visibility"), "list") === "list" && truthy(field(m, "slug"))
      ).map((m) => ({ slug: field(m, "slug"), name: py_or(field(m, "display_name"), field(m, "slug")) }))
    }
    const listed = py_or(field(data, "data"), [])
    return (Array.isArray(listed) ? listed : []).filter((m): m is Dict => isDict(m) && truthy(field(m, "id")))
      .map((m) => ({ slug: m.id, name: m.id }))
  })
