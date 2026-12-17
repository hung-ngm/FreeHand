import { readdirSync } from "node:fs"
import { isatty } from "node:tty"
import { Terminal } from "../src/freehand/terminals.ts"

const open_terminal_descriptors = () =>
  readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").filter((name) => isatty(Number(name)))
    .length

const start_in_a_missing_folder = () => {
  try {
    new Terminal("/nonexistent/freehand-terminal", "session")
  } catch {
    return true
  }
  return false
}

const refused = [start_in_a_missing_folder()]
const before = open_terminal_descriptors()
for (let i = 0; i < 20; i++) refused.push(start_in_a_missing_folder())
console.log(JSON.stringify({ refused: refused.every(Boolean), before, after: open_terminal_descriptors() }))
