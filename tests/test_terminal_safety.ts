import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { Driver, wait_until } from "./repl_driver.ts"

const CLEAR = "\x1b[2J"
const CLIPBOARD = "\x1b]52;c;cGFzdGVk\x1b\\"
const HYPERLINK = "\x1b]8;;https://evil.example\x1b\\"

it("test_clean_keeps_text_newlines_and_tabs_but_no_terminal_sequences", () => {
  expect(ui.clean(`a${CLEAR}b${CLIPBOARD}c${HYPERLINK}link\x1b]8;;\x1b\\`)).toBe("abclink")
  expect(ui.clean("one\ntwo\tthree")).toBe("one\ntwo\tthree")
})

it.live("test_escapes_in_a_reply_and_a_command_are_shown_as_text", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([
      [call("bash", 1, { command: "printf '\\033[2J\\033]52;c;cGFzdGVk\\033\\\\\\n'" })],
      [say(`A ${CLEAR}reply ${HYPERLINK}link`)]
    ])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const drv = yield* Driver.make(yield* session.create(tmp_path, { interactive: true }), tmp_path)
      yield* drv.turn("run it")
      yield* wait_until(() => drv.out.includes("reply") && drv.out.includes("link"), "the reply")
      expect(yield* drv.quit()).toBe(0)
      expect(drv.out).not.toContain("\x1b")
      expect(drv.out).toContain("reply")
      expect(drv.out).toContain("link")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))
