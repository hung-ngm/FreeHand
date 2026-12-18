import { describe, expect, it } from "@effect/vitest"
import * as cli from "../src/freehand/cli.ts"

describe("test_the_first_word_that_is_no_command_is_the_message", () => {
  const cases: Array<[Array<string>, Array<string>, string | null]> = [
    [["fix it"], [], "fix it"],
    [["--model", "m", "fix it"], ["--model", "m"], "fix it"],
    [["-c", "go on"], ["-c"], "go on"],
    [["sessions", "--all"], ["sessions", "--all"], null],
    [["--resume", "2026"], ["--resume", "2026"], null],
    [["-p", "task"], ["-p", "task"], null]
  ]
  for (const [argv, rest, first] of cases) {
    it(argv.join(" "), () => {
      expect(cli.first_message(argv, new Set(["sessions", "login", "web"]))).toEqual([rest, first])
    })
  }
})
