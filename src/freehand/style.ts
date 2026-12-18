import * as Effect from "effect/Effect"
import { getenv } from "./runtime/pycompat.ts"
import { highlight } from "./syntax.js"

export type Palette = Readonly<Record<string, string>>

const with_spectrum = (roles: Record<string, string>, stops: string): Palette => ({
  ...roles,
  ...Object.fromEntries(stops.split(" ").map((c, i) => [`s${i + 1}`, c]))
})

export const PALETTES: Readonly<Record<string, Palette>> = {
  dark: with_spectrum({
    accent: "#A48BFF", text: "#F5F5F2", dim: "#9C9CA1", rule: "#55555C", ok: "#5CC98B",
    err: "#FF6B6B", warn: "#F2B84B", code: "#8FB6FF", shell: "#FF4D8D", str: "#9AD9AE", num: "#EDC27A",
    add_bg: "#14361F", del_bg: "#451A20", add: "#7EE2A8", del: "#FFA8B4", band: "#26262B"
  }, "#FFC42E #FF8A2A #FF4A4A #FF4D8D #D43DD0 #7A4DFF #3A78FF #22C3F3"),
  light: with_spectrum({
    accent: "#6B3FF2", text: "#0B0B0C", dim: "#66666B", rule: "#B4B4AE", ok: "#1A7F37",
    err: "#CF222E", warn: "#8F5F00", code: "#2A5FD1", shell: "#D92A5E", str: "#22723F", num: "#8A5300",
    add_bg: "#DCF3E0", del_bg: "#FBE2E0", add: "#1A7F37", del: "#CF222E", band: "#E9E9E4"
  }, "#D49400 #E86A0C #EC3B3B #EC3A7C #C232BE #6B3FF2 #2F6BF0 #0FA3D6")
}

export const asked: Array<string | null> = []

const ESC = "\\u001b"
const BACKGROUND = new RegExp(
  `^(?:${ESC}\\]11;)?rgb:([0-9a-fA-F]{1,4})/([0-9a-fA-F]{1,4})/([0-9a-fA-F]{1,4})(?:\\u0007|${ESC}\\\\)?$`
)

export const background_theme = (reply: string): string | null => {
  const m = BACKGROUND.exec(reply)
  if (!m) return null
  const [r, g, b] = m.slice(1).map((x) => Number.parseInt(x, 16) / (16 ** x.length - 1))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.5 ? "light" : "dark"
}

export const THEMES = ["auto", ...Object.keys(PALETTES)] as const

export const detect = (setting: unknown): Effect.Effect<string> =>
  Effect.gen(function*() {
    if (typeof setting === "string" && Object.hasOwn(PALETTES, setting)) return setting
    if (asked[0]) return asked[0]
    const fgbg = (yield* getenv("COLORFGBG")) ?? ""
    const background = Number.parseInt(fgbg.split(";").at(-1) ?? "", 10)
    if (Number.isNaN(background)) return "dark"
    return background === 7 || background === 15 ? "light" : "dark"
  })

export interface Look {
  readonly fg?: string
  readonly bg?: string
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly reverse?: boolean
}

const theme = (p: Palette): Record<string, string> => ({
  accent: p.accent!, dim: p.dim!, rule: p.rule!, ok: p.ok!, err: p.err!, warn: p.warn!, shell: p.shell!,
  "accent.bold": `bold ${p.accent}`, "shell.bold": `bold ${p.shell}`, band: `on ${p.band}`, title: "bold",
  code: p.code!, "markdown.code": p.code!, "markdown.h1": "bold italic underline", "markdown.h2": "bold",
  "markdown.h3": "bold", "markdown.h4": "bold", "markdown.h5": "bold", "markdown.h6": "bold",
  "markdown.link": `underline ${p.accent}`, "markdown.link_url": p.dim!, "markdown.block_quote": `italic ${p.dim}`,
  "markdown.hr": p.rule!, "markdown.table.border": p.rule!, "markdown.em": "italic", "markdown.strong": "bold",
  "markdown.s": "strike", "table.header": "bold", placeholder: p.dim!, flash: p.warn!, key: p.accent!,
  "rule.shell": p.shell!, prompt: p.dim!, "prompt.shell": `bold ${p.shell}`, suggest: "",
  "suggest.selected": `bold ${p.accent}`, "suggest.desc": p.dim!, "suggest.desc.selected": p.accent!,
  "suggest.mark": p.accent!, "syntax.comment": `italic ${p.dim}`, "syntax.keyword": p.accent!,
  "syntax.constant": p.num!, "syntax.function": p.code!, "syntax.tag": p.accent!, "syntax.attribute": p.code!,
  "syntax.pseudo": "italic", "syntax.string": p.str!, "syntax.number": p.num!, "syntax.error": p.err!,
  "syntax.inserted": p.add!, "syntax.deleted": p.del!, "syntax.heading": "bold", "syntax.subheading": p.accent!,
  "syntax.emph": "italic", "syntax.strong": "bold", "syntax.prompt": p.shell!,
  search: `bg:${p.band} ${p.warn} underline`, "search.current": `bg:${p.accent} ${p.band} bold`
})

const SCOPES: Readonly<Record<string, string>> = {
  comment: "syntax.comment", keyword: "syntax.keyword", literal: "syntax.constant", title: "syntax.function",
  "title.function": "syntax.function", "title.class": "syntax.function", meta: "syntax.function",
  name: "syntax.tag", attr: "syntax.attribute", attribute: "syntax.attribute", "variable.language": "syntax.pseudo",
  string: "syntax.string", regexp: "syntax.string", number: "syntax.number", addition: "syntax.inserted",
  deletion: "syntax.deleted", section: "syntax.heading", emphasis: "syntax.emph", strong: "syntax.strong",
  "meta.prompt": "syntax.prompt"
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", "#x27": "'" }
const MARKUP = /<span class="hljs-([^" ]+)((?: [^" ]+_)*)">|<\/span>|([^<]+)/g

export const syntax = (code: string, lexer: string): Array<readonly [string, string]> => {
  const html = highlight(code, lexer)
  if (html === null) return [["", code]]
  const stack: Array<string> = [""]
  const out: Array<readonly [string, string]> = []
  for (const m of html.matchAll(MARKUP)) {
    if (m[3] !== undefined) {
      out.push([stack.at(-1)!, m[3].replace(/&(amp|lt|gt|quot|#x27);/g, (_, e: string) => ENTITIES[e]!)])
    } else if (m[1] !== undefined) {
      const scope = [m[1], ...(m[2] ?? "").split(" ").filter(Boolean).map((s) => s.slice(0, -1))].join(".")
      stack.push(SCOPES[scope] ?? stack.at(-1)!)
    } else if (stack.length > 1) {
      stack.pop()
    }
  }
  return out
}

const ATTRIBUTES = new Set(["bold", "dim", "italic", "underline", "strike", "reverse"])

export const look = (style: string, p: Palette): Look => {
  const names = theme(p)
  const out: { -readonly [K in keyof Look]: Look[K] } = {}
  const apply = (words: ReadonlyArray<string>) => {
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!
      if (word === "on" && i + 1 < words.length) {
        out.bg = words[++i]!
      } else if (word.startsWith("fg:")) {
        out.fg = word.slice(3)
      } else if (word.startsWith("bg:")) {
        out.bg = word.slice(3)
      } else if (word.startsWith("#")) {
        out.fg = word
      } else if (ATTRIBUTES.has(word)) {
        out[word as "bold"] = true
      } else if (names[word] !== undefined) {
        apply(names[word]!.split(" "))
      }
    }
  }
  apply(style.split(" ").filter(Boolean))
  return out
}
