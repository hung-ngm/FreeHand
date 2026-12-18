import { parseKeypress } from "@opentui/core"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as cli from "../src/freehand/cli.ts"
import * as session from "../src/freehand/session.ts"
import * as tui from "../src/freehand/tui.ts"
import * as ui from "../src/freehand/ui.ts"

export const wait_until = (cond: () => boolean, what = "condition", timeout = 20_000): Effect.Effect<void> =>
  Effect.gen(function*() {
    const end = Date.now() + timeout
    while (!cond()) {
      if (Date.now() > end) return yield* Effect.die(new Error(`timed out waiting for ${what}`))
      yield* Effect.sleep("20 millis")
    }
  })

const ESC = "\\u001b"
const SEQUENCES = new RegExp(
  `${ESC}\\[200~([\\s\\S]*?)${ESC}\\[201~|${ESC}\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)|` +
    `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}O.|${ESC}(?!${ESC})[\\s\\S]|[\\s\\S]`,
  "gu"
)

export interface Keyed {
  press(key: tui.Key): void
  paste(text: string): void
}

export const keys = (area: Keyed, raw: string, report: (sequence: string) => boolean = () => false): void => {
  for (const m of raw.matchAll(SEQUENCES)) {
    if (m[1] !== undefined) {
      area.paste(m[1])
      continue
    }
    if (report(m[0])) continue
    const k = parseKeypress(m[0])
    if (k) area.press({ name: k.name, ctrl: k.ctrl, meta: k.meta || k.option, shift: k.shift, sequence: k.sequence })
  }
}

export class Driver {
  readonly app: ui.Interactive
  readonly buffer: { text: string }
  fiber: Fiber.Fiber<number> | null = null

  constructor(app: ui.Interactive, buffer: { text: string }) {
    this.app = app
    this.buffer = buffer
  }

  static make(
    session_dir: string,
    cwd: string,
    width = 120,
    options: {
      readonly prompt?: boolean
      readonly sign_in?: ui.SignIn
      readonly write?: (text: string) => void
    } = {}
  ): Effect.Effect<Driver, never, ui.InteractiveServices | Scope.Scope> {
    return Effect.gen(function*() {
      const buffer = { text: "" }
      const console = new tui.TextConsole((text) => {
        buffer.text += text
      }, width)
      const app = yield* ui.Interactive.make(session_dir, cwd, {
        console,
        sign_in: options.sign_in ?? cli.sign_in,
        write: options.write ?? null
      })
      const drv = new Driver(app, buffer)
      drv.fiber = yield* Effect.forkScoped(app.run({ refresh: () => {} }))
      const fiber = drv.fiber
      if (options.prompt === false) return drv
      yield* wait_until(() => app.reading || fiber.pollUnsafe() !== undefined, "the prompt")
      if (!app.reading) yield* Effect.die(new Error(`the terminal stopped with ${yield* Fiber.join(fiber)}`))
      return drv
    })
  }

  asked(title: string): Effect.Effect<void> {
    return wait_until(() => this.app.asking === title, `the question ${JSON.stringify(title)}`)
  }

  back(): Effect.Effect<void> {
    return wait_until(() => this.app.asking === null && this.app.reading, "the input")
  }

  said(text: string): Effect.Effect<void> {
    return wait_until(() => this.out.includes(text), `${JSON.stringify(text)} on screen`)
  }

  get out(): string {
    return this.buffer.text
  }

  get input(): tui.InputBuffer {
    return this.app.area.buffer
  }

  send(raw: string): void {
    keys(this.app.area, raw, (sequence) => this.app.terminal_theme.report(sequence))
  }

  turn(text: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      const started = this.app.turns_started
      this.send(text + "\r")
      yield* wait_until(() => this.app.turns_started > started, "the turn to start")
      yield* this.wait_idle()
    })
  }

  wait_idle(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      yield* wait_until(() => !this.app.busy, "idle")
      yield* wait_until(() => this.app.reading, "the prompt to return")
    })
  }

  quit(): Effect.Effect<number> {
    return Effect.gen({ self: this }, function*() {
      this.send("\x04")
      return yield* Fiber.join(this.fiber!)
    })
  }
}

export const started = (
  tmp_path: string,
  url: string,
  settings: Dict = {},
  overrides: Dict = {}
): Effect.Effect<Driver, never, ui.InteractiveServices | Scope.Scope> =>
  Effect.gen(function*() {
    for (const [key, value] of Object.entries({ api_base: url, session_titles: "off", ...settings })) {
      yield* session.save_setting(key, value).pipe(Effect.orDie)
    }
    return yield* Driver.make(yield* session.create(tmp_path, { interactive: true, overrides }), tmp_path)
  })
