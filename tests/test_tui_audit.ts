import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as tui from "../src/freehand/tui.ts"
import { FakeResponses, fetch_client, say, send_json, send_sse, serve, stream_events } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { Driver, started, wait_until } from "./repl_driver.ts"

const PASTE = (body: string) => "\x1b[200~" + body + "\x1b[201~"

const sent_text = (srv: FakeResponses, n = 0) =>
  String((((srv.requests[n]!.input as Array<Dict>).at(-1)!.content as Array<Dict>)[0]!).text)

const with_model = <A, E>(
  script: Array<Array<Dict>>,
  body: (drv: Driver, srv: FakeResponses, tmp_path: string) => Effect.Effect<A, E, any>,
  settings: Dict = {},
  env: Record<string, string> = {}
) =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses(script)
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url, settings)
      return yield* body(drv, srv, tmp_path)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client, env)))
  })

describe("test_killing_part_of_a_paste_removes_the_whole_token_and_yanks_it_intact", () => {
  for (const keys of ["\x17", "\x01\x04", "\x1b[D".repeat(10) + "\x1bd"]) {
    it.live(JSON.stringify(keys), () =>
      with_model([[say("received")]], (drv, srv) =>
        Effect.gen(function*() {
          const body = Array.from({ length: 30 }, (_, i) => `重要内容第${i}行`).join("\n")
          drv.send(PASTE(body))
          yield* wait_until(() => drv.input.text === "[Pasted text #1 +30 lines] ")
          drv.send(keys)
          yield* wait_until(() => !drv.input.text.trim())
          if (keys === "\x17") {
            drv.send("\x19")
            yield* wait_until(() => drv.input.text.includes("[Pasted text #1 +30 lines]"))
            yield* drv.turn("")
            expect(JSON.stringify(srv.requests.at(-1)!.input).replaceAll("\\n", "\n")).toContain(body)
          }
          drv.send("\x03")
          expect(yield* drv.quit()).toBe(0)
        })))
  }
})

it.live("test_typing_inside_a_collapsed_paste_preserves_the_original_and_the_new_text", () =>
  with_model([[say("received")]], (drv, srv) =>
    Effect.gen(function*() {
      const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")
      drv.send(PASTE(body))
      yield* wait_until(() => drv.input.text.includes("[Pasted text"))
      drv.send("\x1b[D".repeat(10) + "additional")
      yield* wait_until(() => drv.input.text === "[Pasted text #1 +30 lines]additional ")
      yield* drv.turn("")
      const sent = sent_text(srv)
      expect(sent).toContain(body + "additional")
      expect(sent).not.toContain("[Pasted text")
      expect(yield* drv.quit()).toBe(0)
    })))

it.live("test_editor_receives_the_pasted_body_to_edit_not_its_placeholder", () =>
  with_model([[say("received")]], (drv, srv) =>
    Effect.gen(function*() {
      const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")
      drv.send(PASTE(body))
      yield* wait_until(() => drv.input.text.includes("[Pasted text"))
      drv.send("\x07")
      yield* wait_until(() => drv.input.text === body + " EDITED", "the edited message")
      yield* drv.turn("")
      expect(sent_text(srv).endsWith(body + " EDITED")).toBe(true)
      expect(yield* drv.quit()).toBe(0)
    }), {}, { VISUAL: `sh -c 'printf EDITED >> "$0"'` }))

it("test_image_tokens_and_multiple_pastes_stay_whole_under_document_edits", () => {
  const text = "[Pasted text #1 +30 lines] [Image #1] [Pasted text #2 +40 lines]"
  const buffer = new tui.InputBuffer(text, text.length)
  expect(buffer.delete_before_cursor(4)).toBe("[Pasted text #2 +40 lines]")
  expect(buffer.text).toBe("[Pasted text #1 +30 lines] [Image #1] ")
  const start = buffer.text.indexOf("Image")
  buffer.set_document(buffer.text.slice(0, start) + buffer.text.slice(start + 1), start)
  expect(buffer.text).toBe("[Pasted text #1 +30 lines]  ")
})

it("test_removing_the_first_token_preserves_the_next_and_undo_redo_restore_complete_documents", () => {
  const text = "[Image #1] [Image #2]"
  const buffer = new tui.InputBuffer(text, 0)
  buffer.save_to_undo_stack()
  expect(buffer.delete(1)).toBe("[Image #1]")
  expect(buffer.text).toBe(" [Image #2]")
  buffer.undo()
  expect(buffer.text).toBe(text)
  buffer.redo()
  expect(buffer.text).toBe(" [Image #2]")
})

it("test_cutting_a_partial_selection_copies_the_whole_token_for_yank", () => {
  const buffer = new tui.InputBuffer("[Image #1] [Image #2]", 5)
  buffer.selection = 1
  expect(buffer.cut_selection().text).toBe("[Image #1]")
  expect(buffer.text).toBe(" [Image #2]")
})

it.live("test_returning_a_paste_before_a_pasted_draft_preserves_both_placeholders", () =>
  with_model([], (drv) =>
    Effect.gen(function*() {
      const first = (yield* drv.app.on_paste("first\n".repeat(30))).trimEnd()
      const second = (yield* drv.app.on_paste("second\n".repeat(30))).trimEnd()
      drv.send(second)
      yield* wait_until(() => drv.input.text === second)
      drv.app.area.give_back(first)
      yield* wait_until(() => drv.input.text === first + "\n\n" + second)
      expect((yield* drv.app.compose(drv.input.text)).text).toBe("first\n".repeat(30) + "\n\n" + "second\n".repeat(30))
      drv.send("\x03")
      expect(yield* drv.quit()).toBe(0)
    })))

describe("test_vi_word_delete_and_put_preserve_a_paste_and_the_next_token", () => {
  for (const keys of ["dw", "\"adw"]) {
    it.live(keys, () =>
      with_model([], (drv) =>
        Effect.gen(function*() {
          const token = (yield* drv.app.on_paste("pasted line\n".repeat(30))).trimEnd()
          const other = (yield* drv.app.on_paste("other line\n".repeat(30))).trimEnd()
          drv.send(token + " " + other)
          yield* wait_until(() => drv.input.text === token + " " + other)
          drv.send("\x1b")
          yield* wait_until(() => drv.app.area.vi_mode === "navigation")
          drv.send("0" + keys)
          yield* wait_until(() => drv.input.text === " " + other)
          drv.send(keys.startsWith("\"") ? "\"ap" : "p")
          yield* wait_until(() => drv.input.text === " " + token + other)
          drv.send("\x03")
          yield* wait_until(() => !drv.input.text)
          expect(yield* drv.quit()).toBe(0)
        }), { editor_mode: "vim" }))
  }
})

describe("test_unknown_commands_with_arguments_stay_in_the_input_and_do_not_call_the_model", () => {
  for (const text of ["/quitt now", "/modle gpt", "/notreal\nargument"]) {
    it.live(JSON.stringify(text), () =>
      with_model([], (drv, srv) =>
        Effect.gen(function*() {
          drv.send(PASTE(text) + "\r")
          yield* wait_until(() => drv.out.includes("No command ") && drv.input.text === text)
          expect(srv.requests).toEqual([])
          expect(drv.app.turns_started).toBe(0)
          drv.send("\x03")
          expect(yield* drv.quit()).toBe(0)
        })))
  }
})

describe("test_a_leading_space_sends_literal_text_and_absolute_paths_remain_messages", () => {
  for (const text of [" /quit", " /review something", " /unknown arg", " !printf ignored",
    "/usr/local/bin is not on my PATH"]) {
    it.live(JSON.stringify(text), () =>
      with_model([[say("literal")]], (drv, srv) =>
        Effect.gen(function*() {
          yield* drv.turn(text)
          expect(sent_text(srv).endsWith(text)).toBe(true)
          expect(drv.app.reading).toBe(true)
          expect(drv.app.turns_started).toBe(1)
          expect(yield* drv.quit()).toBe(0)
        })))
  }
})

describe("test_a_failed_request_returns_all_pending_messages_before_the_draft_and_clears_the_inbox", () => {
  for (const status of [401, 500]) for (const picker of [false, true]) {
    it.live(`status=${status}-picker=${picker}`, () =>
      in_tmp((tmp_path) =>
        Effect.scoped(Effect.gen(function*() {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const requests: Array<Dict> = []
          const server = yield* serve(async (request) => {
            requests.push(await request.json() as Dict)
            if (requests.length === 1) {
              Deferred.doneUnsafe(entered, Exit.void)
              await Effect.runPromise(Deferred.await(release).pipe(Effect.timeoutOption("10 seconds")))
              return send_json(status, { error: { message: "test failure" } })
            }
            return send_sse(stream_events({
              id: "recovered", status: "completed", model: "fake", output: [say("recovered")], usage: {}
            }))
          })
          const client = yield* fetch_client
          yield* Effect.gen(function*() {
            const drv = yield* started(tmp_path, `http://127.0.0.1:${server.port}`, {},
              { request_max_retries: 0, stream_max_retries: 0 })
            drv.send("INITIAL\r")
            yield* Deferred.await(entered)
            drv.send("first followup\r")
            yield* wait_until(() => JSON.stringify(drv.app.queued) === JSON.stringify(["first followup"]))
            drv.send("second followup\r")
            yield* wait_until(() => drv.app.queued.length === 2)
            expect(drv.app.queued).toEqual(["first followup", "second followup"])
            if (picker) {
              drv.send("/theme\r")
              yield* wait_until(() => drv.app.asking === "Theme")
            } else {
              drv.send("draft")
              yield* wait_until(() => drv.input.text === "draft")
            }
            Deferred.doneUnsafe(release, Exit.void)
            if (picker) {
              yield* wait_until(() => !drv.app.busy)
              drv.send("\x1b")
            }
            yield* drv.wait_idle()
            const expected = "first followup\n\nsecond followup" + (picker ? "" : "\n\ndraft")
            yield* wait_until(() => drv.input.text === expected, "the input", 3000)
            expect(drv.app.queued).toEqual([])
            expect(drv.app.agent.take_inbox()).toEqual([])
            expect(drv.out).toContain("back in the input")
            drv.send("\x03")
            yield* wait_until(() => drv.input.text === "")
            yield* drv.turn("RECOVER")
            expect(requests.length).toBe(2)
            expect(JSON.stringify(requests.at(-1)!.input)).not.toContain("followup")
            expect(yield* drv.quit()).toBe(0)
          }).pipe(Effect.ensuring(Deferred.done(release, Exit.void)), Effect.provide(cli_layer(tmp_path, client)))
        }))))
  }
})

it("test_small_picker_keeps_the_selected_choice_and_cancel_hint_visible", () => {
  const rows = [["Continue with ChatGPT", "Open a browser and finish signing in"],
    ["Paste an OpenAI API key", "Kept locally, never shown"],
    ["Paste an Anthropic API key", "Use Claude models"],
    ["Another service or gateway", "Configure the URL and credential"]] as const
  for (let selected = 0; selected < rows.length; selected++) {
    const body = tui.picker_body("Set up Freehand", rows, rows.map((_, i) => i), selected, 40, {
      subtitle: "Choose how to reach a model service from this terminal.",
      hint: "↑↓ move · enter select · esc cancel",
      height: 10
    }).map(tui.plain).join("\n")
    expect(body.split("\n").length).toBeLessThanOrEqual(10)
    expect(body).toContain("❯ " + rows[selected]![0])
    expect(body).toContain("esc cancel")
  }
})
