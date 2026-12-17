import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as style from "./style.ts"

const ESC = "\\u001b"
const REPORT = new RegExp(`^(?:${ESC}\\[\\?997;([0-9;]*)n|${ESC}\\]11;([^\\u0007${ESC}]*)(?:\\u0007|${ESC}\\\\))$`)
const CAPABILITY = new RegExp(`^${ESC}\\[\\?2031;[0-9;]*\\$y$`)
const PARTIAL = new RegExp(
  `^(?:${ESC}\\[\\?997;[0-9;]*|${ESC}\\[\\?2031;[0-9;]*\\$?|${ESC}\\]11;[^\\u0007${ESC}]*${ESC}?)$`
)
const STARTS = ["\x1b[?997;", "\x1b[?2031;", "\x1b]11;"]
const SCHEMES: Readonly<Record<string, string>> = { "1": "dark", "2": "light" }

const partial = (text: string): boolean =>
  text.length <= 256 && (STARTS.some((start) => text.startsWith(start)) ? PARTIAL.test(text)
    : text.length >= 3 && STARTS.some((start) => start.startsWith(text)))

export class TerminalTheme {
  readonly write: ((text: string) => void) | null
  readonly changed: (name: string) => void
  auto = false
  pending = ""
  readonly answered = Deferred.makeUnsafe<void>()

  constructor(write: ((text: string) => void) | null, changed: (name: string) => void) {
    this.write = write
    this.changed = changed
  }

  set_auto(on: boolean): void {
    this.auto = on
  }

  refresh(): void {
    this.write?.("\x1b]11;?\x1b\\")
  }

  report(sequence: string): boolean {
    const held = this.pending + sequence
    this.pending = ""
    const match = REPORT.exec(held)
    if (!match) {
      if (partial(held)) {
        this.pending = held
        return true
      }
      return held !== sequence && CAPABILITY.test(held)
    }
    const [, scheme, background] = match
    const name = background !== undefined ? style.background_theme(background) : SCHEMES[scheme ?? ""] ?? null
    if (name !== null && this.auto) {
      this.changed(name)
      Deferred.doneUnsafe(this.answered, Effect.void)
    }
    return true
  }

  close(): void {
    this.set_auto(false)
  }
}
