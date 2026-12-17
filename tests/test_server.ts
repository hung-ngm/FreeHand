import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as control from "../src/freehand/control.ts"
import type { Controller } from "../src/freehand/control.ts"
import { Agent } from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { FakeAnthropic, FakeChat, text as anthropic_text } from "./fake_providers.ts"
import { call as tool_call, FakeResponses, group_alive, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { call, created, post, raw, raw_status, type Served, start, wait_until, watch } from "./web.ts"

const PNG = (rest: string): Uint8Array =>
  new Uint8Array([...Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), ...Buffer.from(rest)])
const b64 = (data: Uint8Array): string => Buffer.from(data).toString("base64")

const project = (tmp_path: string, url: string | null = null) =>
  Effect.gen(function*() {
    const cwd = join(tmp_path, "project")
    mkdirSync(cwd, { recursive: true })
    yield* session.save_setting("session_titles", "off")
    if (url !== null) {
      yield* session.save_setting("api_base", url)
      yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
    }
    yield* session.set_trust(cwd, true)
    return yield* start(cwd)
  })

const env = { OPENAI_API_KEY: "sk-test" }

const hold = (agent: Agent) => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const original = agent.call_model.bind(agent)
  agent.call_model = () =>
    Deferred.isDoneUnsafe(entered)
      ? original()
      : Effect.andThen(Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)), original())
  return { entered, release }
}

const state = (s: Served, at: string) => Effect.map(call(s, at), (got) => got.data.state as Dict)

const count = (seen: ReadonlyArray<Dict>, type: string) => seen.filter((e) => e.type === type).length

it.live("test_a_session_started_in_the_web_interface_is_told_how_to_show_images", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", fake.url)
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const made = yield* post(s, "/api/sessions")
      expect(made.status).toBe(200)
      const prompt = readFileSync(join(yield* session.sessions_dir, String(made.data.id), "prompt.md"), "utf8")
      expect(prompt).toBe(session.PROMPT + session.DISPLAY_NOTE + session.INTERACTIVE_NOTE)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client)))
  }))

it("test_a_long_first_message_names_its_session_up_to_a_word_with_an_ellipsis", () => {
  const long = "The currency conversion gives wrong numbers for EUR. " +
    "Can you find out why and fix it for every currency?"
  const title = session.clip_title(long)
  expect(Array.from(title).length).toBeLessThanOrEqual(80)
  expect(title.endsWith("why and…")).toBe(true)
  expect(long.startsWith(title.slice(0, -1))).toBe(true)
  expect(session.clip_title("short and whole")).toBe("short and whole")
  expect(session.clip_title("汉".repeat(100))).toBe("汉".repeat(79) + "…")
  expect(session.clip_title("x".repeat(80))).toBe("x".repeat(80))
})

describe("test_empty_chat_replies_keep_working_or_report_a_persistent_error", () => {
  const empty = (recovers: boolean) =>
    in_tmp((tmp_path) => {
      const observed: Array<unknown> = []
      let c: Controller | null = null
      let seen: Array<Dict> = []
      const after_empty = () => {
        observed.push([c!.busy, seen.filter((e) => e.type === "turn_end" || e.type === "idle")])
        return recovers ? { content: "Finished." } : {}
      }
      const fake = new FakeChat([{}, after_empty, {}])
      return Effect.scoped(Effect.gen(function*() {
        const s = yield* project(tmp_path, fake.url)
        yield* session.save_setting("provider", "openai-chat")
        yield* session.save_setting("model", "gw-gemini-4-carbon")
        const [sid, made] = yield* created(s)
        c = made
        seen = watch(made)
        const at = `/api/sessions/${sid}`
        expect((yield* post(s, at + "/message", { text: "check this" })).data).toEqual({ result: "started" })
        yield* wait_until(() => count(seen, "idle") > 0)
        expect(observed).toEqual([[true, []]])
        const end = seen.find((e) => e.type === "turn_end")!
        expect(end.status).toBe(recovers ? "replied" : "error")
        expect(seen.some((e) => e.type === "retry" && e.attempt === 1)).toBe(true)
        const data = (yield* call(s, at)).data
        expect((data.state as Dict).busy).toBe(false)
        if (recovers) {
          expect(fake.requests).toHaveLength(2)
          expect(seen.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Finished.")
        } else {
          expect(fake.requests).toHaveLength(3)
          expect(String(end.summary)).toContain("no final answer")
          const saved = (data.history as Array<Dict>).find((e) => e.type === "turn_end")!
          expect([saved.status, saved.summary]).toEqual(["error", end.summary])
        }
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    })
  it.live("recovers=True", () => empty(true))
  it.live("recovers=False", () => empty(false))
})

it.live("test_a_new_folder_is_asked_about_and_no_credentials_is_said_before_a_turn", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const refused = yield* post(s, "/api/sessions")
      expect([refused.status, refused.data.code, refused.data.project]).toEqual([409, "needs_trust", tmp_path])
      const told = yield* post(s, "/api/trust", { trusted: false })
      expect([told.status, told.data]).toEqual([200, { ok: true }])
      expect(yield* session.trust(tmp_path)).toBe(false)
      const made = yield* post(s, "/api/sessions")
      expect(made.status).toBe(200)
      const sent = yield* post(s, `/api/sessions/${made.data.id}/message`, { text: "hello" })
      expect(sent.status).toBe(409)
      expect(String(sent.data.error)).toContain("freehand login")
      const data = (yield* call(s, `/api/sessions/${made.data.id}`)).data
      expect(data.history).toEqual([])
      expect((data.state as Dict).busy).toBe(false)
      expect((yield* call(s, "/api/sessions/nope")).status).toBe(404)
      expect((yield* call(s, "/api/sessions/..")).status).toBe(404)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_turn_is_stopped_and_a_message_sent_meanwhile_is_given_back", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[tool_call("bash", 1, { command: "echo begun; sleep 30" })], [say("never said")]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "wait a while" })
      yield* wait_until(() => count(seen, "tool_output") > 0)
      expect((yield* post(s, at + "/message", { text: "and then this" })).data).toEqual({ result: "queued" })
      expect((yield* state(s, at)).queued).toEqual(["and then this"])
      expect((yield* post(s, at + "/undo")).status).toBe(409)
      const stopped = yield* post(s, at + "/interrupt")
      expect([stopped.status, stopped.data]).toEqual([200, { ok: true }])
      yield* wait_until(() => count(seen, "idle") > 0)
      const end = seen.find((e) => e.type === "turn_end")!
      expect([end.status, end.not_sent]).toEqual(["interrupted", ["and then this"]])
      expect(seen.at(-1)!.state).toMatchObject({ busy: false, queued: [] })
      expect(fake.requests).toHaveLength(1)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_a_session_is_named_after_its_first_exchange_unless_the_person_named_it", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("Use a bisect.")], [say("“Finding a slow commit.”")], [say("Again.")]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      yield* session.save_setting("session_titles", "auto")
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "how do I find which commit made the tests slow?" })
      yield* wait_until(() => count(seen, "title") > 0)
      expect(seen.find((e) => e.type === "title")!.title).toBe("Finding a slow commit")
      expect((yield* state(s, at)).title).toBe("Finding a slow commit")
      const asked = JSON.stringify(fake.requests[1])
      expect(asked).toContain("how do I find which commit")
      expect(asked).toContain("Use a bisect.")
      expect(asked).toContain("You name conversations")
      yield* post(s, at + "/message", { text: "and then?" })
      yield* wait_until(() => count(seen, "idle") === 2)
      yield* c.settled
      expect(fake.requests).toHaveLength(3)
      const named = yield* session.create(c.cwd, { interactive: true })
      yield* session.set_title(named, "Mine")
      expect(yield* session.auto_title(named)).toBeNull()
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

describe("test_a_session_is_listed_under_its_first_line_while_its_first_turn_runs", () => {
  const listed = (provider: string, fake: FakeResponses | FakeChat) =>
    in_tmp((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const s = yield* project(tmp_path, fake.url)
        yield* session.save_setting("provider", provider)
        const [sid, c] = yield* created(s)
        const { entered, release } = hold(c.agent)
        yield* post(s, `/api/sessions/${sid}/message`, { text: "why is the build slow?\nit was fast yesterday" })
        yield* Deferred.await(entered)
        const overview = yield* call(s, "/api/state")
        const titles = (overview.data.projects as Array<Dict>).flatMap((p) =>
          (p.sessions as Array<Dict>).map((r) => r.title)
        )
        expect(titles).toEqual(["why is the build slow?"])
        yield* Deferred.succeed(release, undefined)
        yield* wait_until(() => !c.busy)
        expect(fake.requests).toHaveLength(1)
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    )
  it.live("openai-responses", () => listed("openai-responses", new FakeResponses([[say("Done.")]])))
  it.live("openai-chat", () => listed("openai-chat", new FakeChat([{ content: "Done." }])))
})

it("test_a_name_is_cleaned_of_what_models_wrap_it_in", () => {
  expect(session.clean_title("\"Fixing the login bug.\"\nmore")).toBe("Fixing the login bug")
  expect(session.clean_title("**Title: 修复登录问题。**")).toBe("修复登录问题")
  expect(session.clean_title("# Plans")).toBe("Plans")
  expect(session.clean_title("")).toBe("")
})

it.live("test_interrupt_does_not_wait_for_slow_snapshot_and_emits_stopping", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("never said")]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const arrived = Deferred.makeUnsafe<void>()
      c.agent.call_model = () => Effect.andThen(Deferred.succeed(arrived, undefined), Effect.never)
      const snap_started = Deferred.makeUnsafe<void>()
      const release_snap = Deferred.makeUnsafe<void>()
      const real = c.snaps.checkpoint.bind(c.snaps)
      c.snaps.checkpoint = (label) =>
        Effect.andThen(Effect.andThen(Deferred.succeed(snap_started, undefined), Deferred.await(release_snap)),
          real(label))
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "stop me fast" })
      yield* Deferred.await(arrived)
      yield* Deferred.await(snap_started)
      const t0 = Date.now()
      const stopped = yield* post(s, at + "/interrupt")
      expect([stopped.status, stopped.data]).toEqual([200, { ok: true }])
      yield* wait_until(() => count(seen, "idle") > 0)
      expect(Date.now() - t0).toBeLessThan(2000)
      expect(Deferred.isDoneUnsafe(release_snap)).toBe(false)
      expect(count(seen, "stopping")).toBeGreaterThan(0)
      expect(seen.find((e) => e.type === "turn_end")!.status).toBe("interrupted")
      expect(seen.find((e) => e.type === "idle")!.state).toMatchObject({ busy: false, stopping: false })
      yield* Deferred.succeed(release_snap, undefined)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.effect("test_a_stopped_turn_read_back_ends_when_it_was_stopped", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      mkdirSync(join(tmp_path, "log"))
      const lines = [
        { ts: 100.0, kind: "user", text: "sleep", images: 0 },
        { ts: 101.0, kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "sleep 40" }) },
        { ts: 140.0, kind: "interrupt" }
      ]
      writeFileSync(join(tmp_path, "log", "journal.jsonl"), lines.map((x) => JSON.stringify(x) + "\n").join(""))
      const events = yield* control.history(tmp_path)
      expect(events.at(-1)).toEqual({ type: "interrupt", at: 140.0 })
      expect(events.at(-2)!.status).toBe("stopped")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_model_and_effort_chosen_while_the_model_works_are_set_when_the_turn_ends", () =>
  in_tmp((tmp_path) => {
    const gpt = new FakeResponses([[tool_call("bash", 1, { command: "sleep 1; echo step1" })], [say("GPT done.")]])
    const claude = new FakeAnthropic([[anthropic_text("Claude here.")]])
    const claude_base = "http://127.0.0.1:10"
    const client = HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, (url.origin === claude_base ? claude : gpt).respond(request, url))
      )
    )
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("session_titles", "off")
      yield* session.save_setting("gateway", {
        api_base: gpt.url + "/v1",
        api_key_env: "GW_KEY",
        anthropic_api_base: claude_base
      })
      yield* session.save_setting("model", "gpt-6-astra")
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "run it" })
      yield* wait_until(() => count(seen, "tool_start") > 0)
      let mid = yield* post(s, at + "/config", { key: "model", value: "claude-opus-5-5" })
      expect(mid.status).toBe(200)
      expect((mid.data.state as Dict).model).toBe("gpt-6-astra")
      mid = yield* post(s, at + "/config", { key: "reasoning_effort", value: "low" })
      expect((mid.data.state as Dict).pending).toEqual({ model: "claude-opus-5-5", reasoning_effort: "low" })
      yield* wait_until(() => count(seen, "idle") > 0, 10)
      expect(seen.find((e) => e.type === "idle")!.state).toMatchObject({
        model: "claude-opus-5-5",
        provider: "anthropic",
        reasoning_effort: "low",
        pending: {}
      })
      yield* post(s, at + "/message", { text: "your turn" })
      yield* wait_until(() => count(seen, "idle") === 2)
      expect(gpt.requests).toHaveLength(2)
      expect(claude.requests[0]!.model).toBe("claude-opus-5-5")
      expect(JSON.stringify(claude.requests[0]!.messages)).toContain("GPT done.")
    })).pipe(Effect.provide(cli_layer(tmp_path, client, { GW_KEY: "k" })))
  }))

it.live("test_the_persons_own_command_is_stopped_by_an_interrupt", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const c = yield* s.hub.controller(basename(yield* session.create(tmp_path, { interactive: true })))
      const t0 = Date.now()
      const running = yield* Effect.forkChild(c.shell("sleep 30; echo never", false))
      yield* wait_until(() => c.shell_running !== null)
      yield* c.interrupt()
      const done = yield* Fiber.join(running)
      expect(Date.now() - t0).toBeLessThan(8000)
      expect(String(done.output).endsWith("[stopped]")).toBe(true)
      expect(String(done.output)).not.toContain("never")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_images_sent_while_working_reach_the_next_call_and_history", () => {
  const png = PNG("queued image")
  const reached = (tool_step: boolean, text: string) =>
    in_tmp((tmp_path) => {
      const first = tool_step ? tool_call("bash", 1, { command: "echo hi" }) : say("First answer.")
      const fake = new FakeResponses([[first], [say("Saw the screenshot.")]])
      return Effect.scoped(Effect.gen(function*() {
        const s = yield* project(tmp_path, fake.url)
        const [sid, c] = yield* created(s)
        const at = `/api/sessions/${sid}`
        const { entered, release } = hold(c.agent)
        const seen = watch(c)
        expect((yield* post(s, at + "/message", { text: "start" })).status).toBe(200)
        yield* Deferred.await(entered)
        const image = { name: "shot.png", data: b64(png) }
        const queued = yield* post(s, at + "/message", { text, images: [image] })
        expect([queued.status, queued.data]).toEqual([200, { result: "queued" }])
        expect(existsSync(join(c.dir, "images"))).toBe(false)
        yield* Deferred.succeed(release, undefined)
        yield* wait_until(() => count(seen, "idle") > 0)
        expect(fake.requests).toHaveLength(2)
        const users = (fake.requests[1]!.input as Array<Dict>).filter((i) => i.role === "user")
        const content = users.at(-1)!.content as Array<Dict>
        expect(content[0]!.text).toBe(text || "(see the image)")
        expect(content[1]!.type).toBe("input_image")
        expect(Buffer.from(String(content[1]!.image_url).split(",")[1]!, "base64")).toEqual(Buffer.from(png))
        const delivered = seen.filter((e) => e.type === "user").at(-1)!
        expect(delivered.images).toBe(1)
        expect(delivered.pictures ?? delivered.pics).toBeTruthy()
        const history = (yield* call(s, at)).data.history as Array<Dict>
        const followup = history.filter((e) => e.type === "user").at(-1)!
        expect(followup.images).toBe(1)
        expect(followup.pictures).toHaveLength(1)
        const pictures = followup.pictures as Array<string>
        expect(Buffer.from(yield* raw(s, at + "/images/" + pictures[0]))).toEqual(Buffer.from(png))
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    })
  it.live("tool_step=True-text=use this screenshot", () => reached(true, "use this screenshot"))
  it.live("tool_step=False-text=use this screenshot", () => reached(false, "use this screenshot"))
  it.live("tool_step=True-text=", () => reached(true, ""))
  it.live("tool_step=False-text=", () => reached(false, ""))
})

describe("test_queued_images_can_be_withdrawn_or_returned_on_stop", () => {
  const withdrawn = (mode: string) =>
    in_tmp((tmp_path) => {
      const fake = new FakeResponses([[tool_call("bash", 1, { command: "echo begun; sleep 30" })]])
      return Effect.scoped(Effect.gen(function*() {
        const s = yield* project(tmp_path, fake.url)
        const [sid, c] = yield* created(s)
        const at = `/api/sessions/${sid}`
        const seen = watch(c)
        yield* post(s, at + "/message", { text: "wait" })
        yield* wait_until(() => count(seen, "tool_output") > 0)
        const data = b64(PNG("queued"))
        const body = { mode, text: "look", images: [{ name: "shot.png", data }] }
        expect((yield* post(s, at + "/message", body)).data).toEqual({ result: "queued" })
        expect((yield* post(s, at + "/unqueue", { text: "look" })).status).toBe(200)
        expect((yield* state(s, at)).queued).toEqual([])
        expect((yield* post(s, at + "/message", body)).data).toEqual({ result: "queued" })
        expect((yield* post(s, at + "/interrupt")).status).toBe(200)
        yield* wait_until(() => count(seen, "idle") > 0)
        const end = seen.find((e) => e.type === "turn_end")!
        expect(end.not_sent).toEqual(["look"])
        expect(end.give_back).toEqual(["look"])
        expect((end.returned_images as Array<Dict>)[0]!.data).toBe(data)
        expect(existsSync(join(c.dir, "images"))).toBe(false)
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    })
  it.live("steer", () => withdrawn("steer"))
  it.live("queue", () => withdrawn("queue"))
})

describe("test_queue_waits_for_the_turn_but_steer_reaches_its_next_step", () => {
  const followed = (mode: string) =>
    in_tmp((tmp_path) => {
      const fake = new FakeResponses([
        [tool_call("bash", 1, { command: "echo hi" })],
        [say("First done.")],
        [say("Follow-up done.")]
      ])
      return Effect.scoped(Effect.gen(function*() {
        const s = yield* project(tmp_path, fake.url)
        const [sid, c] = yield* created(s)
        const at = `/api/sessions/${sid}`
        const { entered, release } = hold(c.agent)
        const seen = watch(c)
        expect((yield* post(s, at + "/message", { text: "start" })).status).toBe(200)
        yield* Deferred.await(entered)
        expect((yield* post(s, at + "/message", { text: "follow-up", mode })).data).toEqual({ result: "queued" })
        yield* Deferred.succeed(release, undefined)
        yield* wait_until(() => count(seen, "idle") > 0)
        expect(JSON.stringify(fake.requests[1]!.input).includes("follow-up")).toBe(mode === "steer")
        expect(fake.requests).toHaveLength(mode === "queue" ? 3 : 2)
        const users = seen.filter((e) => e.type === "user")
        expect(Boolean(users.at(-1)!.queued)).toBe(mode === "steer")
        if (mode === "queue") expect(users.at(-1)!.n).toBe(1)
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    })
  it.live("steer", () => followed("steer"))
  it.live("queue", () => followed("queue"))
})

it.live("test_overview_advertises_supported_message_modes", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const overview = yield* call(s, "/api/state")
      expect(overview.status).toBe(200)
      expect(overview.data.message_modes).toEqual(["steer", "queue"])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_invalid_message_mode_is_rejected", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path)
      const [sid] = yield* created(s)
      expect((yield* post(s, `/api/sessions/${sid}/message`, { text: "hello", mode: "unknown" })).status).toBe(400)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_failed_turn_returns_followups_it_never_started", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path)
      const [, c] = yield* created(s)
      const seen: Array<Dict> = []
      c.emit = (event) => {
        seen.push(event)
      }
      c.turn = () => Effect.succeed(false)
      c.busy = true
      yield* c.send("later", [["shot.png", new TextEncoder().encode("image")]], "queue")
      yield* c.work("start", [])
      const returned = seen.find((e) => e.type === "returned")!
      expect(returned.texts).toEqual(["later"])
      const images = returned.images as Array<Dict>
      expect(Buffer.from(String(images[0]!.data), "base64").toString()).toBe("image")
      expect(c.queued).toEqual([])
      expect(c.deferred).toEqual([])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_queue_state_ids_attachment_recovery_and_exact_withdrawal", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path)
      const [sid, c] = yield* created(s)
      c.busy = true
      const at = `/api/sessions/${sid}`
      const png = PNG("queued")
      const image = { name: "first.png", data: b64(png) }
      for (const [mode, images] of [["queue", [image]], ["steer", []], ["queue", []]] as const) {
        expect((yield* post(s, at + "/message", { text: "same", mode, images })).status).toBe(200)
      }
      const entries = (yield* state(s, at)).queued_messages as Array<Dict>
      expect(entries.map((e) => e.mode)).toEqual(["queue", "steer", "queue"])
      expect(new Set(entries.map((e) => e.id)).size).toBe(3)
      const first = (entries[0]!.images as Array<Dict>)[0]!
      expect(first.name).toBe("first.png")
      expect(Buffer.from(yield* raw(s, at + "/queued-images/" + String(first.picture)))).toEqual(Buffer.from(png))
      expect(existsSync(join(c.dir, "images"))).toBe(false)
      expect((yield* post(s, at + "/unqueue", { queue_id: entries[0]!.id })).status).toBe(200)
      const remaining = (yield* state(s, at)).queued_messages as Array<Dict>
      expect(remaining.map((e) => e.id)).toEqual([entries[1]!.id, entries[2]!.id])
      expect(c.deferred).toEqual([["same", []]])
      c.agent.take_pending()
      c.observe("delivered", { text: "same" })
      expect(((yield* c.state()).queued_messages as Array<Dict>).map((e) => e.id)).toEqual([entries[2]!.id])
      expect((yield* post(s, at + "/unqueue", { queue_id: entries[0]!.id })).status).toBe(409)
      expect(c.deferred).toEqual([["same", []]])
      c.busy = false
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_identical_followups_deliver_with_their_own_ids_and_empty_the_queue", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path)
      const [, c] = yield* created(s)
      c.busy = true
      for (let i = 0; i < 2; i++) yield* c.send("same", [], "queue")
      const ids = ((yield* c.state()).queued_messages as Array<Dict>).map((e) => e.id)
      const seen = watch(c)
      const at_turn_start: Array<Array<unknown>> = []
      c.turn = () =>
        Effect.map(c.state(), (now) => {
          at_turn_start.push((now.queued_messages as Array<Dict>).map((e) => e.id))
          return true
        })
      yield* c.work("start", [])
      yield* c.settled
      expect(at_turn_start).toEqual([ids, ids.slice(1), []])
      expect(seen.filter((e) => e.type === "user").map((e) => e.queue_id)).toEqual(ids)
      expect((yield* c.state()).queued_messages).toEqual([])
      expect(c.queued).toEqual([])
      expect(c.deferred).toEqual([])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("closing a session interrupts its turn, its command and its watchers and kills their processes", () =>
  in_tmp((tmp_path) => {
    const pidfile = join(tmp_path, "project", "pid")
    const fake = new FakeResponses([[tool_call("bash", 1, { command: `echo $$ > ${pidfile}; sleep 30` })]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const seen = watch(c)
      yield* post(s, `/api/sessions/${sid}/message`, { text: "wait" })
      yield* wait_until(() => count(seen, "tool_start") > 0 && existsSync(pidfile))
      const shell = yield* Effect.forkChild(c.shell("echo $$ > shell.pid; sleep 30", false))
      const shell_pid = join(c.cwd, "shell.pid")
      yield* wait_until(() => c.shell_running !== null && existsSync(shell_pid))
      const pids = [pidfile, shell_pid].map((file) => Number(readFileSync(file, "utf8").trim()))
      expect(pids.map(group_alive)).toEqual([true, true])
      const fibers = [...c.workers]
      const submitting = c.submitting!
      expect(fibers.length).toBeGreaterThanOrEqual(3)
      yield* c.close()
      for (const fiber of [...fibers, submitting]) expect(fiber.pollUnsafe()).toBeDefined()
      expect(Exit.hasInterrupts(yield* Fiber.await(shell))).toBe(true)
      expect(pids.map(group_alive)).toEqual([false, false])
      expect(c.closed).toBe(true)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("a turn another process runs on the session is followed and taken up once it ends", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("first")], [say("answered in the terminal")]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const seen = watch(c)
      yield* post(s, `/api/sessions/${sid}/message`, { text: "hello" })
      yield* wait_until(() => count(seen, "idle") > 0)
      const other = yield* Agent.make(c.dir)
      other.log_to_stderr = false
      yield* other.start()
      const { entered, release } = hold(other)
      const terminal = yield* Effect.forkChild(other.submit("asked in the terminal"))
      yield* Deferred.await(entered)
      yield* wait_until(() => seen.some((e) => e.type === "external" && (e.state as Dict).elsewhere === true))
      const sent = yield* post(s, `/api/sessions/${sid}/message`, { text: "me too" })
      expect(sent.status).toBe(409)
      expect(String(sent.data.error)).toContain("another Freehand window or terminal")
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(terminal)).toEqual(["replied", "answered in the terminal"])
      yield* wait_until(() => seen.some((e) => e.type === "external" && e.done === true))
      const done = seen.findLast((e) => e.type === "external")!
      expect((done.state as Dict).elsewhere).toBe(false)
      expect(JSON.stringify(done.history)).toContain("answered in the terminal")
      expect(c.agent.items.length).toBe(other.items.length)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

const user_text = (c: Controller, text: string) =>
  Effect.gen(function*() {
    c.agent.items.push(c.agent.provider.user([{ type: "input_text", text }]))
    yield* c.agent.journal("user", { text })
    yield* c.agent.save_transcript()
  })

it.live("test_a_new_session_is_listed_at_once_even_while_its_first_snapshot_is_slow", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("ok")]])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", fake.url)
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const made = yield* post(s, "/api/sessions", { cwd: tmp_path })
      const sid = String(made.data.id)
      const c = yield* s.hub.controller(sid)
      const real = c.snaps.checkpoint.bind(c.snaps)
      c.snaps.checkpoint = (label) => Effect.andThen(Effect.sleep("1000 millis"), real(label))
      yield* post(s, `/api/sessions/${sid}/message`, { text: "a big folder" })
      const projects = (yield* call(s, "/api/state")).data.projects as Array<Dict>
      expect(projects[0]!.path).toBe(tmp_path)
      expect((projects[0]!.sessions as Array<Dict>).map((r) => r.id)).toEqual([sid])
      const since = (yield* state(s, `/api/sessions/${sid}`)).since as number
      expect(since).toBeTruthy()
      expect(Math.abs(since - Date.now() / 1000)).toBeLessThan(10)
      yield* wait_until(() => !c.busy, 10)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_a_reply_branches_into_a_new_chat_that_holds_the_conversation_up_to_it", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([[say("One.")], [say("Two.")], [say("Three.")], [say("Branch answer.")]])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      for (const [k, text] of ["first", "second", "third"].entries()) {
        yield* post(s, at + "/message", { text })
        yield* wait_until(() => count(seen, "idle") === k + 1)
      }
      yield* session.set_title(join(yield* session.sessions_dir, sid), "Plans")
      const transcript = join(yield* session.sessions_dir, sid, "transcript.json")
      const before = readFileSync(transcript, "utf8")

      expect((yield* post(s, at + "/branch", { n: 7 })).status).toBe(409)
      const made = yield* post(s, at + "/branch", { n: 0 })
      expect(made.status).toBe(200)
      expect(made.data.id).not.toBe(sid)
      const opened = (yield* call(s, `/api/sessions/${made.data.id}`)).data
      const shown = (opened.history as Array<Dict>).filter((e) => e.type === "user" || e.type === "assistant")
        .map((e) => [e.type, e.text])
      expect(shown).toEqual([["user", "first"], ["assistant", "One."]])
      expect((opened.state as Dict).title).toBe("Plans (branch)")
      expect((opened.state as Dict).cwd).toBe(s.hub.cwd)
      expect(readFileSync(transcript, "utf8")).toBe(before)

      const branch = yield* s.hub.controller(String(made.data.id))
      const branch_seen = watch(branch)
      yield* post(s, `/api/sessions/${made.data.id}/message`, { text: "another way" })
      yield* wait_until(() => fake.requests.length === 4 && count(branch_seen, "idle") === 1)
      const sent = JSON.stringify(fake.requests[3]!.input)
      for (const word of ["first", "One.", "another way"]) expect(sent).toContain(word)
      for (const word of ["second", "Two.", "Three."]) expect(sent).not.toContain(word)

      const whole = yield* post(s, at + "/branch", { n: 2 })
      expect(whole.status).toBe(200)
      const history = (yield* call(s, `/api/sessions/${whole.data.id}`)).data.history as Array<Dict>
      expect(history.filter((e) => e.type === "assistant").map((e) => e.text)).toEqual(["One.", "Two.", "Three."])
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_a_session_is_created_run_and_read_back_through_the_api", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([
      [tool_call("bash", 1, { command: "echo hi > made.txt && cat made.txt" })],
      [say("Made **made.txt**.")],
      [say("Second answer.")]
    ])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", fake.url)
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const first_state = (yield* call(s, "/api/state"))
      expect(first_state.status).toBe(200)
      expect(first_state.data.cwd).toBe(tmp_path)
      expect(first_state.data.sessions).toEqual([])
      expect(first_state.data.model).toBe(session.DEFAULT_MODEL)
      expect(first_state.data.efforts).toContain(first_state.data.reasoning_effort)

      const [sid, c] = yield* created(s)
      const seen: Array<Dict> = [{ type: "hello" }]
      c.listeners.push((event) => seen.push(event))
      const sent = yield* post(s, `/api/sessions/${sid}/message`, { text: "make a file" })
      expect([sent.status, sent.data]).toEqual([200, { result: "started" }])
      yield* wait_until(() => count(seen, "idle") > 0, 10)

      const kinds = seen.map((e) => e.type)
      expect(kinds.slice(0, 2)).toEqual(["hello", "user"])
      expect(kinds).toContain("tool_start")
      expect(kinds.slice(-2)).toEqual(["turn_end", "idle"])
      const tool = seen.find((e) => e.type === "tool_end")!
      expect([tool.output, tool.ok]).toEqual(["hi", true])
      expect(seen.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Made **made.txt**.")
      expect(seen.at(-2)!.status).toBe("replied")
      expect((seen.at(-1)!.state as Dict).busy).toBe(false)
      const seqs = seen.slice(1).map((e) => e.seq as number)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      expect(readFileSync(join(tmp_path, "made.txt"), "utf8")).toBe("hi\n")
      const first = (((fake.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!.text) as string
      expect(first.startsWith("<context>\n<environment>")).toBe(true)
      expect(first.endsWith("make a file")).toBe(true)

      const data = (yield* call(s, `/api/sessions/${sid}`)).data
      const history = data.history as Array<Dict>
      expect(history.map((e) => e.type)).toEqual(["user", "tool", "assistant", "changes"])
      expect((history[3]!.files as Array<Dict>).map((f) => f.path)).toContain("made.txt")
      expect(history[1]!.output).toBe("hi")
      expect(history[2]!.text).toBe("Made **made.txt**.")
      const times = history.slice(0, 3).map((e) => e.at as number)
      expect(times).toEqual([...times].sort((a, b) => a - b))
      expect(times[0]).toBeGreaterThan(1e9)
      const st = data.state as Dict
      expect(st.model).toBe(first_state.data.model)
      expect([st.title, st.model_calls]).toEqual(["make a file", 2])
      expect(((yield* call(s, "/api/state")).data.sessions as Array<Dict>).map((r) => r.id)).toEqual([sid])
      const records = JSON.parse(readFileSync(join(yield* session.sessions_dir, sid, "messages.json"), "utf8"))
      expect([records[0].text, records[0].items]).toEqual(["make a file", 0])
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_rewind_explains_other_busy_conversation_but_allows_conversation_only", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path)
      const [sid, c] = yield* created(s)
      const text = "Take this message back"
      yield* user_text(c, text)
      const [, other] = yield* created(s)
      other.busy = true
      for (const what of ["code", "both"]) {
        const got = yield* post(s, `/api/sessions/${sid}/rewind`, { n: 0, what })
        expect(got.status).toBe(409)
        expect(got.data.code).toBe("folder_busy")
        expect(String(got.data.error)).toContain("Another conversation")
        expect(String(got.data.error)).toContain("conversation only")
        expect(c.agent.items.length).toBeGreaterThan(0)
      }
      const got = yield* post(s, `/api/sessions/${sid}/rewind`, { n: 0, what: "conversation" })
      expect([got.status, got.data.text]).toEqual([200, text])
      expect(c.agent.items).toEqual([])
      other.busy = false
    })).pipe(Effect.provide(cli_layer(tmp_path, new FakeResponses([]).client, env)))
  ))

it.live("test_stopped_receipt_is_already_idle_and_can_rewind", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const [sid, c] = yield* created(s)
      const started = Deferred.makeUnsafe<void>()
      const observed: Array<readonly [boolean, boolean, unknown]> = []
      c.agent.submit = (text, _images, on_cancel) =>
        Effect.gen(function*() {
          yield* user_text(c, text)
          yield* Deferred.await(c._last_snap!)
          yield* Deferred.succeed(started, undefined)
          return yield* Effect.never
        }).pipe(Effect.onInterrupt(() => on_cancel ?? Effect.void))
      c.listeners.push((event) => {
        if (event.status === "interrupted") observed.push([c.busy, c.stopping, event.state])
      })
      yield* c.send("A message to take back")
      yield* Deferred.await(started)
      yield* c.interrupt()
      yield* wait_until(() => observed.length > 0 && !c.busy)
      expect(observed[0]!.slice(0, 2)).toEqual([false, false])
      expect((observed[0]![2] as Dict).busy).toBe(false)
      const got = yield* post(s, `/api/sessions/${sid}/rewind`, { n: 0, what: "both" })
      expect(got.status).toBe(200)
      expect(c.agent.items).toEqual([])
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_what_a_turn_changed_is_shown_undone_and_rewound", () =>
  in_tmp((tmp_path) => {
    const fake = new FakeResponses([
      [tool_call("bash", 1, { command: "echo one > a.txt; echo started; sleep 0.6; echo finished" })],
      [say("First.")],
      [tool_call("bash", 2, { command: "echo two > b.txt" })],
      [say("Second.")]
    ])
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* project(tmp_path, fake.url)
      const cwd = s.hub.cwd
      const [sid, c] = yield* created(s)
      const at = `/api/sessions/${sid}`
      const seen = watch(c)
      yield* post(s, at + "/message", { text: "first" })
      yield* wait_until(() => count(seen, "idle") > 0, 10)
      const live = seen.filter((e) => e.type === "tool_output").map((e) => e.delta).join("")
      expect(live.startsWith("started")).toBe(true)
      expect(live).not.toContain("$ echo one")
      const made = seen.find((e) => e.type === "changes")!
      expect((made.files as Array<Dict>).map((f) => [f.status, f.path, f.added])).toEqual([["A", "a.txt", 1]])
      const diff = yield* call(s, `${at}/changes?commit=${made.commit}&to=${made.to}`)
      expect(diff.status).toBe(200)
      expect(String(diff.data.patch)).toContain("+one")
      expect(diff.data.files).toEqual(made.files)
      expect((yield* call(s, at + "/changes?commit=HEAD;rm")).status).toBe(400)

      const ran = yield* post(s, at + "/shell", { command: "echo mine" })
      expect([ran.status, ran.data.rc, ran.data.output, ran.data.shared]).toEqual([200, 0, "mine", true])
      yield* post(s, at + "/message", { text: "second" })
      yield* wait_until(() => count(seen, "idle") === 2, 10)
      const told = JSON.stringify(fake.requests[2]!.input).replaceAll("\\n", "\n")
      expect(told).toContain("I ran this command myself:\n$ echo mine\nmine")
      expect(seen.filter((e) => e.type === "user").map((e) => [e.text, e.n])).toEqual([["first", 0], ["second", 1]])

      const since = (yield* call(s, at + "/changes")).data
      expect(since.label).toBe("second")
      expect((since.files as Array<Dict>).map((f) => f.path)).toEqual(["b.txt"])
      const undone = yield* post(s, at + "/undo")
      expect(undone.status).toBe(200)
      expect(undone.data.files).toEqual([{ status: "A", path: "b.txt" }])
      expect(existsSync(join(cwd, "b.txt"))).toBe(false)
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\n")

      expect((yield* post(s, at + "/rewind", { n: 5, what: "both" })).status).toBe(409)
      let back = yield* post(s, at + "/rewind", { n: 1, what: "conversation" })
      expect([back.status, back.data.text, back.data.conversation]).toEqual([200, "second", true])
      expect((back.data.history as Array<Dict>).filter((e) => e.type === "user").map((e) => e.text))
        .toEqual(["first"])
      back = yield* post(s, at + "/rewind", { n: 0, what: "code" })
      expect([back.status, back.data.files, back.data.text]).toEqual([200, 1, ""])
      expect(existsSync(join(cwd, "a.txt"))).toBe(false)
    })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
  }))

it.live("test_model_icons_are_public_but_static_files_still_check_the_host", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* start(tmp_path)
      const icon = yield* Effect.promise(() => fetch(`${s.base}/api/model-icons/anthropic.svg`))
      expect(icon.status).toBe(200)
      expect((yield* Effect.promise(() => icon.arrayBuffer())).byteLength).toBeGreaterThan(0)
      expect((yield* Effect.promise(() => fetch(`${s.base}/app.js`))).status).toBe(200)
      for (const path of ["/api/model-icons/anthropic.svg", "/app.js"]) {
        const refused = yield* Effect.promise(() =>
          raw_status(s.port, `GET ${path} HTTP/1.1\r\nHost: evil.example:80\r\nConnection: close\r\n\r\n`)
        )
        expect(refused).toBe("HTTP/1.1 403 Forbidden")
      }
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_model_that_another_api_serves_is_picked_through_the_gateway", () =>
  in_tmp((tmp_path) => {
    const gpt = new FakeResponses([[say("GPT here.")]])
    const claude = new FakeAnthropic([[anthropic_text("Claude here.")]])
    const claude2 = new FakeAnthropic([[anthropic_text("Opus in a fresh session.")]])
    let anthropic = claude
    const client = HttpClient.make((request, url) =>
      url.pathname.endsWith("/messages") ? anthropic.client.execute(request) : gpt.client.execute(request)
    )
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("session_titles", "off")
      yield* session.save_setting("gateway", {
        api_base: gpt.url + "/v1",
        api_key_env: "GW_KEY",
        anthropic_api_base: claude.url
      })
      yield* session.save_setting("model", "gpt-6-astra")
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const [sid, c] = yield* created(s)
      const seen = watch(c)
      yield* post(s, `/api/sessions/${sid}/message`, { text: "hello" })
      yield* wait_until(() => count(seen, "idle") > 0)
      const changed = yield* post(s, `/api/sessions/${sid}/config`, { key: "model", value: "claude-opus-5-5" })
      expect(changed.status).toBe(200)
      expect((changed.data.state as Dict).model).toBe("claude-opus-5-5")
      expect((changed.data.state as Dict).provider).toBe("anthropic")
      yield* post(s, `/api/sessions/${sid}/message`, { text: "your turn" })
      yield* wait_until(() => count(seen, "idle") === 2)
      const sent = JSON.stringify(claude.requests[0]!.messages)
      expect(claude.requests[0]!.model).toBe("claude-opus-5-5")
      expect(sent).toContain("GPT here.")
      expect(sent).toContain("was converted to the Anthropic Messages API format")
      const dir = join(yield* session.sessions_dir, sid)
      const saved = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Dict
      expect([saved.provider, saved.api_base]).toEqual(["anthropic", claude.url])

      anthropic = claude2
      yield* session.save_setting("gateway", {
        api_base: "http://127.0.0.1:18765/v1",
        api_key_env: "GW_KEY",
        anthropic_api_base: claude2.url,
        accounts: { "gw-": "acct" }
      })
      yield* session.save_setting("model", "gw-gemini-4-carbon")
      const [fresh_id, fresh] = yield* created(s)
      const fresh_dir = join(yield* session.sessions_dir, fresh_id)
      expect((JSON.parse(readFileSync(join(fresh_dir, "config.json"), "utf8")) as Dict).provider).toBe("openai-chat")
      const switched = yield* post(s, `/api/sessions/${fresh_id}/config`, {
        key: "model",
        value: "my-gateway-claude-opus-5-5"
      })
      expect(switched.status).toBe(200)
      expect((switched.data.state as Dict).provider).toBe("anthropic")
      expect(existsSync(join(fresh_dir, "transcript.json"))).toBe(false)
      const listed = ((yield* call(s, "/api/state")).data.sessions as Array<Dict>).map((x) => x.id)
      expect(listed).not.toContain(fresh_id)
      const fresh_seen = watch(fresh)
      yield* post(s, `/api/sessions/${fresh_id}/message`, { text: "first question" })
      yield* wait_until(() => count(fresh_seen, "idle") > 0)
      const first = claude2.requests[0]!
      expect(first.model).toBe("my-gateway-claude-opus-5-5")
      expect(String(first.system)).toContain("add it as an image block to")
      expect(JSON.stringify(first.messages)).not.toContain("was converted to")
    })).pipe(Effect.provide(cli_layer(tmp_path, client, { GW_KEY: "k" })))
  }))
