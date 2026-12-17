import { expect, it } from "@effect/vitest"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as exporter from "../src/freehand/export.ts"
import { Agent } from "../src/freehand/runtime/agent.ts"
import { dumps } from "../src/freehand/runtime/pycompat.ts"
import * as inputs from "../src/freehand/inputs.ts"
import * as session from "../src/freehand/session.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { keys } from "./repl_driver.ts"

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 32 }, () => 0)])

const text_console = (width: number) => {
  const out = { text: "" }
  return [new tui.TextConsole((t) => {
    out.text += t
  }, width), out] as const
}

const interactive = (tmp_path: string) =>
  Effect.gen(function*() {
    const d = yield* session.create(tmp_path, { interactive: true })
    return yield* ui.Interactive.make(d, tmp_path, { console: text_console(100)[0] })
  })

it.live("test_pasted_text_and_images_become_placeholders_that_expand_when_sent", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      writeFileSync(join(tmp_path, "shot.png"), PNG)
      const app = yield* interactive(tmp_path)
      const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")
      const token = yield* app.on_paste(long)
      expect(token).toBe("[Pasted text #1 +30 lines] ")
      expect(yield* app.on_paste("short paste")).toBe("short paste")
      expect(yield* app.on_paste(`'${join(tmp_path, "shot.png")}'`)).toBe("[Image #1] ")
      app.images.set(2, ["clipboard", PNG])
      const { text, images, labels, problems } = yield* app.compose(
        `look ${token}and [Image #1] [Image #2] [Image #9]`)
      expect(text.startsWith("look line 0\n")).toBe(true)
      expect(text).toContain("line 29")
      expect(text).toContain("[Image #1]")
      expect(images.map(([label]) => label)).toEqual(["shot.png", "clipboard"])
      expect(problems).toEqual([])
      expect(labels[0]!.startsWith("[Image #1] shot.png")).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_clipboard_image_on_macos", () =>
  in_tmp((tmp_path) => {
    const darwin = (write: boolean) =>
      Effect.provideService(inputs.Native, {
        platform: "darwin",
        wslpath: () => Effect.succeed(null),
        capture: (argv) =>
          Effect.sync(() => {
            const target = /POSIX file "(.*?)"/.exec(argv[2] ?? "")
            if (write && argv[0] === "osascript" && argv[2]!.includes("PNGf") && target) writeFileSync(target[1]!, PNG)
            return { code: 0, stdout: new Uint8Array() }
          })
      })
    return Effect.gen(function*() {
      expect(Buffer.from((yield* inputs.clipboard_image.pipe(darwin(true)))!)).toEqual(Buffer.from(PNG))
      expect(yield* inputs.clipboard_image.pipe(darwin(false))).toBeNull()
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  }))

it("test_replies_have_no_padding_around_them", () => {
  const [c, out] = text_console(60)
  const r = new ui.Renderer(c)
  r.write("Intro.\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n", "text")
  r.close_line()
  const lines = out.text.split("\n")
  expect(lines[0]).toBe(" ├─ Intro.")
  for (const line of lines) expect(line).toBe(line.replace(/\s+$/, ""))
  expect(out.text).not.toContain("\n\n\n")
})

it.live("test_html_export_has_messages_commands_output_and_images", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([
      [say("Let me check."), call("bash", 1, { command: "echo from-the-command" })],
      [say("All **good**.")]
    ])
    return Effect.scoped(Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      yield* session.save_setting("session_titles", "off")
      const d = yield* session.create(tmp_path, { interactive: true })
      const app = yield* ui.Interactive.make(d, tmp_path, { console: text_console(100)[0] })
      yield* app.send("what is <here>?", [["clipboard", PNG]])
      const page = yield* exporter.export_html(d)
      expect(page.startsWith("<!doctype html>")).toBe(true)
      expect(page).toContain("what is &lt;here&gt;?")
      expect(page).toContain("Let me check.")
      expect(page).toContain("<strong>good</strong>")
      expect(page).toContain("echo from-the-command")
      expect(page.split("<code>")[0]).not.toContain("from-the-command\n")
      expect(page).toMatch(/<pre class="out">from-the-command<\/pre>/)
      expect(page).toContain("data:image/png;base64,")
      expect(page).toContain("Model calls")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_replay_keeps_long_replies_and_pasted_context_tags", () =>
  in_tmp((tmp_path) => {
    const long_reply = "很长的回答。".repeat(400)
    const pasted = "这啥\n{\"input\": \"<context>x</context>\\n\\n本机有个项目\"}"
    const srv = new FakeResponses([[say(long_reply)], [say("ok")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const d = yield* session.create(tmp_path, { interactive: true })
      const agent = yield* Agent.make(d)
      yield* agent.start()
      yield* agent.submit("first")
      yield* agent.submit(pasted)
      const entries = yield* exporter.timeline(d)
      expect(entries.filter((e) => e.kind === "assistant").map((e) => e.text)[0]).toBe(long_reply)
      expect(entries.filter((e) => e.kind === "user").map((e) => e.text).at(-1)).toBe(pasted)
      const old = dumps({ kind: "tool_call", tool: "finish", args: dumps({ summary: long_reply }).slice(0, 3000), ts: 0,
        turn: 1 })
      writeFileSync(join(d, "log", "journal.jsonl"), old + "\n")
      writeFileSync(join(d, "transcript.json"), dumps({ items: [{ type: "function_call", call_id: "c1", name: "finish",
        arguments: dumps({ summary: long_reply }) }] }))
      const restored = (yield* exporter.timeline(d)).filter((e) => e.kind === "finish")[0]!
      expect(restored.summary).toBe(long_reply)
      expect(restored.partial).toBeFalsy()
      writeFileSync(join(d, "transcript.json"), "{\"items\": []}")
      const cut = (yield* exporter.timeline(d)).filter((e) => e.kind === "finish")[0]!
      expect(cut.partial).toBeTruthy()
      expect(long_reply.startsWith(cut.summary as string)).toBe(true)
      expect((cut.summary as string).length).toBeGreaterThan(400)
      const [c, out] = text_console(100)
      yield* new ui.Renderer(c).replay(cut)
      expect(out.text).toContain("not kept in the log")
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

const pick = (raw: string, rows: ReadonlyArray<readonly [string, string]>, options: tui.SelectOptions = {}) => {
  let picked: tui.Picked | undefined
  keys(new tui.Select("Pick", rows, options, (p) => {
    picked ??= p
  }), raw)
  return picked
}

it("test_select_moves_with_arrows_filters_by_typing_and_cancels", () => {
  const rows = [["one", "a"], ["two", "b"], ["three", "c"]] as const
  expect(pick("\x1b[B\r", rows)).toBe(1)
  expect(pick("\x1b[B\x1b[B\x1b[B\x1b[A\r", rows)).toBe(1)
  expect(pick("thr\r", rows)).toBe(2)
  expect(pick("\x1b", rows)).toBe(null)
  expect(pick("\r", rows, { initial: 2 })).toBe(2)
})
