import { expect, it } from "@effect/vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as TestClock from "effect/testing/TestClock"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, float_ } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import {
  agent_layer,
  alive,
  call,
  developer_texts,
  expected_prompt,
  FakeResponses,
  make_session,
  meta,
  run_agent,
  say,
  transcript,
  until
} from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-runtime-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const chat_session = (tmp_path: string, url: string, cfg: Dict = {}) =>
  make_session(tmp_path, url, { provider: "openai-chat", ...cfg })

const tool_outputs = (h: string) => transcript(h).filter((i) => i.role === "tool").map((i) => i.content as string)

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as Dict
  )

const chat_json = (replies: ReadonlyArray<Dict>, hits: Array<Dict> = []) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const reply = replies[hits.length]!
      hits.push(reply)
      const body = {
        id: `r${hits.length}`,
        model: "fake",
        choices: [{ index: 0, ...reply }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
      )
    })
  )

it("test_versions_match", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as Dict
  expect(runtime.VERSION).toBe(manifest.version)
})

it.effect("test_loop_runs_bash_then_finishes_and_carries_reasoning", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([
        [say("Let me create the file."), call("bash", 1, { command: "echo hello > hello.txt && cat hello.txt && ls" })],
        [say("hello.txt written")]
      ])
      const h = make_session(tmp_path, srv.url + "/v1")
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(readFileSync(join(tmp_path, "work", "hello.txt"), "utf8")).toBe("hello\n")
      expect(srv.paths).toEqual(["/v1/responses", "/v1/responses"])
      const items = transcript(h)
      const kinds = items.map((i) => [i.type ?? null, i.role ?? null])
      expect(kinds[0]).toEqual(["message", "user"])
      expect(kinds).toContainEqual(["reasoning", null])
      expect(kinds).toContainEqual(["function_call", null])
      expect(kinds).toContainEqual(["function_call_output", null])
      const out = items.find((i) => i.type === "function_call_output")!
      expect(out.output).toContain("hello")
      expect(out.output).toContain("[exit 0")
      const status = developer_texts(items).filter((t) => t.includes("[harness] turn 1"))
      expect(status[0]).toContain("context 1,000 tokens")
      expect(status[0]).toContain("$0.0")
      const req2 = srv.requests[1]!
      const input = req2.input as Array<Dict>
      expect(input.some((i) => i.type === "reasoning" && i.encrypted_content === "enc0")).toBe(true)
      expect(input.filter((i) => Object.hasOwn(i, "id"))).toEqual([])
      expect(transcript(h).filter((i) => i.type === "reasoning" && i.id).length).toBeGreaterThan(0)
      expect(req2.instructions).toBe(expected_prompt(h))
      expect(req2.reasoning).toEqual({ effort: "high" })
      expect(req2.store).toBe(false)
      const m = meta(h)
      expect([m.status, m.turn, m.model_calls, m.bash_calls]).toEqual(["done", 2, 2, 1])
      expect(m.finish_summary).toBe("hello.txt written")
      expect(existsSync(join(h, "log", "result.md"))).toBe(true)
      expect(m.version).toBe(runtime.VERSION)
      expect(m.cost_known).toBe(true)
      const cost = 2 * ((100 * 1e-5 + 900 * 1e-6) + 50 * 5e-5) + 1e-5
      expect(Math.abs((m.cost_usd as number) - cost)).toBeLessThanOrEqual(cost * 0.05)
    })
  ))

it.effect("test_prompt_names_the_real_transcript_path", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("ok")]])
      const h = make_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const sent = srv.requests[0]!.instructions as string
      expect(sent).not.toContain("{transcript_path}")
      expect(sent).not.toContain("{image_part}")
      expect(sent).toContain(`Your editable context is stored in ${join(h, "transcript.json")}.`)
      expect(sent).toContain(
        "so you can stay more focused and do better work. To view an image, add it as an input_image part to " +
          `${join(h, "transcript.json")}; you will see it on the next turn.`
      )
      expect(sent).toContain("Tool: bash.")
      expect(sent).not.toContain("finish")
      expect(sent).toContain("When the task is done, reply without calling a tool")
      const tools = srv.requests[0]!.tools as Array<Dict>
      expect(tools.map((t) => t.name)).toEqual(["bash"])
      expect(JSON.stringify(tools)).not.toContain("setsid")
    })
  ))

it("test_truncate_middle_keeps_head_and_tail", () => {
  const s = runtime.truncate_middle("a".repeat(100) + "b".repeat(100), 50, "/x/out.txt")
  expect(s.startsWith("a".repeat(25))).toBe(true)
  expect(s.endsWith("b".repeat(25))).toBe(true)
  expect(s).toContain("150 chars truncated; full output: /x/out.txt")
  expect(runtime.truncate_middle("short", 50, null)).toBe("short")
})

it.effect("the status line is byte-identical to Python's for the same state", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      yield* TestClock.setTime(1_000_000)
      const agent = yield* runtime.Agent.make(join(tmp_path, "s"))
      const states: ReadonlyArray<readonly [Dict, Dict, string]> = [
        [
          {
            turn: 12,
            last_context_tokens: 123456,
            input_tokens: 9876543,
            cached_tokens: 8765432,
            output_tokens: 54321,
            cost_usd: float_(12.345),
            cost_known: true,
            t0: float_(850)
          },
          { context_window: 272000 },
          "[harness] turn 12 | context 123,456 / 272,000 tokens | total in 9,876,543 (cached 8,765,432) out 54,321 | " +
          "$12.35 | 2.5 min elapsed"
        ],
        [
          {
            turn: 1,
            last_context_tokens: 0,
            input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            cost_usd: float_(0),
            cost_known: false,
            t0: float_(1000)
          },
          {},
          "[harness] turn 1 | context 0 tokens | total in 0 (cached 0) out 0 | 0.0 min elapsed"
        ],
        [
          {
            turn: 3,
            last_context_tokens: 1000,
            input_tokens: 2001,
            cached_tokens: 1600,
            output_tokens: 60,
            cost_usd: float_(0.005),
            cost_known: true,
            t0: float_(997)
          },
          { context_window: true },
          "[harness] turn 3 | context 1,000 / 1 tokens | total in 2,001 (cached 1,600) out 60 | $0.01 | 0.1 min elapsed"
        ]
      ]
      for (const [meta_state, cfg, wanted] of states) {
        Object.assign(agent.meta, meta_state)
        agent.cfg = cfg
        expect(yield* agent.status_line()).toBe(wanted)
      }
    }).pipe(Effect.provide(BunFileSystem.layer))
  ))

it.effect("test_max_turns_resets_for_each_submission_without_restarting", () =>
  temporary((tmp_path) => {
    const keep_going = { tool_calls: [["bash", { command: "true" }]] as const }
    const srv = new FakeChat([keep_going, keep_going, keep_going, keep_going, { content: "done" }])
    const h = chat_session(tmp_path, srv.url, { max_turns: 2 })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      for (const total of [2, 4]) {
        expect(yield* agent.submit("keep going")).toEqual(["stopped_max_turns", "max_turns=2 reached"])
        expect([meta(h).turn, meta(h).model_calls, srv.requests.length]).toEqual([total, total, total])
      }
      expect(yield* agent.submit("finish")).toEqual(["replied", "done"])
      expect([meta(h).turn, meta(h).model_calls, srv.requests.length]).toEqual([5, 5, 5])
      expect(meta(h).status).toBe("idle")
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_gateway_model_names_get_the_builtin_price", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      expect(runtime.base_model("gw-gpt-6-astra")).toBe("gpt-6-astra")
      expect(runtime.base_model("my-gateway-claude-opus-5-5")).toBe("claude-opus-5-5")
      expect(runtime.base_model("gpt-6.1-sol")).toBe("gpt-6.1-sol")
      expect(runtime.base_model("mystery")).toBe("mystery")
      const srv = new FakeChat([{ content: "ok" }])
      const h = chat_session(tmp_path, srv.url, { model: "gw-gpt-6-astra", pricing_per_token: null })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(meta(h).cost_known).toBe(true)
      expect(meta(h).cost_usd).toBeGreaterThan(0)
    })
  ))

it.effect("test_accounts_pin_the_gateway_deployment_but_keep_the_configured_name", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo hi" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url, {
        model: "gw-gpt-6-astra",
        pricing_per_token: null,
        accounts: { "gw-": "team-a" }
      })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(srv.requests.map((r) => r.model)).toEqual(["gw/gpt-6-astra@team-a", "gw/gpt-6-astra@team-a"])
      expect(meta(h).cost_known).toBe(true)
      expect(meta(h).cost_usd).toBeGreaterThan(0)
      expect(providers.deployment("gpt-6.1-sol", { "gw-": "team-a" })).toBe("gpt-6.1-sol")
      expect(providers.deployment("gw-gpt-6-astra", null)).toBe("gw-gpt-6-astra")
    })
  ))

it.effect("test_api_key_is_sent_only_from_the_configured_variable", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ content: "ok" }])
      const h = chat_session(tmp_path, srv.url, { api_key_env: "FREEHAND_TEST_KEY" })
      expect(yield* run_agent(h, srv.client, { FREEHAND_TEST_KEY: "test-key-123" })).toBe(0)
      expect(srv.headers[0]!.authorization).toBe("Bearer test-key-123")
      expect(readFileSync(join(h, "config.json"), "utf8")).not.toContain("test-key-123")
      expect(readFileSync(join(h, "transcript.json"), "utf8")).not.toContain("test-key-123")

      const second = new FakeChat([{ content: "ok" }])
      const h2 = chat_session(join(tmp_path, "second"), second.url)
      expect(yield* run_agent(h2, second.client)).toBe(0)
      expect(Object.hasOwn(second.headers[0]!, "authorization")).toBe(false)
    })
  ))

it.effect("test_unknown_model_shows_no_cost_and_known_model_uses_builtin_price", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const script = [{ tool_calls: [["bash", { command: "true" }]] }, { content: "ok" }] as const
      const srv = new FakeChat(script)
      const h = chat_session(tmp_path, srv.url, { pricing_per_token: null })
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const notes = transcript(h).map((i) => i.content).filter((c): c is string => typeof c === "string")
      const status = notes.filter((t) => t.includes("[harness] turn 1"))[0]!
      expect(status).not.toContain("$")
      expect(meta(h).cost_known).toBe(false)
      expect(meta(h).cost_usd).toBe(0)

      const second = new FakeChat(script)
      const h2 = chat_session(join(tmp_path, "second"), second.url, { pricing_per_token: null, model: "gpt-6-astra" })
      expect(yield* run_agent(h2, second.client)).toBe(0)
      expect(meta(h2).cost_known).toBe(true)
      expect(meta(h2).cost_usd).toBeGreaterThan(0)
    })
  ))

it.effect("test_bash_timeout_kills_process_group", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "sleep 30 & echo $! > bg.pid; sleep 30; echo late"
      const srv = new FakeChat([{ tool_calls: [["bash", { command, timeout_s: 1 }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      const pid_file = join(tmp_path, "work", "bg.pid")
      const run = yield* Effect.forkChild(run_agent(h, srv.client))
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      yield* until(() =>
        clock.stateUnsafe().sleeps.length > 0 && existsSync(pid_file) && readFileSync(pid_file, "utf8").endsWith("\n")
      )
      const background = Number(readFileSync(pid_file, "utf8"))
      expect(alive(background)).toBe(true)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(run)).toBe(0)
      const outs = tool_outputs(h)
      expect(outs[0]).toContain("[killed after 1s timeout]")
      expect(outs[0]).not.toContain("late")
      expect(alive(background)).toBe(false)
    })
  ))

it.effect("interrupting a running command kills its process group", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "sleep 30 & echo $! > bg.pid; sleep 30"
      const srv = new FakeChat([{ tool_calls: [["bash", { command }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      const pid_file = join(tmp_path, "work", "bg.pid")
      const run = yield* Effect.forkChild(run_agent(h, srv.client))
      yield* until(() => existsSync(pid_file) && readFileSync(pid_file, "utf8").endsWith("\n"))
      const background = Number(readFileSync(pid_file, "utf8"))
      expect(alive(background)).toBe(true)
      yield* Fiber.interrupt(run)
      expect(alive(background)).toBe(false)
      expect(srv.requests.length).toBe(1)
    })
  ))

it.effect("test_a_tool_that_raises_answers_the_model_instead_of_crashing", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([
        {
          tool_calls: [["bash", { command: "true" }], ["bash", { command: "true", timeout_s: "soon" }]]
        },
        { content: "ok" }
      ])
      const h = chat_session(tmp_path, srv.url)
      writeFileSync(join(tmp_path, "file"), "x")
      const cfg = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as Dict
      cfg.workdir = join(tmp_path, "file", "sub")
      writeFileSync(join(h, "config.json"), JSON.stringify(cfg))
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const outs = tool_outputs(h)
      const workdir = join(tmp_path, "file", "sub")
      expect(outs[0]).toBe(`bash: the tool call failed (NotADirectoryError: [Errno 20] Not a directory: '${workdir}')`)
      expect(outs[1]).toContain("timeout_s must be a number")
      expect(meta(h).status).toBe("done")
      expect(meta(h).crashes).toBe(0)
      expect(journal(h).filter((e) => e.kind === "tool_error").map((e) => e.error)).toEqual([outs[0]])
    })
  ))

it.effect("test_a_reply_without_a_tool_call_ends_a_headless_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([
        { tool_calls: [["bash", { command: "true" }]] },
        { content: "all done" },
        { content: "never asked" }
      ])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const m = meta(h)
      expect(m.status).toBe("done")
      expect(m.finish_summary).toBe("all done")
      expect(srv.requests.length).toBe(2)
    })
  ))

it.effect("test_a_reply_cut_off_by_the_output_limit_does_not_end_the_run", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const hits: Array<Dict> = []
      const client = chat_json([
        { message: { role: "assistant", content: "half a" }, finish_reason: "length" },
        { message: { role: "assistant", content: "whole answer" }, finish_reason: "stop" }
      ], hits)
      const h = chat_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* run_agent(h, client)).toBe(0)
      const m = meta(h)
      expect(hits.map((hit) => (hit.message as Dict).content)).toEqual(["half a", "whole answer"])
      expect(m.status).toBe("done")
      expect(m.finish_summary).toBe("whole answer")
    })
  ))

it.effect("test_view_image_is_no_longer_a_tool", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["view_image", { path: "img.png" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(tool_outputs(h)[0]).toBe("unknown tool view_image")
    })
  ))

it.effect("tool arguments that are not valid JSON are answered with the parse error Python gives", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const call = { id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\": \"ls" } }
      const client = chat_json([
        { message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" },
        { message: { role: "assistant", content: "ok" }, finish_reason: "stop" }
      ])
      const h = chat_session(tmp_path, "http://127.0.0.1:9")
      expect(yield* run_agent(h, client)).toBe(0)
      expect(tool_outputs(h)[0]).toBe(
        "bash: arguments are not valid JSON (Unterminated string starting at: line 1 column 13 (char 12))"
      )
      expect(existsSync(join(h, "log", "outputs", "t001_c1.txt"))).toBe(false)
    })
  ))

it.effect("a command killed by a signal reports minus the signal number", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeChat([{ tool_calls: [["bash", { command: "echo before; kill -9 $$" }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(tool_outputs(h)[0]).toMatch(/^before\n\[exit -9, \d+\.\ds\]$/)
      expect(journal(h).find((e) => e.kind === "tool_result")!.exit_code).toBe(-9)
    })
  ))

it.effect("an output over 4 MB is read as its first and last 2 MB", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const command = "head -c 4000010 /dev/zero | tr '\\0' a"
      const srv = new FakeChat([{ tool_calls: [["bash", { command }]] }, { content: "ok" }])
      const h = chat_session(tmp_path, srv.url)
      expect(yield* run_agent(h, srv.client)).toBe(0)
      const outfile = join(h, "log", "outputs", "t001_c1.txt")
      const marker = `\n…[${`$ ${command}\n`.length + 10} bytes omitted here; full output: ${outfile}]…\n`
      const result = journal(h).find((e) => e.kind === "tool_result")!
      expect(result.chars).toBe(4_000_000 - `$ ${command}\n`.length + [...marker].length)
      expect(tool_outputs(h)[0]).toContain(`chars truncated; full output: ${outfile}]`)
    })
  ))
