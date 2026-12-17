import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as TestClock from "effect/testing/TestClock"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as progress from "../src/freehand/runtime/progress.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { FakeAnthropic, FakeChat, text, tool_use } from "./fake_providers.ts"
import { agent_layer, call, expected_prompt, FakeResponses, make_session, say, transcript } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-progress-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

class Clock {
  now = 0
  readonly read = () => this.now
}

interface Fake {
  readonly url: string
  readonly requests: Array<Dict>
  readonly client: HttpClient.HttpClient
}

it("test_reminders_wait_for_silence_rearm_and_stop_after_three", () => {
  const clock = new Clock()
  const r = new progress.Reminder(clock.read)
  clock.now = 100
  expect(r.note()).toBe(null)
  r.observe("")
  expect(r.note()).toBe(progress.REMINDER)
  expect(r.note()).toBe(null)
  for (let n = 0; n < 2; n++) {
    for (let i = 0; i < 4; i++) {
      r.observe("  ")
      expect(r.note()).toBe(null)
    }
    r.observe("")
    expect(r.note()).toBe(progress.REMINDER)
    expect(r.sent).toBe(n + 2)
  }
  for (let i = 0; i < 10; i++) {
    r.observe("")
    clock.now += 60
    expect(r.note()).toBe(null)
  }
  r.observe("Found the cause; checking the fix.")
  expect([r.sent, r.silent]).toEqual([0, 0])
  clock.now += 59
  r.observe("")
  expect(r.note()).toBe(null)
  clock.now += 1
  expect(r.note()).toBe(progress.REMINDER)
})

const fake = (provider: string, steps: ReadonlyArray<string | null>): Fake => {
  const args = { command: "printf tool-output" }
  const last = steps.length - 1
  if (provider === providers.RESPONSES) {
    return new FakeResponses(steps.map((update, i) => [
      ...(update ? [say(update)] : []),
      ...(i === last ? [] : [call("bash", i, args)])
    ]))
  }
  if (provider === providers.ANTHROPIC) {
    return new FakeAnthropic(steps.map((update, i) => [
      ...(update ? [text(update)] : []),
      ...(i === last ? [] : [tool_use("bash", i, args)])
    ]))
  }
  return new FakeChat(steps.map((update, i) => ({
    ...(update ? { content: update } : {}),
    ...(i === last ? {} : { tool_calls: [["bash", args] as const] })
  })))
}

const agent = (tmp_path: string, srv: Fake, provider: string = providers.RESPONSES, cfg: Dict = {}) =>
  Effect.gen(function*() {
    const h = make_session(tmp_path, srv.url, { provider, status_line: false, ...cfg })
    const a = yield* runtime.Agent.make(h)
    a.log_to_stderr = false
    yield* a.start()
    a.credentials = () => Effect.succeed(["test-key", "api_key"] as const)
    return a
  })

const within = <A, E>(tmp_path: string, srv: Fake, effect: Effect.Effect<A, E, runtime.AgentServices>) =>
  Effect.provide(effect, agent_layer(join(tmp_path, "session"), srv.client))

const journal = (a: runtime.Agent) =>
  readFileSync(join(a.log_dir, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as Dict
  )

describe("test_opt_in_prompt_and_reminder_reach_all_providers_without_extra_calls", () => {
  for (const provider of [providers.RESPONSES, providers.CHAT, providers.ANTHROPIC]) {
    for (const enabled of [false, true]) {
      it.effect(`${provider} enabled=${enabled}`, () =>
        temporary((tmp_path) => {
          const srv = fake(provider, [...Array(6).fill(null), "Done."])
          return within(
            tmp_path,
            srv,
            Effect.gen(function*() {
              const a = yield* agent(tmp_path, srv, provider, { progress_updates: enabled })
              const original = expected_prompt(a.h, a.provider.image_part)
              expect(a.prompt).toBe(original + (enabled ? progress.PROMPT : ""))
              expect(yield* a.submit("check it")).toEqual(["replied", "Done."])
              expect(srv.requests.length).toBe(7)
              expect(dumps(srv.requests[0]).includes("## Progress updates")).toBe(enabled)
              srv.requests.forEach((request, i) => {
                expect(dumps(request).includes(progress.REMINDER)).toBe(enabled && i >= 5)
              })
              const notes = dumps(transcript(a.h))
              expect(notes.split(progress.REMINDER).length - 1).toBe(Number(enabled))
              expect(journal(a).filter((r) => r.kind === "progress_reminder").length).toBe(Number(enabled))
            })
          )
        }))
    }
  }
})

it.effect("test_unset_preserves_prompt_and_a_final_reply_does_not_trigger_continuation", () =>
  temporary((tmp_path) => {
    const srv = fake(providers.RESPONSES, ["Done."])
    return within(
      tmp_path,
      srv,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, srv)
        expect(a.cfg.progress_updates).toBe(false)
        expect(a.prompt).toBe(expected_prompt(a.h))
        expect(yield* a.submit("hi")).toEqual(["replied", "Done."])
        expect(srv.requests.length).toBe(1)
        expect(dumps(transcript(a.h))).not.toContain(progress.REMINDER)
      })
    )
  }))

it.effect("test_updates_and_new_user_turns_reset_silence", () =>
  temporary((tmp_path) => {
    const srv = fake(providers.RESPONSES, [...Array(4).fill(null), "Found it.", ...Array(4).fill(null), "Done."])
    return within(
      tmp_path,
      srv,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, srv, providers.RESPONSES, { progress_updates: true })
        expect(yield* a.submit("check")).toEqual(["replied", "Done."])
        expect(dumps(srv.requests)).not.toContain(progress.REMINDER)
        expect(yield* a.submit("another question")).toEqual(["replied", "script exhausted"])
        expect(dumps(srv.requests.at(-1))).not.toContain(progress.REMINDER)
      })
    )
  }))

it.effect("test_elapsed_time_counts_tool_work_but_never_interrupts_it", () =>
  temporary((tmp_path) => {
    const srv = fake(providers.RESPONSES, [null, "Done."])
    return within(
      tmp_path,
      srv,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, srv, providers.RESPONSES, { progress_updates: true })
        const completed: Array<boolean> = []
        a.tool_bash = () =>
          Effect.gen(function*() {
            expect(dumps(a.items)).not.toContain(progress.REMINDER)
            yield* TestClock.adjust("61 seconds")
            completed.push(true)
            return "the long operation finished"
          })
        expect(yield* a.submit("long job")).toEqual(["replied", "Done."])
        expect([completed, srv.requests.length]).toEqual([[true], 2])
        expect(dumps(srv.requests[1])).toContain(progress.REMINDER)
        expect(dumps(srv.requests[1])).toContain("the long operation finished")
      })
    )
  }))

it.effect("test_prompt_reloads_do_not_duplicate_and_disabling_restores_original", () =>
  temporary((tmp_path) => {
    const srv = fake(providers.RESPONSES, ["Done."])
    return within(
      tmp_path,
      srv,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, srv, providers.RESPONSES, { progress_updates: true })
        yield* a.load_prompt()
        expect(a.prompt.split("## Progress updates").length - 1).toBe(1)
        expect(readFileSync(join(a.h, "prompt.md"), "utf8")).not.toContain("## Progress updates")
        a.cfg.progress_updates = false
        yield* a.load_prompt()
        expect(a.prompt).toBe(expected_prompt(a.h))
      })
    )
  }))
