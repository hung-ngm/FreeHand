import { expect, it } from "@effect/vitest"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as calltrace from "../src/freehand/runtime/calltrace.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import {
  agent_layer,
  call,
  FakeResponses,
  make_session,
  run_agent,
  say,
  send_json,
  send_sse,
  stream_events
} from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-calltrace-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const reading = Layer.merge(BunFileSystem.layer, Digest.layerWebCrypto)

const reply = (k: number, output: ReadonlyArray<Dict>): Dict => ({
  id: `resp${k}`,
  status: "completed",
  model: "fake",
  output: [{ type: "reasoning", id: `rs${k}`, summary: [], encrypted_content: `enc${k}` }, ...output],
  usage: {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 5 }
  }
})

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) =>
    JSON.parse(line) as Dict
  )

it.effect("test_requests_are_rebuilt_exactly_failures_kept_and_edits_name_what_they_cut", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const sent: Array<Uint8Array> = []
      const edit = "python3 -c \"import json,sys; p=sys.argv[1]; d=json.load(open(p)); d['items']=d['items'][:1]; " +
        "json.dump(d, open(p, 'w'))\" "
      const h = make_session(tmp_path, "http://127.0.0.1:9")
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          sent.push(request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array())
          const k = sent.length
          const respond = (response: Response) => HttpClientResponse.fromWeb(request, response)
          if (k === 1) {
            return respond(send_json(503, { error: { message: "overloaded, try again" } }, { "Retry-After": "0" }))
          }
          const out = k === 2 || k === 3
            ? [{
              type: "function_call",
              id: `fc${k}`,
              call_id: `c${k}`,
              name: "bash",
              arguments: dumps({ command: k === 2 ? "echo hello" : edit + join(h, "transcript.json") })
            }]
            : [say("done " + "很长".repeat(3000))]
          return respond(send_sse(stream_events(reply(k, out))))
        })
      )
      expect(yield* run_agent(h, client)).toBe(0)

      const files = readdirSync(h, { recursive: true }).map((path) => basename(String(path)))
      expect(files.filter((name) => name === "blobs.jsonl" || name === "requests.jsonl")).toEqual([])
      const r = yield* calltrace.Reader.open(calltrace.trace_dir(h))
      expect([...r.requests.keys()].sort()).toEqual([1, 2, 3, 4])
      expect(sent.length).toBe(4)
      for (const n of r.requests.keys()) {
        expect(yield* r.check(n)).toBe(true)
        expect(dumps(r.body(n))).toBe(new TextDecoder().decode(sent[n - 1]))
      }
      const first = r.responses.get(1)![0]!
      expect([first.ok, first.status, String(first.error).includes("overloaded")]).toEqual([false, 503, true])
      expect(r.requests.get(2)!.keep).toBe(r.requests.get(2)!.items)
      expect(r.requests.get(2)!.add).toEqual([])
      const output = r.output(4)!
      expect(((output[1] as Dict).content as Array<Dict>)[0]!.text).toBe("done " + "很长".repeat(3000))
      expect(r.edits.length).toBe(1)
      const ed = r.edits[0]!
      expect(ed.after).toEqual((r.requests.get(4)!.list as Array<string>).slice(0, 1))
      expect((ed.removed as Array<string>).length).toBeGreaterThan(3)
      expect(ed.added).toEqual([])
      expect((ed.removed as Array<string>).every((x) => r.blobs.has(x))).toBe(true)
      expect(journal(h).find((e) => e.kind === "model_call")!.request).toBe(2)
    }).pipe(Effect.provide(reading))
  ))

it.effect("an interrupted call is recorded as cancelled after the reasoning summary it streamed", () =>
  temporary((tmp_path) => {
    const h = make_session(tmp_path, "http://127.0.0.1:9")
    const events = [
      { type: "response.reasoning_summary_text.delta", delta: "**Reading the tests**" },
      { type: "response.reasoning_summary_part.done" }
    ]
    const body = utf8_encode(events.map((ev) => `data: ${dumps(ev)}\n\n`).join(""))
    const client = HttpClient.make((request) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(
          request,
          new Response(new ReadableStream({ start: (stream) => stream.enqueue(body) }), {
            headers: { "Content-Type": "text/event-stream" }
          })
        )
      )
    )
    return Effect.gen(function*() {
      const agent = yield* Effect.tap(runtime.Agent.make(h), (a) => a.start())
      const summarised = yield* Deferred.make<void>()
      agent.stream_listener = (kind) => {
        if (kind === "response.reasoning_summary_part.done") Deferred.doneUnsafe(summarised, Effect.void)
      }
      const turn = yield* Effect.forkChild(agent.submit("think it over"))
      yield* Deferred.await(summarised)
      yield* Fiber.interrupt(turn)
      const exit = yield* Fiber.await(turn)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      const lines = readFileSync(join(calltrace.trace_dir(h), "requests.jsonl"), "utf8").trim().split("\n")
      const records = lines.map((line) => JSON.parse(line) as Dict)
      expect(records.map((rec) => [rec.n, rec.kind])).toEqual([[1, "request"], [1, "summary"], [1, "response"]])
      expect(records[1]!.text).toBe("**Reading the tests**")
      const { ts: _ts, latency_s: _latency, ...outcome } = records[2]!
      expect(outcome).toEqual({ n: 1, kind: "response", ok: false, error_type: "Cancelled", status: null, code: null,
        error: "" })
    }).pipe(Effect.provide(agent_layer(h, client)))
  }))

it.live("test_the_trace_command_lists_rebuilds_and_verifies", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[call("bash", 1, { command: "echo hi" })], [say("ok")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: true })
      const agent = yield* runtime.Agent.make(d)
      yield* agent.start()
      yield* agent.submit("say hi")
      const listed = yield* run_cli(["trace", basename(d)], tmp_path)
      expect(listed.rc).toBe(0)
      expect(listed.out).toContain("2 requests (0 failed)")
      expect(listed.out).toContain("ok · 1,000 in")
      expect(calltrace.trace_dir(d)).toBe(join(dirname(yield* session.sessions_dir), "trace", basename(d)))
      expect(existsSync(join(d, "log", "trace"))).toBe(false)
      const verified = yield* run_cli(["trace", basename(d), "--verify"], tmp_path)
      expect(verified.rc).toBe(0)
      expect(verified.out).toContain("2 of 2 requests rebuild exactly")
      const second = yield* run_cli(["trace", basename(d), "--request", "2"], tmp_path)
      expect(second.rc).toBe(0)
      expect(JSON.parse(second.out)).toEqual(srv.requests[1])
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_removing_a_session_removes_its_trace", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const d = yield* session.create(tmp_path, { interactive: true })
      yield* (yield* calltrace.Trace.open(calltrace.trace_dir(d))).put({ x: 1 })
      expect((yield* run_cli(["sessions", "rm", basename(d), "-y"], tmp_path)).rc).toBe(0)
      expect(existsSync(d)).toBe(false)
      expect(existsSync(calltrace.trace_dir(d))).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
