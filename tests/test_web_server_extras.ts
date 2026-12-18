import { expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as Scope from "effect/Scope"
import { Agent } from "../src/freehand/runtime/agent.ts"
import { type Dict, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { FakeResponses, say, send_json, send_sse, serving, stream_events } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { call, created, post, raw, type Served, start, wait_until, watch } from "./web.ts"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
)

const env = { OPENAI_API_KEY: "sk-test" }

const count = (seen: ReadonlyArray<Dict>, type: string) => seen.filter((e) => e.type === type).length

const with_project = (
  name: string,
  url: string,
  client: HttpClient.HttpClient,
  body: (s: Served, home: string) => Effect.Effect<void, unknown, server.ServerServices | Scope.Scope>,
  key = true
) =>
  it.live(name, () =>
    in_tmp((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const cwd = join(tmp_path, "project")
        mkdirSync(cwd, { recursive: true })
        yield* session.save_setting("session_titles", "off")
        yield* session.save_setting("api_base", url)
        if (key) yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
        yield* session.set_trust(cwd, true)
        yield* body(yield* start(cwd), freehand_home(tmp_path))
      })).pipe(Effect.provide(cli_layer(tmp_path, client, key ? env : {})))
    ))

const followed = new FakeResponses([[say("first")], [say("from the terminal")], [say("after it")]])
with_project(
  "test_a_turn_another_process_runs_is_followed_and_a_message_sent_meanwhile_is_refused",
  followed.url,
  followed.client,
  (s) =>
    Effect.gen(function*() {
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "hello" })
      yield* wait_until(() => count(seen, "idle") > 0)
      const other = yield* Agent.make(c.dir)
      other.log_to_stderr = false
      yield* other.start()
      const entered = Deferred.makeUnsafe<void>()
      const release = Deferred.makeUnsafe<void>()
      const original = other.call_model.bind(other)
      other.call_model = () =>
        Deferred.isDoneUnsafe(entered)
          ? original()
          : Effect.andThen(Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)), original())
      const terminal = yield* Effect.forkChild(other.submit("asked in the terminal"))
      yield* Deferred.await(entered)
      yield* wait_until(() => seen.some((e) => e.type === "external" && (e.state as Dict).elsewhere === true))
      const refused = yield* post(s, at + "/message", { text: "me too" })
      expect(refused.status).toBe(409)
      expect(String(refused.data.error)).toContain("another Freehand window or terminal")
      expect(((yield* call(s, "/api/state")).data.sessions as Array<Dict>)[0]!.busy).toBe(true)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(terminal)
      yield* wait_until(() => seen.some((e) => e.type === "external" && e.done === true), 15)
      const done = seen.find((e) => e.type === "external" && e.done === true)!
      expect((done.state as Dict).elsewhere).toBe(false)
      expect((done.history as Array<Dict>).filter((e) => e.type === "assistant").map((e) => e.text))
        .toEqual(["first", "from the terminal"])
      expect((yield* post(s, at + "/message", { text: "and now here" })).status).toBe(200)
      yield* wait_until(() => count(seen, "idle") >= 2)
      const sent = JSON.stringify(followed.requests[2]!.input)
      expect(sent).toContain("asked in the terminal")
      expect(sent).toContain("from the terminal")
      expect(sent).not.toContain("me too")
      expect(sent.split("<context>").length - 1).toBe(1)
    })
)

class Stalls {
  readonly url = "http://127.0.0.1:9"
  readonly requests: Array<Dict> = []
  readonly client = HttpClient.make((request, url) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, this.respond(request, url)))
  )

  respond(request: HttpClientRequest.HttpClientRequest, _url: URL): Response {
    const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
    this.requests.push(JSON.parse(new TextDecoder().decode(body)) as Dict)
    if (this.requests.length > 1) {
      return send_sse(stream_events({ id: "r2", status: "completed", model: "fake", output: [say("go on")], usage: {} }))
    }
    const events = [
      { type: "response.created", response: { id: "r1", output: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: "Half of a " },
      { type: "response.output_text.delta", output_index: 0, delta: "reply" }
    ]
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ev of events) controller.enqueue(utf8_encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`))
      }
    })
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  }
}

const stalls = new Stalls()
with_project("test_a_reply_stopped_midway_is_kept_for_the_model_and_the_history", stalls.url, stalls.client, (s) =>
  Effect.gen(function*() {
    const [sid, c] = yield* created(s)
    const at = `/api/sessions/${sid}`
    const seen = watch(c)
    yield* post(s, at + "/message", { text: "tell me" })
    yield* wait_until(() =>
      seen.filter((e) => e.type === "text").map((e) => String(e.delta ?? "")).join("") === "Half of a reply"
    )
    yield* post(s, at + "/interrupt", {})
    yield* wait_until(() => count(seen, "idle") > 0)
    expect(seen.find((e) => e.type === "turn_end")!.kept).toBe(true)
    const history = (yield* call(s, at)).data.history as Array<Dict>
    expect(history.slice(1, 3).map((e) => [e.type, e.text ?? null, e.cut ?? null])).toEqual([
      ["assistant", "Half of a reply", true],
      ["interrupt", null, null]
    ])
    yield* post(s, at + "/message", { text: "go on" })
    yield* wait_until(() => count(seen, "idle") >= 2)
    const again = stalls.requests[1]!.input as Array<Dict>
    const said = again.filter((i) => i.role === "assistant")
    expect(said.length).toBeGreaterThan(0)
    expect(said.at(-1)!.content).toEqual([{ type: "output_text", text: "Half of a reply" }])
    expect(again.indexOf(said.at(-1)!)).toBeLessThan(again.length - 1)
  }))

const pictured = new FakeResponses([[say("A dot.")], [say("Still a dot.")]])
with_project(
  "test_images_of_a_message_come_back_with_a_rewind_and_are_sent_again",
  pictured.url,
  pictured.client,
  (s) =>
    Effect.gen(function*() {
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", {
        text: "what is this?",
        images: [{ name: "dot.png", data: PNG.toString("base64") }]
      })
      yield* wait_until(() => count(seen, "idle") > 0)
      const back = yield* post(s, at + "/rewind", { n: 0, what: "conversation" })
      expect(back.status).toBe(200)
      expect(back.data.pictures).toEqual(["0001.png"])
      expect(back.data.text).toBe("what is this?")
      expect((yield* post(s, at + "/message", { text: "x", pictures: ["../config.json"] })).status).toBe(404)
      expect((yield* post(s, at + "/message", { text: back.data.text, pictures: back.data.pictures })).status)
        .toBe(200)
      yield* wait_until(() => count(seen, "idle") >= 2)
      const history = (yield* call(s, at)).data.history as Array<Dict>
      expect(history.filter((e) => e.type === "user")).toHaveLength(1)
      const picture = (history[0]!.pictures as Array<string>)[0]!
      expect(Buffer.from(yield* raw(s, `${at}/images/${picture}`))).toEqual(PNG)
      expect(JSON.stringify(pictured.requests[1]!.input)).toContain('"input_image"')
    })
)

const commanded = new FakeResponses([[say("ok")], [say("ok")]])
with_project(
  "test_slash_commands_that_are_messages_are_listed_and_sent_as_their_text",
  commanded.url,
  commanded.client,
  (s, home) =>
    Effect.gen(function*() {
      const mine = join(home, "commands")
      mkdirSync(mine, { recursive: true })
      writeFileSync(join(mine, "hello.md"), "---\ndescription: say hello\n---\nSay hello to $ARGUMENTS.\n")
      writeFileSync(join(mine, "model.md"), "not this one\n")
      const listed = yield* call(s, "/api/commands")
      const names = new Map((listed.data.commands as Array<Dict>).map((c) => [String(c.name), c]))
      expect(listed.status).toBe(200)
      for (const name of ["hello", "init", "review"]) expect(names.has(name)).toBe(true)
      expect(names.has("model")).toBe(false)
      expect(names.get("hello")!.description).toBe("say hello")
      expect(names.get("hello")).not.toHaveProperty("path")
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      const for_session = (yield* call(s, `/api/commands?session=${sid}`)).data.commands as Array<Dict>
      expect(new Set(for_session.map((x) => x.name))).toEqual(new Set(names.keys()))
      yield* post(s, at + "/message", { text: "/hello the world" })
      yield* wait_until(() => count(seen, "idle") > 0)
      yield* post(s, at + "/message", { text: "/nothing-like-it stays as written" })
      yield* wait_until(() => count(seen, "idle") >= 2)
      expect(JSON.stringify(commanded.requests[0]!.input)).toContain("Say hello to the world.")
      expect(JSON.stringify(commanded.requests[1]!.input)).toContain("/nothing-like-it stays as written")
    })
)

const listed_session = (d: string, title: string, asked: number) =>
  Effect.gen(function*() {
    yield* session.set_title(d, title)
    writeFileSync(join(d, "messages.json"), JSON.stringify([{ items: 0, commit: null, text: title, time: asked }]))
  })

const quick_session = (sessions: string, folder: string, title: string, asked: number, n: number) => {
  const d = join(sessions, `19700101-000000-${String(n).padStart(6, "0")}`)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, "session.json"), JSON.stringify({ id: basename(d), cwd: folder, project: folder, title,
    interactive: true }))
  writeFileSync(join(d, "messages.json"), JSON.stringify([{ items: 0, commit: null, text: title, time: asked }]))
}

it.live("test_sessions_are_pinned_and_archived_and_the_sidebar_lists_every_project", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const here = join(tmp_path, "home")
      mkdirSync(here, { recursive: true })
      const s = yield* start(here)
      const ids: Array<string> = []
      for (let i = 0; i < 3; i++) {
        const d = yield* session.create(here, { interactive: true })
        yield* listed_session(d, `talk ${i}`, 1000 + i)
        ids.push(basename(d))
      }
      const [oldest, middle, newest] = ids as [string, string, string]
      const state = (q = "") => Effect.map(call(s, "/api/state" + q), (got) => got.data)
      expect(((yield* state()).sessions as Array<Dict>).map((x) => x.id)).toEqual([newest, middle, oldest])
      expect((yield* post(s, `/api/sessions/${oldest}/flag`, { name: "pinned", on: true })).status).toBe(200)
      expect((yield* post(s, `/api/sessions/${middle}/flag`, { name: "archived", on: true })).status).toBe(200)
      expect((yield* post(s, `/api/sessions/${middle}/flag`, { name: "starred", on: true })).status).toBe(400)
      const listed = yield* state()
      const rows = listed.sessions as Array<Dict>
      expect(rows.map((x) => x.id)).toEqual([oldest, newest])
      expect(rows[0]!.pinned).toBeTruthy()
      const first_project = (listed.projects as Array<Dict>)[0]!
      expect(first_project.archived).toBe(1)
      expect(first_project.count).toBe(2)
      const hits = (yield* call(s, "/api/search?q=talk%201")).data.hits as Array<Dict>
      expect(hits.map((h) => [h.id, h.archived])).toEqual([[middle, true]])
      const sessions = yield* session.sessions_dir
      expect(JSON.parse(readFileSync(join(sessions, middle, "session.json"), "utf8")).archived).toBe(true)
      yield* post(s, `/api/sessions/${middle}/flag`, { name: "archived", on: false })
      expect((yield* state()).sessions).toHaveLength(3)

      let n = 0
      for (let i = 0; i < server.MAX_LISTED + 2; i++) {
        const folder = join(tmp_path, `proj-${String(i).padStart(2, "0")}`)
        mkdirSync(folder)
        quick_session(sessions, folder, `in ${i}`, 2000 + i, n++)
      }
      const crowded = join(tmp_path, "proj-00")
      for (let i = 0; i < server.MAX_LISTED; i++) quick_session(sessions, crowded, `more ${i}`, 500 + i, n++)
      const first = yield* state()
      expect(first.projects).toHaveLength(server.MAX_LISTED)
      expect(first.projects_total).toBe(server.MAX_LISTED + 3)
      const every = yield* state(`?projects=1000&all=${encodeURIComponent(crowded)}`)
      expect(every.projects).toHaveLength(server.MAX_LISTED + 3)
      const full = (every.projects as Array<Dict>).find((p) => p.path === crowded)!
      expect(full.sessions).toHaveLength(server.MAX_LISTED + 1)
      expect(full.count).toBe(server.MAX_LISTED + 1)
      const found = (yield* call(s, "/api/search?q=proj-0")).data
      const project_names = new Set((found.projects as Array<Dict>).map((p) => p.name))
      expect(project_names.has("proj-00") && project_names.has("proj-01")).toBe(true)
      expect((found.hits as Array<Dict>).length).toBeGreaterThan(0)
      const err = yield* post(s, "/api/projects", { path: join(tmp_path, "no-such-folder") })
      expect(err.status).toBe(400)
      expect(String(err.data.error).endsWith("does not exist.")).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

const keyless = new FakeResponses([])
const models = {
  url: "http://127.0.0.1:19",
  respond: (request: HttpClientRequest.HttpClientRequest, url: URL) =>
    request.method === "GET" && url.pathname === "/models"
      ? send_json(200, { object: "list", data: ["fake-a", "fake-b"].map((id) => ({ id, object: "model" })) })
      : keyless.respond(request, url)
}
with_project(
  "test_a_service_that_needs_no_key_is_not_said_to_be_signed_out_and_models_are_listed_before_a_session",
  models.url,
  serving(models),
  (s) =>
    Effect.gen(function*() {
      const [sid] = yield* created(s)
      const account = String(((yield* call(s, `/api/sessions/${sid}`)).data.state as Dict).account)
      expect(account).toBe(`Using ${models.url}`)
      expect(account).not.toContain("signed in")
      yield* session.save_setting("auth", "none")
      const cfg = yield* session.new_config(s.hub.cwd, { interactive: true })
      const got = yield* call(s, "/api/models")
      expect(got.status).toBe(200)
      expect(got.data).toEqual({
        models: ["fake-a", "fake-b"],
        current: cfg.model,
        models_scope: ui.models_scope(cfg),
        efforts: { "fake-a": [...ui.EFFORTS], "fake-b": [...ui.EFFORTS] }
      })
    }),
  false
)
