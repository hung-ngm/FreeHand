import { expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import { cli_layer, in_tmp } from "./headless.ts"

export interface Served {
  readonly hub: server.Hub
  readonly base: string
  readonly port: number
}

export const start = (tmp_path: string) =>
  Effect.map(server.make_server(tmp_path, 0), ({ hub, port }) => ({ hub, port, base: `http://127.0.0.1:${port}` }))

export interface CallOptions {
  readonly body?: Dict
  readonly headers?: Record<string, string>
  readonly token?: boolean
}

export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly data: Dict
}

export const call = (s: Served, path: string, options: CallOptions = {}): Effect.Effect<Answer> =>
  Effect.promise(async () => {
    const headers: Record<string, string> = options.token === false ? {} : { Authorization: `Bearer ${s.hub.token}` }
    if (options.body !== undefined) headers["Content-Type"] = "application/json"
    const resp = await fetch(s.base + path, {
      method: options.body === undefined ? "GET" : "POST",
      headers: { ...headers, ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
    })
    const text = await resp.text()
    const data = text.startsWith("{") ? JSON.parse(text) as Dict : { text }
    return { status: resp.status, headers: resp.headers, data }
  })

export const post = (s: Served, path: string, body: Dict = {}): Effect.Effect<Answer> => call(s, path, { body })

export const raw = (s: Served, path: string): Effect.Effect<Uint8Array> =>
  Effect.promise(async () => {
    const resp = await fetch(s.base + path, { headers: { Authorization: `Bearer ${s.hub.token}` } })
    return new Uint8Array(await resp.arrayBuffer())
  })

export const wait_until = (what: () => boolean, seconds = 4): Effect.Effect<void> =>
  Effect.promise(async () => {
    const deadline = Date.now() + seconds * 1000
    while (!what() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(what()).toBe(true)
  })

export const watch = (c: Controller): Array<Dict> => {
  const seen: Array<Dict> = []
  c.listeners.push((event) => seen.push(event))
  return seen
}

export const created = (s: Served): Effect.Effect<readonly [string, Controller], unknown, server.ServerServices> =>
  Effect.gen(function*() {
    const made = yield* post(s, "/api/sessions")
    expect(made.status).toBe(200)
    const sid = String(made.data.id)
    return [sid, yield* s.hub.controller(sid)] as const
  })

export const create = (s: Served, no_project = false): Effect.Effect<string> =>
  Effect.map(post(s, "/api/sessions", no_project ? { project: null } : {}), (made) => {
    expect(made.status).toBe(200)
    return String(made.data.id)
  })

export const bench_get = (s: Served, action: string, sid: string | null = null, data: Dict = {}) => {
  const args: Dict = { ...(sid ? { session: sid } : {}), ...data }
  const query = Object.entries(args).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&")
  return call(s, `/api/workbench/${action}?${query}`)
}

export const bench_post = (s: Served, route: string, sid: string | null = null, data: Dict = {}) =>
  post(s, `/api/workbench/${route}`, { session: sid, ...data })

export const git = (cwd: string, ...args: Array<string>): string =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    ...args], { cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } })

export const live_project = (
  name: string,
  body: (s: Served) => Effect.Effect<void, unknown, server.ServerServices | Scope.Scope>
) =>
  it.live(name, () =>
    in_tmp((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const cwd = join(tmp_path, "project")
        mkdirSync(cwd, { recursive: true })
        yield* body(yield* start(cwd))
      })).pipe(Effect.provide(cli_layer(tmp_path)))
    ))

export const raw_status = (port: number, request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(request))
    let got = ""
    socket.on("data", (chunk) => {
      got += chunk.toString("utf8")
      socket.destroy()
    })
    socket.on("close", () => resolve(got.split("\r\n", 1)[0]!))
    socket.on("error", reject)
  })
