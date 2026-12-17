import { timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { BunHttpServer } from "@effect/platform-bun"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as attachments from "./attachments.ts"
import { ControlError, Controller, history, IMAGES_MAX } from "./control.ts"
import * as gitflow from "./gitflow.ts"
import * as mcp from "./mcp.ts"
import * as modelicons from "./modelicons.ts"
import { type AgentServices, plan_signs, VERSION } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dumps,
  exception_text,
  expanduser,
  field,
  getenv,
  isDict,
  loads,
  path_join,
  py_int,
  py_or,
  py_split,
  py_str,
  rstrip,
  truthy,
  unported,
  utf8_decode,
  utf8_encode
} from "./runtime/pycompat.ts"
import * as connections from "./connections.ts"
import * as session from "./session.ts"
import * as ui from "./ui.ts"
import * as usercommands from "./usercommands.ts"
import { web_files } from "./web_assets.ts" with { type: "macro" }
import { Workbench, WorkbenchError } from "./workbench.ts"
import * as workbench_state from "./workbench_state.ts"

export type ServerServices = AgentServices | session.Services

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml"
}

const suffix = (name: string): string => name.slice(name.lastIndexOf("."))

export const STATIC: Record<string, readonly [Uint8Array, string]> = Object.fromEntries(
  Object.entries(web_files()).map(([name, text]) => [
    "/" + (name === "index.html" ? "" : name),
    [utf8_encode(text), TYPES[suffix(name)]!] as const
  ])
)

const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob: https://www.google.com https://*.gstatic.com; " +
  "frame-src 'self' blob: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'"
const ICON_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'"

export const PING_S = 15.0
export const TICKET_TTL_S = 1800.0
export const TICKET_ROUTES = new Set(["images", "queued-images", "file", "pdf", "events"])
export const BODY_MAX = 64_000_000
export const IMAGE_MAX = attachments.OUTPUT_MAX
export const MAX_LISTED = 60
export const PICTURE = /^\d{4}\.(png|jpg|gif|webp)$/
export const PAGE_COMMANDS = ["new", "model", "effort", "diff", "undo", "rewind", "context", "rename", "export",
  "copy", "mcp", "skills", "login", "settings", "help", "pin", "archive"]
export const SETTINGS: Record<string, ReadonlyArray<unknown>> = {
  show_thinking: [null, "titles", "full", "off"],
  web_theme: [null, "system", "light", "dark"],
  notify: [null, "bell", "system", "off"],
  progress_updates: [null, false, true],
  next_question: [null, false, true]
}
export const KEYS: Record<string, readonly [string, string, string]> = Object.fromEntries(
  Object.entries(session.SERVICES).filter(([, spec]) => truthy(spec.api_key_env)).map(([name, spec]) => [
    name,
    [`${py_str(spec.label)} API key`, py_str(spec.provider), py_str(spec.api_key_env)] as const
  ])
)

export class ApiError extends Data.TaggedError("ApiError")<{
  readonly status: number
  readonly payload: Dict
}> {}

const discovered = <A, R>(effect: Effect.Effect<A, ui.ModelsFailure, R>): Effect.Effect<A, ApiError, R> =>
  Effect.mapError(effect, (exc) => {
    const [code, message] = connections.discovery_error(exc)
    return api_error(502, message, "discovery_" + code)
  })

const api_error = (status: number, message: string, code = "error", extra: Dict = {}): ApiError =>
  new ApiError({ status, payload: { error: message, code, ...extra } })

export const themed = (page: Uint8Array): Effect.Effect<Uint8Array, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const theme = py_or(field(settings, "web_theme"), "dark")
    if (theme !== "light" && theme !== "dark") return page
    return utf8_encode(utf8_decode(page).replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`))
  })

const token_urlsafe = (n: number): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64url")

const same = (given: string, expected: string): boolean => {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

const is_dir = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    return Option.isSome(info) && info.value.type === "Directory"
  })

const base_name = (path: string): string => {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path
  return trimmed.slice(trimmed.lastIndexOf("/") + 1)
}

const parent_name = (path: string): string => {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path
  return base_name(trimmed.slice(0, trimmed.lastIndexOf("/")) || "/")
}

const now_s: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000)

export class Hub {
  readonly cwd: string
  readonly token = token_urlsafe(24)
  readonly tickets = new Map<string, readonly [string, number]>()
  readonly controllers = new Map<string, Controller>()
  readonly opening = Semaphore.makeUnsafe(1)
  readonly workbench: Workbench
  readonly signin: Dict = {}
  build = ""
  active = 0

  constructor(cwd: string) {
    this.cwd = cwd
    this.workbench = new Workbench(this)
  }

  issue_ticket(scope: string, held = ""): Effect.Effect<string> {
    return Effect.map(now_s, (now) => {
      for (const [value, item] of this.tickets) if (item[1] <= now) this.tickets.delete(value)
      const ticket = held && this.tickets.get(held)?.[0] === scope ? held : token_urlsafe(24)
      this.tickets.set(ticket, [scope, now + TICKET_TTL_S])
      return ticket
    })
  }

  ticket_allows(ticket: string, path: string): Effect.Effect<boolean> {
    return Effect.map(now_s, (now) => {
      const item = this.tickets.get(ticket)
      if (!item || item[1] <= now) {
        this.tickets.delete(ticket)
        return false
      }
      const scope = item[0]
      if (scope === "/api/workbench/bootstrap.js") return path === scope
      if (scope.startsWith("/api/sessions/") && scope.endsWith("/") && path.startsWith(scope)) {
        return TICKET_ROUTES.has(path.slice(scope.length).split("/", 1)[0]!)
      }
      return false
    })
  }

  busy(): boolean {
    return [...this.controllers.values()].some((c) => c.busy)
  }

  folder(raw: unknown): Effect.Effect<string, ApiError, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const path = raw ? yield* expanduser(py_str(raw)) : this.cwd
      const fs = yield* FileSystem.FileSystem
      const info = yield* Effect.option(fs.stat(path))
      if (Option.isNone(info)) return yield* Effect.fail(api_error(400, `${path} does not exist.`))
      if (info.value.type !== "Directory") return yield* Effect.fail(api_error(400, `${path} is not a folder.`))
      return yield* session.resolve(path)
    })
  }

  location(data: Dict): Effect.Effect<string | null, ApiError, FileSystem.FileSystem> {
    const none = data.no_project === true || data.no_project === "1"
    if (none || (Object.hasOwn(data, "project") && data.project === null)) {
      return Effect.succeed(null)
    }
    return this.folder(field(data, "cwd"))
  }

  controller(sid: string): Effect.Effect<Controller, ApiError, ServerServices> {
    return this.opening.withPermit(Effect.gen({ self: this }, function*() {
      const known = this.controllers.get(sid)
      if (known) return known
      const d = path_join(yield* session.sessions_dir, sid)
      const fs = yield* FileSystem.FileSystem
      const file = yield* Effect.option(fs.stat(path_join(d, "session.json")))
      if (sid.includes("/") || sid === "." || sid === ".." || Option.isNone(file) || file.value.type !== "File") {
        return yield* Effect.fail(api_error(404, "No such session."))
      }
      const c = yield* Controller.make(d, py_str(py_or(field(yield* session.info(d), "cwd"), this.cwd)))
      this.controllers.set(sid, c)
      return c
    }))
  }

  listed_sessions(): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const found = yield* session.all_sessions
      const known = new Set(found.map((s) => s.id))
      for (const c of this.controllers.values()) {
        if (!c.busy || known.has(base_name(c.dir))) continue
        const s = yield* session.info(c.dir)
        if (Object.keys(s).length) found.push({ ...s, asked: c.asked_at || s.asked })
      }
      return found.map((s, i) => [s, i] as const)
        .sort(([a, i], [b, j]) => (b.asked as number) - (a.asked as number) || i - j).map(([s]) => s)
    })
  }

  row(s: Dict): Dict {
    const c = this.controllers.get(py_str(s.id))
    const folder = session.project_path(s)
    const worktree = field(s, "worktree")
    return {
      id: s.id,
      title: py_or(field(s, "title"), ""),
      updated: s.updated,
      asked: s.asked,
      project: folder ? base_name(folder) : "No project",
      branch: py_or(isDict(worktree) ? field(worktree, "branch") : null, ""),
      calls: field(s, "turns", 0),
      busy: Boolean(c && (c.busy || c.elsewhere)),
      pinned: truthy(field(s, "pinned")),
      archived: truthy(field(s, "archived"))
    }
  }

  projects(
    cwd: string | null,
    limit = MAX_LISTED,
    every: ReadonlyArray<string | null> = [],
    given: Array<Dict> | null = null
  ): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const raw = field(yield* session.load_settings, "web_projects")
      const saved = isDict(raw) ? raw : {}
      const rows = new Map<string, Array<Dict>>()
      const found = given ?? (yield* this.listed_sessions())
      const archived = new Map<string, number>()
      for (const s of found) {
        const folder = session.project_path(s)
        if (!truthy(field(s, "interactive")) || !folder) continue
        if (!rows.has(folder)) rows.set(folder, [])
        if (truthy(field(s, "archived"))) {
          archived.set(folder, (archived.get(folder) ?? 0) + 1)
          continue
        }
        rows.get(folder)!.push(this.row(s))
      }
      for (const [folder, listed] of rows) rows.set(folder, stable_pinned(listed))
      const added = Array.isArray(saved.added) ? [...saved.added].reverse().map(py_str) : []
      const fresh: Array<string> = []
      for (const p of new Set([...(cwd ? [cwd] : []), ...added])) {
        if (!rows.has(p) && (yield* is_dir(p))) fresh.push(p)
      }
      const hidden = new Set(Array.isArray(saved.hidden) ? saved.hidden.map(py_str) : [])
      if (cwd) hidden.delete(cwd)
      const all = new Set(every)
      const shown = [...rows.keys(), ...fresh].filter((p) => !hidden.has(p))
      const names = shown.map((p) => base_name(p) || p)
      const twice = new Set(names.filter((n) => names.filter((m) => m === n).length > 1))
      const out: Array<Dict> = []
      for (const [i, p] of shown.slice(0, Math.max(limit, 1)).entries()) {
        const n = names[i]!
        const listed = rows.get(p) ?? []
        out.push({
          path: p,
          name: twice.has(n) && parent_name(p) ? `${parent_name(p)}/${n}` : n,
          missing: !(yield* is_dir(p)),
          sessions: all.has(p) ? listed : listed.slice(0, MAX_LISTED),
          count: listed.length,
          archived: archived.get(p) ?? 0
        })
      }
      return out
    })
  }

  overview(
    cwd: string | null,
    limit = MAX_LISTED,
    every: ReadonlyArray<string | null> = []
  ): Effect.Effect<Dict, never, session.Services> {
    return Effect.gen({ self: this }, function*() {
      const found = yield* this.listed_sessions()
      let projects = yield* this.projects(cwd, 10 ** 6, every, found)
      const listed = new Set(projects.map((p) => p.path))
      const loose_all = found.filter((s) => truthy(field(s, "interactive")) && session.project_path(s) === null)
      const archived = loose_all.filter((s) => truthy(field(s, "archived"))).length
      const loose = stable_pinned(loose_all.filter((s) => !truthy(field(s, "archived"))).map((s) => this.row(s)))
      const all = new Set(every)
      const no_project = {
        path: null,
        name: "No project",
        missing: false,
        sessions: all.has(null) ? loose : loose.slice(0, MAX_LISTED),
        count: loose.length,
        archived
      }
      const pinned = found.filter((s) => {
        const folder = session.project_path(s)
        return truthy(field(s, "interactive")) && truthy(field(s, "pinned")) && !truthy(field(s, "archived")) &&
          (folder === null || listed.has(folder))
      }).map((s) => this.row(s))
      const total = projects.length
      projects = projects.slice(0, Math.max(limit, 1))
      const rows = cwd ? (projects.find((p) => p.path === cwd)?.sessions ?? []) : no_project.sessions
      const settings = yield* session.load_settings
      const fresh = yield* session.new_config(cwd ?? this.cwd, { interactive: true })
      const connections = field(settings, "connections")
      const connection_names: Dict = {}
      if (isDict(connections)) {
        for (const [cid, profile] of Object.entries(connections)) {
          if (isDict(profile) && typeof profile.name === "string") connection_names[cid] = profile.name
        }
      }
      return {
        version: VERSION,
        message_modes: ["steer", "queue"],
        cwd,
        no_project,
        home: (yield* getenv("HOME")) ?? homedir(),
        sessions: rows,
        image_input_max: attachments.INPUT_MAX,
        image_max_bytes: attachments.budget(fresh),
        model: field(fresh, "model"),
        reasoning_effort: field(fresh, "reasoning_effort"),
        models_scope: ui.models_scope(fresh),
        service: yield* ui.service_text(fresh),
        connection: py_or(field(fresh, "connection_id"), "current"),
        connection_names,
        projects,
        projects_total: total,
        pinned,
        trust: cwd ? yield* session.trust(cwd) : null,
        project: cwd ? yield* session.project_key(cwd) : null,
        efforts: yield* session.model_efforts(fresh),
        default_efforts: [...ui.EFFORTS],
        theme: py_or(field(settings, "web_theme"), "dark"),
        show_thinking: py_or(field(settings, "show_thinking"), "full"),
        ready: yield* this.ready(settings),
        git: Boolean(cwd && (yield* session.git_root(cwd)) !== null)
      }
    })
  }

  ready(settings: Dict): Effect.Effect<boolean, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      if (truthy(field(settings, "gateway"))) return true
      if (truthy(field(settings, "active_connection"))) return unported(27, "saved connections")
      const cfg: Dict = {}
      for (const k of ["provider", "api_base", "api_key_env", "auth"]) {
        const v = field(settings, k)
        if (v !== null && v !== undefined) cfg[k] = v
      }
      return (yield* session.credentials_problem(cfg)) === null
    })
  }

  credentials(): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const store = yield* auth.Store.make()
      const acct = Option.getOrNull(yield* Effect.option(store.active())) ?? {}
      const signed_in = truthy(field(acct, "refresh_token"))
      const rows: Array<Dict> = [{
        id: "chatgpt",
        label: "ChatGPT",
        present: signed_in,
        source: signed_in ? "sign-in" : "",
        detail: signed_in ? py_str(py_or(field(acct, "email"), py_or(field(acct, "plan"), ""))) : "",
        primary: true,
        name: "ChatGPT"
      }, {
        id: "copilot",
        name: "GitHub Copilot",
        label: "GitHub Copilot",
        present: false,
        source: "",
        detail: "",
        provider: providers.COPILOT,
        primary: true
      }]
      const saved = yield* store.api_keys()
      for (const [name, [label, prov, env]] of Object.entries(KEYS)) {
        const source = (yield* getenv(env)) ? "environment" : saved[env] ? "saved" : ""
        rows.push({
          id: name,
          label,
          name: session.SERVICES[name]!.label,
          present: Boolean(source),
          source,
          detail: env,
          provider: prov,
          primary: name === "openai" || name === "anthropic"
        })
      }
      for (const [name, spec] of Object.entries(session.SERVICES)) {
        if (spec.auth !== "google") continue
        rows.push({
          id: name,
          label: spec.label,
          name: spec.label,
          present: false,
          source: "",
          detail: "Google Cloud sign-in",
          provider: spec.provider,
          primary: false
        })
      }
      return rows
    })
  }

  current_service(s: Dict): Effect.Effect<string | null, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      if (truthy(field(s, "gateway"))) return null
      const name = py_str(py_or(field(s, "provider"), providers.RESPONSES))
      let own: string
      try {
        own = rstrip(providers.get(name).api_base, "/")
      } catch {
        return null
      }
      const base = rstrip(py_str(py_or(field(s, "api_base"), own)), "/")
      if (name === providers.COPILOT) return "copilot"
      if (name === providers.RESPONSES && base === own) return (yield* plan_signs(s)) ? "chatgpt" : "openai"
      return session.service_of(name, base)
    })
  }

  settings(cwd: string | null): Effect.Effect<Dict, never, session.Services> {
    return Effect.gen({ self: this }, function*() {
      const s = yield* session.load_settings
      if (truthy(field(s, "active_connection"))) return unported(27, "saved connections")
      const user = yield* session.user_file
      const home = yield* auth.home
      const values: Dict = {}
      for (const k of Object.keys(SETTINGS)) values[k] = field(s, k)
      const signin: Dict = {}
      for (const k of ["url", "error", "done", "code", "service"]) signin[k] = field(this.signin, k)
      const connections = field(s, "connections")
      const active = field(s, "active_connection")
      const profile = isDict(connections) && typeof active === "string" ? field(connections, active) : null
      return {
        credentials: yield* this.credentials(),
        signin,
        provider: py_or(field(s, "provider"), providers.RESPONSES),
        model: field(yield* session.new_config(cwd ?? this.cwd, { interactive: true }), "model"),
        current: yield* this.current_service(s),
        gateway: truthy(field(s, "gateway")),
        api_base: field(s, "api_base"),
        connection_name: isDict(profile) ? field(profile, "name") : null,
        connection_credential: yield* credential(s),
        values,
        mcp: Object.entries(mcp.servers(s)).map(([n, spec]) => ({
          name: n,
          target: describe(spec),
          kind: truthy(spec.url) ? "url" : "command"
        })),
        skills: yield* session.skills(cwd ?? home, cwd !== null && (yield* session.trust(cwd)) === true),
        instructions: user,
        home,
        version: VERSION,
        paths: { config: yield* session.settings_path, sessions: yield* session.sessions_dir }
      }
    })
  }

  commands(cwd: string | null, c: Controller | null): Effect.Effect<Array<Dict>, never, session.Services> {
    return Effect.gen(function*() {
      const project = c
        ? field(c.agent.cfg, "project_instructions", true) !== false
        : cwd !== null && (yield* session.trust(cwd)) === true
      const where = c ? c.cwd : cwd ?? (yield* auth.home)
      return (yield* usercommands.available(where, project, PAGE_COMMANDS)).map((cmd) => ({
        name: cmd.name,
        description: cmd.description,
        kind: cmd.kind
      }))
    })
  }

  expand(c: Controller, text: string): Effect.Effect<string, never, session.Services> {
    if (!text.trimStart().startsWith("/")) return Effect.succeed(text)
    const project = field(c.agent.cfg, "project_instructions", true) !== false
    return Effect.map(usercommands.expand(c.cwd, text, project, PAGE_COMMANDS), (found) => found ?? text)
  }

  pictures(
    c: Controller,
    names: unknown
  ): Effect.Effect<Array<readonly [string, Uint8Array]>, ApiError, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const found: Array<readonly [string, Uint8Array]> = []
      for (const name of (Array.isArray(names) ? names : []).slice(0, IMAGES_MAX)) {
        const path = path_join(path_join(c.dir, "images"), py_str(name))
        const info = yield* Effect.option(fs.stat(path))
        if (!PICTURE.test(py_str(name)) || Option.isNone(info) || info.value.type !== "File") {
          return yield* Effect.fail(api_error(404, "An image of that message is no longer there."))
        }
        found.push([py_str(name), yield* fs.readFile(path).pipe(Effect.orDie)])
      }
      return found
    })
  }

  create(
    cwd: string | null,
    worktree: unknown = null
  ): Effect.Effect<Controller, ApiError | session.SettingsError | WorkbenchError, ServerServices> {
    return Effect.gen({ self: this }, function*() {
      if (Option.isSome(yield* Effect.option(Effect.flip(session.read_settings)))) {
        return yield* Effect.fail(
          api_error(409, "Fix the invalid configuration in Service health before starting a conversation.")
        )
      }
      if (cwd !== null && (yield* session.trust(cwd)) === null) {
        return yield* Effect.fail(api_error(409, "Do you trust the files in this folder?", "needs_trust", {
          project: yield* session.project_key(cwd)
        }))
      }
      let d: string
      if (truthy(worktree) && cwd !== null) {
        if (!isDict(worktree)) return yield* Effect.fail(api_error(400, "Invalid worktree."))
        const base = py_str(py_or(field(worktree, "base"), ""))
        const target = yield* gitflow.new_worktree(cwd, field(worktree, "branch"), base)
        d = yield* session.create(target, {
          interactive: true,
          worktree: { project: cwd, branch: worktree.branch, base },
          web: true
        })
      } else {
        d = yield* session.create(cwd, { interactive: true, web: true })
      }
      const raw = field(yield* session.load_settings, "web_projects")
      const hidden = isDict(raw) && Array.isArray(raw.hidden) ? raw.hidden : []
      if (hidden.includes(py_str(cwd))) yield* this.list_project(cwd, true)
      const c = yield* Controller.make(d, py_str(field(yield* session.info(d), "cwd")))
      this.controllers.set(base_name(d), c)
      return c
    })
  }

  list_project(raw: unknown, listed: boolean): Effect.Effect<string, ApiError | session.SettingsError, session.Services> {
    return Effect.gen({ self: this }, function*() {
      const path = listed ? yield* this.folder(raw) : py_str(py_or(raw, ""))
      if (!path) return yield* Effect.fail(api_error(400, "Which folder?"))
      const found = field(yield* session.load_settings, "web_projects")
      const saved = isDict(found) && truthy(found) ? found : {}
      const list = (name: string) => {
        const items = py_or(field(saved, name), [])
        return (Array.isArray(items) ? items : []).filter((p) => p !== path)
      }
      const added = list("added")
      const hidden = list("hidden")
      yield* session.save_setting("web_projects", {
        added: listed ? [...added, path] : added,
        hidden: listed ? hidden : [...hidden, path]
      })
      return path
    })
  }

  close(): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.forEach([...this.controllers.values()], (c) => c.close(), { discard: true })
  }
}

const stable_pinned = (rows: Array<Dict>): Array<Dict> =>
  rows.map((r, i) => [r, i] as const).sort(([a, i], [b, j]) => Number(!a.pinned) - Number(!b.pinned) || i - j)
    .map(([r]) => r)

const describe = (spec: Dict): string =>
  truthy(spec.url) ? py_str(spec.url) : [py_str(spec.command), ...(Array.isArray(spec.args) ? spec.args : [])
    .map(py_str)].join(" ")

const credential = (config: Dict): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const prov = providers.get(py_or(field(config, "provider"), providers.RESPONSES))
    if (prov.name === providers.COPILOT) return unported(31, "Copilot")
    const mode = py_or(field(config, "auth"), "auto")
    if (mode === "google") return unported(27, "the Google sign-in")
    const gateway = field(config, "gateway")
    const env = py_str(py_or(isDict(gateway) ? field(gateway, "api_key_env") : null,
      py_or(providers.key_env(config, prov), "")))
    const store = yield* auth.Store.make()
    const keys = yield* store.api_keys()
    let source = ""
    if (mode === "none") source = "none"
    else if (yield* plan_signs(config)) {
      source = (yield* Effect.orElseSucceed(store.has_login(), () => false)) ? "sign-in" : ""
    } else if (yield* getenv(env)) source = "environment"
    else if (keys[env]) source = "saved"
    return { source, variable: env, ready: Boolean(source), saved: Boolean(keys[env]) }
  })

export const unexpected = (error: unknown): Dict => ({
  error: "Something went wrong in Freehand's local service. Try again; if it happens again, Service " +
    "health in Settings has diagnostics to copy.",
  detail: Array.from(exception_text(error)).slice(0, 2000).join(""),
  code: "error"
})

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer"
}

const reply = (
  status: number,
  body: Uint8Array,
  content_type: string,
  headers: Record<string, string> = {}
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.uint8Array(body, {
    status,
    contentType: content_type,
    headers: { ...BASE_HEADERS, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) }
  })

const plain = (status: number, text: string): HttpServerResponse.HttpServerResponse =>
  reply(status, utf8_encode(text), "text/plain; charset=utf-8")

const json = (payload: unknown, status = 200): HttpServerResponse.HttpServerResponse =>
  reply(status, utf8_encode(dumps(payload, { ensure_ascii: false })), "application/json; charset=utf-8")

const query_of = (search: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(search)) if (v && !Object.hasOwn(out, k)) out[k] = v
  return out
}

type Handled = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, ServerServices>

const recover = (effect: Handled): Effect.Effect<HttpServerResponse.HttpServerResponse, never, ServerServices> =>
  effect.pipe(Effect.catchCause((cause) => {
    const error = Cause.squash(cause)
    if (error instanceof WorkbenchError) {
      return Effect.succeed(json({ error: error.message, code: error.code }, error.status))
    }
    if (error instanceof ApiError) return Effect.succeed(json(error.payload, error.status))
    if (error instanceof ControlError || error instanceof session.SettingsError) {
      const detail = error instanceof ControlError ? error.detail : ""
      return Effect.succeed(json({ error: error.message, code: "refused", detail }, 409))
    }
    return Effect.succeed(json(unexpected(error), 500))
  }))

export const handler = (hub: Hub, port: number): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest | ServerServices
> =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    hub.active = yield* now_s
    const own = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
    const host_ok = own.has(`http://${request.headers.host ?? ""}`)
    const url = new URL(request.url, "http://127.0.0.1")
    const query = query_of(url.search)
    const allowed = (changing: boolean): Effect.Effect<boolean> =>
      Effect.gen(function*() {
        if (!host_ok) return false
        const origin = request.headers.origin
        if (origin !== undefined && !own.has(origin)) return false
        if (changing && (request.headers["content-type"] ?? "").split(";")[0]!.trim() !== "application/json") {
          return false
        }
        if (!changing && query.ticket && (yield* hub.ticket_allows(query.ticket, url.pathname))) return true
        const bearer = request.headers.authorization ?? ""
        return same(bearer.startsWith("Bearer ") ? bearer.slice(7) : "", hub.token)
      })
    if (request.method === "POST") {
      if (!(yield* allowed(true))) {
        return json({ error: "This request did not come from Freehand's own page.", code: "forbidden" }, 403)
          .pipe(HttpServerResponse.setHeader("connection", "close"))
      }
      return yield* recover(Effect.gen(function*() {
        const data = yield* body(request)
        return json(yield* post(hub, url.pathname.split("/").filter((p) => p), data))
      }))
    }
    if (!host_ok) return plain(403, "Not this server's host.\n")
    if (url.pathname.startsWith("/api/model-icons/") && url.pathname.endsWith(".svg")) {
      const svg = modelicons.svg(url.pathname.slice("/api/model-icons/".length, -4))
      if (svg === null) return plain(404, "No such icon.\n")
      return reply(200, svg, "image/svg+xml", {
        "Cache-Control": "max-age=604800",
        "Content-Security-Policy": ICON_CSP
      })
    }
    const page = STATIC[url.pathname]
    if (page) {
      if (url.pathname === "/" && Object.hasOwn(query, "token") && !same(query.token!, hub.token)) {
        return plain(403, "This link is not valid for the running server.\n")
      }
      const data = url.pathname === "/" ? yield* themed(page[0]) : page[0]
      return reply(200, data, page[1], { "Content-Security-Policy": PAGE_CSP })
    }
    if (!(yield* allowed(false))) {
      return plain(403, "Open Freehand with the address `freehand web` printed; this one carries no sign-in.\n")
    }
    return yield* recover(get(hub, url.pathname, query, request))
  })

const body = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Dict, ApiError> =>
  Effect.gen(function*() {
    const raw_len = (request.headers["content-length"] ?? "0").trim()
    if (!/^[+-]?\d+$/.test(raw_len) || Number(raw_len) < 0) {
      return yield* Effect.fail(api_error(400, "Invalid Content-Length header."))
    }
    if (Number(raw_len) > BODY_MAX) return yield* Effect.fail(api_error(413, "The request is too large."))
    const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
    let data: unknown
    try {
      data = loads(text || "{}")
    } catch {
      return yield* Effect.fail(api_error(400, "The request body is not JSON."))
    }
    if (!isDict(data)) return yield* Effect.fail(api_error(400, "The request body must be a JSON object."))
    return data
  })

const LATER_SESSION_GET: Record<string, number> = {
  "pdf": 28,
  "file-info": 28,
  "file-preview": 28,
  "download": 28,
  "context": 28,
  "export": 27
}

const get = (
  hub: Hub,
  path: string,
  query: Record<string, string>,
  request: HttpServerRequest.HttpServerRequest
): Handled =>
  Effect.gen(function*() {
    const parts = path.split("/").filter((p) => p)
    const at = (...want: Array<string>) => parts.length === want.length && want.every((w, i) => parts[i] === w)
    const session_route = parts.length === 4 && parts[0] === "api" && parts[1] === "sessions"
    if (at("api", "ticket")) {
      const scope = py_str(py_or(query.scope, ""))
      if (!(scope === "/api/workbench/bootstrap.js" || /^\/api\/sessions\/[A-Za-z0-9_.-]+\/$/.test(scope))) {
        return yield* Effect.fail(api_error(400, "That scope cannot receive a ticket."))
      }
      return json({ ticket: yield* hub.issue_ticket(scope, query.held ?? ""), expires_in: TICKET_TTL_S })
    }
    if (at("api", "workbench", "bootstrap.js")) {
      const values = dumps(yield* workbench_state.read, { ensure_ascii: true }).replaceAll("<", "\\u003c")
      return reply(200, utf8_encode("window.freehandSavedState=" + values + ";"), "text/javascript; charset=utf-8")
    }
    if (parts.length === 3 && parts[0] === "api" && parts[1] === "workbench") {
      return json(yield* hub.workbench.get(parts[2]!, query))
    }
    if (at("api", "ping")) {
      return json({ build: hub.build, version: VERSION, busy: hub.busy(), pid: process.pid })
    }
    if (at("api", "state")) {
      const limit = /^\d+$/.test(query.projects ?? "") ? Number(query.projects) : MAX_LISTED
      const every: Array<string | null> = (query.all ?? "").split("\n").filter((p) => p)
      if (query.all_no_project === "1") every.push(null)
      return json(yield* hub.overview(yield* hub.location(query), limit, every))
    }
    if (at("api", "models")) {
      const where = (yield* hub.location(query)) ?? hub.cwd
      const cfg = query.connection
        ? yield* connections.picker_config(query.connection, where)
        : yield* session.new_config(where, { interactive: true })
      return json(yield* discovered(ui.models_reply(cfg)))
    }
    if (at("api", "commands")) {
      const sid = query.session ?? ""
      const c = sid ? yield* hub.controller(sid) : null
      return json({ commands: yield* hub.commands(yield* hub.location(query), c) })
    }
    if (at("api", "settings")) return json(yield* hub.settings(yield* hub.location(query)))
    if (at("api", "archived") || at("api", "search") || at("api", "files")) return unported(28, path)
    if (parts.length === 4 && parts[0] === "api" && parts[1] === "mcp" && parts[3] === "tools") {
      return unported(29, "listing an MCP server's tools")
    }
    if (parts.length === 3 && parts[0] === "api" && parts[1] === "sessions") {
      const c = yield* hub.controller(parts[2]!)
      return json({
        state: yield* c.state(),
        history: yield* history(c.dir),
        asset_ticket: yield* hub.issue_ticket(`/api/sessions/${parts[2]}/`),
        asset_ticket_expires_in: TICKET_TTL_S
      })
    }
    if (parts.length === 5 && parts[0] === "api" && parts[1] === "sessions" &&
      (parts[3] === "images" || parts[3] === "queued-images")) {
      if (!PICTURE.test(parts[4]!)) return yield* Effect.fail(api_error(404, "No such image."))
      const c = yield* hub.controller(parts[2]!)
      const folder = parts[3] === "queued-images" ? path_join(c.dir, ".state/queue") : c.dir
      const fs = yield* FileSystem.FileSystem
      const path = path_join(path_join(folder, "images"), parts[4]!)
      const info = yield* Effect.option(fs.stat(path))
      if (Option.isNone(info) || info.value.type !== "File") return yield* Effect.fail(api_error(404, "No such image."))
      const kind: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
      return reply(200, yield* fs.readFile(path).pipe(Effect.orDie), kind[parts[4]!.slice(5)]!, {
        "Cache-Control": "private, max-age=86400"
      })
    }
    if (parts.length === 5 && parts[0] === "api" && parts[1] === "sessions" && parts[3]! in LATER_SESSION_GET) {
      return unported(LATER_SESSION_GET[parts[3]]!, path)
    }
    if (session_route && parts[3]! in LATER_SESSION_GET) return unported(LATER_SESSION_GET[parts[3]!]!, path)
    if (session_route && parts[3] === "file") {
      const c = yield* hub.controller(parts[2]!)
      const found = yield* c.image_file(query.path ?? "").pipe(
        Effect.catch(() => Effect.fail(api_error(413, "This image is too large to show here.")))
      )
      if (found === null) return yield* Effect.fail(api_error(404, "No such image."))
      return reply(200, found[0], found[1], { "Cache-Control": "no-store" })
    }
    if (session_route && parts[3] === "changes") {
      const c = yield* hub.controller(parts[2]!)
      for (const name of ["commit", "to"]) {
        if (query[name] && !/^[0-9a-f]{7,64}$/.test(query[name]!)) {
          return yield* Effect.fail(api_error(400, "That is not a checkpoint."))
        }
      }
      return json(yield* c.changes(query.commit ?? null, query.to ?? null))
    }
    if (session_route && parts[3] === "rewind-preview") {
      const c = yield* hub.controller(parts[2]!)
      const preview = yield* c.rewind_preview(py_int(query.n ?? -1))
      const busy = yield* Effect.isFailure(hub.workbench.idle_folder(yield* c.workdir()))
      return json(busy
        ? { files: [], off: "Another conversation is working in this folder. Only the conversation will be undone." }
        : preview)
    }
    if (session_route && parts[3] === "models") {
      const c = yield* hub.controller(parts[2]!)
      return json(yield* discovered(ui.models_reply({ ...c.agent.cfg })))
    }
    if (session_route && parts[3] === "events") {
      const raw_after = request.headers["last-event-id"] ?? query.after
      const after = raw_after && /^\d+$/.test(raw_after) ? Number(raw_after) : null
      return yield* events(yield* hub.controller(parts[2]!), after)
    }
    return yield* Effect.fail(api_error(404, "Not found."))
  })

const sse = (event: Dict | null): string => {
  if (!event) return ": ping\n\n"
  const eid = Object.hasOwn(event, "seq") ? `id: ${py_str(event.seq)}\n` : ""
  return `${eid}data: ${dumps(event, { ensure_ascii: false })}\n\n`
}

const events = (c: Controller, after: number | null): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  FileSystem.FileSystem
> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const live = Stream.callback<string>((queue) =>
      Effect.gen(function*() {
        const listener = (event: Dict) => {
          Queue.offerUnsafe(queue, sse(event))
        }
        const { missed, seq } = yield* Effect.acquireRelease(
          Effect.sync(() => c.subscribe(listener, after)),
          () => Effect.sync(() => c.unsubscribe(listener))
        )
        const state = yield* c.state().pipe(Effect.provideService(FileSystem.FileSystem, fs))
        Queue.offerUnsafe(queue, sse({ type: "hello", state, resumed: missed !== null, seq }))
        for (const event of missed ?? []) Queue.offerUnsafe(queue, sse(event))
      })
    )
    const pings = Stream.tick(`${PING_S} seconds`).pipe(Stream.drop(1), Stream.map(() => sse(null)))
    return HttpServerResponse.stream(Stream.encodeText(Stream.merge(live, pings)), {
      contentType: "text/event-stream; charset=utf-8",
      headers: { "cache-control": "no-store", "connection": "close" }
    })
  })

const post = (hub: Hub, parts: Array<string>, data: Dict): Effect.Effect<unknown, unknown, ServerServices> =>
  Effect.gen(function*() {
    const at = (...want: Array<string>) => parts.length === want.length && want.every((w, i) => parts[i] === w)
    if (at("api", "model-icons")) {
      const asked = Array.isArray(data.models) ? data.models : []
      const names = asked.slice(0, 1000).filter((n) => truthy(n))
        .map((n) => Array.from(py_str(n)).slice(0, 200).join(""))
      return { icons: modelicons.icons_for(names) }
    }
    if (parts.length === 3 && parts[0] === "api" && parts[1] === "workbench") {
      return yield* hub.workbench.post(parts[2]!, data).pipe(Effect.catchDefect((defect) =>
        defect instanceof Error && Object.getPrototypeOf(defect) === Error.prototype
          ? Effect.fail(new WorkbenchError({ message: defect.message, status: 400, code: "workbench" }))
          : Effect.die(defect)
      ))
    }
    if (at("api", "shutdown")) return unported(29, "the background server")
    if (at("api", "trust")) {
      yield* session.set_trust(yield* hub.folder(field(data, "cwd")), truthy(field(data, "trusted")))
      return { ok: true }
    }
    if (at("api", "sessions")) {
      const c = yield* hub.create(yield* hub.location(data), field(data, "worktree"))
      return { id: base_name(c.dir) }
    }
    if (at("api", "projects") || at("api", "settings") || at("api", "login") || at("api", "provider") ||
      at("api", "logout")) {
      return unported(28, parts.join("/"))
    }
    if (at("api", "mcp")) return unported(29, "adding an MCP server")
    if (parts.length === 4 && parts[0] === "api" && parts[1] === "sessions") {
      const c = yield* hub.controller(parts[2]!)
      const action = parts[3]!
      if (action === "message") {
        const images: Array<readonly [string, Uint8Array]> = []
        for (const img of (Array.isArray(data.images) ? data.images : []).slice(0, IMAGES_MAX)) {
          const encoded = isDict(img) ? py_str(py_or(img.data, "")) : null
          if (encoded === null || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
            return yield* Effect.fail(api_error(400, "An image could not be read."))
          }
          const raw = new Uint8Array(Buffer.from(encoded, "base64"))
          const name = py_str(py_or((img as Dict).name, "An image"))
          if (raw.length > IMAGE_MAX) return yield* Effect.fail(api_error(413, `${name} is larger than 4 MB.`))
          images.push([py_str(py_or((img as Dict).name, "image")), raw])
        }
        images.push(...(yield* hub.pictures(c, data.pictures)))
        const mode = field(data, "mode", "steer")
        if (mode !== "steer" && mode !== "queue") {
          return yield* Effect.fail(api_error(400, "Message mode must be steer or queue."))
        }
        const text = yield* hub.expand(c, py_str(py_or(field(data, "text"), "")))
        return { result: yield* c.send(text, images.slice(0, IMAGES_MAX), mode) }
      }
      if (action === "shell") {
        return yield* c.shell(py_str(py_or(field(data, "command"), "")), field(data, "share") !== false)
      }
      if (action === "interrupt") {
        yield* c.interrupt()
        return { ok: true }
      }
      if (action === "unqueue") {
        yield* c.unqueue(py_str(py_or(field(data, "text"), "")), py_str(py_or(field(data, "queue_id"), "")))
        return { state: yield* c.state() }
      }
      if (action === "suggestion") {
        return yield* c.suggest(py_str(py_or(field(data, "turn"), "")), field(data, "cancel") === true)
      }
      if (action === "config") {
        yield* c.configure(py_str(field(data, "key")), field(data, "value"))
        return { state: yield* c.state() }
      }
      if (action === "title") {
        yield* session.set_title(c.dir, Array.from(py_split(py_str(py_or(field(data, "title"), ""))).join(" "))
          .slice(0, 200).join(""))
        c.emit({ type: "title", title: py_or(field(yield* c.state(), "title"), "") })
        return { state: yield* c.state() }
      }
      if (action === "revert-files") {
        const paths = data.paths
        if (!(Array.isArray(paths) && paths.length && paths.every((p) => typeof p === "string"))) {
          return yield* Effect.fail(api_error(400, "Choose the files to put back."))
        }
        return yield* c.revert_files(paths)
      }
      if (action === "put-back") {
        yield* hub.workbench.idle_folder(yield* c.workdir())
        return { ...(yield* c.put_back()), state: yield* c.state() }
      }
      if (action === "undo") {
        yield* hub.workbench.idle_folder(yield* c.workdir())
        return { ...(yield* c.undo()), state: yield* c.state() }
      }
      if (action === "rewind") {
        yield* c.idle()
        if (data.what === "code" || data.what === "both") {
          if (yield* Effect.isFailure(hub.workbench.idle_folder(yield* c.workdir()))) {
            return yield* Effect.fail(api_error(409, "Another conversation is working in this folder. " +
              "Uncheck \u2018Revert file changes\u2019 to undo the conversation only, " +
              "or stop that conversation first.", "folder_busy"))
          }
        }
        const n = py_int(field(data, "n", -1))
        const asked = (yield* history(c.dir)).filter((e) => e.type === "user" && e.n === n)
        const done = yield* c.rewind(n, py_str(field(data, "what")), field(data, "force") === true)
        const pictures = asked.length && done.conversation ? field(asked[0]!, "pictures", []) : []
        return { ...done, pictures, state: yield* c.state(), history: yield* history(c.dir) }
      }
      if (action === "branch") {
        return { id: base_name(yield* c.branch(py_int(field(data, "n", -1)))) }
      }
      if (["file-action", "flag", "delete"].includes(action)) return unported(28, `the session action ${action}`)
    }
    return yield* Effect.fail(api_error(404, "Not found."))
  })

export const address = (port: number, hub: Hub): string => `http://127.0.0.1:${port}/?token=${hub.token}`

export const make_server = (
  cwd: string,
  port = 0
): Effect.Effect<{ readonly hub: Hub; readonly port: number }, unknown, Scope.Scope | ServerServices> =>
  Effect.gen(function*() {
    const hub = new Hub(yield* session.resolve(cwd))
    hub.active = yield* now_s
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(yield* auth.home, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
    const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port, gracefulShutdownTimeout: "1 second" })
    const bound = server.address._tag === "UnixPathAddress" ? port : server.address.port
    yield* Effect.addFinalizer(() => hub.close())
    yield* server.serve(handler(hub, bound))
    return { hub, port: bound }
  })
