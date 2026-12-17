import MarkdownIt from "markdown-it"
import type Token from "markdown-it/lib/token.mjs"
import * as meter from "./meter.ts"
import { round_ } from "./runtime/pycompat.ts"
import type { Palette } from "./style.ts"

export type Span = readonly [style: string, text: string]
export type Line = ReadonlyArray<Span>
export type Lines = Array<Line>
export type Renderable = (width: number) => Lines

export const SPIN = "◜◠◝◞◡◟"
export const BAR_MIN = 8
export const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["/", "commands"], ["@", "mention a file"], ["!", "shell command"],
  ["enter", "send"], ["alt+enter", "new line"], ["↑ ↓", "history"], ["ctrl+r", "search history"],
  ["ctrl+g", "edit in $EDITOR"], ["alt+p", "switch model"],
  ["esc", "stop the model"], ["esc esc", "rewind, or clear"], ["ctrl+o", "command output"],
  ["ctrl+v", "paste an image"], ["pgup pgdn", "scroll"], ["ctrl+f", "search"],
  ["alt+↑ ↓", "your messages"], ["ctrl+l", "redraw"], ["ctrl+d", "quit"]
]

const ASCII = /^[\x20-\x7e]*$/

export const cell_len = (text: string): number => (ASCII.test(text) ? text.length : Bun.stringWidth(text))

const char_width = (ch: string): number => (ch.length === 1 && ch >= " " && ch <= "~" ? 1 : Bun.stringWidth(ch))

export const fit = (text: string, width: number): string => {
  if (cell_len(text) <= width) return text
  let out = ""
  let used = 0
  for (const ch of text) {
    const w = char_width(ch)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return out + "…"
}

export const pad = (text: string, width: number): string => text + " ".repeat(Math.max(width - cell_len(text), 0))

export const cells = (text: string, start: number, end: number): string => {
  let out = ""
  let at = 0
  for (const ch of text) {
    const w = char_width(ch)
    if (at >= start && at + w <= end) out += ch
    at += w
  }
  return out
}

export const duration = (seconds: number): string => {
  const s = Math.trunc(seconds)
  const two = (n: number) => String(n).padStart(2, "0")
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`
}

export const plain = (line: Line): string => line.map(([, text]) => text).join("")

export const line_len = (line: Line): number => line.reduce((n, [, text]) => n + cell_len(text), 0)

export const styled = (style: string, text: string): Line => [[style, text]]

const CJK = "\u2e80-\u2fff\u3040-\u30ff\u3100-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff"
const OPEN = "（「『【《〈〔［｛“‘"
const CLOSE = "，。、；：！？）」』】》〉〕］｝”’…—·％"
const WORD = new RegExp(
  `\\s*(?:[${OPEN}]*[${CJK}][${CLOSE}]*|[${OPEN}${CLOSE}]+|[^\\s${CJK}${OPEN}${CLOSE}]+[${CLOSE}]*)\\s*`,
  "y"
)

export const words = (text: string): Array<readonly [number, number, string]> => {
  const out: Array<readonly [number, number, string]> = []
  let position = 0
  for (;;) {
    WORD.lastIndex = position
    const match = WORD.exec(text)
    if (match === null || match.index + match[0].length <= position) break
    out.push([match.index, match.index + match[0].length, match[0]])
    position = match.index + match[0].length
  }
  return out
}

const chop_cells = (text: string, width: number): Array<string> => {
  const lines: Array<string> = [""]
  let total = 0
  for (const ch of text) {
    const w = char_width(ch)
    if (total + w > width) {
      lines.push(ch)
      total = w
    } else {
      lines[lines.length - 1] += ch
      total += w
    }
  }
  return lines
}

export const divide_line = (text: string, width: number): Array<number> => {
  const breaks: Array<number> = []
  let offset = 0
  for (const [start_, , word] of words(text)) {
    let start = start_
    const length = cell_len(word.trimEnd())
    if (width - offset >= length) {
      offset += cell_len(word)
    } else if (length > width) {
      const folded = chop_cells(word, width)
      folded.forEach((piece, i) => {
        if (start) breaks.push(start)
        if (i === folded.length - 1) offset = cell_len(piece)
        else start += piece.length
      })
    } else if (offset && start) {
      breaks.push(start)
      offset = cell_len(word)
    }
  }
  return breaks
}

export const slice_line = (line: Line, start: number, end: number): Line => {
  const out: Array<Span> = []
  let at = 0
  for (const [style, text] of line) {
    const from = Math.max(start - at, 0)
    const to = Math.min(end - at, text.length)
    if (from < to) out.push([style, text.slice(from, to)])
    at += text.length
    if (at >= end) break
  }
  return out
}

const expand_tabs = (text: string, size: number): string => {
  if (!text.includes("\t")) return text
  let out = ""
  let column = 0
  for (const ch of text) {
    if (ch === "\t") {
      const n = size - (column % size)
      out += " ".repeat(n)
      column += n
    } else {
      out += ch
      column += char_width(ch)
    }
  }
  return out
}

export const split_lines = (line: Line): Lines => {
  const out: Lines = [[]]
  for (const [style, text] of line) {
    const parts = text.split("\n")
    parts.forEach((part, i) => {
      if (i) out.push([])
      if (part) (out[out.length - 1] as Array<Span>).push([style, part])
    })
  }
  return out
}

export const crop = (line: Line, width: number): Line => {
  if (line_len(line) <= width) return line
  const out: Array<Span> = []
  let used = 0
  for (const [style, text] of line) {
    let kept = ""
    for (const ch of text) {
      const w = char_width(ch)
      if (used + w > width) break
      kept += ch
      used += w
    }
    if (kept) out.push([style, kept])
    if (used >= width) break
  }
  return out
}

export type Justify = "default" | "left" | "center"

export const wrap = (line: Line, width: number, justify: Justify = "default", tab_size = 8): Lines => {
  const out: Lines = []
  for (const piece_ of split_lines(line)) {
    const piece: Line = piece_.map(([style, text]) => [style, expand_tabs(text, tab_size)] as const)
    const text = plain(piece)
    const offsets = [0, ...divide_line(text, width), text.length]
    for (let i = 0; i + 1 < offsets.length; i++) {
      let part = slice_line(piece, offsets[i]!, offsets[i + 1]!)
      const length = plain(part).length
      if (length > width) {
        const trailing = /\s+$/.exec(plain(part))
        if (trailing) part = slice_line(part, 0, length - Math.min(trailing[0].length, length - width))
      }
      if (justify === "left" || justify === "center") part = rstrip(part)
      if (justify === "center") {
        const excess = Math.max(width - line_len(part), 0)
        const left = Math.floor(excess / 2)
        part = [["", " ".repeat(left)], ...part, ["", " ".repeat(excess - left)]]
      }
      out.push(crop(part, width))
    }
  }
  return out
}

export const shaded = (style: string): boolean => /(^|\s)(band|on\s|bg:)/.test(style)

export const rstrip = (line: Line): Line => {
  const out = [...line]
  while (out.length) {
    const [style, text] = out[out.length - 1]!
    if (shaded(style)) break
    const trimmed = text.trimEnd()
    if (trimmed) {
      out[out.length - 1] = [style, trimmed]
      break
    }
    out.pop()
  }
  return out
}

export const text = (style: string, value: string): Renderable => (width) => wrap([[style, value]], width)

export const gutter = (width: number, mark: Line, body: Renderable, rest?: Line): Lines => {
  const lead = rest ?? [["", " ".repeat(line_len(mark))]]
  const rows = body(Math.max(width - line_len(mark), 10)).map(rstrip)
  while (rows.length && !rows[0]!.length) rows.shift()
  while (rows.length && !rows[rows.length - 1]!.length) rows.pop()
  return rows.map((row, i) => [...(i === 0 ? mark : lead), ...row])
}

const md_parser = new MarkdownIt()

const INLINE: Record<string, string> = { em: "markdown.em", strong: "markdown.strong", s: "markdown.s" }

const inline = (tokens: ReadonlyArray<Token>, base: string): Line => {
  const out: Array<Span> = []
  const stack: Array<string> = [base]
  const style = () => stack.filter(Boolean).join(" ")
  let link: { href: string; text: string } | null = null
  const put = (value: string, extra = "") => {
    if (link !== null) {
      link.text += value
      return
    }
    out.push([[style(), extra].filter(Boolean).join(" "), value])
  }
  for (const token of tokens) {
    const type = token.type
    if (type === "text") put(token.content)
    else if (type === "hardbreak") put("\n")
    else if (type === "softbreak") put(" ")
    else if (type === "code_inline") put(token.content, "markdown.code")
    else if (type === "link_open") link = { href: token.attrGet("href") ?? "", text: "" }
    else if (type === "link_close" && link !== null) {
      const { href, text: words } = link
      link = null
      put(words, "markdown.link")
      put(" (")
      put(href, "markdown.link_url")
      put(")")
    } else if (type === "image") put("🌆 " + token.content)
    else if (type === "html_inline") {
      if (token.content === "<kbd>") stack.push("bold")
      else if (token.content === "</kbd>") stack.pop()
    } else if (type.endsWith("_open") && INLINE[token.tag]) stack.push(INLINE[token.tag]!)
    else if (type.endsWith("_close") && INLINE[token.tag]) stack.pop()
  }
  return out
}

interface MdBlock {
  readonly render: Renderable
  readonly new_line: boolean
}

const close_of = (tokens: ReadonlyArray<Token>, at: number): number => {
  let depth = 0
  for (let i = at; i < tokens.length; i++) {
    depth += tokens[i]!.nesting
    if (depth === 0) return i
  }
  return tokens.length - 1
}

const stack_blocks = (blocks: ReadonlyArray<MdBlock>, separated: boolean): Renderable => (width) => {
  const out: Lines = []
  let new_line = false
  for (const block of blocks) {
    if (separated && new_line && out.length) out.push([])
    out.push(...block.render(width))
    new_line = block.new_line
  }
  return out
}

const table = (tokens: ReadonlyArray<Token>, from: number, to: number): Renderable => {
  const header: Array<Line> = []
  const rows: Array<Array<Line>> = []
  let in_head = false
  for (let i = from; i < to; i++) {
    const token = tokens[i]!
    if (token.type === "thead_open") in_head = true
    else if (token.type === "thead_close") in_head = false
    else if (token.type === "tr_open" && !in_head) rows.push([])
    else if (token.type === "inline") {
      const cell = inline(token.children ?? [], "")
      if (in_head) header.push(cell)
      else rows[rows.length - 1]!.push(cell)
    }
  }
  return (width) => {
    const columns = Math.max(header.length, ...rows.map((r) => r.length))
    const all = [header, ...rows]
    const longest = (cell: Line) => Math.max(0, ...split_lines(cell).map(line_len))
    const shortest = (cell: Line) => Math.max(0, ...words(plain(cell)).map(([, , w]) => cell_len(w.trim())))
    const widths = Array.from({ length: columns }, (_, c) => Math.max(0, ...all.map((r) => longest(r[c] ?? []))) + 2)
    const floors = Array.from({ length: columns }, (_, c) => Math.max(0, ...all.map((r) => shortest(r[c] ?? []))) + 2)
    const room = width - columns - 1
    while (widths.reduce((a, b) => a + b, 0) > room) {
      let at = -1
      for (let c = 0; c < columns; c++) {
        if (widths[c]! > floors[c]! && (at < 0 || widths[c]! > widths[at]!)) at = c
      }
      if (at < 0) at = widths.indexOf(Math.max(...widths))
      if (widths[at]! <= 3) break
      widths[at]! -= 1
    }
    const border = "markdown.table.border"
    const rule = (left: string, mid: string, right: string): Line =>
      [[border, left + widths.map((w) => "─".repeat(w)).join(mid) + right]]
    const row = (cells_: ReadonlyArray<Line>, head: boolean): Lines => {
      const shown = widths.map((w, c) => {
        const cell = cells_[c] ?? []
        const content = head ? cell.map(([s, t]) => [[s, "table.header"].filter(Boolean).join(" "), t] as const) : cell
        return wrap(content, w - 2, head ? "center" : "default")
      })
      const height = Math.max(1, ...shown.map((c) => c.length))
      return Array.from({ length: height }, (_, y) => {
        const line: Array<Span> = [[border, "│"]]
        shown.forEach((c, x) => {
          const part = c[y] ?? []
          line.push(["", " "], ...part, ["", " ".repeat(Math.max(widths[x]! - 2 - line_len(part), 0)) + " "])
          line.push([border, "│"])
        })
        return line
      })
    }
    const out: Lines = [rule("┌", "┬", "┐")]
    if (header.length) out.push(...row(header, true))
    rows.forEach((r, i) => {
      if (header.length || i) out.push(rule("├", "┼", "┤"))
      out.push(...row(r, false))
    })
    out.push(rule("└", "┴", "┘"))
    return out
  }
}

const PLAIN_LEXERS = new Set(["", "text", "default", "plaintext"])

const blocks_of = (tokens: ReadonlyArray<Token>, from: number, to: number): Array<MdBlock> => {
  const out: Array<MdBlock> = []
  let i = from
  while (i < to) {
    const token = tokens[i]!
    const type = token.type
    if (type === "paragraph_open" || type === "heading_open") {
      const end = close_of(tokens, i)
      const content = tokens.slice(i + 1, end).find((t) => t.type === "inline")
      const style = type === "heading_open" ? `markdown.${token.tag}` : ""
      const line = inline(content?.children ?? [], style)
      out.push({ render: (width) => wrap(line, width, "left"), new_line: true })
      i = end + 1
    } else if (type === "fence" || type === "code_block") {
      const lexer = (token.info ?? "").trim().split(" ")[0] ?? ""
      const code = token.content.trimEnd()
      const plain_code = PLAIN_LEXERS.has(lexer)
      out.push({
        render: (width) => wrap([[plain_code ? "markdown.code" : "", code]], width, "default", plain_code ? 8 : 4),
        new_line: true
      })
      i += 1
    } else if (type === "bullet_list_open" || type === "ordered_list_open") {
      const end = close_of(tokens, i)
      const items: Array<Renderable> = []
      let j = i + 1
      while (j < end) {
        const item_end = close_of(tokens, j)
        items.push(stack_blocks(blocks_of(tokens, j + 1, item_end), false))
        j = item_end + 1
      }
      const ordered = type === "ordered_list_open"
      const start = ordered ? Number(token.attrGet("start") ?? 1) : 1
      const last = start + items.length - 1
      const number_width = String(last).length + 2
      out.push({
        render: (width) =>
          items.flatMap((item, n) => {
            const lead = ordered ? number_width : 2
            const mark = ordered ? `${start + n}.`.padEnd(number_width) : "- "
            return item(Math.max(width - lead, 1)).map((line, k): Line => [
              [ordered ? "markdown.item.number" : "markdown.item.bullet", k === 0 ? mark : " ".repeat(lead)],
              ...line
            ])
          }),
        new_line: true
      })
      i = end + 1
    } else if (type === "blockquote_open") {
      const end = close_of(tokens, i)
      const inner = stack_blocks(blocks_of(tokens, i + 1, end), false)
      out.push({
        render: (width) =>
          inner(Math.max(width - 4, 1)).map((line): Line => [
            ["markdown.block_quote", "▌ "],
            ...line.map(([s, t]) => [["markdown.block_quote", s].filter(Boolean).join(" "), t] as const)
          ]),
        new_line: true
      })
      i = end + 1
    } else if (type === "table_open") {
      const end = close_of(tokens, i)
      out.push({ render: table(tokens, i, end), new_line: true })
      i = end + 1
    } else if (type === "hr") {
      out.push({ render: () => [[["markdown.hr", "---"]]], new_line: false })
      i += 1
    } else if (token.nesting === 1) {
      i = close_of(tokens, i) + 1
    } else {
      i += 1
    }
  }
  return out
}

export const markdown = (source: string): Renderable => {
  const tokens = md_parser.parse(source, {})
  return stack_blocks(blocks_of(tokens, 0, tokens.length), true)
}

export class Block {
  readonly build: Renderable
  readonly tag: string
  redraw: (() => void) | null = null

  constructor(build: Renderable, tag = "") {
    this.build = build
    this.tag = tag
  }

  changed(): void {
    this.redraw?.()
  }
}

export interface Console {
  readonly width: number
  readonly height: number
  print(block: Block): void
}

export class TextConsole implements Console {
  readonly out: (text: string) => void
  readonly width: number
  readonly height: number

  constructor(out: (text: string) => void, width = 80, height = 25) {
    this.out = out
    this.width = width
    this.height = height
  }

  print(block: Block): void {
    this.out(block.build(this.width).map((line) => plain(line) + "\n").join(""))
  }
}

export interface LogMarks {
  mark(): number
  drop_from(n: number): void
}

export class ScreenLog implements Console, LogMarks {
  width: number
  height: number
  on_change: () => void
  readonly entries: Array<{ readonly block: Block; lines: Lines | null }> = []

  constructor(width = 80, height = 24, on_change: () => void = () => {}) {
    this.width = width
    this.height = height
    this.on_change = on_change
  }

  print(block: Block): void {
    const entry: { readonly block: Block; lines: Lines | null } = { block, lines: null }
    block.redraw = () => {
      entry.lines = null
      this.on_change()
    }
    this.entries.push(entry)
    this.on_change()
  }

  mark(): number {
    return this.entries.length
  }

  drop_from(n: number): void {
    for (const entry of this.entries.splice(n)) entry.block.redraw = null
    this.on_change()
  }

  resize(width: number, height: number): void {
    if (width !== this.width) for (const entry of this.entries) entry.lines = null
    this.width = width
    this.height = height
  }

  lines(): Lines {
    const out: Lines = []
    for (const entry of this.entries) {
      entry.lines ??= entry.block.build(this.width)
      out.push(...entry.lines)
    }
    return out
  }

  tail(rows: number): Lines {
    const out: Lines = []
    for (let i = this.entries.length - 1; i >= 0 && out.length < rows; i--) {
      const entry = this.entries[i]!
      entry.lines ??= entry.block.build(this.width)
      out.unshift(...entry.lines)
    }
    return out.slice(-rows)
  }

  text(): Array<string> {
    return this.lines().map(plain)
  }
}

export interface InputHost {
  readonly busy: boolean
  readonly palette: Palette
  footer_parts(): readonly [string, number | null, string]
}

export class InputArea {
  readonly host: InputHost
  columns: number
  bar_kind: string = "wide"
  flash_text = ""
  flash_until = 0
  on_change: () => void = () => {}

  constructor(host: InputHost, columns = 80) {
    this.host = host
    this.columns = columns
  }

  flash(text: string, seconds = 4.0): void {
    this.flash_text = text
    this.flash_until = Date.now() / 1000 + seconds
    this.on_change()
  }

  placeholder(): string {
    return this.host.busy
      ? "Write to the model; it reads this before its next step"
      : "Ask anything · / commands · @ files"
  }

  hints(): Line {
    return this.host.busy ? [["dim", "enter queues a message"]] : [["dim", "? for shortcuts"]]
  }

  footer(): Line {
    const width = this.columns
    const [model, level, tail] = this.host.footer_parts()
    const flash = Date.now() / 1000 < this.flash_until
    const hint: Line = flash ? [["flash", this.flash_text]] : this.hints()
    const pieces = tail.split(" · ").filter(Boolean)
    const cost = pieces.filter((t) => t.includes("$"))
    const box = pieces.filter((t) => !t.includes("$"))
    const nominal = level !== null ? meter.bar_width(width, this.bar_kind) : 0
    const build = (n: number, with_cost: boolean, with_hint: boolean, with_box: boolean) => {
      const label = n ? "context " : level !== null ? `${round_(level * 100, 0)}% context` : ""
      const right: Array<Span> = label ? [["dim", label]] : []
      if (n) {
        for (const c of meter.footer(level ?? 0, n, this.host.palette, this.bar_kind)) right.push([c.style(), c.ch])
      }
      for (const t of [...(with_cost ? cost : []), ...(with_box ? box : [])]) {
        right.push(["dim", (right.length ? "   " : "") + t])
      }
      right.push(["", "  "])
      const left: Array<Span> = [["dim", "  " + model], ...(with_hint ? [["", "   "] as const, ...hint] : [])]
      return [left, right, n] as const
    }
    let left: Line = []
    let right: Line = []
    let done = false
    for (const [with_bar, with_cost, with_hint, with_box] of [
      [true, true, true, true],
      [false, true, true, true],
      [false, false, true, true],
      [false, false, flash, true],
      [false, false, flash, false]
    ] as const) {
      let [l, r, n] = build(with_bar ? nominal : 0, with_cost, with_hint, with_box)
      let over = line_len(l) + line_len(r) + 2 - width
      if (over > 0 && n - over >= BAR_MIN) {
        ;[l, r, n] = build(n - over, with_cost, with_hint, with_box)
        over = 0
      }
      left = l
      right = r
      if (over <= 0) {
        done = true
        break
      }
    }
    if (!done) {
      left = flash ? [["", "  "], ...hint] : [["dim", "  " + fit(model, Math.max(width - 4, 1))]]
      right = []
    }
    return [...left, ["", " ".repeat(Math.max(0, width - line_len(left) - line_len(right)))], ...right]
  }
}
