import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as runtime from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { agent_layer, call, FakeResponses, make_session, run_agent, say, transcript } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-trust-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const outputs = (h: string) => transcript(h).filter((i) => i.type === "function_call_output").map((i) => i.output)

it.effect("test_the_tool_is_bash_with_a_command_description_and_timeout", () =>
  temporary((tmp_path) => {
    const bash = runtime.tool_specs("root")[0]!
    const properties = (bash.parameters as Dict).properties as Dict
    expect(Object.keys(properties).sort()).toEqual(["command", "description", "timeout_s"])
    expect(runtime.tool_specs("root")).toEqual(runtime.TOOLS)
    const h = make_session(tmp_path, "http://127.0.0.1:1", { sandbox: "workspace-write", approval: "on-request" })
    const srv = new FakeResponses([])
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.load_config()
      expect(agent.tools).toEqual(runtime.tool_specs(agent.user))
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_commands_run_with_the_persons_permissions", () =>
  temporary((tmp_path) => {
    mkdirSync(join(tmp_path, "work", ".git"), { recursive: true })
    const srv = new FakeResponses([
      [call("bash", 1, {
        command: "echo hook > .git/hook && echo written",
        sandbox_permissions: "require_escalated",
        justification: "?"
      })],
      [say("done")]
    ])
    const h = make_session(tmp_path, srv.url, { sandbox: "read-only" })
    return Effect.gen(function*() {
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(readFileSync(join(tmp_path, "work", ".git", "hook"), "utf8")).toBe("hook\n")
      expect(String(outputs(h)[0]).startsWith("written\n[exit 0")).toBe(true)
      expect(runtime.invalid_arguments("bash", { command: "ls", sandbox_permissions: "anything" })).toBe(null)
    })
  }))
