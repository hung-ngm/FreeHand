import { round_ } from "./runtime/pycompat.ts"
import type { Palette } from "./style.ts"

export const BREATH = 2.6
export const SWEEP = 3.0
export const WHITE = "#ffffff"
export const KINDS = ["line", "wide", "block"] as const
export const PARTS = " ▏▎▍▌▋▊▉█"

const hex2 = (n: number) => round_(n, 0).toString(16).padStart(2, "0")
const channels = (c: string) => [1, 3, 5].map((i) => Number.parseInt(c.slice(i, i + 2), 16))
const clamp = (t: number) => Math.max(0, Math.min(1, t))

export const blend = (a: string, b: string, t: number): string => {
  const u = clamp(t)
  const x = channels(a)
  const y = channels(b)
  return "#" + x.map((v, i) => hex2(v + (y[i]! - v) * u)).join("")
}

export const _oklch = (c: string): readonly [number, number, number] => {
  const [r, g, b] = channels(c).map((v) => v / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  const [l, m, s] = [
    0.4122214708 * r! + 0.5363325363 * g! + 0.0514459929 * b!,
    0.2119034982 * r! + 0.6806995451 * g! + 0.1073969566 * b!,
    0.0883024619 * r! + 0.2817188376 * g! + 0.6299787005 * b!
  ].map((x) => x ** (1 / 3))
  const L = 0.2104542553 * l! + 0.7936177850 * m! - 0.0040720468 * s!
  const a = 1.9779984951 * l! - 2.4285922050 * m! + 0.4505937099 * s!
  const bb = 0.0259040371 * l! + 0.7827717662 * m! - 0.8086757660 * s!
  return [L, Math.hypot(a, bb), Math.atan2(bb, a)]
}

export const _hex = (L: number, C: number, h: number): string | null => {
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const [l, m, s] = [
    L + 0.3963377774 * a + 0.2158037573 * b,
    L - 0.1055613458 * a - 0.0638541728 * b,
    L - 0.0894841775 * a - 1.2914855480 * b
  ].map((x) => x ** 3)
  const rgb = [
    4.0767416621 * l! - 3.3077115913 * m! + 0.2309699292 * s!,
    -1.2684380046 * l! + 2.6097574011 * m! - 0.3413193965 * s!,
    -0.0041960863 * l! - 0.7034186147 * m! + 1.7076147010 * s!
  ]
  if (rgb.some((v) => v < -1e-4 || v > 1 + 1e-4)) return null
  return "#" + rgb.map((v) => Math.min(Math.max(v, 0), 1))
    .map((v) => hex2(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(v, 0) ** (1 / 2.4) - 0.055)))
    .join("")
}

export const tint = (grey: string, colour: string, t_: number, lift = 0): string => {
  const t = clamp(t_)
  const l0 = _oklch(grey)[0]
  const [l1, c1, h] = _oklch(colour)
  const L = l0 + (l1 + lift - l0) * t
  let C = c1 * t
  while (C > 0 && _hex(L, C, h) === null) C -= 0.005
  return _hex(L, Math.max(C, 0), h) ?? blend(grey, colour, t)
}

export const shimmer = (n: number, secs: number, p: Palette, dark: boolean): Array<string> => {
  const peak = dark ? WHITE : p.text!
  const period = Math.max(SWEEP, (n + 8) / 9)
  const centre = (((secs % period) + period) % period) / period * (n + 8) - 4
  return Array.from({ length: n }, (_, i) =>
    blend(p.dim!, peak, 0.9 * Math.max(0, 1 - Math.abs(i - centre) / 5) ** 1.2))
}

export const is_dark = (p: Palette): boolean => _oklch(p.text!)[0] > 0.6

export const bar_width = (columns: number, kind = "line"): number => {
  if (columns < 72) return 0
  if (kind === "wide") return columns < 90 ? 16 : columns < 100 ? 24 : columns < 140 ? 40 : 48
  return columns < 90 ? 12 : columns < 100 ? 16 : columns < 140 ? 24 : 32
}

export class Cell {
  ch: string
  fg: string | null
  bg: string | null
  bold: boolean

  constructor(ch: string, fg: string | null = null, bg: string | null = null, bold = false) {
    this.ch = ch
    this.fg = fg
    this.bg = bg
    this.bold = bold
  }

  style(): string {
    return [this.fg ? `fg:${this.fg}` : "", this.bg ? `bg:${this.bg}` : "", this.bold ? "bold" : ""]
      .filter(Boolean).join(" ")
  }
}

export const ramp = (stops: ReadonlyArray<string>, t_: number): string => {
  const t = clamp(t_) * (stops.length - 1)
  const i = Math.min(Math.trunc(t), stops.length - 2)
  return blend(stops[i]!, stops[i + 1]!, t - i)
}

export const spectrum = (p: Palette): Array<string> => Array.from({ length: 8 }, (_, i) => p[`s${i + 1}`]!)

export const gradient = (p: Palette, _k: number, _n: number): string => p.accent!.toLowerCase()

export const bar = (pct: number, n: number, p: Palette, kind = "line"): Array<Cell> => {
  if (kind === "block") return _block(pct, n, p)
  const ke = pct / 100 * n
  const ek = Math.min(n - 1, Math.trunc(ke))
  const fr = ke - Math.trunc(ke)
  const last = Math.max(fr >= 0.5 || ke >= n ? ek : ek - 1, pct >= 0.5 ? 0 : -1)
  return Array.from({ length: n }, (_, k) => new Cell("━", k <= last ? blend(gradient(p, k, n), WHITE, 0) : p.rule!))
}

const _block = (pct: number, n: number, p: Palette): Array<Cell> => {
  const ke = Math.max(pct / 100 * n, pct > 0.25 ? 1 / 8 : 0)
  return Array.from({ length: n }, (_, k) => {
    const fill = blend(gradient(p, k, n), WHITE, 0)
    const eighths = round_(Math.min(1, Math.max(0, ke - k)) * 8, 0)
    return eighths >= 8 ? new Cell("█", fill)
      : eighths <= 0 ? new Cell("█", p.rule!)
      : new Cell(PARTS[eighths]!, fill, p.rule!)
  })
}

export const footer = (level: number, n: number, p: Palette, kind = "line"): Array<Cell> => [
  ...bar(level * 100, n, p, kind),
  new Cell(" "),
  ...[...String(round_(level * 100, 0)).padStart(3)].concat("%").map((ch) => new Cell(ch, p.dim!))
]
