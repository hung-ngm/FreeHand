import { expect, it } from "@effect/vitest"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as HttpClient from "effect/http/HttpClient"
import * as control from "../src/freehand/control.ts"
import * as exporting from "../src/freehand/export.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as c from "../src/freehand/runtime/compaction.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as ui from "../src/freehand/ui.ts"
import { JsonEvents } from "../src/freehand/ui.ts"
import { FakeAnthropic, FakeChat, text as anthropic_text } from "./fake_providers.ts"
import { agent_layer, call, FakeResponses, make_session, say, transcript } from "./fakes.ts"

const PROVIDERS = [providers.RESPONSES, providers.CHAT, providers.ANTHROPIC] as const

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-compaction-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const user = (text: string): Dict => ({ type: "message", role: "user", content: [{ type: "input_text", text }] })

const history = (provider: string = providers.RESPONSES): Array<Dict> => {
  const items = [
    user("old user request\n" + "x".repeat(12000)),
    say("old progress\n" + "y".repeat(6000)),
    user("recent request\n" + "z".repeat(1200))
  ]
  return providers.convert(items, providers.RESPONSES, provider) ?? []
}

const agent = (
  tmp_path: string,
  url = "http://127.0.0.1:1",
  provider: string = providers.RESPONSES,
  config: Dict = {}
) =>
  Effect.gen(function*() {
    const { compaction, ...rest } = config
    const opts = { enabled: true, threshold_tokens: 2000, keep_recent_tokens: 200, ...(compaction as Dict) }
    const h = make_session(tmp_path, url, { provider, compaction: opts, ...rest })
    const a = yield* runtime.Agent.make(h)
    yield* a.load_config()
    a.provider = providers.get(provider)
    a.credentials = () => Effect.succeed(["test-key", "api_key"] as const)
    yield* a.load_prompt()
    a.items = history(provider)
    yield* a.save_transcript()
    yield* a.save_meta()
    return a
  })

const within = <A, E>(
  tmp_path: string,
  client: HttpClient.HttpClient,
  effect: Effect.Effect<A, E, runtime.AgentServices>
) => Effect.provide(effect, agent_layer(join(tmp_path, "session"), client))

const offline = new FakeResponses([]).client

const archives = (a: runtime.Agent) => readdirSync(a.out_dir).filter((name) => /^compaction-.*\.json$/.test(name))

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Dict)

const first_text = (item: Dict | undefined) => c.text(item?.content)

const replied = (a: runtime.Agent, summary: string) =>
  Effect.succeed({
    status: "completed",
    output: [say(a._compacting ? "checkpoint" : summary)],
    usage: { input_tokens: 100, output_tokens: 20 }
  })

it.effect("test_summary_and_continuation_use_current_provider_and_preserve_tail", () =>
  Effect.forEach(PROVIDERS, (provider) =>
    temporary((tmp_path) => {
      const server = provider === providers.RESPONSES
        ? new FakeResponses([[say("checkpoint")], [say("finished")]])
        : provider === providers.CHAT
        ? new FakeChat([{ content: "checkpoint" }, { content: "finished" }])
        : new FakeAnthropic([[anthropic_text("checkpoint")], [anthropic_text("finished")]])
      return within(
        tmp_path,
        server.client,
        Effect.gen(function*() {
          const a = yield* agent(tmp_path, server.url, provider, { reasoning_effort: "low" })
          const events: Array<readonly [string, Dict]> = []
          const starts: Array<Array<Dict>> = []
          a.observer = (kind, data) => {
            events.push([kind, data])
            if (kind === "model_call") starts.push(structuredClone(a.items))
          }
          const original = structuredClone(a.items)
          expect(yield* a.run_turn(true)).toEqual(["replied", "finished"])
          expect(server.requests.length).toBe(2)
          expect((server.requests[0]!.tools as Array<Dict> | undefined)?.length ?? 0).toBe(0)
          expect((server.requests[1]!.tools as Array<Dict>).length).toBeGreaterThan(0)
          expect(server.requests[0]!.model).toBe(server.requests[1]!.model)
          expect(a.items[1]).toEqual(original.at(-1))
          expect(first_text(a.items[0])).toBe(c.PREFIX + "checkpoint" + c.SUFFIX)
          const archived = archives(a)
          expect(archived.length).toBe(1)
          expect(JSON.parse(readFileSync(join(a.out_dir, archived[0]!), "utf8")).items).toEqual(original)
          expect(a.meta.model_calls).toBe(2)
          expect(a.meta.input_tokens).toBeGreaterThanOrEqual(2000)
          expect(events.some(([kind]) => kind === "compaction")).toBe(true)
          const streamed = dumps(events.filter(([kind]) => kind === "stream").map(([, data]) => data))
          expect(streamed).not.toContain("checkpoint")
          expect(streamed).toContain("finished")
          expect(c.context_tokens(a)).toBeGreaterThanOrEqual(a.meta.last_context_tokens as number)
          expect(journal(a.h).filter((r) => r.purpose === "compaction").length).toBe(1)
          const kinds = events.map(([kind]) => kind)
          expect(kinds.indexOf("compaction_start")).toBeLessThan(kinds.indexOf("compaction"))
          expect(kinds.indexOf("compaction")).toBeLessThan(kinds.indexOf("model_call"))
          expect(starts.length).toBe(1)
          expect(first_text(starts[0]![0]).startsWith(c.PREFIX)).toBe(true)
        })
      )
    }), { discard: true }))

it.effect("test_disabled_keeps_existing_behavior", () =>
  temporary((tmp_path) => {
    const server = new FakeResponses([[say("normal reply")]])
    return within(
      tmp_path,
      server.client,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, server.url, providers.RESPONSES, { compaction: { enabled: false } })
        const before = structuredClone(a.items)
        const expected = JSON.parse(dumps(new providers.Responses().body(a, false).input))
        expect(yield* a.run_turn(true)).toEqual(["replied", "normal reply"])
        expect(server.requests.length).toBe(1)
        expect(server.requests[0]!.input).toEqual(expected)
        expect(a.items.slice(0, before.length)).toEqual(before)
        expect(archives(a)).toEqual([])
        expect(Object.hasOwn(a.meta, "compaction_usage")).toBe(false)
      })
    )
  }))

it("test_defaults_and_thresholds", () => {
  expect(c.settings({}).enabled).toBe(false)
  const compaction: Dict = { enabled: true }
  const cfg: Dict = { context_window: 200000, compaction }
  expect(c.threshold(cfg, c.settings(cfg))).toBe(183616)
  Object.assign(compaction, {
    threshold_tokens: 100000,
    model_overrides: { "anthropic/my-model": { threshold_tokens: 80000, keep_recent_tokens: 12000 } }
  })
  expect(c.threshold(cfg, c.settings(cfg))).toBe(100000)
  Object.assign(cfg, { provider: "anthropic", model: "my-model" })
  expect(c.threshold(cfg, c.settings(cfg))).toBe(80000)
  expect(c.settings(cfg).keep_recent_tokens).toBe(12000)
  expect(c.threshold({}, c.settings({}))).toBe(null)
  expect(c.threshold({}, c.settings({ compaction: { threshold_tokens: 1000 } }))).toBe(1000)
})

it("test_invalid_settings", () => {
  const values: Array<unknown> = [
    true,
    [],
    { enabled: "true" },
    { threshold_tokens: 0 },
    { keep_recent_tokens: -1 },
    { reserve_tokens: true },
    { threshold_tokens: 1.5 },
    { threshold_tokens: 2 ** 53 },
    { model_overrides: [] },
    { model_overrides: { bad: {} } },
    { model_overrides: { "p/m": { enabled: false } } },
    { typo: 1 }
  ]
  for (const value of values) expect(() => c.validate(value)).toThrow()
})

it("test_split_keeps_tool_pairs_and_native_reasoning", () => {
  for (const provider of PROVIDERS) {
    const items = [
      user("earlier task"),
      say("earlier answer"),
      user("current task"),
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "private thought" }],
        encrypted_content: "do not summarize"
      },
      call("bash", 1, { command: "cat file" }),
      { type: "function_call_output", call_id: "call_bash_1", output: "a".repeat(12000) },
      { type: "reasoning", summary: [], encrypted_content: "recent thought" },
      call("bash", 2, { command: "echo next" }),
      { type: "function_call_output", call_id: "call_bash_2", output: "b".repeat(1200) }
    ]
    const native = providers.convert(items, providers.RESPONSES, provider) ?? []
    const result = c.prepare(native, 200)
    expect(result?.prefix.length ?? 0).toBeGreaterThan(0)
    if (result === null) return
    expect(c.serialize(result.prefix, providers.get(provider))).toContain("current task")
    expect(c.serialize(result.history, providers.get(provider))).toContain("earlier task")
    const kept = c.serialize(result.kept, providers.get(provider))
    expect(kept).toContain("echo next")
    expect(kept).toContain("b".repeat(1200))
    expect(providers.get(provider).open_calls(result.kept)).toEqual([])
    expect(result.kept).toEqual(native.slice(result.cut))
    const summary_input = c.serialize(native, providers.get(provider))
    expect(summary_input).not.toContain("do not summarize")
    expect(summary_input).not.toContain("private thought")
    expect(summary_input).toContain("a".repeat(2000))
    expect(summary_input).not.toContain("a".repeat(2001))
    expect(summary_input).toContain("truncated")
  }
})

it.effect("test_split_and_rolling_summary", () =>
  temporary((tmp_path) => {
    const srv = new FakeResponses([[say("updated history")], [say("task checkpoint")]])
    return within(
      tmp_path,
      srv.client,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, srv.url)
        a.items = [
          user(c.PREFIX + "previous checkpoint" + c.SUFFIX),
          user("old request"),
          say("old answer"),
          user("current request"),
          call("bash", 1, { command: "cat log" }),
          { type: "function_call_output", call_id: "call_bash_1", output: "a".repeat(14000) },
          call("bash", 2, { command: "tail log" }),
          { type: "function_call_output", call_id: "call_bash_2", output: "b".repeat(1200) }
        ]
        yield* a.save_transcript()
        expect(yield* a.compact_context()).toBe(true)
        expect(srv.requests.length).toBe(2)
        expect(dumps(srv.requests[0]!.input)).toContain("previous checkpoint")
        expect(dumps(srv.requests[1]!.input)).toContain("current request")
        expect(first_text(a.items[0])).toContain("updated history")
        expect(first_text(a.items[0])).toContain("task checkpoint")
      })
    )
  }))

const FAILURES = ["empty", "incomplete", "refusal", "tool", "large", "error", "cancel"] as const

it.effect("test_failed_summary_keeps_original_context_and_settings", () =>
  Effect.forEach(FAILURES, (bad) =>
    temporary((tmp_path) =>
      within(
        tmp_path,
        offline,
        Effect.gen(function*() {
          const a = yield* agent(tmp_path)
          const original = structuredClone(a.items)
          const [original_cfg, original_prompt] = [a.cfg, a.prompt]
          a.meta.last_context_tokens = 5000
          a.request_ends = [1, 2]
          a.call_model = () => {
            if (bad === "cancel") return Effect.interrupt
            if (bad === "error") {
              return Effect.fail(new runtime.ModelError({ status: 400, body: "summary request failed" }))
            }
            const reply = bad === "empty" ? "" : bad === "large" ? "z".repeat(30000) : "checkpoint"
            return Effect.succeed({
              status: bad === "incomplete" ? "incomplete" : "completed",
              output: bad === "tool" ? [call("bash", 9, { command: "false" })] : [say(reply)],
              refusal: bad === "refusal" ? { type: "refusal" } : null,
              usage: { input_tokens: 100, output_tokens: 20 }
            })
          }
          const exit = yield* Effect.exit(a.compact_context())
          if (bad === "cancel") expect(Exit.hasInterrupts(exit)).toBe(true)
          else expect(Exit.isSuccess(exit) && exit.value === false).toBe(true)
          expect(a.items).toEqual(original)
          expect(transcript(a.h)).toEqual(original)
          expect(a.cfg).toBe(original_cfg)
          expect(a.prompt).toBe(original_prompt)
          expect(a.meta.last_context_tokens).toBe(5000)
          expect(a.request_ends).toEqual([1, 2])
          expect(a._compacting).toBe(false)
          expect(archives(a)).toEqual([])
        })
      )
    ), { discard: true }))

it.effect("test_usage_checkpoint_rejects_edits_and_model_switches", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path)
        a.meta.compaction_usage = { ...c.usage_checkpoint(a), tokens: 12345 }
        a.items.push(user("new request"))
        expect(c.context_tokens(a)).toBe(12345 + c.estimate(a.items.at(-1)))
        const part = (a.items[0]!.content as Array<Dict>)[0]!
        part.text = "edited"
        expect(c.context_tokens(a)).toBeLessThan(12345)
        a.items = history()
        expect(c.context_tokens(a)).toBe(12345)
        a.cfg.model = "other"
        expect(c.context_tokens(a)).toBeLessThan(12345)
      })
    )
  ))

it.effect("test_concurrent_transcript_edit_wins", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path)
        const changed = [user("edit while the summary request runs")]
        a.call_model = () =>
          Effect.sync(() => {
            writeFileSync(join(a.h, "transcript.json"), JSON.stringify({ items: changed }))
            return { status: "completed", output: [say("checkpoint")] }
          })
        expect(yield* a.compact_context()).toBe(false)
        expect(a.items).toEqual(changed)
        expect(transcript(a.h)).toEqual(changed)
        expect(archives(a)).toEqual([])
      })
    )
  ))

const OVERFLOWS = [
  "maximum context length exceeded",
  "prompt is too long",
  "input token count exceeds the maximum",
  "exceeds the available context size"
]

it.effect("test_overflow_summarizes_once_then_retries", () =>
  Effect.forEach(OVERFLOWS, (error) =>
    temporary((tmp_path) =>
      within(
        tmp_path,
        offline,
        Effect.gen(function*() {
          const a = yield* agent(tmp_path, undefined, undefined, { compaction: { threshold_tokens: 500000 } })
          const seen: Array<boolean> = []
          a.call_model = () =>
            Effect.suspend(() => {
              seen.push(a._compacting)
              if (seen.length === 1) return Effect.fail(new runtime.ModelError({ status: 400, body: error }))
              return replied(a, "finished")
            })
          expect(yield* a.run_turn(true)).toEqual(["replied", "finished"])
          expect(seen).toEqual([false, true, false])
        })
      )
    ), { discard: true }))

it.effect("test_overflow_recovery_is_bounded_even_when_new_context_is_still_too_large", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, undefined, undefined, { compaction: { threshold_tokens: 500000 } })
        const seen: Array<boolean> = []
        a.call_model = () =>
          Effect.suspend(() => {
            seen.push(a._compacting)
            if (!a._compacting) return Effect.fail(new runtime.ModelError({ status: 400, body: "prompt is too long" }))
            return Effect.succeed({ status: "completed", output: [say("checkpoint")] })
          })
        expect((yield* a.run_turn(true))[0]).toBe("context_full")
        expect(seen).toEqual([false, true, false])
        expect(first_text(a.items[0]).startsWith(c.PREFIX)).toBe(true)
      })
    )
  ))

it.effect("test_no_summary_for_rate_limit_or_unsplittable_history", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, undefined, undefined, { compaction: { threshold_tokens: 500000 } })
        const body = "rate limit: input token count exceeds the maximum"
        expect(c.overflow(new runtime.ModelError({ status: 429, body }))).toBe(false)
        expect(c.prepare([user("x".repeat(10000))], 200)).toBe(null)
        const unfinished = [user("old"), call("bash", 1, { command: "long task" })]
        expect(c.prepare(unfinished, 0)).toBe(null)
        ;(a.cfg.compaction as Dict).enabled = false
        a.items = [user("x".repeat(10000))]
        a.call_model = () =>
          Effect.suspend(() => {
            expect(a._compacting).toBe(false)
            return Effect.fail(new runtime.ModelError({ status: 400, body: "prompt is too long" }))
          })
        expect((yield* a.run_turn(true))[0]).toBe("context_full")
        expect(archives(a)).toEqual([])
      })
    )
  ))

it.effect("test_exact_threshold_does_not_trigger_and_config_survives_restart", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path)
        ;(a.cfg.compaction as Dict).threshold_tokens = c.context_tokens(a)
        expect(yield* a.compact_context()).toBe(false)
        a.meta.compaction_usage = { ...c.usage_checkpoint(a), tokens: 7777 }
        yield* a.save_meta()
        const resumed = yield* runtime.Agent.make(a.h)
        expect(yield* resumed.start()).toBe(true)
        expect(c.context_tokens(resumed)).toBe(7777)
      })
    )
  ))

it.effect("test_queued_user_text_is_not_consumed_by_summary", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path)
        a.call_model = () =>
          Effect.gen(function*() {
            expect(a._summary_request?.cfg.mid_turn_steering).toBe("off")
            expect(a._summary_request?.tools).toEqual([])
            yield* a.queue_message("a follow-up while summarizing")
            return { status: "completed", output: [say("checkpoint")] }
          })
        expect(yield* a.compact_context()).toBe(true)
        expect(a.take_inbox()).toEqual(["a follow-up while summarizing"])
      })
    )
  ))

it.effect("test_summary_cost_can_stop_the_main_request", () =>
  temporary((tmp_path) => {
    const server = new FakeResponses([[say("checkpoint")]])
    return within(
      tmp_path,
      server.client,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, server.url, providers.RESPONSES, { max_cost_usd: 0.00001 })
        expect((yield* a.run_turn(true))[0]).toBe("stopped_max_cost")
        expect(server.requests.length).toBe(1)
        expect(a.meta.model_calls).toBe(1)
      })
    )
  }))

it.effect("test_summary_request_isolated_from_live_context_but_cancel_reaches_transport", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path)
        const [original, original_cfg, original_prompt] = [a.items, a.cfg, a.prompt]
        a.call_model = () =>
          Effect.sync(() => {
            const req = a._summary_request
            if (req === null) throw new Error("no summary request while summarizing")
            expect(a.items).toBe(original)
            expect(a.cfg).toBe(original_cfg)
            expect(a.prompt).toBe(original_prompt)
            expect(req.items).not.toEqual(original)
            expect(req.prompt).toBe(c.SYSTEM)
            expect(req.tools).toEqual([])
            const steer = () => Effect.succeed(true)
            req._steer = steer
            expect(a._steer).toBe(steer)
            req._steer = null
            req._response_started = true
            expect(a._response_started).toBe(true)
            req._response_started = false
            req.request_ends.push(1)
            expect(a.request_ends).toEqual([])
            return { status: "completed", output: [say("checkpoint")] }
          })
        expect(yield* a.compact_context()).toBe(true)
        expect(a._summary_request).toBe(null)
      })
    )
  ))

it("test_parallel_tool_calls_cannot_be_cut_between_results", () => {
  for (const provider of PROVIDERS) {
    const native = providers.convert([
      user("old user " + "x".repeat(12000)),
      say("old answer"),
      user("new task"),
      call("bash", 1, { command: "first" }),
      call("bash", 2, { command: "second" }),
      { type: "function_call_output", call_id: "call_bash_1", output: "a".repeat(4000) },
      { type: "function_call_output", call_id: "call_bash_2", output: "b".repeat(1200) }
    ], providers.RESPONSES, provider) ?? []
    const result = c.prepare(native, 200)
    expect(result).not.toBe(null)
    if (result === null) return
    const retained = c.serialize(result.kept, providers.get(provider))
    expect(retained).toContain("first")
    expect(retained).toContain("second")
    expect(retained).toContain("a".repeat(2000))
    expect(retained).toContain("b".repeat(1200))
    expect(providers.get(provider).open_calls(result.kept)).toEqual([])
  }
})

const summarizing = (a: runtime.Agent) => {
  const seen: Array<boolean> = []
  a.call_model = () =>
    Effect.suspend(() => {
      seen.push(a._compacting)
      return replied(a, "finished")
    })
  return seen
}

it.effect("test_with_summaries_off_a_fallback_waits_for_the_window_edge", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, undefined, undefined, {
          compaction: { enabled: false, threshold_tokens: 1000, reserve_tokens: 1000 }
        })
        const seen = summarizing(a)
        const before = c.context_tokens(a)
        a.cfg.context_window = before + 1000
        expect(yield* a.compact_context()).toBe(false)
        expect(seen).toEqual([])
        a.cfg.context_window = before + 999
        expect(yield* a.compact_context()).toBe(true)
        expect(seen).toEqual([true])
        expect(first_text(a.items[0]).startsWith(c.PREFIX)).toBe(true)
        const event = journal(a.h).filter((e) => e.kind === "compaction").at(-1)
        expect(event?.reason).toBe("fallback")
        expect(event?.fallback).toBe(true)
        expect(ui.compaction_note(event!).startsWith("Context nearly full, compacted as a fallback: ")).toBe(true)
      })
    )
  ))

it.effect("test_fallback_needs_a_known_window_before_the_overflow", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const compaction = { enabled: false, threshold_tokens: 1000 }
        const a = yield* agent(tmp_path, undefined, undefined, { compaction })
        const seen = summarizing(a)
        delete a.cfg.context_window
        expect(yield* a.compact_context()).toBe(false)
        expect(seen).toEqual([])
      })
    )
  ))

it.effect("test_fallback_summarizes_once_on_overflow_then_retries", () =>
  temporary((tmp_path) =>
    within(
      tmp_path,
      offline,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, undefined, undefined, { compaction: { enabled: false } })
        const seen: Array<boolean> = []
        a.call_model = () =>
          Effect.suspend(() => {
            seen.push(a._compacting)
            if (seen.length > 1) return replied(a, "finished")
            return Effect.fail(new runtime.ModelError({ status: 400, body: "prompt is too long" }))
          })
        expect(yield* a.run_turn(true)).toEqual(["replied", "finished"])
        expect(seen).toEqual([false, true, false])
      })
    )
  ))

it.effect("test_compaction_notifications_survive_history_and_html_export", () =>
  temporary((tmp_path) => {
    const server = new FakeResponses([[say("checkpoint")], [say("finished")]])
    return within(
      tmp_path,
      server.client,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, server.url)
        expect((yield* a.run_turn(true))[0]).toBe("replied")
        const messages = yield* control.history(a.h)
        const event = messages.find((e) => e.type === "compaction")!
        expect(event.note).toContain("Context compacted:")
        expect(event.note).toContain("archived")
        expect(yield* exporting.export_html(a.h)).toContain("Context compacted:")
        expect(ui.compaction_note({ error: "summary failed" })).toBe("Context compaction skipped: summary failed")
      })
    )
  }))

it.effect("test_headless_events_and_main_request_baseline_follow_compaction", () =>
  temporary((tmp_path) => {
    const server = new FakeResponses([[say("checkpoint")], [say("finished")]])
    return within(
      tmp_path,
      server.client,
      Effect.gen(function*() {
        const a = yield* agent(tmp_path, server.url)
        let output = ""
        const observer = new JsonEvents((text) => {
          output += text
        })
        const starts: Array<Array<Dict>> = []
        a.observer = (kind, data) => {
          observer.observe(kind, data)
          if (kind === "model_call") starts.push(structuredClone(a.items))
        }
        expect((yield* a.run_turn(true))[0]).toBe("replied")
        const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Dict)
        const kinds = events.map((e) => e.type)
        expect(kinds).toContain("compaction_start")
        expect(kinds.indexOf("compaction_start")).toBeLessThan(kinds.indexOf("compaction"))
        expect(kinds.indexOf("compaction")).toBeLessThan(kinds.indexOf("model_call"))
        expect(starts.length).toBe(1)
        expect(c.text(starts[0]![0]!.content).startsWith(c.PREFIX)).toBe(true)
        expect(dumps(events.filter((e) => e.type === "text" || e.type === "reasoning"))).not.toContain("checkpoint")
      })
    )
  }))
