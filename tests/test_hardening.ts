import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as shellenv from "../src/freehand/runtime/shellenv.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, make_session } from "./fakes.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-hardening-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it("test_shell_environment_policy_filtering", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/tmp/u",
    OPENAI_API_KEY: "sk-1",
    MY_TOKEN: "t",
    AWS_SECRET_ACCESS_KEY: "s",
    NORMAL_VAR: "ok"
  }
  expect(shellenv.filter_env(base, null)).toEqual(base)
  const scrubbed = shellenv.filter_env(base, { inherit: "all", ignore_default_excludes: false })
  expect(Object.keys(scrubbed)).toContain("NORMAL_VAR")
  expect(Object.keys(scrubbed)).toContain("PATH")
  expect(Object.keys(scrubbed).filter((k) => ["OPENAI_API_KEY", "MY_TOKEN", "AWS_SECRET_ACCESS_KEY"].includes(k)))
    .toEqual([])
  const core = shellenv.filter_env(base, { inherit: "core", exclude: ["HOME"], set: { CUSTOM: "1" } })
  expect(core).toEqual({ PATH: "/usr/bin", CUSTOM: "1" })
  const only = shellenv.filter_env(base, { inherit: "all", include_only: ["NORMAL_*"] })
  expect(only).toEqual({ NORMAL_VAR: "ok" })
})

it.effect("test_tool_bash_validates_timeout_bounds", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const h = make_session(tmp_path, "http://127.0.0.1:1")
      const agent = yield* runtime.Agent.make(h)
      yield* agent.start()
      for (const [timeout_s, k] of [[0, 1], [-5, 2], [999999, 3]] as const) {
        expect(yield* agent.tool_bash({ command: "echo hi", timeout_s }, k)).toContain("between 1 and 86400")
      }
    }).pipe(Effect.provide(agent_layer(join(tmp_path, "session"), new FakeChat([]).client)))
  ))
