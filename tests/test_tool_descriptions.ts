import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import { doing } from "../src/freehand/control.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import { tool_specs } from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeAnthropic, FakeChat, text, tool_use } from "./fake_providers.ts"
import { agent_layer, call, FakeResponses, make_session, say } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-descriptions-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

interface Fake {
  readonly url: string
  readonly requests: Array<Dict>
  readonly client: HttpClient.HttpClient
}

it("test_tool_protocol_always_requires_description_and_returns_fresh_specs", () => {
  const specs = tool_specs("someone")
  const params = specs[0]!.parameters as Dict
  const properties = params.properties as Dict
  expect(new Set(Object.keys(properties))).toEqual(new Set(["command", "timeout_s", "description"]))
  expect(params.required).toEqual(["command", "description"])
  const description = properties.description as Dict
  expect(description.type).toBe("string")
  const guidance = ["active voice", "person's language", "Do not echo", "5–10", "pipes", "Discard all local changes"]
  for (const words of guidance) expect(description.description).toContain(words)
  delete properties.description
  const required = params.required as Array<string>
  required.splice(required.indexOf("description"), 1)
  expect((tool_specs("someone")[0]!.parameters as Dict).required).toEqual(["command", "description"])
})

const fake = (provider: string, args: Dict): Fake => {
  if (provider === "openai-responses") {
    return new FakeResponses([[call("bash", 1, args)], [say("Done")], [call("bash", 1, args)], [say("Done")]])
  }
  if (provider === "openai-chat") {
    const script = [{ tool_calls: [["bash", args] as const] }, { content: "Done" }]
    return new FakeChat([...script, ...script])
  }
  return new FakeAnthropic([[tool_use("bash", 1, args)], [text("Done")], [tool_use("bash", 1, args)], [text("Done")]])
}

describe("test_descriptions_survive_all_providers_and_progress_toggle_without_extra_requests", () => {
  for (const provider of ["openai-responses", "openai-chat", "anthropic"]) {
    for (const enabled of [false, true]) {
      it.effect(`${provider} enabled=${enabled}`, () =>
        temporary((tmp_path) => {
          const args = { command: "printf actual-output", description: "检查回归测试" }
          const srv = fake(provider, args)
          const h = make_session(tmp_path, srv.url, { provider, status_line: false, progress_updates: enabled })
          return Effect.gen(function*() {
            const a = yield* runtime.Agent.make(h)
            a.log_to_stderr = false
            yield* a.start()
            a.credentials = () => Effect.succeed(["test-key", "api_key"] as const)
            const seen: Array<readonly [string, Dict]> = []
            a.observer = (kind, data) => {
              seen.push([kind, data])
            }
            expect(yield* a.submit("check")).toEqual(["replied", "Done"])
            expect(srv.requests.length).toBe(2)
            a.cfg.progress_updates = !enabled
            yield* a.load_prompt()
            expect(a.tools).toEqual(tool_specs(a.user))
            expect(yield* a.submit("check again")).toEqual(["replied", "Done"])
            expect(srv.requests.length).toBe(4)
            for (const request of srv.requests) {
              const first = (request.tools as Array<Dict>)[0]!
              const tool = (first.function ?? first) as Dict
              const schema = (tool.parameters ?? tool.input_schema) as Dict
              expect(schema.required).toEqual(["command", "description"])
              expect(((schema.properties as Dict).description as Dict).type).toBe("string")
            }
            expect(seen.find(([k]) => k === "tool_start")![1].args).toEqual(args)
            expect(seen.find(([k]) => k === "tool_end")![1].result).toContain("actual-output")
          }).pipe(Effect.provide(agent_layer(h, srv.client)))
        }))
    }
  }
})

it("test_activity_prefers_a_bounded_plain_text_description_and_keeps_command_fallback", () => {
  const args: Dict = { command: "  pytest -q\nmore" }
  const event: Dict = { type: "tool_start", name: "bash", args }
  expect(doing(event, null)).toEqual({ kind: "command", text: "pytest -q" })
  for (const value of [null, {}, 5, "  "]) {
    args.description = value
    expect(doing(event, null)!.text).toBe("pytest -q")
  }
  args.description = "  检查\n 回归测试 "
  expect(doing(event, null)!.text).toBe("检查 回归测试")
  args.description = "x".repeat(500)
  expect(Array.from(String(doing(event, null)!.text)).length).toBe(120)
})
