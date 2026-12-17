import { expect, it } from "@effect/vitest"
import { readdirSync } from "node:fs"
import { Terminal } from "../src/freehand/terminals.ts"

const open_descriptors = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length

const start_in_a_missing_folder = () => {
  expect(() => new Terminal("/nonexistent/freehand-terminal", "session")).toThrow()
}

it("test_failed_terminal_setup_closes_both_pty_descriptors", () => {
  start_in_a_missing_folder()
  const before = open_descriptors()
  for (let i = 0; i < 20; i++) start_in_a_missing_folder()
  expect(open_descriptors()).toBeLessThanOrEqual(before)
})
