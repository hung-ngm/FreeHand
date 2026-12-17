import { OpenTui, OpenTuiCommand, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Command, Subscription, UiSchema } from "effect/ui"
import type { Dict } from "./runtime/pycompat.ts"
import * as style from "./style.ts"
import * as tui from "./tui.ts"
import * as ui from "./ui.ts"

export const SCROLLBACK_LINES = 5000
const INPUT_ROWS = 12
const BOLD = 1
const DIM = 2
const ITALIC = 4
const UNDERLINE = 8
const STRIKE = 128

const Msg = UiSchema.TaggedEnum({
  Tick: {},
  Typed: { value: Schema.String },
  Submit: { value: Schema.String },
  Prefill: { value: Schema.String },
  Resize: { width: Schema.Number, height: Schema.Number },
  Key: { name: Schema.String, ctrl: Schema.Boolean },
  Quit: {}
})
type Msg = typeof Msg.Type

const Model = Schema.Struct({
  frame: Schema.Number,
  draft: Schema.String,
  width: Schema.Number,
  height: Schema.Number
})

const sgr = (look: style.Look): string => {
  const codes: Array<string> = []
  if (look.bold) codes.push("1")
  if (look.dim) codes.push("2")
  if (look.italic) codes.push("3")
  if (look.underline) codes.push("4")
  if (look.strike) codes.push("9")
  const rgb = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).join(";")
  if (look.fg?.startsWith("#")) codes.push("38;2;" + rgb(look.fg))
  if (look.bg?.startsWith("#")) codes.push("48;2;" + rgb(look.bg))
  return codes.length ? `\x1b[${codes.join(";")}m` : ""
}

export const ansi = (line: tui.Line, p: style.Palette): string =>
  line.map(([name, text]) => {
    const start = sgr(style.look(name, p))
    return start ? start + text + "\x1b[0m" : text
  }).join("")

const attributes = (look: style.Look): number =>
  (look.bold ? BOLD : 0) | (look.dim ? DIM : 0) | (look.italic ? ITALIC : 0) | (look.underline ? UNDERLINE : 0) |
  (look.strike ? STRIKE : 0)

class Screen {
  readonly app: ui.Interactive
  readonly log: tui.ScreenLog
  readonly area: tui.InputArea
  readonly inbox: Queue.Queue<Msg>
  readonly submitted: Queue.Queue<string | null>
  dirty = false
  last_ctrl_c = 0
  last_ctrl_d = 0

  constructor(app: ui.Interactive, log: tui.ScreenLog, inbox: Queue.Queue<Msg>, submitted: Queue.Queue<string | null>) {
    this.app = app
    this.log = log
    this.inbox = inbox
    this.submitted = submitted
    this.area = new tui.InputArea(app, log.width)
    this.area.on_change = () => this.refresh()
  }

  refresh(): void {
    this.dirty = true
  }

  resize(width: number, height: number): void {
    this.log.resize(width, height)
    this.area.columns = width
  }

  key(name: string, ctrl: boolean, draft: string): void {
    const now = Date.now() / 1000
    if (name === "escape") {
      this.app.interrupt()
    } else if (ctrl && name === "c") {
      if (this.app.busy) this.app.interrupt()
      else if (draft) Queue.offerUnsafe(this.inbox, Msg.Prefill({ value: "" }))
      else if (now - this.last_ctrl_c < 1.5) Queue.offerUnsafe(this.submitted, null)
      else {
        this.last_ctrl_c = now
        this.area.flash("Press Ctrl-C again to quit", 1.5)
      }
    } else if (ctrl && name === "d" && !draft) {
      if (this.app.busy && now - this.last_ctrl_d > 3.0) {
        this.last_ctrl_d = now
        this.area.flash("The model is working: Esc stops the turn; Ctrl-D again stops it and quits", 3.0)
      } else {
        Queue.offerUnsafe(this.submitted, null)
      }
    }
  }

  span(h: any, [name, text]: tui.Span): unknown {
    const look = style.look(name, this.app.palette)
    const props: Dict = {}
    if (look.fg) props.fg = look.fg
    if (look.bg) props.bg = look.bg
    const attrs = attributes(look)
    if (attrs) props.attributes = attrs
    return h.span.style(props).children(text)
  }

  row(h: any, key: string, line: tui.Line): unknown {
    return h.text.key(key).style({ wrapMode: "none", height: 1 })
      .children(line.length ? line.map((s) => this.span(h, s)) : [h.span.children(" ")])
  }

  input_rows(draft: string, width: number): number {
    const room = Math.max(width - 2, 1)
    const rows = draft.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(tui.cell_len(line) / room)), 0)
    return Math.min(INPUT_ROWS, Math.max(1, rows))
  }

  view(h: any, model: typeof Model.Type): unknown {
    this.resize(model.width, model.height)
    const width = model.width
    const p = this.app.palette
    const busy = this.app.busy
    const activity = busy ? this.app.activity() : []
    const input_rows = this.input_rows(model.draft, width)
    const fixed = 1 + (busy ? activity.length + 1 : 0) + 1 + input_rows + 1 + 1
    const rows = Math.max(model.height - fixed, 0)
    const shown = rows ? this.log.tail(rows) : []
    const rule: tui.Line = [["rule", "─".repeat(width)]]
    return h.box.style({ flexDirection: "column", width: "100%", height: "100%" }).children(
      h.box.key("log").style({ flexDirection: "column", flexGrow: 1, overflow: "hidden" }).children(
        shown.map((line, i) => this.row(h, `l${i}`, line))
      ),
      this.row(h, "busy", busy ? [["rule", " ┆"]] : []),
      ...(busy ? [...activity.map((line, i) => this.row(h, `a${i}`, line)), this.row(h, "gap", [])] : []),
      this.row(h, "rule1", rule),
      h.box.key("input").style({ flexDirection: "row", height: input_rows }).children(
        h.text.key("mark").style({ width: 2, height: 1 }).children(this.span(h, ["accent.bold", "› "])),
        h.textarea.key("field").style({
          flexGrow: 1,
          height: input_rows,
          placeholderColor: p.dim,
          keyBindings: [
            { name: "return", action: "submit" },
            { name: "return", meta: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" }
          ]
        }).placeholder(this.area.placeholder()).value(model.draft).focused(true)
          .on("input", ({ value }: { value: string }) => Msg.Typed({ value }))
          .on("submit", ({ value }: { value: string }) => Msg.Submit({ value }))
      ),
      this.row(h, "rule2", rule),
      this.row(h, "footer", this.area.footer())
    )
  }
}

const component = (screen: Screen) => {
  const Send = Command.make("Send", { args: { value: Schema.String } }, ({ value }) =>
    Effect.sync(() => {
      Queue.offerUnsafe(screen.submitted, value)
      return Msg.Tick()
    }))
  const Press = Command.make("Press", { args: { name: Schema.String, ctrl: Schema.Boolean, draft: Schema.String } },
    ({ ctrl, draft, name }) =>
      Effect.sync(() => {
        screen.key(name, ctrl, draft)
        return Msg.Tick()
      }))
  return OpenTui.component({ name: "Freehand", model: Model, message: Msg }).make({
    init: () => ({
      frame: 0,
      draft: "",
      width: process.stdout.columns || 80,
      height: process.stdout.rows || 24
    }),
    update: {
      Tick: ($) => $.evolve({ frame: $.model.frame + 1 }),
      Typed: ($, { value }) => $.evolve({ draft: value }),
      Submit: ($, { value }) => $.evolve({ draft: "", frame: $.model.frame + 1 }).run(Send.make({ value })),
      Prefill: ($, { value }) => $.evolve({ draft: value, frame: $.model.frame + 1 }),
      Resize: ($, { height, width }) => $.evolve({ width, height }),
      Key: ($, { ctrl, name }) => $.run(Press.make({ name, ctrl, draft: $.model.draft })),
      Quit: ($) => $.run(OpenTuiCommand.quit())
    },
    subscriptions: () => [
      Subscription.make("inbox", Stream.fromQueue(screen.inbox)),
      OpenTuiSubscription.onResize(({ height, width }) => Msg.Resize({ width, height })),
      OpenTuiSubscription.onKeyPress(({ ctrl, key }) => Msg.Key({ name: key, ctrl }))
    ],
    view: (h, model) => screen.view(h, model) as never
  })
}

export interface TerminalOptions {
  readonly first?: string | null
  readonly overrides?: Dict
  readonly key_names?: ReadonlyArray<string>
  readonly applied?: Dict
}

export const run = (
  session_dir: string,
  cwd: string,
  options: TerminalOptions = {}
): Effect.Effect<number, never, ui.InteractiveServices> =>
  Effect.scoped(Effect.gen(function*() {
    const log = new tui.ScreenLog(process.stdout.columns || 80, process.stdout.rows || 24)
    const app = yield* ui.Interactive.make(session_dir, cwd, { ...options, console: log, log })
    Object.assign(app.agent.cfg, options.applied ?? {})
    const inbox = yield* Queue.unbounded<Msg>()
    const submitted = yield* Queue.unbounded<string | null>()
    const screen = new Screen(app, log, inbox, submitted)
    log.on_change = () => screen.refresh()
    const host = yield* Effect.forkChild(OpenTuiHost.run(component(screen), {}, {
      renderer: { exitOnCtrlC: false, useMouse: false, targetFps: 30 }
    }), { startImmediately: true })
    yield* Effect.forkChild(Effect.forever(Effect.gen(function*() {
      yield* Effect.sleep("80 millis")
      if (screen.dirty || app.busy || Date.now() / 1000 < screen.area.flash_until + 0.1) {
        screen.dirty = false
        Queue.offerUnsafe(inbox, Msg.Tick())
      }
    })))
    const prompt: ui.Prompt = {
      read: (prefill) =>
        Effect.gen(function*() {
          if (prefill) Queue.offerUnsafe(inbox, Msg.Prefill({ value: prefill }))
          return yield* Queue.take(submitted)
        }),
      refresh: () => screen.refresh(),
      flash: (text) => screen.area.flash(text)
    }
    const code = yield* app.run(prompt)
    Queue.offerUnsafe(inbox, Msg.Quit())
    yield* Fiber.await(host)
    const lines = log.lines().slice(-SCROLLBACK_LINES)
    process.stdout.write("\x1b[?1049l\x1b[?7h\x1b[?25h" +
      lines.map((line) => ansi(line, app.palette) + "\x1b[0m\n").join("") +
      ansi([["dim", app.goodbye()]], app.palette) + "\n")
    return code
  }))
