import * as Effect from "effect/Effect"
import { getenv } from "./runtime/pycompat.ts"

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

export const THEMES = ["auto", ...Object.keys(PALETTES)] as const

export const detect = (setting: unknown): Effect.Effect<string> =>
  Effect.gen(function*() {
    if (typeof setting === "string" && Object.hasOwn(PALETTES, setting)) return setting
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
  "suggest.mark": p.accent!
})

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
