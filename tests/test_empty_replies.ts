import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, clocked, FakeResponses, make_session, meta, say, transcript } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-empty-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const UPSTREAMS = [
  ["chat-null", {}],
  ["chat-space", { content: " \n\t" }],
  ["chat-thinking", { reasoning: "Still thinking." }],
  ["chat-json", ["json", {}]]
] as const
const FINAL = { content: "Finished." }
const TOOL = { tool_calls: [["bash", { command: "echo checked" }]] } as const
const CONFIG = { provider: "openai-chat", model: "gw-gemini-4-carbon" }

const ran = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (!Exit.isSuccess(exit)) throw new Error("the agent failed")
  return exit.value
}

const agent_for = (tmp_path: string, srv: FakeChat, config: Dict) => {
  const h = make_session(tmp_path, srv.url, { auth: "none", ...config })
  return [h, agent_layer(h, srv.client)] as const
}

const context = (request: Dict) => JSON.parse(dumps(request.messages)) as unknown

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Dict)

it.effect("test_empty_reply_after_a_tool_retries_the_same_context_and_keeps_usage", () =>
  Effect.forEach(UPSTREAMS, ([, empty]) =>
    temporary((tmp_path) => {
      const srv = new FakeChat([TOOL, empty, FINAL])
      const [h, layer] = agent_for(tmp_path, srv, CONFIG)
      return Effect.gen(function*() {
        const [exit] = yield* clocked(Effect.flatMap(runtime.Agent.make(h), (agent) => agent.run()))
        expect(ran(exit)).toBe(0)
        expect(srv.requests.length).toBe(3)
        expect(context(srv.requests[1]!)).toEqual(context(srv.requests[2]!))
        const saved = meta(h)
        expect(saved.status).toBe("done")
        expect(saved.finish_summary).toBe("Finished.")
        expect(saved.bash_calls).toBe(1)
        expect(saved.model_calls).toBe(3)
        const records = journal(h)
        const calls = records.filter((e) => e.kind === "model_call")
        expect(saved.output_tokens).toBe(calls.reduce((total, e) => total + (e.output_tokens as number), 0))
        expect(records.filter((e) => e.kind === "assistant").map((e) => e.text)).toEqual(["Finished."])
      }).pipe(Effect.provide(layer))
    }), { discard: true }))

describe("test_three_empty_replies_fail_instead_of_reporting_success", () => {
  for (const [upstream, empty] of UPSTREAMS) {
    for (const interactive of [false, true]) {
      it.effect(`${upstream} interactive=${interactive}`, () =>
        temporary((tmp_path) => {
          const srv = new FakeChat([TOOL, empty, empty, empty, FINAL])
          const [h, layer] = agent_for(tmp_path, srv, CONFIG)
          return Effect.gen(function*() {
            const agent = yield* runtime.Agent.make(h)
            if (interactive) {
              yield* agent.start()
              const [exit] = yield* clocked(agent.submit("check this"))
              const [status, summary] = ran(exit)
              expect(status).toBe("error")
              expect(summary).toContain("no final answer")
            } else {
              const [exit] = yield* clocked(agent.run())
              expect(ran(exit)).toBe(1)
            }
            expect(srv.requests.length).toBe(4)
            expect(context(srv.requests[1]!)).toEqual(context(srv.requests[2]!))
            expect(context(srv.requests[2]!)).toEqual(context(srv.requests[3]!))
            const saved = meta(h)
            expect(saved.status).toBe("error")
            expect(saved.finish_summary).toContain("3 consecutive responses")
            expect(saved.bash_calls).toBe(1)
            expect(saved.model_calls).toBe(4)
            expect(JSON.stringify(transcript(h))).not.toContain("Finished.")
          }).pipe(Effect.provide(layer))
      }))
    }
  }
})

it.effect("test_another_tool_resets_the_empty_reply_count", () =>
  temporary((tmp_path) => {
    const srv = new FakeChat([{}, {}, TOOL, {}, {}, FINAL])
    const [h, layer] = agent_for(tmp_path, srv, { provider: "openai-chat" })
    return Effect.gen(function*() {
      const [exit] = yield* clocked(Effect.flatMap(runtime.Agent.make(h), (agent) => agent.run()))
      expect(ran(exit)).toBe(0)
      expect(srv.requests.length).toBe(6)
      expect(meta(h).bash_calls).toBe(1)
      expect(meta(h).finish_summary).toBe("Finished.")
    }).pipe(Effect.provide(layer))
  }))

it.effect("test_an_empty_response_keeps_a_message_delivered_mid_call", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:9", { auth: "none" })
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      const sent: Array<Array<Dict>> = []
      agent.call_model = () =>
        Effect.gen(function*() {
          sent.push([...agent.items])
          if (sent.length === 1) {
            yield* agent.queue_message("also check this")
            return {
              status: "completed",
              _steered: ["also check this"],
              output: [agent.provider.user([{ type: "input_text", text: "also check this" }])]
            }
          }
          return { status: "completed", output: [say("Finished.")] }
        })
      const [exit] = yield* clocked(agent.submit("check this"))
      expect(ran(exit)).toEqual(["replied", "Finished."])
      const delivered = sent[1]!.filter((item) => dumps(item).includes("also check this"))
      expect(delivered.length === 1 && delivered[0]!.role === "user").toBe(true)
      expect(agent.take_inbox()).toEqual([])
    }).pipe(Effect.provide(agent_layer(h, new FakeChat([]).client)))
  }))

const REFUSALS = ["responses", "chat-json", "chat-stream", "chat-filter-json", "chat-filter-stream"] as const

const refusing = (kind: (typeof REFUSALS)[number], requests: Array<Dict>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {})
      const finish = kind.includes("filter") ? "content_filter" : "stop"
      const delta = kind.includes("filter") ? {} : { refusal: "Declined." }
      const body = kind.endsWith("json")
        ? dumps({ choices: [{ finish_reason: finish, message: { role: "assistant", content: null, ...delta } }] })
        : `data: ${dumps({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`
      const type = kind.endsWith("json") ? "application/json" : "text/event-stream"
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200, headers: { "Content-Type": type } }))
    })
  )

it.effect("test_explicit_refusals_are_not_retried_as_empty_replies", () =>
  Effect.forEach(REFUSALS, (kind) =>
    temporary((tmp_path) => {
      const refused = { ...say(""), content: [{ type: "refusal", refusal: "Declined." }] }
      const chat_requests: Array<Dict> = []
      const srv = kind === "responses" ? new FakeResponses([[refused]]) : null
      const client = srv === null ? refusing(kind, chat_requests) : srv.client
      const provider = kind === "responses" ? "openai-responses" : "openai-chat"
      const h = make_session(tmp_path, srv === null ? "http://127.0.0.1:9" : srv.url, { auth: "none", provider })
      return Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(h)
        yield* agent.start()
        const [status, summary] = yield* agent.submit("check this")
        expect((srv === null ? chat_requests : srv.requests).length).toBe(1)
        expect(status).toBe("stopped_refusal")
        expect(summary).toContain("declined")
        expect(meta(h).status).toBe("stopped_refusal")
      }).pipe(Effect.provide(agent_layer(h, client)))
    })))
