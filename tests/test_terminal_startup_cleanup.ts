import { expect, it } from "@effect/vitest"
import { join } from "node:path"

it("test_failed_terminal_setup_closes_both_pty_descriptors", () => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dirname, "terminal_descriptors.ts")], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  })
  expect(run.exitCode).toBe(0)
  const counted = JSON.parse(run.stdout.toString()) as { refused: boolean; before: number; after: number }
  expect(counted.refused).toBe(true)
  expect(counted.after).toBeLessThanOrEqual(counted.before)
})
