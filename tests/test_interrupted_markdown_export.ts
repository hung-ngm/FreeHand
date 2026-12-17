import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import MarkdownIt from "markdown-it"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"

describe("test_markdown_export_closes_a_command_that_never_received_a_result", () => {
  for (const continued of [false, true]) {
    it.live(`continued=${continued}`, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const saved = yield* session.create(tmp_path, { interactive: true })
          mkdirSync(join(saved, "log"), { recursive: true })
          mkdirSync(join(saved, ".state"), { recursive: true })
          writeFileSync(join(saved, ".state", "meta.json"), "{\"model_calls\": 1}")
          const entries: Array<object> = [
            { kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "sleep 10" }) }
          ]
          if (continued) entries.push({ kind: "interrupt" }, { kind: "assistant", text: "The command was stopped." })
          writeFileSync(join(saved, "log", "journal.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n"))
          const tokens = new MarkdownIt().parse(yield* session.export_markdown(saved), {})
          expect(tokens.filter((t) => t.type === "fence").map((t) => t.content)).toEqual(["$ sleep 10\n"])
          expect(tokens.some((t) => t.type === "inline" && t.content.includes("1 model calls"))).toBe(true)
          if (continued) {
            expect(tokens.some((t) => t.type === "inline" && t.content === "The command was stopped.")).toBe(true)
          }
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})
