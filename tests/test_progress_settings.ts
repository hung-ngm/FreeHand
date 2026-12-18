import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { Agent } from "../src/freehand/runtime/agent.ts"
import * as progress from "../src/freehand/runtime/progress.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import type * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { call, created, post, type Served, start } from "./web.ts"

const env = { OPENAI_API_KEY: "sk-test" }

const served = (
  name: string,
  body: (s: Served, tmp_path: string) => Effect.Effect<void, unknown, server.ServerServices | Scope.Scope>,
  fake: FakeResponses = new FakeResponses([])
) =>
  it.live(name, () =>
    in_tmp((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const cwd = join(tmp_path, "project")
        mkdirSync(cwd, { recursive: true })
        yield* session.save_setting("session_titles", "off")
        yield* session.set_trust(cwd, true)
        yield* body(yield* start(cwd), tmp_path)
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    ))

const settings = (s: Served) => Effect.map(call(s, "/api/settings"), (got) => got.data.values as Dict)

served("test_default_is_on_and_new_sessions_inherit_the_explicit_choice", (s) =>
  Effect.gen(function*() {
    expect((yield* settings(s)).progress_updates).toBeNull()
    const [sid, first] = yield* created(s)
    expect((yield* first.state()).progress_updates).toBe(true)
    expect(first.agent.prompt).toContain(progress.PROMPT)
    for (const value of [false, true, null]) {
      const saved = yield* post(s, "/api/settings", { key: "progress_updates", value })
      expect(saved.status).toBe(200)
      expect((saved.data.values as Dict).progress_updates).toBe(value)
      const [, controller] = yield* created(s)
      expect((yield* controller.state()).progress_updates).toBe(value !== false)
      expect(controller.agent.prompt.includes(progress.PROMPT)).toBe(value !== false)
    }
    expect(((yield* call(s, `/api/sessions/${sid}`)).data.state as Dict).progress_updates).toBe(true)
  }))

it.effect("test_headless_and_older_sessions_stay_off", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      let d = yield* session.create(tmp_path, { interactive: false })
      expect(JSON.parse(readFileSync(join(d, "config.json"), "utf8"))).not.toHaveProperty("progress_updates")
      expect((yield* Agent.make(d)).prompt).not.toContain(progress.PROMPT)
      d = yield* session.create(tmp_path, { interactive: true })
      const cfg = JSON.parse(readFileSync(join(d, "config.json"), "utf8")) as Dict
      expect(cfg.progress_updates).toBe(true)
      delete cfg.progress_updates
      writeFileSync(join(d, "config.json"), JSON.stringify(cfg))
      expect((yield* Agent.make(d)).prompt).not.toContain(progress.PROMPT)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_settings_reject_non_booleans", () => {
  for (const value of [1, 0, "true", "false", {}, []]) {
    served(JSON.stringify(value), (s) =>
      Effect.gen(function*() {
        expect((yield* post(s, "/api/settings", { key: "progress_updates", value })).status).toBe(400)
      }))
  }
})

served("test_current_session_can_enable_disable_and_resume_without_rewriting_prompt_file", (s) =>
  Effect.gen(function*() {
    const [sid, c] = yield* created(s)
    const prompt = readFileSync(join(c.dir, "prompt.md"), "utf8")
    for (const value of [true, false]) {
      const result = yield* post(s, `/api/sessions/${sid}/config`, { key: "progress_updates", value })
      expect(result.status).toBe(200)
      expect((result.data.state as Dict).progress_updates).toBe(value)
      expect(c.agent.prompt.includes(progress.PROMPT)).toBe(value)
      expect(readFileSync(join(c.dir, "prompt.md"), "utf8")).toBe(prompt)
      expect((yield* session.read_settings).progress_updates).toBe(value)
      expect(JSON.parse(readFileSync(join(c.dir, "config.json"), "utf8")).progress_updates).toBe(value)
      yield* c.agent.start()
      expect(c.agent.prompt.includes(progress.PROMPT)).toBe(value)
    }
    expect((yield* post(s, `/api/sessions/${sid}/config`, { key: "progress_updates", value: 1 })).status).toBe(409)
  }))

served("test_busy_session_defers_prompt_change_until_the_turn_ends", (s) =>
  Effect.gen(function*() {
    const [sid, c] = yield* created(s)
    const original = c.agent.prompt
    c.busy = true
    const result = yield* post(s, `/api/sessions/${sid}/config`, { key: "progress_updates", value: false })
    expect(result.status).toBe(200)
    expect(((result.data.state as Dict).pending as Dict).progress_updates).toBe(false)
    expect(c.agent.prompt).toBe(original)
    expect((yield* c.state()).progress_updates).toBe(true)
    expect((yield* session.read_settings).progress_updates ?? null).toBeNull()
    c.busy = false
    expect(yield* c.apply_pending()).toBeNull()
    expect((yield* c.state()).progress_updates).toBe(false)
    expect(c.agent.prompt).not.toContain(progress.PROMPT)
    expect((yield* session.read_settings).progress_updates).toBe(false)
  }))

const titled = new FakeResponses([[say("The result.")], [say("A useful title")]])
served("test_automatic_title_call_does_not_inherit_progress_instructions", (s) =>
  Effect.gen(function*() {
    yield* session.save_setting("api_base", titled.url)
    yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
    yield* session.save_setting("progress_updates", true)
    const [, c] = yield* created(s)
    expect(yield* c.agent.submit("check this")).toEqual(["replied", "The result."])
    expect(yield* session.auto_title(c.dir)).toBe("A useful title")
    expect(String(titled.requests[0]!.instructions)).toContain(progress.PROMPT)
    expect(titled.requests[1]!.instructions).toBe(session.TITLE_PROMPT)
  }), titled)
