import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Random from "effect/Random"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, py_error } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import * as session from "../src/freehand/session.ts"
import { agent_layer, clocked, make_session } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { bench_post, start } from "./web.ts"

type Outcome = Dict | providers.SendError | ((agent: runtime.Agent) => Dict | providers.SendError)

const uniform = (value: number): Random.Random => ({
  nextDoubleUnsafe: () => (value - 0.9) / (1.1 - 0.9),
  nextIntUnsafe: () => 0
})

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-retry-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const runner = <A, E>(
  test: (fixture: {
    readonly agent: runtime.Agent
    readonly h: string
    readonly events: Array<readonly [string, Dict]>
    readonly sends: Array<Array<Dict>>
    readonly script: (outcomes: ReadonlyArray<Outcome>) => void
  }) => Effect.Effect<A, E, runtime.AgentServices>
) =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "https://example.invalid/v1", { provider: "openai-chat", auth: "none" })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      agent.log_to_stderr = false
      const events: Array<readonly [string, Dict]> = []
      const sends: Array<Array<Dict>> = []
      agent.observer = (kind, data) => events.push([kind, data])
      const script = (outcomes: ReadonlyArray<Outcome>) => {
        let k = 0
        agent.provider.send = () =>
          Effect.suspend(() => {
            sends.push([...agent.items])
            let out = outcomes[k++]!
            if (typeof out === "function") out = out(agent)
            return out instanceof Error ? Effect.fail(out) : Effect.succeed(out)
          })
      }
      return yield* test({ agent, h, events, sends, script })
    }).pipe(
      Effect.provideService(Random.Random, uniform(1.0)),
      Effect.provide(agent_layer(h, new FakeChat([]).client))
    )
  })

const http = (status: number, body: string, retry_after: number | null = null) =>
  new providers.HTTPStatusError({ status, body, retry_after })

const network = (kind: providers.NetworkError["kind"], text: string) => new providers.NetworkError({ kind, text })

const retries = (events: ReadonlyArray<readonly [string, Dict]>) =>
  events.filter(([kind]) => kind === "retry").map(([, data]) => data)

const failure = <A, E>(exit: Exit.Exit<A, E>): runtime.ModelError => {
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
  expect(error).toBeInstanceOf(runtime.ModelError)
  return error as runtime.ModelError
}

const interrupted_only = <A, E>(exit: Exit.Exit<A, E>) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)

const approx = (got: ReadonlyArray<number>, want: ReadonlyArray<number>) => {
  expect(got.length).toBe(want.length)
  got.forEach((value, i) => expect(value).toBeCloseTo(want[i]!, 9))
}

it.effect("test_http_retries_end_without_spending_the_stream_budget", () =>
  runner(({ agent, events, sends, script }) =>
    Effect.gen(function*() {
      script(Array.from({ length: 5 }, () => http(503, "{\"error\":{\"message\":\"busy\"}}")))
      const [exit, waits] = yield* clocked(agent.call_model())
      failure(exit)
      expect(sends.length).toBe(5)
      approx(waits, [.2, .4, .8, 1.6])
      expect(retries(events).map((e) => [e.layer, e.attempt, e.max_retries])).toEqual(
        [1, 2, 3, 4].map((n) => ["request", n, 4])
      )
    })
  ))

it.effect("test_interrupted_stream_has_five_reconnections_and_preserves_input", () =>
  Effect.forEach([false, true], (edited) =>
    runner(({ agent, events, sends, script }) =>
      Effect.gen(function*() {
        agent.edited_pending = edited
        script(Array.from({ length: 6 }, () => new providers.StreamInterrupted({ message: "cut" })))
        const [exit, waits] = yield* clocked(agent.call_model())
        failure(exit)
        expect(sends.length).toBe(6)
        expect(sends.every((items) => dumps(items) === dumps(sends[0]))).toBe(true)
        approx(waits, [.2, .4, .8, 1.6, 3.2])
        expect(retries(events).every((e) => e.layer === "stream" && e.max_retries === 5)).toBe(true)
      })
    ), { discard: true }))

it.effect("test_unrelated_stream_validation_keeps_its_retry_budget", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      agent.edited_pending = true
      const error = { code: "validation_error", message: "Unsupported service tier" }
      script([providers.stream_failure(error.code, dumps({ error })), { output: [] }])
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(Exit.isSuccess(exit) && exit.value.output).toEqual([])
      expect(sends.length).toBe(2)
      expect(dumps(sends[0])).toBe(dumps(sends[1]))
      expect(waits).toEqual([.2])
      expect(agent.edited_pending).toBe(true)
    })
  ))

it.effect("test_terminal_errors_do_not_retry_even_with_server_advice", () =>
  Effect.forEach(
    [["insufficient_quota", 429], ["quota_exceeded", 503], ["invalid_request_error", 400], [
      "invalid_api_key",
      401
    ]] as const,
    ([code, status]) =>
      runner(({ agent, sends, script }) =>
        Effect.gen(function*() {
          script([http(status, dumps({ error: { code } }), 10)])
          const [exit, waits] = yield* clocked(agent.call_model())
          failure(exit)
          expect(sends.length).toBe(1)
          expect(waits).toEqual([])
        })
      ),
    { discard: true }
  ))

it.effect("test_remote_network_waits_past_stream_limit_and_eventually_recovers", () =>
  Effect.forEach([network("reset", "offline"), network("dns", "DNS")], (error) =>
    runner(({ agent, events, script }) =>
      Effect.gen(function*() {
        agent.cfg.request_max_retries = 0
        agent.cfg.stream_max_retries = 1
        script([...Array.from({ length: 6 }, () => error), { output: [] }])
        const [exit, waits] = yield* clocked(agent.call_model())
        expect(Exit.isSuccess(exit) && exit.value.output).toEqual([])
        expect(waits).toEqual([5, 10, 20, 40, 60, 60])
        expect(retries(events).every((e) => e.waiting_for_network === true && e.max_retries === null)).toBe(true)
      })
    ), { discard: true }))

it.effect("test_unbounded_recovery_can_be_disabled_and_timeouts_are_bounded", () =>
  runner(({ agent, script }) =>
    Effect.gen(function*() {
      agent.cfg.request_max_retries = 0
      agent.cfg.stream_max_retries = 1
      agent.cfg.unbounded_connection_retries = false
      script([network("reset", "offline"), network("reset", "offline")])
      const [first, offline] = yield* clocked(agent.call_model())
      failure(first)
      agent.cfg.unbounded_connection_retries = true
      script([network("timeout", "silent server"), network("timeout", "silent server")])
      const [second, silent] = yield* clocked(agent.call_model())
      failure(second)
      expect([...offline, ...silent]).toEqual([.2, .2])
    })
  ))

it.effect("test_cancel_interrupts_the_network_wait", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      agent.cfg.request_max_retries = 0
      script([network("reset", "offline")])
      let call: Fiber.Fiber<unknown, unknown> | undefined
      agent.observer = (kind) => {
        if (kind === "retry") call?.interruptUnsafe()
      }
      call = yield* Effect.forkChild(agent.call_model())
      expect(interrupted_only(yield* Fiber.await(call))).toBe(true)
      expect(sends.length).toBe(1)
    })
  ))

it.effect("test_certificate_errors_are_terminal", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      script([network("certificate", "untrusted certificate")])
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(failure(exit).status).toBe(0)
      expect(sends.length).toBe(1)
      expect(waits).toEqual([])
    })
  ))

it.effect("test_cancellation_takes_precedence_over_a_concurrent_stream_failure", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      let call: Fiber.Fiber<unknown, unknown> | undefined
      script([() => {
        call?.interruptUnsafe()
        return providers.stream_failure("insufficient_quota", "{\"error\":{\"code\":\"insufficient_quota\"}}")
      }])
      const retried: Array<unknown> = []
      agent.observer = (kind, data) => kind === "retry" && retried.push(data)
      call = yield* Effect.forkChild(agent.call_model())
      expect(interrupted_only(yield* Fiber.await(call))).toBe(true)
      expect(sends.length).toBe(1)
      expect(retried).toEqual([])
    })
  ))

it.effect("test_local_io_errors_are_not_retried_as_network_failures", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      script([() => {
        throw py_error("PermissionError", "cannot write the call trace")
      }])
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ name: "PermissionError" })
      expect(sends.length).toBe(1)
      expect(waits).toEqual([])
    })
  ))

it.effect("test_server_advice_is_not_clamped_and_has_a_bounded_retry_count", () =>
  runner(({ agent, sends, script }) =>
    Effect.gen(function*() {
      agent.cfg.request_max_retries = 0
      agent.cfg.stream_max_retries = 2
      script(Array.from({ length: 3 }, () => http(429, "{\"error\":{\"message\":\"busy\"}}", 600)))
      const [exit, waits] = yield* clocked(agent.call_model())
      failure(exit)
      expect(waits).toEqual([600, 600])
      expect(sends.length).toBe(3)
    })
  ))

it.effect("test_explicit_wait_cap_overrides_network_recovery", () =>
  runner(({ agent, script }) =>
    Effect.gen(function*() {
      agent.cfg.request_max_retries = 0
      agent.cfg.retry_budget_s = 6
      script([network("reset", "offline"), network("reset", "offline")])
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(waits).toEqual([5])
      expect(failure(exit).retried_s).toBe(5)
    })
  ))

it.effect("test_websocket_exhaustion_switches_transport_once", () =>
  runner(({ agent, events, sends, script }) =>
    Effect.gen(function*() {
      agent.cfg.stream_max_retries = 1
      const broken = (agent: runtime.Agent) => {
        agent._last_transport = agent._ws_off ? "http" : "websocket"
        return new providers.StreamInterrupted({ message: "dropped" })
      }
      script([broken, broken, broken, broken])
      const [exit, waits] = yield* clocked(agent.call_model())
      failure(exit)
      expect(agent._ws_off && sends.length === 4).toBe(true)
      expect(events.filter(([kind]) => kind === "transport_fallback").length).toBe(1)
      approx(waits, [.2, .2])
    })
  ))

it.effect("test_failure_after_http_headers_uses_stream_retries", () =>
  Effect.forEach([network("reset", "stream reset"), network("other", "stream reset")], (error) =>
    runner(({ agent, events, sends, script }) =>
      Effect.gen(function*() {
        agent.cfg.stream_max_retries = 1
        const broken = (a: runtime.Agent) => {
          a._response_started = true
          return error
        }
        script([broken, broken])
        const [exit, waits] = yield* clocked(agent.call_model())
        failure(exit)
        expect(sends.length).toBe(2)
        expect(waits).toEqual([.2])
        expect(retries(events).map((e) => e.layer)).toEqual(["stream"])
      })
    ), { discard: true }))

it("test_retry_after_accepts_dates_and_rejects_nonfinite_values", () => {
  const formatdate = (seconds: number) => new Date(seconds * 1000).toUTCString()
  expect(providers._retry_after({ "Retry-After": formatdate(1600) }, 1000)).toBe(600)
  expect(providers._retry_after({ "retry-after": "0" }, 1000)).toBe(0)
  expect(providers._retry_after({ "Retry-After": formatdate(900) }, 1000)).toBe(0)
  for (const value of ["nan", "inf", "invalid"]) {
    expect(providers._retry_after({ "Retry-After": value }, 1000)).toBe(null)
  }
  expect(providers.stream_failure("busy", "{\"error\":{\"retry_after_ms\":0}}").retry_after).toBe(0)
  expect(providers.stream_failure("busy", "{\"error\":{\"retry_after_ms\":650000}}").retry_after).toBe(650)
})

it.effect("test_backoff_jitter_and_retry_configuration_limits", () =>
  runner(({ agent }) =>
    Effect.gen(function*() {
      const delay = yield* runtime.retry_delay(1).pipe(Effect.provideService(Random.Random, uniform(1.1)))
      expect(delay).toBeCloseTo(.44, 9)
      agent.cfg.stream_max_retries = 900
      expect(agent._retry_limit("stream_max_retries")).toBe(100)
      agent.cfg.stream_max_retries = 0
      expect(agent._retry_limit("stream_max_retries")).toBe(0)
    })
  ))

it.effect("test_failed_reasoning_does_not_return_after_reloading_history", () =>
  runner(({ agent, h, script }) =>
    Effect.gen(function*() {
      const thinking = (a: runtime.Agent, text: string) => {
        a._on_stream("response.reasoning_summary_text.delta", { delta: text })
        a._on_stream("response.reasoning_summary_part.done", {})
      }
      script([
        (a) => {
          thinking(a, "failed thought")
          return new providers.StreamInterrupted({ message: "cut" })
        },
        (a) => {
          thinking(a, "accepted thought")
          return { output: [] }
        }
      ])
      const [exit] = yield* clocked(agent.call_model())
      expect(Exit.isSuccess(exit)).toBe(true)
      const records = readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) =>
        JSON.parse(line) as Dict
      )
      expect(records.filter((r) => r.kind === "reasoning").map((r) => r.text)).toEqual(["accepted thought"])
    })
  ))

it.effect("test_image_validation_in_a_successful_stream_is_not_blindly_retried", () =>
  Effect.forEach(
    [
      "input_image image_url normalization error: must be a base64 data URL",
      "The image data you provided does not represent a valid image.",
      "invalid_image_url"
    ],
    (message) =>
      runner(({ agent, events, sends, script }) =>
        Effect.gen(function*() {
          script([providers.stream_failure("unknown_error", dumps({ error: { message } }))])
          const [exit, waits] = yield* clocked(agent.call_model())
          expect(failure(exit).status).toBe(200)
          expect(sends.length).toBe(1)
          expect(waits).toEqual([])
          expect(retries(events)).toEqual([])
        })
      ),
    { discard: true }
  ))

it.effect("test_a_transient_image_service_failure_keeps_the_normal_stream_retry_budget", () =>
  runner(({ agent, events, sends, script }) =>
    Effect.gen(function*() {
      script([
        providers.stream_failure(
          "unknown_error",
          "{\"error\":{\"message\":\"image service temporarily unavailable\"}}"
        ),
        { output: [] }
      ])
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(Exit.isSuccess(exit) && exit.value.output).toEqual([])
      expect(sends.length).toBe(2)
      expect(waits).toEqual([.2])
      expect(retries(events).length).toBe(1)
    })
  ))

it.effect("test_interrupting_a_call_keeps_the_interrupt_that_arrives_with_a_failure", () =>
  runner(({ agent, sends }) =>
    Effect.gen(function*() {
      agent.provider.send = () =>
        Effect.suspend(() => {
          sends.push([...agent.items])
          const failed = Cause.fail(new providers.StreamInterrupted({ message: "cut" }))
          return Effect.failCause(Cause.combine(failed, Cause.interrupt()))
        })
      const [exit, waits] = yield* clocked(agent.call_model())
      expect(interrupted_only(exit)).toBe(true)
      expect(sends.length).toBe(1)
      expect(waits).toEqual([])
    })
  ))

it.live("test_retry_settings_validate_and_apply_to_new_sessions_only", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd)
      const s = yield* start(cwd)
      const values: Dict = {
        request_max_retries: 0,
        stream_max_retries: 2,
        unbounded_connection_retries: false,
        stream_idle_timeout_ms: 60000,
        retry_budget_s: null
      }
      const existing = yield* session.create(s.hub.cwd, { interactive: true })
      const before = readFileSync(join(existing, "config.json"))
      expect((yield* bench_post(s, "advanced", null, { values })).status).toBe(200)
      const fresh = yield* session.create(s.hub.cwd, { interactive: true })
      const config = JSON.parse(readFileSync(join(fresh, "config.json"), "utf8")) as Dict
      expect(Object.fromEntries(Object.keys(values).map((k) => [k, config[k]]))).toEqual(values)
      expect(readFileSync(join(existing, "config.json"))).toEqual(before)
      for (const [key, value] of [["request_max_retries", -1], ["stream_max_retries", 101],
        ["request_max_retries", true], ["stream_idle_timeout_ms", 0], ["unbounded_connection_retries", "false"]]) {
        expect((yield* bench_post(s, "advanced", null, { values: { [key as string]: value } })).status).toBe(400)
      }
      const saved = yield* session.read_settings
      expect(Object.fromEntries(Object.keys(values).map((k) => [k, saved[k] ?? null]))).toEqual(values)
    })).pipe(Effect.provide(cli_layer(tmp_path)))))
