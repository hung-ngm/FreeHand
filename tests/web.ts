import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"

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
