import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as runtime from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { agent_layer, call, FakeResponses, make_session, say, transcript } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-stop-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const journal = (h: string): Array<Dict> =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))

const said_by_the_person = (h: string) =>
  transcript(h).filter((i) => i.role === "user").map((i) => {
    const text = String(((i.content as Array<Dict>)[0]!).text)
    return text.slice(text.lastIndexOf("\n") + 1)
  })

const free = (h: string) =>
  Effect.flatMap(runtime.Agent.make(h), (agent) => Effect.scoped(agent._session_lock())).pipe(
    Effect.as(true),
    Effect.catchTag("SessionBusy", () => Effect.succeed(false))
  )

it.effect("test_submit_tidies_a_stopped_turn_before_it_lets_the_lock_go", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "echo one" })]])
    const h = make_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      let turn: Fiber.Fiber<unknown, unknown> | undefined
      agent.observer = (kind) => {
        if (kind === "tool_start") turn?.interruptUnsafe()
      }
      const tidy = agent.interrupted.bind(agent)
      const was_free: Array<boolean> = []
      agent.interrupted = () =>
        Effect.flatMap(free(h), (f) => Effect.andThen(Effect.sync(() => was_free.push(f)), tidy()))
      turn = yield* Effect.forkChild(agent.submit("run a command"))
      const exit = yield* Fiber.await(turn)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(was_free).toEqual([false])
      expect(journal(h).filter((e) => e.kind === "interrupt").length).toBe(1)
      const outputs = transcript(h).filter((i) => i.type === "function_call_output").map((i) => i.output)
      expect(outputs).toEqual(["[interrupted by the user before this finished]"])
      expect(JSON.parse(readFileSync(join(h, ".state", "meta.json"), "utf8")).status).toBe("idle")
      expect(yield* free(h)).toBe(true)
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_output_shared_between_turns_goes_after_what_another_window_did", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[say("hi")]])
    const h = make_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const here = yield* runtime.Agent.make(h)
      const there = yield* runtime.Agent.make(h)
      yield* here.start()
      yield* there.start()
      expect(yield* there.submit("hello from the other window")).toEqual(["replied", "hi"])
      yield* here.add_user_context("I ran this command myself:\n$ true")
      expect(said_by_the_person(h)).toEqual(["hello from the other window", "$ true"])
      expect(journal(h).filter((e) => e.kind === "transcript_edit")).toEqual([])
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_only_one_of_two_windows_gets_to_run_a_turn_at_a_time", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "sleep 30" })]])
    const h = make_session(tmp_path, srv.url)
    return Effect.gen(function*() {
      const here = yield* runtime.Agent.make(h)
      const there = yield* runtime.Agent.make(h)
      yield* here.start()
      yield* there.start()
      const began = yield* Deferred.make<void>()
      here.observer = (kind) => {
        if (kind === "tool_start") Deferred.doneUnsafe(began, Exit.void)
      }
      const worker = yield* Effect.forkChild(here.submit("wait"))
      yield* Deferred.await(began)
      const busy = yield* Effect.flip(there.add_user_context("not while the other one works"))
      expect(busy._tag).toBe("SessionBusy")
      yield* Fiber.interrupt(worker)
      expect(said_by_the_person(h)).toEqual(["wait"])
      expect(yield* free(h)).toBe(true)
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.live("test_a_message_run_without_the_interface_is_tidied_once_under_the_lock", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("first")], [call("bash", 1, { command: "echo one" })]])
    const layer = cli_layer(tmp_path, srv.client)
    const observe = runtime.Agent.prototype.observe
    const finish = runtime.Agent.prototype.finish
    const restore = Effect.sync(() => {
      runtime.Agent.prototype.observe = observe
      runtime.Agent.prototype.finish = finish
    })
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: true })
      writeFileSync(join(d, "task.md"), "say first")
      const console = () => {}
      expect((yield* ui.run_headless(d, { console }))[0]).toBe(0)
      const stop = yield* Deferred.make<void>()
      const was_free: Array<boolean> = []
      runtime.Agent.prototype.observe = function(kind: string, data: Dict) {
        if (kind === "tool_start") Deferred.doneUnsafe(stop, Exit.void)
        return observe.call(this, kind, data)
      }
      runtime.Agent.prototype.finish = function(status: string, summary: string) {
        return Effect.andThen(
          Effect.flatMap(Effect.provide(free(d), layer), (f) => Effect.sync(() => was_free.push(f))),
          finish.call(this, status, summary)
        )
      }
      const stopped = yield* ui.run_headless(d, { console, message: "run a command" }).pipe(
        Effect.provideService(ui.Sigint, Deferred.await(stop))
      )
      yield* restore
      expect(stopped).toEqual([130, ""])
      expect(was_free).toEqual([false])
      const kinds = journal(d).map((e) => e.kind)
      expect(kinds.filter((k) => k === "interrupt").length).toBe(1)
      expect(kinds.at(-1)).toBe("finish")
      expect(JSON.parse(readFileSync(join(d, ".state", "meta.json"), "utf8")).status).toBe("interrupted")
      expect(yield* Effect.provide(free(d), layer)).toBe(true)
    }).pipe(Effect.ensuring(restore), Effect.provide(layer))
  }))
