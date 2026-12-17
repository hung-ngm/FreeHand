import { expect, it } from "@effect/vitest"
import { connect } from "node:net"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"

interface Served {
  readonly hub: server.Hub
  readonly base: string
  readonly port: number
}

const start = (tmp_path: string) =>
  Effect.map(server.make_server(tmp_path, 0), ({ hub, port }) => ({ hub, port, base: `http://127.0.0.1:${port}` }))

interface CallOptions {
  readonly body?: Dict
  readonly headers?: Record<string, string>
  readonly token?: boolean
}

const call = (s: Served, path: string, options: CallOptions = {}) =>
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

const raw_status = (port: number, request: string): Promise<string> =>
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

const listen = (s: Served, sid: string, seen: Array<Dict>, until: (event: Dict) => boolean) =>
  Effect.promise(async () => {
    const resp = await fetch(`${s.base}/api/sessions/${sid}/events`, {
      headers: { Authorization: `Bearer ${s.hub.token}` }
    })
    expect(resp.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    const read = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        pending += decoder.decode(value, { stream: true })
        let at = pending.indexOf("\n\n")
        while (at >= 0) {
          const block = pending.slice(0, at)
          pending = pending.slice(at + 2)
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue
            const event = JSON.parse(line.slice(6)) as Dict
            seen.push(event)
            if (until(event)) {
              await reader.cancel()
              return
            }
          }
          at = pending.indexOf("\n\n")
        }
      }
    }
    return read()
  })

const wait_for = (what: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 500 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(what()).toBe(true)
  })

it.live("a turn sent from the page runs in the session's scope and streams its events", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("All done.")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("session_titles", "off")
      yield* session.save_setting("api_base", fake.url)
      yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
      const s = yield* start(tmp_path)
      const refused = yield* call(s, "/api/sessions", { body: {} })
      expect([refused.status, refused.data.code]).toEqual([409, "needs_trust"])
      expect((yield* call(s, "/api/trust", { body: { cwd: tmp_path, trusted: true } })).data).toEqual({ ok: true })
      const made = yield* call(s, "/api/sessions", { body: {} })
      expect(made.status).toBe(200)
      const sid = String(made.data.id)
      const seen: Array<Dict> = []
      const reading = yield* Effect.forkScoped(listen(s, sid, seen, (event) => event.type === "idle"))
      yield* wait_for(() => seen.length > 0)
      expect(seen[0]).toMatchObject({ type: "hello", resumed: false, seq: 0, state: { id: sid, busy: false } })
      const sent = yield* call(s, `/api/sessions/${sid}/message`, { body: { text: "Say you are done." } })
      expect(sent.data).toEqual({ result: "started" })
      yield* Fiber.join(reading)
      const kinds = seen.map((e) => e.type)
      expect(kinds.slice(0, 3)).toEqual(["hello", "user", "model_call"])
      expect(kinds.indexOf("turn_end")).toBeLessThan(kinds.indexOf("idle"))
      expect(seen.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("All done.")
      expect(seen.find((e) => e.type === "turn_end")).toMatchObject({ status: "replied", summary: "" })
      expect(seen.find((e) => e.type === "user")).toMatchObject({ text: "Say you are done.", images: 0, n: 0 })
      const seqs = seen.slice(1).map((e) => e.seq as number)
      expect(seqs).toEqual(seqs.map((_, i) => i + 1))
      expect(seen.at(-1)!.state).toMatchObject({ busy: false, model_calls: 1 })
      expect(fake.requests).toHaveLength(1)
      const read_back = yield* call(s, `/api/sessions/${sid}`)
      const history = read_back.data.history as Array<Dict>
      expect(history.filter((e) => e.type === "user").map((e) => e.text)).toEqual(["Say you are done."])
      expect(JSON.stringify(history)).toContain("All done.")
      expect(read_back.data.state).toMatchObject({ busy: false, model_calls: 1 })
      const state = yield* call(s, "/api/state")
      expect((state.data.sessions as Array<Dict>).map((r) => r.id)).toEqual([sid])
      const replayed: Array<Dict> = []
      yield* Effect.promise(async () => {
        const resp = await fetch(`${s.base}/api/sessions/${sid}/events`, {
          headers: { Authorization: `Bearer ${s.hub.token}`, "Last-Event-ID": "1" }
        })
        const reader = resp.body!.getReader()
        let text = ""
        while (!text.includes('"type": "idle"')) text += new TextDecoder().decode((await reader.read()).value)
        await reader.cancel()
        for (const line of text.split("\n")) if (line.startsWith("data: ")) replayed.push(JSON.parse(line.slice(6)))
      })
      expect(replayed[0]).toMatchObject({ type: "hello", resumed: true })
      expect(replayed.slice(1).map((e) => e.seq)).toEqual(seqs.slice(1))
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, { OPENAI_API_KEY: "sk-test" })))
  }))

it.live("the server answers only its own page, with the token or a ticket scoped to a route", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const page = yield* call(s, "/", { token: false })
      expect(page.status).toBe(200)
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
      expect(page.headers.get("cache-control")).toBe("no-store")
      expect(page.data.text).toContain('<html lang="en" data-theme="dark">')
      expect((yield* call(s, "/?token=wrong", { token: false })).status).toBe(403)
      expect((yield* call(s, "/app.js", { token: false })).headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8"
      )
      expect((yield* call(s, "/api/state", { token: false })).status).toBe(403)
      expect((yield* call(s, "/api/state", { headers: { Authorization: "Bearer nope" } })).status).toBe(403)
      expect((yield* call(s, "/api/state")).status).toBe(200)
      const foreign = yield* call(s, "/api/trust", { body: { cwd: tmp_path }, headers: { Origin: "https://bad.test" } })
      expect([foreign.status, foreign.data.code]).toEqual([403, "forbidden"])
      const form = yield* call(s, "/api/trust", { body: {}, headers: { "Content-Type": "text/plain" } })
      expect(form.status).toBe(403)
      const rebound = yield* Effect.promise(() =>
        raw_status(s.port, `GET / HTTP/1.1\r\nHost: evil.test:${s.port}\r\nConnection: close\r\n\r\n`)
      )
      expect(rebound).toBe("HTTP/1.1 403 Forbidden")
      const ticket = yield* call(s, "/api/ticket?scope=" + encodeURIComponent("/api/sessions/abc/"))
      expect(ticket.data.expires_in).toBe(1800)
      const t = String(ticket.data.ticket)
      expect((yield* call(s, `/api/sessions/abc/changes?ticket=${t}`, { token: false })).status).toBe(403)
      expect((yield* call(s, `/api/sessions/abc?ticket=${t}`, { token: false })).status).toBe(403)
      expect((yield* call(s, `/api/sessions/abc/events?ticket=${t}`, { token: false })).status).toBe(404)
      const again = yield* call(s, "/api/ticket?scope=" + encodeURIComponent("/api/sessions/abc/") + `&held=${t}`)
      expect(again.data.ticket).toBe(t)
      expect((yield* call(s, "/api/ticket?scope=/api/state")).status).toBe(400)
      const boot = yield* call(s, "/api/ticket?scope=/api/workbench/bootstrap.js")
      const script = yield* call(s, `/api/workbench/bootstrap.js?ticket=${boot.data.ticket}`, { token: false })
      expect(script.data.text).toBe("window.freehandSavedState={};")
      const icon = yield* call(s, "/api/model-icons/openai.svg", { token: false })
      expect([icon.status, icon.headers.get("cache-control")]).toEqual([200, "max-age=604800"])
      expect((yield* call(s, "/api/nothing")).data).toEqual({ error: "Not found.", code: "error" })
      const later = yield* call(s, "/api/search?q=x")
      expect([later.status, later.data.code]).toEqual([500, "error"])
      expect(String(later.data.detail)).toContain("not ported yet (ticket 28)")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("closing the server closes every session's scope", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const s = yield* start(tmp_path).pipe(Scope.provide(scope))
      const c = yield* s.hub.create(null)
      yield* Scope.close(scope, Exit.void)
      expect(c.closed).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
