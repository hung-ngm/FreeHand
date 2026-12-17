import * as meter from "./meter.ts"
import type { Palette } from "./style.ts"
import type { Line } from "./tui.ts"

export const MARK = ["   ⢰⠋⢳", "   ⢸ ⡼", "   ⣼⠞⠁", "⣠⠴⠚⣇⣠⠤⠖⠒⠂", " ⡴⢋⡇", " ⢧⡼"]
export const ALONG = ["   eca", "   g 7", "   i55", "123wwxyzz", " tvv", " ro"]
export const WIDTH = Math.max(...MARK.map((row) => [...row].length))
export const NAME = "Freehand"
export const SLOGAN = "Give the model a freehand!"
const SCALE = "0123456789abcdefghijklmnopqrstuvwxyz"

export const mark = (p: Palette): Array<Line> => {
  const stops = meter.spectrum(p)
  return MARK.map((row, r) => {
    const chars = [...row]
    const along = [...ALONG[r]!]
    const line: Array<readonly [string, string]> = chars.map((ch, i) =>
      ch === " " ? ["", ch] : [`fg:${meter.ramp(stops, SCALE.indexOf(along[i]!) / (SCALE.length - 1))}`, ch]
    )
    line.push(["", " ".repeat(WIDTH - chars.length)])
    return line
  })
}

export const slogan = (p: Palette): Line => [[`fg:${p.dim} italic`, SLOGAN]]

export const banner = (p: Palette, version: string, lines: ReadonlyArray<Line>, drawn = true): Array<Line> => {
  const head: Line = [["bold", NAME], ["dim", `  v${version}`]]
  const beside: Array<Line> = [[], head, slogan(p), [], ...lines]
  if (!drawn) return beside.slice(1).map((row) => [["", "  "], ...row])
  const drawing = [...mark(p), ...Array.from({ length: Math.max(0, beside.length - MARK.length) }, (): Line =>
    [["", " ".repeat(WIDTH)]])]
  return drawing.map((row, i) => {
    const text = beside[i] ?? []
    return text.some(([, t]) => t) ? [["", "  "], ...row, ["", "   "], ...text] : [["", "  "], ...row]
  })
}
