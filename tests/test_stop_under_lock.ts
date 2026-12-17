import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as runtime from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { agent_layer, call, FakeResponses, make_session, say, transcript } from "./fakes.ts"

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
