import { describe, expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"
import { contents, nested_turn } from "./repositories.ts"
import { live_project as live } from "./web.ts"

describe("test_terminal_reports_the_protected_repository_without_exiting", () => {
  for (const action of ["undo", "rewind"] as const) {
    live(action, (s) =>
      Effect.gen(function*() {
        const c = yield* nested_turn(s)
        const output = { text: "" }
        const console = new tui.TextConsole((text) => {
          output.text += text
        }, 160)
        const app = yield* ui.Interactive.make(c.dir, c.cwd, { console })
        const choices = action === "undo" ? [1] : [0, 0]
        app.select = () => Effect.succeed(choices.shift()!)
        const time = (yield* app.snaps.entries())[0]!.time
        yield* app.save_messages((yield* app.messages()).map((record) => ({ ...(record as Dict), time })))
        const before = contents(c.cwd)
        const entries = yield* app.snaps.entries()
        const transcript = [...app.agent.items]
        const messages = yield* app.messages()
        const notes = [...app.agent.notes]
        yield* app[action]()
        const text = output.text.split(/\s+/).filter(Boolean).join(" ")
        expect(text).toContain("nested Git repository at tools/helper")
        expect(text).toContain("No files were changed; checkpoints were kept")
        expect(text).not.toContain("Undone:")
        expect(text).not.toContain("Rewound to before")
        expect(contents(c.cwd)).toEqual(before)
        expect(yield* app.snaps.entries()).toEqual(entries)
        expect(app.agent.items).toEqual(transcript)
        expect(yield* app.messages()).toEqual(messages)
        expect(app.agent.notes).toEqual(notes)
        expect(app.agent.meta.model_calls).toBe(0)
      }))
  }
})
