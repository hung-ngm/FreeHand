import { round_ } from "./runtime/pycompat.ts"
import type { Palette } from "./style.ts"

export const FPS = 30
export const ARM = 16
export const GO = 30
export const HIT = 44
export const END = 90
export const TRAVEL = 10
export const WAIT = 60
export const HOLD = 45
export const TOTAL = 2 * TRAVEL + WAIT + END + HOLD
export const BREATH = 2.6
export const SWEEP = 3.0
export const PULSE = 1.2
export const REFRESH = 60
export const STAGE_ROWS = 4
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

export const hot = (p: Palette): string => (is_dark(p) ? WHITE : p.text!)

export const ease = (u_: number): number => {
  const u = clamp(u_)
  return u * u * (3 - 2 * u)
}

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

export const bar = (
  pct: number,
  n: number,
  p: Palette,
  heat = 0,
  head = 0,
  trail = 0,
  glint = 0,
  afterglow = 0,
  freed = 0,
  kind = "line"
): Array<Cell> => {
  if (kind === "block") return _block(pct, n, p, heat, head, trail, glint, afterglow, freed)
  const ke = pct / 100 * n
  const ek = Math.min(n - 1, Math.trunc(ke))
  const fr = ke - Math.trunc(ke)
  const last = Math.max(fr >= 0.5 || ke >= n ? ek : ek - 1, pct >= 0.5 ? 0 : -1)
  const cells: Array<Cell> = []
  for (let k = 0; k < n; k++) {
    if (k <= last) {
      const toward = Math.min(1, (k + 0.5) / Math.max(ke, 1))
      let c = blend(gradient(p, k, n), WHITE, heat * (0.2 + 0.65 * toward * toward))
      if (k === last && head > 0.02) c = blend(c, WHITE, head)
      cells.push(new Cell("━", c))
      continue
    }
    let c = p.rule!
    const d = k + 0.5 - ke
    if (trail > 0.5 && d < trail) {
      c = blend(c, blend(gradient(p, k, n), WHITE, 0.55 + heat * 0.4), (1 - d / trail) ** 1.1)
    } else if (afterglow > 0 && k < freed) {
      c = blend(c, gradient(p, k, n), 0.4 * afterglow * Math.max(0, 1 - d / Math.max(2, (freed - ke) * 0.7)))
    }
    cells.push(new Cell("━", c))
  }
  if (glint > 0.05) {
    cells.forEach((cell, k) => {
      const g = glint * Math.max(0, 1 - Math.abs(k + 0.5 - ke) / 4)
      if (g > 0.05 && cell.fg) cell.fg = blend(cell.fg, WHITE, g)
    })
  }
  return cells
}

const _block = (
  pct: number,
  n: number,
  p: Palette,
  heat: number,
  head: number,
  trail: number,
  glint: number,
  afterglow: number,
  freed: number
): Array<Cell> => {
  const ke = Math.max(pct / 100 * n, pct > 0.25 ? 1 / 8 : 0)
  const edge = Math.max(0, Math.min(n - 1, Math.ceil(ke) - 1))
  const cells: Array<Cell> = []
  for (let k = 0; k < n; k++) {
    const toward = Math.min(1, (k + 0.5) / Math.max(ke, 1))
    let fill = blend(gradient(p, k, n), WHITE, heat * (0.2 + 0.65 * toward * toward))
    if (k === edge && head > 0.02) fill = blend(fill, WHITE, head)
    const g = glint * Math.max(0, 1 - Math.abs(k + 0.5 - ke) / 4)
    if (g > 0.05) fill = blend(fill, WHITE, g)
    let track = p.rule!
    const d = k + 0.5 - ke
    if (trail > 0.5 && 0 < d && d < trail) {
      track = blend(track, blend(gradient(p, k, n), WHITE, 0.55 + heat * 0.4), (1 - d / trail) ** 1.1)
    } else if (afterglow > 0 && k < freed && d > 0) {
      track = blend(track, gradient(p, k, n), 0.4 * afterglow * Math.max(0, 1 - d / Math.max(2, (freed - ke) * 0.7)))
    }
    const eighths = round_(Math.min(1, Math.max(0, ke - k)) * 8, 0)
    cells.push(eighths >= 8 ? new Cell("█", fill) : eighths <= 0 ? new Cell("█", track)
      : new Cell(PARTS[eighths]!, fill, track))
  }
  return cells
}

const percent = (value: number): string => String(round_(value, 0)).padStart(3) + "%"

export const footer = (level: number, n: number, p: Palette, kind = "line"): Array<Cell> => [
  ...bar(level * 100, n, p, 0, 0, 0, 0, 0, 0, kind),
  new Cell(" "),
  ...[...percent(level * 100)].map((ch) => new Cell(ch, p.dim!))
]

export class Random {
  readonly state = new Uint32Array(624)
  index = 624

  constructor(seed: number) {
    const mt = this.state
    mt[0] = 19650218
    for (let i = 1; i < 624; i++) {
      mt[i] = Math.imul(1812433253, mt[i - 1]! ^ (mt[i - 1]! >>> 30)) + i
    }
    const key = [Math.abs(Math.trunc(seed)) >>> 0]
    let i = 1
    let j = 0
    for (let k = Math.max(624, key.length); k > 0; k--) {
      mt[i] = (mt[i]! ^ Math.imul(mt[i - 1]! ^ (mt[i - 1]! >>> 30), 1664525)) + key[j]! + j
      i++
      j++
      if (i >= 624) {
        mt[0] = mt[623]!
        i = 1
      }
      if (j >= key.length) j = 0
    }
    for (let k = 623; k > 0; k--) {
      mt[i] = (mt[i]! ^ Math.imul(mt[i - 1]! ^ (mt[i - 1]! >>> 30), 1566083941)) - i
      i++
      if (i >= 624) {
        mt[0] = mt[623]!
        i = 1
      }
    }
    mt[0] = 0x80000000
  }

  next(): number {
    const mt = this.state
    if (this.index >= 624) {
      for (let k = 0; k < 624; k++) {
        const y = (mt[k]! & 0x80000000) | (mt[(k + 1) % 624]! & 0x7fffffff)
        mt[k] = mt[(k + 397) % 624]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0)
      }
      this.index = 0
    }
    let y = mt[this.index++]!
    y ^= y >>> 11
    y ^= (y << 7) & 0x9d2c5680
    y ^= (y << 15) & 0xefc60000
    y ^= y >>> 18
    return y >>> 0
  }

  random(): number {
    const a = this.next() >>> 5
    const b = this.next() >>> 6
    return (a * 67108864 + b) / 9007199254740992
  }
}

type Spark = readonly [vx: number, vy: number, life: number, delay: number]

export class Slam {
  readonly a: number
  readonly b: number
  readonly note: string
  readonly doing: string
  readonly done_label: string
  readonly t0: number
  readonly sparks: Array<Spark> = []
  readonly top_speed: number

  constructor(before: number, after: number, note = "", start: number | null = null, by_model = true) {
    this.a = clamp(before) * 100
    this.b = clamp(after) * 100
    this.note = note
    ;[this.doing, this.done_label] = by_model
      ? ["The model is editing its own context", "The model edited its own context"]
      : ["Loading your edited context", "You edited the context"]
    this.t0 = start === null ? performance.now() / 1000 : start
    const rnd = new Random(44)
    for (let i = 0; i < 24; i++) {
      const ang = rnd.random() * 360 * Math.PI / 180
      const v = 0.5 + rnd.random() * 1.2
      this.sparks.push([Math.cos(ang) * v * 1.3, Math.sin(ang) * v * 0.22, 14 + rnd.random() * 16, rnd.random() * 3])
    }
    let top = 0
    for (let f = GO; f <= HIT; f++) top = Math.max(top, Math.abs(this.edge(f) - this.edge(f - 1)))
    this.top_speed = top || 1
  }

  clock(now: number | null = null): number {
    return ((now === null ? performance.now() / 1000 : now) - this.t0) * FPS
  }

  done(now: number | null = null): boolean {
    return this.clock(now) >= TOTAL
  }

  line(p: Palette): Array<Cell> {
    const cells = [new Cell(" "), new Cell("◆", p.text!), new Cell(" "),
      ...[...this.done_label].map((ch) => new Cell(ch, p.text!, null, true))]
    if (this.note) {
      cells.push(...[..." · "].map((ch) => new Cell(ch, p.dim!)), ...[...this.note].map((ch) => new Cell(ch, p.text!)))
    }
    return cells
  }

  edge(f: number): number {
    if (f < ARM) return this.a
    const pull = Math.min(2.5, (100 - this.a) / 2)
    if (f < GO) return this.a + pull * (1 - (1 - (f - ARM) / (GO - ARM)) ** 3)
    if (f < HIT) return this.a + pull + (this.b - this.a - pull) * ((f - GO) / (HIT - GO)) ** 4
    const t = f - HIT
    return Math.max(0, this.b + 2.6 * Math.exp(-t / 5) * Math.sin(t * 0.8))
  }
}

export const stage = (
  slam: Slam,
  width: number,
  p: Palette,
  origin: readonly [number, number],
  now: number | null = null,
  kind = "line"
): Array<Array<Cell>> => {
  const g = slam.clock(now)
  const f = g - TRAVEL - WAIT
  let rows = Array.from({ length: STAGE_ROWS }, () => Array.from({ length: width }, () => new Cell(" ")))
  const tx = 10
  const tn = origin[1]
  let pct = slam.a
  let heat = 0
  let head = 0
  let trail = 0
  let glint = 0
  let afterglow = 0
  let hit = false
  let x: number
  let n: number
  if (g < TRAVEL) {
    const u = ease(g / TRAVEL)
    x = round_(origin[0] + (tx - origin[0]) * u, 0)
    n = Math.max(4, round_(origin[1] + (tn - origin[1]) * u, 0))
  } else if (f < END + HOLD) {
    x = tx
    n = tn
    hit = f >= HIT
    const ht = f - HIT
    pct = slam.edge(f)
    const span = Math.max(slam.a / Math.max(slam.b, 0.1) - 1, 0.01)
    const fade = hit ? Math.max(0, 1 - ht / (END - HIT - 6)) : 1
    heat = fade * (hit ? Math.exp(-ht / 14)
      : f < GO ? 0.12 * Math.min(1, Math.max(0, (f - ARM) / (GO - ARM)))
      : Math.max(0.12, (slam.a / Math.max(pct, slam.b, 0.1) - 1) / span))
    const speed = hit ? 0 : Math.abs(slam.edge(f) - slam.edge(f - 1)) / slam.top_speed
    head = fade * (hit ? Math.exp(-ht / 5)
      : 0.3 * Math.min(1, Math.max(0, (f - ARM) / (GO - ARM))) + 0.7 * Math.min(1, speed * 1.5))
    trail = Math.min(n * 0.5, speed * n * 0.6)
    glint = hit && ht < 9 ? Math.exp(-ht / 2.2) : 0
    afterglow = !hit && f >= GO ? 1 : 0
  } else {
    const u = ease((g - TRAVEL - WAIT - END - HOLD) / TRAVEL)
    pct = slam.b
    x = round_(tx + (origin[0] - tx) * u, 0)
    n = Math.max(4, round_(tn + (origin[1] - tn) * u, 0))
  }
  x = Math.max(0, Math.min(x, width - n - 6))

  let label: Array<Cell>
  if (f >= HIT) {
    label = slam.line(p)
    label[1] = new Cell("◆", blend(p.text!, hot(p), Math.exp(-(f - HIT) / 4)), null, f - HIT < 12)
  } else {
    const secs = g / FPS
    const pulse = 0.5 - 0.5 * Math.cos(2 * Math.PI * secs / PULSE)
    const mark = new Cell("◇◈◆"[Math.min(2, Math.trunc(pulse * 3))]!, blend(p.dim!, hot(p), 0.2 + 0.8 * pulse), null,
      pulse > 0.66)
    const colours = shimmer([...slam.doing].length, secs, p, is_dark(p))
    label = [new Cell(" "), mark, new Cell(" "), ...[...slam.doing].map((ch, i) => new Cell(ch, colours[i]!))]
  }
  label.slice(0, width).forEach((cell, i) => {
    rows[1]![i] = cell
  })
  if (x >= 8) [..."context"].forEach((ch, i) => {
    rows[2]![x - 8 + i] = new Cell(ch, p.dim!)
  })
  bar(pct, n, p, heat, head, trail, glint, afterglow, slam.a / 100 * n, kind).forEach((cell, i) => {
    rows[2]![x + i] = cell
  })
  ;[...percent(pct)].forEach((ch, i) => {
    if (x + n + 1 + i < width) rows[2]![x + n + 1 + i] = new Cell(ch, blend(p.dim!, hot(p), heat), null, heat > 0.3)
  })

  if (hit) {
    const ht = f - HIT
    const tip = x + slam.b / 100 * n
    const lit_at = new Map<string, readonly [number, number, number, string]>()
    for (const [vx, vy, life, delay] of slam.sparks) {
      const lt = ht - delay
      if (lt < 0.5 || lt > life) continue
      for (const [back, dim] of [[0, 1], [1, 0.5], [2, 0.22]] as const) {
        const u = lt - back
        if (u < 0) continue
        const k = (1 - 0.86 ** u) / 0.14
        const sx = tip + vx * k
        const sy = 2.5 + vy * k + 0.006 * u * u
        const cx = Math.trunc(sx) + 0
        const cy = Math.floor(sy)
        if (!(0 <= cy && cy < STAGE_ROWS && 0 <= cx && cx < width)) continue
        const lit = (1 - lt / life) * dim
        const glyph = sy - cy < 0.36 ? "˙" : sy - cy < 0.64 ? "·" : "."
        const key = `${cx},${cy}`
        if (lit > (lit_at.get(key)?.[2] ?? 0)) lit_at.set(key, [cx, cy, lit, glyph])
      }
    }
    const text_end = label.length + 1
    for (const [cx, cy, lit, glyph] of lit_at.values()) {
      if (rows[cy]![cx]!.ch === " " && !(cy === 1 && cx < text_end)) {
        rows[cy]![cx] = new Cell(glyph, blend(blend(p.rule!, p.accent!, 0.4), blend(p.accent!, hot(p), lit),
          0.3 + 0.7 * lit), null, lit > 0.7)
      }
    }
    if (ht < 8) {
      const shake = Math.max(-1, Math.min(1,
        round_((new Random(Math.trunc(f)).random() - 0.5) * 3.2 * Math.exp(-ht / 3.5), 0)))
      rows = rows.map((row) =>
        shake > 0 ? [new Cell(" "), ...row.slice(0, -1)] : shake < 0 ? [...row.slice(1), new Cell(" ")] : row
      )
    }
  }
  return rows
}
