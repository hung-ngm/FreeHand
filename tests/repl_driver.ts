import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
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

export class Driver {
  readonly app: ui.Interactive
  readonly inputs: Queue.Queue<string | null>
  readonly buffer: { text: string }
  fiber: Fiber.Fiber<number> | null = null
  reading = false

  constructor(app: ui.Interactive, inputs: Queue.Queue<string | null>, buffer: { text: string }) {
    this.app = app
    this.inputs = inputs
    this.buffer = buffer
  }

  static make(
    session_dir: string,
    cwd: string,
    width = 120
  ): Effect.Effect<Driver, never, ui.InteractiveServices | Scope.Scope> {
    return Effect.gen(function*() {
      const buffer = { text: "" }
      const console = new tui.TextConsole((text) => {
        buffer.text += text
      }, width)
      const app = yield* ui.Interactive.make(session_dir, cwd, { console })
      const inputs = yield* Queue.unbounded<string | null>()
      const drv = new Driver(app, inputs, buffer)
      const prompt: ui.Prompt = {
        read: () =>
          Effect.gen(function*() {
            drv.reading = true
            const got = yield* Queue.take(inputs)
            drv.reading = false
            return got
          }),
        refresh: () => {},
        flash: () => {}
      }
      drv.fiber = yield* Effect.forkScoped(app.run(prompt))
      yield* wait_until(() => drv.reading, "the prompt")
      return drv
    })
  }

  get out(): string {
    return this.buffer.text
  }

  send(keys: string): void {
    if (keys === "\x04") Queue.offerUnsafe(this.inputs, null)
    else for (const line of keys.split("\r").slice(0, -1)) Queue.offerUnsafe(this.inputs, line)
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
      yield* wait_until(() => this.reading, "the prompt to return")
    })
  }

  quit(): Effect.Effect<number> {
    return Effect.gen({ self: this }, function*() {
      this.send("\x04")
      return yield* Fiber.join(this.fiber!)
    })
  }
}
