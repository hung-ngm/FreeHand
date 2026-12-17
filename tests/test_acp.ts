import { describe, expect, it } from "@effect/vitest"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as EffectStdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as acp from "../src/freehand/acp.ts"
import * as control from "../src/freehand/control.ts"
import { type Dict, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { configure, ENV, http_server, Model, Peer, routed, signal, update_of, updates } from "./acp_fakes.ts"
import { alive, call, say } from "./fakes.ts"
import { cli_layer, type CliServices, in_tmp, run_cli } from "./headless.ts"
import { PYTHON, script, STDIO_SERVER } from "./mcp_fakes.ts"
import { wait_until } from "./web.ts"

const live = <A, E>(
  body: (tmp_path: string) => Effect.Effect<A, E, CliServices | Scope.Scope>,
  models: ReadonlyArray<Model> = [],
  env: Record<string, string> = {}
) =>
  in_tmp((root) =>
    Effect.flatMap(routed(...models), (client) => {
      const work = join(root, "work")
      mkdirSync(work)
      return Effect.scoped(body(work)).pipe(Effect.provide(cli_layer(root, client, { ...ENV, ...env })))
    }))

const text_of = (m: Dict): unknown => {
  const content = update_of(m).content
  return content !== null && typeof content === "object" && !Array.isArray(content) ? (content as Dict).text : undefined
}

const first_text = (request: Dict): string =>
  (((request.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!.text as string)

const tool_output = (request: Dict): string =>
  (request.input as Array<Dict>).find((i) => i.type === "function_call_output")!.output as string

const latest_user = (request: Dict): string =>
  (((request.input as Array<Dict>).filter((i) => i.role === "user").at(-1)!.content as Array<Dict>)[0]!.text as string)

it.live("test_initialize_validation_and_stdout", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const peer = yield* Peer.open()
      const early = yield* peer.response(yield* peer.send("session/new", { cwd: tmp_path, mcpServers: [] }))
      expect((early.error as Dict).code).toBe(-32600)
      const hello = yield* peer.initialize()
      expect(hello.protocolVersion).toBe(1)
      expect((hello.agentCapabilities as Dict).loadSession).toBe(true)
      expect((hello.agentCapabilities as Dict).mcpCapabilities).toEqual({ http: true, sse: false })
      expect(((yield* peer.response(yield* peer.send("not/a/method"))).error as Dict).code).toBe(-32601)
      for (const params of [{ cwd: ".", mcpServers: [] }, { cwd: tmp_path, mcpServers: [{}] }]) {
        expect(((yield* peer.response(yield* peer.send("session/new", params))).error as Dict).code).toBe(-32602)
      }
      const sid = yield* peer.new(tmp_path)
      const config = join(yield* session.sessions_dir, sid, "config.json")
      expect(existsSync(config)).toBe(true)
      expect(JSON.parse(readFileSync(config, "utf8")).project_instructions).toBe(false)
      yield* peer.close()
    })))

it.live("test_prompt_bash_stream_and_reload", () => {
  const srv = new Model([
    [call("bash", 1, { command: "printf acp-demo > result.txt; printf running" })],
    [say("Done ✓")],
    [say("Resumed")]
  ])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      expect((yield* peer.response(yield* peer.prompt(sid, "write a file"))).result).toEqual({ stopReason: "end_turn" })
      expect(readFileSync(join(tmp_path, "result.txt"), "utf8")).toBe("acp-demo")
      expect(updates(peer, "agent_message_chunk").map((u) => (u.content as Dict).text).join("")).toContain("Done ✓")
      const starts = updates(peer, "tool_call")
      const ends = updates(peer, "tool_call_update")
      expect(starts[0]!.kind).toBe("execute")
      expect([ends.at(-1)!.toolCallId, ends.at(-1)!.status]).toEqual([starts[0]!.toolCallId, "completed"])
      yield* peer.close()
      const resumed = yield* Peer.open()
      yield* resumed.initialize()
      yield* resumed.request("session/load", { sessionId: sid, cwd: tmp_path, mcpServers: [] })
      expect(updates(resumed, "user_message_chunk").length).toBeGreaterThan(0)
      expect(updates(resumed, "tool_call").length).toBeGreaterThan(0)
      expect(srv.requests.length).toBe(2)
      const reply = yield* resumed.response(yield* resumed.prompt(sid, "continue"))
      expect((reply.result as Dict).stopReason).toBe("end_turn")
      expect(srv.requests.length).toBe(3)
      yield* resumed.close()
    }), [srv])
})

it.live("test_cancel_running_command_and_continue", () => {
  const command = "echo $$ > command.pid; printf started; sleep 20; touch should-not-exist"
  const srv = new Model([[call("bash", 1, { command })], [say("Again")]])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      const rid = yield* peer.prompt(sid, "wait")
      yield* peer.until((m) => update_of(m).sessionUpdate === "tool_call")
      yield* peer.until((m) => {
        const content = update_of(m).content
        return Array.isArray(content) &&
          content.some((c) => ((c as Dict).content as Dict | undefined)?.text === "started")
      })
      const pid = Number(readFileSync(join(tmp_path, "command.pid"), "utf8"))
      expect(alive(pid)).toBe(true)
      const busy = yield* peer.response(yield* peer.prompt(sid, "must not steer"))
      expect(busy.error).toBeDefined()
      yield* peer.send("session/cancel", { sessionId: sid }, true)
      expect((yield* peer.response(rid)).result).toEqual({ stopReason: "cancelled" })
      expect(alive(pid)).toBe(false)
      expect(existsSync(join(tmp_path, "should-not-exist"))).toBe(false)
      expect(((yield* peer.response(yield* peer.prompt(sid, "continue"))).result as Dict).stopReason).toBe("end_turn")
      yield* peer.close()
    }), [srv])
})

it.live("test_session_mcp_stdio_is_real_private_and_literal", () => {
  const steps: Array<Array<Dict>> = []
  const srv = new Model(steps)
  return live((tmp_path) =>
    Effect.gen(function*() {
      const path = script(tmp_path, "mcp.py", STDIO_SERVER)
      const command = (yield* session.own_command) + " mcp call host echo '{\"text\": \"from ACP\"}'"
      steps.push([call("bash", 1, { command })], [say("Called host")])
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path, [
        { name: "host", command: PYTHON, args: [path], env: [{ name: "FAKE_TOKEN", value: "${LOCAL_VALUE}" }] }
      ])
      expect(((yield* peer.response(yield* peer.prompt(sid, "use host"))).result as Dict).stopReason).toBe("end_turn")
      expect(tool_output(srv.requests[1]!)).toContain("from ACP | roots: -32601 | token: ${LOCAL_VALUE}")
      const initial = first_text(srv.requests[0]!)
      expect(initial).toContain("\n- host\n")
      expect(initial).not.toContain("FAKE_TOKEN")
      expect((srv.requests[0]!.tools as Array<Dict>).map((t) => t.name)).toEqual(["bash"])
      const directory = join(yield* session.sessions_dir, sid)
      expect(readFileSync(join(directory, "config.json"), "utf8")).not.toContain("FAKE_TOKEN")
      expect(readFileSync(join(directory, ".state/acp-mcp.json"), "utf8")).not.toContain("FAKE_TOKEN")
      expect((yield* session.load_settings).mcp_servers).toBeUndefined()
      yield* peer.close()
      const result = yield* run_cli(["mcp", "tools", "host"], tmp_path).pipe(
        Effect.provide(cli_layer(dirname(tmp_path), srv.client, { ...ENV, FREEHAND_SESSION: directory }))
      )
      expect(result.rc).toBe(1)
      expect(result.err).toContain("reconnect")
    }), [srv], { LOCAL_VALUE: "must-not-expand" })
})

it.live("test_image_and_embedded_context_survive_reload", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
  const srv = new Model([[say("Saw context")]])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      let peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      const blocks = [
        { type: "image", mimeType: "image/png", data: png },
        { type: "resource", resource: { uri: "file:///demo.py", text: "print('demo')" } },
        { type: "resource_link", uri: "file:///reference.md", name: "reference" }
      ]
      yield* peer.request("session/prompt", { sessionId: sid, prompt: blocks })
      const parts = (srv.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>
      expect(parts.some((p) => p.type === "input_image")).toBe(true)
      expect(parts[0]!.text as string).toContain("print('demo')")
      expect(parts[0]!.text as string).toContain("file:///reference.md")
      yield* peer.close()
      peer = yield* Peer.open()
      yield* peer.initialize()
      yield* peer.request("session/load", { sessionId: sid, cwd: tmp_path, mcpServers: [] })
      expect(updates(peer, "user_message_chunk").some((u) => (u.content as Dict).data === png)).toBe(true)
      yield* peer.close()
    }), [srv])
})

it.live("test_load_refreshes_only_session_mcp_names", () => {
  const srv = new Model([[say("First")], [say("Second")], [say("Third")]])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const before = readFileSync(yield* session.settings_path)
      const spec = { name: "old", command: PYTHON, args: ["-c", "pass"], env: [] }
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path, [spec])
      yield* peer.response(yield* peer.prompt(sid, "one"))
      yield* peer.request("session/load", { sessionId: sid, cwd: tmp_path, mcpServers: [{ ...spec, name: "new" }] })
      yield* peer.response(yield* peer.prompt(sid, "two"))
      let latest = latest_user(srv.requests[1]!)
      expect(latest).toContain("\n- new\n")
      expect(latest).not.toContain("\n- old\n")
      expect(latest.endsWith("two")).toBe(true)
      yield* peer.request("session/load", { sessionId: sid, cwd: tmp_path, mcpServers: [] })
      yield* peer.response(yield* peer.prompt(sid, "three"))
      latest = latest_user(srv.requests[2]!)
      expect(latest).toContain("No MCP servers.")
      expect(latest.endsWith("three")).toBe(true)
      expect(readFileSync(yield* session.settings_path)).toEqual(before)
      yield* peer.close()
    }), [srv])
})

it.live("test_load_replays_a_history_longer_than_the_output_queue", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      yield* peer.close()
      const turns = 150
      const journal = join(yield* session.sessions_dir, sid, "log", "journal.jsonl")
      for (let n = 0; n < turns; n++) {
        appendFileSync(journal, JSON.stringify({ kind: "user", text: `question ${n}` }) + "\n")
        appendFileSync(journal, JSON.stringify({ kind: "assistant", text: `answer ${n}` }) + "\n")
      }
      const resumed = yield* Peer.open()
      yield* resumed.initialize()
      expect(yield* resumed.request("session/load", { sessionId: sid, cwd: tmp_path, mcpServers: [] })).toEqual({})
      const asked = updates(resumed, "user_message_chunk").map((u) => (u.content as Dict).text)
      const answered = updates(resumed, "agent_message_chunk").map((u) => (u.content as Dict).text)
      expect(asked).toEqual(Array.from({ length: turns }, (_, n) => `question ${n}`))
      expect(answered).toEqual(Array.from({ length: turns }, (_, n) => `answer ${n}`))
      yield* resumed.close()
    })))

it.live("test_prompt_rejects_bad_content_and_load_rejects_traversal", () =>
  live((tmp_path) =>
    Effect.gen(function*() {
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      const bad: Array<Array<Dict>> = [
        [],
        [{ type: "audio", data: "AA==", mimeType: "audio/wav" }],
        [{ type: "image", data: "not base64", mimeType: "image/png" }],
        [{ type: "text", text: 1 }],
        [{ type: "resource", resource: {} }]
      ]
      for (const blocks of bad) {
        const reply = yield* peer.response(yield* peer.send("session/prompt", { sessionId: sid, prompt: blocks }))
        expect((reply.error as Dict).code).toBe(-32602)
      }
      for (const name of ["../elsewhere", "..", "/tmp", "not-found"]) {
        const reply = yield* peer.response(
          yield* peer.send("session/load", { sessionId: name, cwd: tmp_path, mcpServers: [] })
        )
        expect((reply.error as Dict).code).toBe(-32602)
      }
      const params = { sessionId: sid, cwd: "/tmp", mcpServers: [] }
      const reply = yield* peer.response(yield* peer.send("session/load", params))
      expect((reply.error as Dict).code).toBe(-32602)
      expect(((yield* peer.response(yield* peer.prompt(sid, "no credentials"))).error as Dict).code).toBe(-32000)
      yield* peer.close()
    })))

it.live("test_cancel_model_wait_and_stream_then_continue", () => {
  const srv = new Model([[say("partial")], [say("complete")]])
  const [release, released] = signal()
  srv.holds.set(0, released)
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      const rid = yield* peer.prompt(sid, "stream")
      yield* peer.until((m) => text_of(m) === "partial")
      yield* peer.send("session/cancel", { sessionId: sid }, true)
      expect(((yield* peer.response(rid)).result as Dict).stopReason).toBe("cancelled")
      yield* Deferred.succeed(release, undefined)
      expect(((yield* peer.response(yield* peer.prompt(sid, "again"))).result as Dict).stopReason).toBe("end_turn")
      yield* peer.close()
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))), [srv])
})

it.live("test_eof_during_a_command_stops_it", () => {
  const srv = new Model([[call("bash", 1, { command: "sleep 20; touch should-not-exist" })]])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      yield* peer.prompt(sid, "wait")
      yield* peer.until((m) => update_of(m).sessionUpdate === "tool_call")
      yield* peer.close()
      expect(existsSync(join(tmp_path, "should-not-exist"))).toBe(false)
    }), [srv])
})

it.live("test_two_prompts_run_concurrently_with_distinct_cwds_and_mcp", () => {
  const steps_left: Array<Array<Dict>> = []
  const steps_right: Array<Array<Dict>> = []
  const left = new Model(steps_left, 10)
  const right = new Model(steps_right, 11)
  const [both, arrived] = signal()
  let count = 0
  const barrier = Effect.andThen(Effect.sync(() => {
    count += 1
    if (count === 2) Effect.runSync(Deferred.succeed(both, undefined))
  }), Effect.promise(() => arrived))
  left.gates.set(0, barrier)
  right.gates.set(0, barrier)
  return live((tmp_path) =>
    Effect.gen(function*() {
      const client = [process.execPath, join(import.meta.dirname, "acp_mcp_call.ts")].map(session.shlex_quote).join(" ")
      const command = client + " host echo \"{}\"; pwd > cwd.txt"
      steps_left.push([call("bash", 1, { command })], [say("left finished")])
      steps_right.push([call("bash", 1, { command })], [say("right finished")])
      const a = join(tmp_path, "left")
      const b = join(tmp_path, "right")
      mkdirSync(a)
      mkdirSync(b)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const one = yield* http_server("left-only")
      const two = yield* http_server("right-only")
      yield* configure(left)
      const sid1 = yield* peer.new(a, [one.spec])
      yield* configure(right)
      const sid2 = yield* peer.new(b, [two.spec])
      const pending = new Set([yield* peer.prompt(sid1, "left"), yield* peer.prompt(sid2, "right")])
      while (pending.size) {
        const msg = yield* peer.until((m) => pending.has(m.id as number), 30)
        expect((msg.result as Dict).stopReason).toBe("end_turn")
        pending.delete(msg.id as number)
      }
      for (const [provider, word, folder] of [[left, "left-only", a], [right, "right-only", b]] as const) {
        expect(tool_output(provider.requests[1]!)).toContain(word)
        expect(readFileSync(join(folder, "cwd.txt"), "utf8").trim()).toBe(folder)
      }
      const sids = new Set(
        peer.seen.filter((m) => m.method === "session/update").map((m) => (m.params as Dict).sessionId)
      )
      expect(sids).toEqual(new Set([sid1, sid2]))
      yield* peer.close()
    }), [left, right])
})

it.live("test_bad_json_notifications_and_large_frame", () =>
  live(() =>
    Effect.gen(function*() {
      const peer = yield* Peer.open()
      yield* peer.write("{bad json}\n[]\n")
      expect((yield* peer.until((m) => (m.error as Dict | undefined)?.code === -32700)).id).toBeNull()
      expect((yield* peer.until((m) => (m.error as Dict | undefined)?.code === -32600)).id).toBeNull()
      yield* peer.initialize()
      yield* peer.send("unknown/notification", null, true)
      yield* peer.send("session/cancel", { sessionId: "not-found" }, true)
      const before = peer.seen.length
      expect(((yield* peer.response(yield* peer.send("unknown/request"))).error as Dict).code).toBe(-32601)
      expect(peer.seen.length).toBe(before + 1)
      yield* peer.write(new Uint8Array(16 * 1024 * 1024 + 1).fill(0x20))
      expect((yield* peer.until((m) => (m.error as Dict | undefined)?.code === -32600)).id).toBeNull()
      yield* peer.close()
    })))

it.live("test_cancel_while_waiting_for_model_response", () => {
  const srv = new Model([[say("late")], [say("continued")]])
  const [entered, arrived] = signal()
  const [release, released] = signal()
  srv.gates.set(0, Effect.andThen(Deferred.succeed(entered, undefined), Effect.promise(() => released)))
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const peer = yield* Peer.open()
      yield* peer.initialize()
      const sid = yield* peer.new(tmp_path)
      const rid = yield* peer.prompt(sid, "wait for model")
      yield* Effect.promise(() => arrived)
      yield* peer.send("session/cancel", { sessionId: sid }, true)
      expect(((yield* peer.response(rid)).result as Dict).stopReason).toBe("cancelled")
      yield* Deferred.succeed(release, undefined)
      expect(((yield* peer.response(yield* peer.prompt(sid, "continue"))).result as Dict).stopReason).toBe("end_turn")
      yield* peer.close()
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))), [srv])
})

const never_read = (stdin: Stream.Stream<Uint8Array>) =>
  EffectStdio.make({
    args: Effect.succeed([]),
    stdin,
    stdout: () => Sink.forEach(() => Effect.never),
    stderr: () => Sink.drain
  })

it.live("test_a_client_that_does_not_read_stdout_cannot_hold_the_agent_open", () =>
  live(() =>
    Effect.gen(function*() {
      const payload = utf8_encode("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"unknown\"}\n".repeat(2000))
      const stdin = Stream.concat(Stream.make(payload), Stream.never)
      const exit = yield* acp.run().pipe(
        Effect.provideService(EffectStdio.Stdio, never_read(stdin)),
        Effect.provideService(acp.Stall, 0.3),
        Effect.timeoutOption("4 seconds")
      )
      expect(exit).toEqual(Option.some(0))
    })))

it.live("test_a_prompt_another_process_took_first_is_reported_as_not_sent", () => {
  const srv = new Model([[say("sent the second time")]])
  return live((tmp_path) =>
    Effect.gen(function*() {
      yield* configure(srv)
      const out: Array<Dict> = []
      const server = new acp.Server((m) => Effect.sync(() => out.push(m)))
      const ask = (rid: number, method: string, params: Dict) =>
        Effect.gen(function*() {
          yield* server.receive(utf8_encode(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params })))
          yield* wait_until(() => out.some((m) => m.id === rid), 10)
          return out.find((m) => m.id === rid)!
        })
      yield* Effect.gen(function*() {
        yield* ask(1, "initialize", { protocolVersion: 1, clientCapabilities: {} })
        const sid = ((yield* ask(2, "session/new", { cwd: tmp_path, mcpServers: [] })).result as Dict)
          .sessionId as string
        const ctl = server.sessions.get(sid)!.ctl
        const work = ctl.work.bind(ctl)
        const owner = join(ctl.dir, ".state", "session.pid")
        ctl.work = (text, images) =>
          Effect.gen(function*() {
            ctl.work = work
            writeFileSync(owner, `${process.ppid}\n`)
            yield* work(text, images)
            rmSync(owner, { force: true })
          })
        const prompt = { sessionId: sid, prompt: [{ type: "text", text: "never recorded" }] }
        const error = (yield* ask(3, "session/prompt", prompt)).error as Dict
        expect(error.code).toBe(-32000)
        expect(error.message as string).toContain("not sent")
        expect(srv.requests).toEqual([])
        expect((yield* control.history(ctl.dir)).filter((e) => e.type === "user")).toEqual([])
        yield* wait_until(() => !ctl.busy, 5)
        expect((yield* ask(4, "session/prompt", prompt)).result).toEqual({ stopReason: "end_turn" })
        expect((yield* control.history(ctl.dir)).filter((e) => e.type === "user").map((e) => e.text))
          .toEqual(["never recorded"])
      }).pipe(Effect.ensuring(server.close()))
    }), [srv])
})

it.live("test_a_sender_waiting_for_room_is_released_when_the_client_stops_reading", () =>
  Effect.scoped(Effect.gen(function*() {
    const wire = yield* acp.Stdio.make().pipe(
      Effect.provideService(EffectStdio.Stdio, never_read(Stream.never)),
      Effect.provideService(acp.Stall, 0.3)
    )
    const sender = yield* Effect.forkChild(Effect.forEach(
      Array.from({ length: 1000 }, (_, n) => n),
      (n) => wire.send({ n, text: "x".repeat(1000) }),
      { discard: true }
    ))
    const finished = yield* Effect.timeoutOption(Fiber.await(sender), "3 seconds")
    expect(Option.isSome(finished)).toBe(true)
    expect(wire.is_stopped).toBe(true)
    yield* wire.done()
  })))

describe("test_retry_notice_separates_repeated_partial_text_without_echoing_errors", () => {
  for (const event of ["retry", "transport_fallback"]) {
    it.effect(event, () =>
      Effect.gen(function*() {
        const messages: Array<Dict> = []
        const ctl = { dir: "/tmp/session", listeners: [] as Array<control.Listener> }
        const conv = yield* acp.Conversation.make(
          ctl as unknown as control.Controller,
          null,
          (m) => Effect.sync(() => messages.push(m))
        )
        conv.active = true
        yield* conv.event({ type: "text", delta: "partial" })
        yield* conv.event({ type: event, error: "private-provider-credential", message: "private-provider-credential" })
        yield* conv.event({ type: "text", delta: "replacement" })
        const text = messages.map((m) => (((m.params as Dict).update as Dict).content as Dict).text as string).join("")
        expect(text.toLowerCase()).toContain("retry")
        expect(text).not.toContain("private-provider-credential")
        expect(text.startsWith("partial")).toBe(true)
        expect(text.endsWith("replacement")).toBe(true)
      }))
  }
})

