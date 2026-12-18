import { describe, expect, it } from "@effect/vitest"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as session from "../src/freehand/session.ts"
import { call, FakeResponses, say, serving } from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"
import { started, wait_until } from "./repl_driver.ts"

const posts_only = (fake: FakeResponses) => ({
  url: fake.url,
  respond: (request: HttpClientRequest.HttpClientRequest, url: URL) =>
    request.method === "GET" ? new Response("Unsupported method ('GET')", { status: 501 }) : fake.respond(request, url)
})

const pid_written = (tmp_path: string) => {
  const path = join(tmp_path, "pid")
  return existsSync(path) && readFileSync(path, "utf8").trim() !== ""
}

describe("test_cli_renders_cjk_markdown_and_survives_resize_across_terminal_widths", () => {
  for (const width of [50, 80, 140]) {
    it.live(`width=${width}`, () =>
      in_tmp((tmp_path) => {
        const srv = new FakeResponses([[say(
          "你好，**世界** 🚀\n\n| 列一 | 列二 |\n|---|---|\n| 中文 | value |\n\n" +
            "```python\ndef add(a, b):\n    return a + b\n```\n"
        )]])
        return Effect.scoped(Effect.gen(function*() {
          const drv = yield* started(tmp_path, srv.url)
          Object.assign(drv.app.c, { width })
          yield* drv.turn("请用中文回复")
          Object.assign(drv.app.c, { width: width < 100 ? 110 : 55 })
          drv.send("/status\r")
          yield* wait_until(() => drv.out.includes("Model"), "/status after resize")
          drv.send("/help\r")
          yield* wait_until(() => drv.out.includes("Conversation"), "/help after resize")
          expect(yield* drv.quit()).toBe(0)
          expect(drv.out).toContain("你好")
          expect(drv.out).toContain("return a + b")
          expect(drv.out).not.toContain("Traceback")
        })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
      }))
  }
})

it.live("test_cli_rapid_interrupt_during_running_command_stays_clean", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([
      [call("bash", 1, { command: "echo $$ > pid; sleep 30" })],
      [say("Recovered cleanly.")]
    ])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      drv.send("run sleep\r")
      yield* wait_until(() => pid_written(tmp_path), "sleep process to start")
      drv.send("\x1b")
      yield* Effect.sleep("50 millis")
      drv.send("\x03")
      yield* drv.wait_idle()
      yield* drv.turn("are you still working?")
      expect(yield* drv.quit()).toBe(0)
      expect(drv.out).toContain("Recovered cleanly.")
      expect(drv.out).not.toContain("Traceback")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_trace_finds_headless_session_in_cwd_and_check_keeps_toplevel_flags", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("headless-done")]])
    const srv2 = new FakeResponses([[say("ok")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      yield* session.save_setting("api_key_env", "CUSTOM_CHECK_KEY")
      yield* session.set_trust(tmp_path, true)
      expect((yield* run_cli(["-p", "say hi"], tmp_path)).rc).toBe(0)
      const traced = yield* run_cli(["trace", "--verify"], tmp_path)
      expect(traced.rc).toBe(0)
      expect(/verified|ok|request/.test(traced.out.toLowerCase())).toBe(true)
      const checked = yield* run_cli([
        "--provider",
        "openai-responses",
        "--api-base",
        srv2.url,
        "--api-key-env",
        "CUSTOM_CHECK_KEY",
        "--model",
        "gpt-6-astra",
        "check"
      ], tmp_path)
      expect(checked.out + checked.err).not.toContain("Not signed in")
      expect(checked.out + checked.err).toContain(srv2.url)
      expect([0, 1]).toContain(checked.rc)
    }).pipe(Effect.provide(cli_layer(tmp_path, serving(posts_only(srv), posts_only(srv2)), { CUSTOM_CHECK_KEY: "sk-test" })))
  }))
