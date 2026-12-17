import { OpenTui, OpenTuiCommand, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui"
import { type CliRenderer, createCliRenderer, type MouseEvent } from "@opentui/core"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Renderer, Subscription, UiSchema } from "effect/ui"
import * as meter from "./meter.ts"
import type { Dict } from "./runtime/pycompat.ts"
import * as style from "./style.ts"
import * as tui from "./tui.ts"
import * as ui from "./ui.ts"

export const SCROLLBACK_LINES = 5000
const BOLD = 1
const DIM = 2
const ITALIC = 4
const UNDERLINE = 8
const INVERSE = 32
const STRIKE = 128

const Msg = UiSchema.TaggedEnum({
  Tick: {},
  Resize: { width: Schema.Number, height: Schema.Number },
  Quit: {}
})
type Msg = typeof Msg.Type

const Model = Schema.Struct({
  frame: Schema.Number,
  width: Schema.Number,
  height: Schema.Number
})

const sgr = (look: style.Look): string => {
  const codes: Array<string> = []
  if (look.bold) codes.push("1")
  if (look.dim) codes.push("2")
  if (look.italic) codes.push("3")
  if (look.underline) codes.push("4")
  if (look.reverse) codes.push("7")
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
  (look.reverse ? INVERSE : 0) | (look.strike ? STRIKE : 0)

const span = (h: any, [name, text]: tui.Span, palette: style.Palette): unknown => {
  const look = style.look(name, palette)
  const props: Dict = {}
  if (look.fg) props.fg = look.fg
  if (look.bg) props.bg = look.bg
  const attrs = attributes(look)
  if (attrs) props.attributes = attrs
  return h.span.style(props).children(text)
}

const row = (h: any, key: string, line: tui.Line, palette: style.Palette): unknown => {
  const spans = line.filter(([, text]) => text.length)
  return h.text.key(key).style({ wrapMode: "none", height: 1, selectable: false })
    .children(spans.length ? spans.map((s) => span(h, s, palette)) : [h.span.children(" ")])
}

class Screen {
  readonly app: ui.Interactive
  readonly log: tui.ScreenLog
  readonly area: tui.InputArea
  dirty = false

  constructor(app: ui.Interactive, log: tui.ScreenLog) {
    this.app = app
    this.log = log
    this.area = app.area
  }

  refresh(): void {
    this.dirty = true
  }

  mouse(event: MouseEvent): void {
    const log = this.log
    if (event.type === "scroll") log.scroll(event.scroll?.direction === "up" ? 3 : -3)
    else if (event.type === "down" && event.button === 0 && event.y < log.pane) log.press(event.y, event.x)
    else if (event.type === "drag" && event.button === 0) log.drag(event.y, event.x)
    else if (event.type === "up" && log.sel !== null) log.release()
    else return
    this.refresh()
  }

  resize(width: number, height: number): void {
    this.log.resize(width, height)
    this.area.columns = width
    this.area.rows = height
  }

  press(payload: OpenTui.KeyPayload): Msg {
    this.area.press({
      name: payload.key,
      ctrl: payload.ctrl,
      meta: payload.meta || payload.option,
      shift: payload.shift,
      sequence: payload.sequence
    })
    return Msg.Tick()
  }

  row(h: any, key: string, line: tui.Line): unknown {
    return row(h, key, line, this.app.palette)
  }

  view(h: any, model: typeof Model.Type): unknown {
    this.resize(model.width, model.height)
    const width = model.width
    const app = this.app
    const area = this.area
    const question = area.question
    if (question) {
      const body = question.lines(width, Math.max(model.height - 2, 4)).slice(-Math.max(model.height - 1, 1))
      const shown = this.log.view(Math.max(model.height - 1 - body.length, 0))
      return h.box.style({ flexDirection: "column", width: "100%", height: "100%" }).children(
        h.box.key("log").style({ flexDirection: "column", flexGrow: 1, overflow: "hidden" }).children(
          shown.map((line, i) => this.row(h, `l${i}`, line))
        ),
        this.row(h, "gap", []),
        ...body.map((line, i) => this.row(h, `q${i}`, line))
      )
    }
    const working = app.busy || app.running
    const below = area.menu_visible() ? area.menu_lines(width) : area.help ? area.help_lines(width) : [area.footer()]
    const stage = area.stage()
    const activity = stage.length ? stage : app.running ? app.shell_lines() : app.busy ? app.activity() : []
    const gap = !stage.length && working
    const input = area.input_lines(width)
    const fixed = 1 + activity.length + (gap ? 1 : 0) + 1 + input.length + 1 + below.length
    const rows = Math.max(model.height - fixed, 0)
    const shown = this.log.view(rows)
    const rule: tui.Line = [[area.shell_mode() ? "rule.shell" : "rule", "─".repeat(width)]]
    return h.box.style({ flexDirection: "column", width: "100%", height: "100%" }).children(
      h.box.key("log").style({ flexDirection: "column", flexGrow: 1, overflow: "hidden" }).children(
        shown.map((line, i) => this.row(h, `l${i}`, line))
      ),
      this.row(h, "busy", working ? [["rule", " ┆"]] : []),
      ...activity.map((line, i) => this.row(h, `a${i}`, line)),
      ...(gap ? [this.row(h, "gap", [])] : []),
      this.row(h, "rule1", rule),
      ...input.map((line, i) => this.row(h, `i${i}`, line)),
      this.row(h, "rule2", rule),
      ...below.map((line, i) => this.row(h, `b${i}`, line))
    )
  }
}

const component = (screen: Screen, inbox: Queue.Queue<Msg>) =>
  OpenTui.component({ name: "Freehand", model: Model, message: Msg }).make({
    init: () => ({
      frame: 0,
      width: process.stdout.columns || 80,
      height: process.stdout.rows || 24
    }),
    update: {
      Tick: ($) => $.evolve({ frame: $.model.frame + 1 }),
      Resize: ($, { height, width }) => $.evolve({ width, height }),
      Quit: ($) => $.run(OpenTuiCommand.quit())
    },
    subscriptions: () => [
      Subscription.make("inbox", Stream.fromQueue(inbox)),
      OpenTuiSubscription.onResize(({ height, width }) => Msg.Resize({ width, height })),
      OpenTuiSubscription.onKeyPress((payload) => screen.press(payload), { preventDefault: "always" }),
      OpenTuiSubscription.onPaste(({ text }) => {
        screen.area.paste(text)
        return Msg.Tick()
      }, { preventDefault: "always" })
    ],
    view: (h, model) => screen.view(h, model) as never
  })

const open_renderer = (reports: (sequence: string) => boolean = () => false, mouse = false) => Effect.gen(function*() {
  const done = yield* Deferred.make<void>()
  const renderer = yield* Effect.acquireRelease(
    Effect.promise(() =>
      createCliRenderer({
        exitOnCtrlC: false,
        useMouse: mouse,
        targetFps: 30,
        prependInputHandlers: [reports],
        onDestroy: () => Deferred.doneUnsafe(done, Exit.void)
      })
    ),
    (r) =>
      Effect.promise(async () => {
        if (!r.isDestroyed) r.destroy()
        await r.closed
      })
  )
  return [renderer, done] as const
})

const alone_component = (question: tui.Question, palette: style.Palette, inbox: Queue.Queue<Msg>) =>
  OpenTui.component({ name: "FreehandQuestion", model: Model, message: Msg }).make({
    init: () => ({ frame: 0, width: process.stdout.columns || 80, height: process.stdout.rows || 24 }),
    update: {
      Tick: ($) => $.evolve({ frame: $.model.frame + 1 }),
      Resize: ($, { height, width }) => $.evolve({ width, height }),
      Quit: ($) => $.run(OpenTuiCommand.quit())
    },
    subscriptions: () => [
      Subscription.make("inbox", Stream.fromQueue(inbox)),
      OpenTuiSubscription.onResize(({ height, width }) => Msg.Resize({ width, height })),
      OpenTuiSubscription.onKeyPress((payload) => {
        question.press({
          name: payload.key,
          ctrl: payload.ctrl,
          meta: payload.meta || payload.option,
          shift: payload.shift,
          sequence: payload.sequence
        })
        return Msg.Tick()
      }, { preventDefault: "always" }),
      OpenTuiSubscription.onPaste(({ text }) => {
        question.paste(text)
        return Msg.Tick()
      }, { preventDefault: "always" })
    ],
    view: (h: any, model) =>
      h.box.style({ flexDirection: "column", width: "100%", height: "100%" }).children(
        ...question.lines(model.width, model.height).map((line, i) => row(h, `q${i}`, line, palette))
      ) as never
  })

export const alone = <A>(
  palette: style.Palette,
  make: (done: (answer: A) => void) => tui.Question
): Effect.Effect<A> =>
  Effect.scoped(Effect.gen(function*() {
    const answer = yield* Deferred.make<A>()
    const question = make((value) => Deferred.doneUnsafe(answer, Exit.succeed(value)))
    const inbox = yield* Queue.unbounded<Msg>()
    const [renderer, done] = yield* open_renderer()
    yield* Renderer.mount(alone_component(question, palette, inbox), {}, renderer.root).pipe(
      Effect.provide(OpenTuiHost.layerFromRenderer(renderer))
    )
    yield* Effect.forkChild(Effect.forever(Effect.gen(function*() {
      yield* Effect.sleep("80 millis")
      Queue.offerUnsafe(inbox, Msg.Tick())
    })))
    const value = yield* Deferred.await(answer)
    Queue.offerUnsafe(inbox, Msg.Quit())
    yield* Deferred.await(done)
    process.stdout.write("\x1b[?1049l\x1b[?7h\x1b[?25h")
    return value
  }))

export const select = (
  palette: style.Palette,
  title: string,
  rows: ReadonlyArray<readonly [string, string]>,
  options: tui.SelectOptions = {}
): Effect.Effect<tui.Picked> => alone(palette, (done) => new tui.Select(title, rows, options, done))

const follow_mouse = (renderer: CliRenderer): void => {
  if (!renderer.isDestroyed && renderer.useMouse !== tui.mouse_capture[0]) renderer.useMouse = tui.mouse_capture[0]!
}

export interface TerminalOptions {
  readonly first?: string | null
  readonly overrides?: Dict
  readonly key_names?: ReadonlyArray<string>
  readonly sign_in?: ui.SignIn | null
  readonly applied?: Dict
}

export const run = (
  session_dir: string,
  cwd: string,
  options: TerminalOptions = {}
): Effect.Effect<number, never, ui.InteractiveServices> =>
  Effect.scoped(Effect.gen(function*() {
    const log = new tui.ScreenLog(process.stdout.columns || 80, process.stdout.rows || 24)
    const write = (text: string) => {
      process.stdout.write(text)
    }
    const app = yield* ui.Interactive.make(session_dir, cwd, { ...options, console: log, log, write })
    Object.assign(app.agent.cfg, options.applied ?? {})
    const inbox = yield* Queue.unbounded<Msg>()
    const screen = new Screen(app, log)
    log.on_change = () => screen.refresh()
    const theme = app.terminal_theme
    const [renderer, done] = yield* open_renderer((sequence) => theme.report(sequence), tui.mouse_capture[0])
    renderer.root.onMouse = (event) => screen.mouse(event)
    if (theme.auto) yield* Deferred.await(theme.answered).pipe(Effect.timeoutOption(200))
    yield* Renderer.mount(component(screen, inbox), {}, renderer.root).pipe(
      Effect.provide(OpenTuiHost.layerFromRenderer(renderer))
    )
    yield* Effect.forkChild(Effect.forever(Effect.gen(function*() {
      yield* Effect.sleep(screen.area.slam ? 1000 / meter.REFRESH : 80)
      follow_mouse(renderer)
      const flashing = Date.now() / 1000 < screen.area.flash_until + 0.1
      if (screen.dirty || app.busy || app.running || screen.area.question || screen.area.slam || flashing) {
        screen.dirty = false
        Queue.offerUnsafe(inbox, Msg.Tick())
      }
    })))
    const view: ui.View = {
      refresh: () => screen.refresh(),
      suspend: (effect) =>
        Effect.acquireUseRelease(
          Effect.promise(() => renderer.suspend()),
          () => effect,
          () =>
            Effect.promise(async () => {
              await renderer.resume()
              screen.refresh()
            })
        )
    }
    const code = yield* app.run(view)
    Queue.offerUnsafe(inbox, Msg.Quit())
    yield* Deferred.await(done)
    const lines = log.lines().slice(-SCROLLBACK_LINES)
    process.stdout.write("\x1b[?1049l\x1b[?7h\x1b[?25h" +
      lines.map((line) => ansi(line, app.palette) + "\x1b[0m\n").join("") +
      ansi([["dim", app.goodbye()]], app.palette) + "\n")
    return code
  }))
