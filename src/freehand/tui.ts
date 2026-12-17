import MarkdownIt from "markdown-it"
import type Token from "markdown-it/lib/token.mjs"
import * as Effect from "effect/Effect"
import * as meter from "./meter.ts"
import { round_ } from "./runtime/pycompat.ts"
import { type Palette, syntax } from "./style.ts"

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

export const ago = (ts: number, now: number = Date.now() / 1000): string => {
  const s = Math.max(0, Math.trunc(now - ts))
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 2 * 86400) return "yesterday"
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`
  const d = new Date(ts * 1000)
  const two = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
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

export const MARK_START = "mark.start"
export const MARK_SPACE = "mark.space"
export const MARK_JOIN = "mark.join"

export const is_mark = (style: string): boolean => /(^|\s)mark\./.test(style)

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
  const total = line.reduce((n, [, text]) => n + text.length, 0)
  let at = 0
  for (const [style, text] of line) {
    if (!text.length) {
      if (is_mark(style) && at >= start && (at < end || at === total)) out.push([style, text])
      continue
    }
    if (at >= end) break
    const from = Math.max(start - at, 0)
    const to = Math.min(end - at, text.length)
    if (from < to) out.push([style, text.slice(from, to)])
    at += text.length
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
      if (part || is_mark(style)) (out[out.length - 1] as Array<Span>).push([style, part])
    })
  }
  return out
}

export const crop = (line: Line, width: number): Line => {
  if (line_len(line) <= width) return line
  const out: Array<Span> = []
  let used = 0
  for (const [style, text] of line) {
    if (!text.length) {
      if (is_mark(style)) out.push([style, text])
      continue
    }
    if (used >= width) break
    let kept = ""
    for (const ch of text) {
      const w = char_width(ch)
      if (used + w > width) break
      kept += ch
      used += w
    }
    if (kept) out.push([style, kept])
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
      const next = offsets[i + 1]!
      if (i + 2 < offsets.length && text.slice(offsets[i]!, next).trim() && text.slice(next, offsets[i + 2]).trim()) {
        part = [...part, [/\s/.test(text[next - 1]!) ? MARK_SPACE : MARK_JOIN, ""]]
      }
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
  const marks: Array<Span> = []
  while (out.length) {
    const [style, text] = out[out.length - 1]!
    if (!text.length && is_mark(style)) {
      marks.unshift(out.pop()!)
      continue
    }
    if (shaded(style)) break
    const trimmed = text.trimEnd()
    if (trimmed) {
      out[out.length - 1] = [style, trimmed]
      break
    }
    out.pop()
  }
  return [...out, ...marks]
}

export const text = (style: string, value: string): Renderable => (width) => wrap([[style, value]], width)

export const gutter = (width: number, mark: Line, body: Renderable, rest?: Line): Lines => {
  const lead = rest ?? [["", " ".repeat(line_len(mark))]]
  const rows = body(Math.max(width - line_len(mark), 10)).map(rstrip)
  while (rows.length && !rows[0]!.length) rows.shift()
  while (rows.length && !rows[rows.length - 1]!.length) rows.pop()
  return rows.map((row, i) => [...(i === 0 ? mark : lead), [MARK_START, ""], ...row])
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
      const spans: Line = plain_code ? [["markdown.code", code]] : syntax(code, lexer)
      out.push({ render: (width) => wrap(spans, width, "default", plain_code ? 8 : 4), new_line: true })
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
  reflow(): void
  repaint(): void
}

export type Pos = readonly [line: number, cell: number]

const GUTTER = /^ (?:[├╰]─ |│ {0,2}|› )/
const LEAD = /^\s*[^\p{L}\p{N}_\s]*\s*/u
const SELECTABLE = /[\p{L}\p{N}_./~:@%+=-]+/gu
const DOUBLE_CLICK = 0.4

export const mouse_capture = [true]

const before = (a: Pos, b: Pos): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

const same = (a: Pos | null, b: Pos | null): boolean => a !== null && b !== null && a[0] === b[0] && a[1] === b[1]

const in_cells = (text: string, start: number, end: number): string => {
  let out = ""
  let col = 0
  for (const ch of text) {
    if (start <= col && col < end) out += ch
    col += char_width(ch)
  }
  return out
}

export const highlight = (line: Line, start: number, end: number, mark = " reverse"): Line => {
  const out: Array<Span> = []
  let col = 0
  const put = (style: string, text: string) => {
    const last = out.at(-1)
    if (last && last[0] === style && !is_mark(style)) out[out.length - 1] = [style, last[1] + text]
    else out.push([style, text])
  }
  for (const [style, text] of line) {
    if (!text.length) {
      out.push([style, text])
      continue
    }
    for (const ch of text) {
      put(start <= col && col < end ? style + mark : style, ch)
      col += char_width(ch)
    }
  }
  return out
}

const dedent = (lines: ReadonlyArray<string>): Array<string> => {
  const indents = lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0])
  let common = indents[0] ?? ""
  for (const indent of indents) {
    while (!indent.startsWith(common)) common = common.slice(0, -1)
  }
  return lines.map((l) => (l.trim() ? l.slice(common.length) : ""))
}

interface Entry {
  readonly block: Block
  lines: Lines | null
}

export class ScreenLog implements Console, LogMarks {
  width: number
  height: number
  on_change: () => void
  on_copy: (text: string) => void = () => {}
  readonly entries: Array<Entry> = []
  offset = 0
  page = 10
  top = 0
  pane = 0
  sel: readonly [Pos, Pos] | null = null
  word = false
  query = ""
  found: Pos | null = null
  private starts: Array<number> = []
  private cache: Lines | null = null
  private seen = 0
  private pressed: readonly [number, Pos] = [0, [-1, -1]]

  constructor(width = 80, height = 24, on_change: () => void = () => {}) {
    this.width = width
    this.height = height
    this.on_change = on_change
  }

  print(block: Block): void {
    const entry: Entry = { block, lines: null }
    block.redraw = () => {
      entry.lines = null
      this.cache = null
      this.on_change()
    }
    this.entries.push(entry)
    this.cache = null
    this.on_change()
  }

  mark(): number {
    return this.entries.length
  }

  drop_from(n: number): void {
    for (const entry of this.entries.splice(n)) entry.block.redraw = null
    this.cache = null
    if (n === 0) this.whole()
    this.on_change()
  }

  reflow(): void {
    this.invalidate()
    this.whole()
    this.on_change()
  }

  repaint(): void {
    this.invalidate()
    this.on_change()
  }

  resize(width: number, height: number): void {
    this.height = height
    if (width === this.width) return
    let anchor: readonly [number, number] | null = null
    if (this.offset) {
      this.sync()
      let n = 0
      this.starts.forEach((start, i) => {
        if (start <= this.top) n = i
      })
      if (this.starts.length) anchor = [n, this.top - this.starts[n]!]
    }
    this.width = width
    this.invalidate()
    this.whole()
    if (anchor === null) return
    const [n, within] = anchor
    const count = this.layout().length
    const end = this.starts[n + 1] ?? count
    this.show_line(Math.min(this.starts[n]! + within, Math.max(end - 1, this.starts[n]!)))
  }

  lines(): Lines {
    return this.layout()
  }

  text(): Array<string> {
    return this.lines().map(plain)
  }

  plain(n: number): string {
    return plain(this.layout()[n] ?? [])
  }

  scroll(lines: number): void {
    this.sync()
    this.offset = Math.max(0, this.offset + lines)
    this.on_change()
  }

  view(height: number): Lines {
    const lines = this.sync()
    this.page = Math.max(height - 2, 1)
    this.pane = height
    this.offset = Math.min(this.offset, Math.max(lines.length - height, 0))
    const end = lines.length - this.offset
    this.top = Math.max(end - height, 0)
    const sel = this.ordered()
    const query = this.query.toLowerCase()
    const out: Lines = []
    for (let n = this.top; n < end; n++) {
      let line = lines[n]!
      if (query) {
        const text = plain(line).toLowerCase()
        for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
          const start = cell_len(text.slice(0, at))
          const current = same(this.found, [n, start])
          line = highlight(line, start, start + cell_len(query), current ? " search.current" : " search")
        }
      }
      if (sel && sel[0][0] <= n && n <= sel[1][0]) {
        const [lo, hi] = this.bounds(n)
        line = highlight(line, Math.max(n === sel[0][0] ? sel[0][1] : 0, lo),
          Math.min(n === sel[1][0] ? sel[1][1] : Infinity, hi))
      }
      out.push(line)
    }
    if (this.offset && out.length) {
      out[out.length - 1] = [["dim", `  ↓ ${this.offset} newer lines · scroll down, PgDn or End`]]
    }
    return out
  }

  show_line(line: number, row = 0): void {
    const count = this.sync().length
    this.offset = Math.max(0, count - (line - row) - (this.pane || 20))
    this.on_change()
  }

  bottom(): void {
    this.offset = 0
    this.on_change()
  }

  search(query: string, step = 0): readonly [number, number] {
    const lines = this.sync()
    this.query = query
    const q = query.toLowerCase()
    const hits: Array<Pos> = []
    if (q) {
      lines.forEach((line, n) => {
        const text = plain(line).toLowerCase()
        for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
          hits.push([n, cell_len(text.slice(0, at))])
        }
      })
    }
    if (!hits.length) {
      this.found = null
      this.on_change()
      return [0, 0]
    }
    const here: Pos = this.found ?? [lines.length, 0]
    let pick: number
    const at = hits.findIndex((h) => same(h, here))
    if (step === 0 && at >= 0) pick = at
    else if (step <= 0) {
      const earlier = hits.map((h, i) => [h, i] as const).filter(([h]) => before(h, here))
      pick = earlier.length ? earlier.at(-1)![1] : hits.length - 1
    } else {
      const later = hits.findIndex((h) => before(here, h))
      pick = later >= 0 ? later : 0
    }
    this.found = hits[pick]!
    this.show_line(this.found[0], Math.max(Math.floor((this.pane || 20) / 2) - 1, 0))
    return [pick + 1, hits.length]
  }

  end_search(): void {
    this.query = ""
    this.found = null
    this.on_change()
  }

  marks(): Array<number> {
    this.sync()
    return this.entries.flatMap((entry, i) => (entry.block.tag === "user" ? [this.starts[i]!] : []))
  }

  to_mark(step: number): boolean {
    const marks = this.marks()
    const top = this.top
    const ahead = step < 0 ? marks.filter((m) => m < top) : marks.filter((m) => m > top)
    if (!ahead.length) {
      if (step > 0 && this.offset) {
        this.bottom()
        return true
      }
      return false
    }
    this.show_line(step < 0 ? ahead.at(-1)! : ahead[0]!)
    return true
  }

  read(n: number): readonly [text: string, start: number, join: string | null] {
    const line = this.layout()[n] ?? []
    let start: number | null = null
    let join: string | null = null
    let col = 0
    for (const [style, text] of line) {
      if (text.length) col += cell_len(text)
      else if (style.split(" ").includes(MARK_START)) start = col
      else if (style.split(" ").includes(MARK_SPACE)) join = " "
      else if (style.split(" ").includes(MARK_JOIN)) join = ""
    }
    const text = plain(line)
    if (start === null) {
      const m = GUTTER.exec(text)
      start = m ? cell_len(m[0]) : 0
    }
    return [text, start, join]
  }

  bounds(n: number): readonly [number, number] {
    const [text, start] = this.read(n)
    return [start, cell_len(text.trimEnd())]
  }

  ordered(): readonly [Pos, Pos] | null {
    if (!this.sel || (same(this.sel[0], this.sel[1]) && !this.word)) return null
    const [a, b] = this.sel
    const [first, last] = before(b, a) ? [b, a] : [a, b]
    return [first, [last[0], last[1] + 1]]
  }

  press(row: number, col: number): void {
    this.sync()
    const at: Pos = [this.top + row, col]
    const now = Date.now() / 1000
    const last = this.pressed
    this.pressed = [now, at]
    this.sel = [at, at]
    this.word = false
    if (now - last[0] < DOUBLE_CLICK && same(last[1], at) && at[0] < this.layout().length) {
      const text = this.plain(at[0])
      for (const m of text.matchAll(SELECTABLE)) {
        const start = cell_len(text.slice(0, m.index))
        const end = start + cell_len(m[0])
        if (start <= col && col < end) {
          this.sel = [[at[0], start], [at[0], end - 1]]
          this.word = true
          break
        }
      }
    }
    this.on_change()
  }

  drag(row: number, col: number): void {
    if (this.sel === null) return
    this.sync()
    if (row <= 0 && this.top > 0) this.offset += 1
    else if (row >= this.pane - 1 && this.offset) this.offset -= 1
    this.sel = [this.sel[0], [this.top + Math.max(0, Math.min(row, this.pane - 1)), col]]
    this.on_change()
  }

  release(): void {
    const text = this.selected()
    if (text) this.on_copy(text)
    else this.sel = null
    this.on_change()
  }

  selected(): string {
    this.sync()
    const sel = this.ordered()
    if (!sel) return ""
    const out: Array<string> = []
    let join: string | null = null
    let lead = ""
    for (let n = sel[0][0]; n <= sel[1][0]; n++) {
      const [whole, first, wrapped] = this.read(n)
      const start = Math.max(n === sel[0][0] ? sel[0][1] : 0, first)
      let text = in_cells(whole, start, n === sel[1][0] ? sel[1][1] : Infinity).trimEnd()
      if (join !== null && out.length) {
        if (lead.trim() && text.startsWith(lead)) text = text.slice(lead.length)
        out[out.length - 1] = out.at(-1) ? out.at(-1)! + join + text.trimStart() : text.trimStart()
      } else {
        out.push(text)
        lead = LEAD.exec(text)![0]
      }
      join = wrapped
    }
    return (out.length > 1 ? dedent(out) : out).join("\n")
  }

  private layout(): Lines {
    if (this.cache !== null) return this.cache
    const out: Lines = []
    this.starts = []
    for (const entry of this.entries) {
      this.starts.push(out.length)
      entry.lines ??= entry.block.build(this.width)
      out.push(...entry.lines)
    }
    this.cache = out
    return out
  }

  private sync(): Lines {
    const lines = this.layout()
    if (this.offset) this.offset = Math.max(0, this.offset + lines.length - this.seen)
    this.seen = lines.length
    return lines
  }

  private invalidate(): void {
    for (const entry of this.entries) entry.lines = null
    this.cache = null
  }

  private whole(): void {
    this.offset = 0
    this.sel = null
    this.seen = this.layout().length
  }
}

export const MENU_ROWS = 8
export const INPUT_ROWS = 12
export const REWIND = "\x00rewind"
export const HISTORY = "\x00history"
export const MODEL = "\x00model"
export const PLACEHOLDER = /\[Pasted text #\d+ \+\d+ lines\]|\[Image #\d+\]/g
const HAS_PLACEHOLDER = new RegExp(PLACEHOLDER.source)
const WORD_RUN = /[a-zA-Z0-9_]+|[^a-zA-Z0-9_\s]+/g

const placeholders = (text: string): Array<readonly [number, number]> =>
  Array.from(text.matchAll(PLACEHOLDER), (m) => [m.index, m.index + m[0].length] as const)

const point_before = (text: string, at: number): number =>
  at >= 2 && /[\udc00-\udfff]/.test(text[at - 1]!) && /[\ud800-\udbff]/.test(text[at - 2]!) ? 2 : at > 0 ? 1 : 0

const point_after = (text: string, at: number): number =>
  at < text.length - 1 && /[\ud800-\udbff]/.test(text[at]!) ? 2 : at < text.length ? 1 : 0

export interface History {
  strings(): ReadonlyArray<string>
  append_string(text: string): void
}

export class MemoryHistory implements History {
  readonly list: Array<string>

  constructor(list: Array<string> = []) {
    this.list = list
  }

  strings(): ReadonlyArray<string> {
    return this.list
  }

  append_string(text: string): void {
    this.list.push(text)
  }
}

type Doc = readonly [text: string, cursor: number]

export class InputBuffer {
  text: string
  cursor: number
  selection: number | null = null
  readonly history: History
  undo_stack: Array<Doc> = []
  redo_stack: Array<Doc> = []
  working: Array<string> = []
  index = 0

  constructor(text = "", cursor = text.length, history: History = new MemoryHistory()) {
    this.history = history
    this.text = text
    this.cursor = cursor
    this.load_history()
  }

  load_history(): void {
    this.working = [...this.history.strings(), this.text]
    this.index = this.working.length - 1
  }

  reset(text = ""): void {
    this.restore_document(text, text.length)
    this.selection = null
    this.undo_stack = []
    this.redo_stack = []
    this.load_history()
  }

  span(start: number, end: number): readonly [number, number] {
    for (const [s, e] of placeholders(this.text)) {
      if (start === end && s < start && start < e) return [e, e]
      if (start < e && end > s) {
        start = Math.min(start, s)
        end = Math.max(end, e)
      }
    }
    return [start, end]
  }

  restore_document(text: string, cursor: number = text.length): void {
    this.text = text
    this.cursor = Math.max(0, Math.min(cursor, text.length))
  }

  set_document(text: string, cursor: number): void {
    const old = this.text
    if (old !== text && HAS_PLACEHOLDER.test(old)) {
      let start = 0
      while (start < Math.min(old.length, text.length) && old[start] === text[start]) start++
      let end = old.length
      let tail = text.length
      while (end > start && tail > start && old[end - 1] === text[tail - 1]) {
        end--
        tail--
      }
      const [left, right] = this.span(start, end)
      if (left !== start || right !== end) {
        const replacement = text.slice(start, tail)
        const joined = old.slice(0, left) + replacement + old.slice(right)
        cursor = cursor > tail
          ? cursor + joined.length - text.length
          : cursor >= start
          ? left + replacement.length
          : Math.min(cursor, left)
        text = joined
      }
    }
    this.restore_document(text, cursor)
  }

  before(): string {
    return this.text.slice(0, this.cursor)
  }

  insert_text(data: string): void {
    const [at] = this.span(this.cursor, this.cursor)
    this.restore_document(this.text.slice(0, at) + data + this.text.slice(at), at + data.length)
  }

  remove(start: number, end: number): string {
    const [s, e] = this.span(start, end)
    const removed = this.text.slice(s, e)
    this.restore_document(this.text.slice(0, s) + this.text.slice(e), s)
    return removed
  }

  delete_before_cursor(count = 1): string {
    return count <= 0 ? "" : this.remove(Math.max(0, this.cursor - count), this.cursor)
  }

  delete(count = 1): string {
    return count <= 0 ? "" : this.remove(this.cursor, Math.min(this.text.length, this.cursor + count))
  }

  cut_selection(): { readonly text: string } {
    const from = this.selection ?? this.cursor
    const start = Math.min(from, this.cursor)
    const end = Math.min(this.text.length, Math.max(from, this.cursor) + 1)
    this.selection = null
    return { text: this.remove(start, end) }
  }

  paste(data: string, after = false): void {
    const [at] = this.span(Math.min(this.text.length, this.cursor + (after ? 1 : 0)), Math.min(
      this.text.length,
      this.cursor + (after ? 1 : 0)
    ))
    this.restore_document(this.text.slice(0, at) + data + this.text.slice(at), at + data.length)
  }

  save_to_undo_stack(clear_redo = true): void {
    const top = this.undo_stack.at(-1)
    if (!top || top[0] !== this.text) this.undo_stack.push([this.text, this.cursor])
    if (clear_redo) this.redo_stack = []
  }

  undo(): void {
    while (this.undo_stack.length && this.undo_stack.at(-1)![0] === this.text) this.undo_stack.pop()
    const top = this.undo_stack.pop()
    if (!top) return
    this.redo_stack.push([this.text, this.cursor])
    this.restore_document(top[0], top[1])
  }

  redo(): void {
    const top = this.redo_stack.pop()
    if (!top) return
    this.save_to_undo_stack(false)
    this.restore_document(top[0], top[1])
  }

  row(): number {
    return (this.before().match(/\n/g) ?? []).length
  }

  line_start(at = this.cursor): number {
    return this.text.lastIndexOf("\n", at - 1) + 1
  }

  line_end(at = this.cursor): number {
    const end = this.text.indexOf("\n", at)
    return end < 0 ? this.text.length : end
  }

  go_to_history(index: number): void {
    this.working[this.index] = this.text
    this.index = index
    this.restore_document(this.working[index]!)
  }

  auto_up(): void {
    if (this.row() > 0) {
      const column = this.cursor - this.line_start()
      const start = this.line_start(this.line_start() - 1)
      this.cursor = Math.min(start + column, this.line_end(start))
    } else if (this.selection === null && this.index > 0) {
      this.go_to_history(this.index - 1)
    }
  }

  auto_down(): void {
    if (this.line_end() < this.text.length) {
      const column = this.cursor - this.line_start()
      const start = this.line_end() + 1
      this.cursor = Math.min(start + column, this.line_end(start))
    } else if (this.selection === null && this.index < this.working.length - 1) {
      this.go_to_history(this.index + 1)
    }
  }

  word_end(): number {
    const after = this.text.slice(this.cursor + 1)
    WORD_RUN.lastIndex = 0
    const m = WORD_RUN.exec(after)
    return m ? this.cursor + 1 + m.index + m[0].length : this.text.length
  }

  word_start(): number {
    const m = /(?:[a-zA-Z0-9_]+|[^a-zA-Z0-9_\s]+)\s*$/.exec(this.before())
    return m ? m.index : 0
  }

  next_word(): number {
    const rest = this.text.slice(this.cursor)
    const m = /^(?:[a-zA-Z0-9_]+|[^a-zA-Z0-9_\s]+)?[ \t]*/.exec(rest)!
    const n = m[0].length
    return n ? Math.min(this.cursor + n, this.line_end()) : this.cursor + point_after(this.text, this.cursor)
  }
}

export interface Key {
  readonly name: string
  readonly ctrl: boolean
  readonly meta: boolean
  readonly shift: boolean
  readonly sequence: string
}

export interface Suggestions {
  matches(query: string, limit: number): ReadonlyArray<string>
}

export interface InputHost {
  readonly busy: boolean
  readonly palette: Palette
  footer_parts(): readonly [string, number | null, string]
  readonly running?: boolean
  readonly queued?: ReadonlyArray<string>
  interrupt?(): void
  on_paste?(data: string): Effect.Effect<string>
  paste_image?(): Effect.Effect<string | null>
  take_back?(): string | null
  for_history?(text: string): string
  edit?(text: string): Effect.Effect<string | null>
}

export interface InputOptions {
  readonly commands?: Record<string, string>
  readonly files?: Suggestions | null
  readonly history?: History
  readonly needs_arg?: ReadonlySet<string>
  readonly vim?: boolean
  readonly rows?: number
  readonly log?: ScreenLog | null
}

type MenuRow = readonly [insert: string, label: string, description: string]

export class InputArea {
  readonly host: InputHost
  columns: number
  rows: number
  bar_kind: string = "wide"
  slam: meter.Slam | null = null
  bar_origin: readonly [number, number] = [0, 12]
  flash_text = ""
  flash_until = 0
  on_change: () => void = () => {}
  on_submit: (text: string | null) => void = () => {}
  fork: (effect: Effect.Effect<void>) => void = (effect) => {
    Effect.runFork(effect)
  }
  readonly buffer: InputBuffer
  commands: Record<string, string>
  files: Suggestions | null
  readonly needs_arg: ReadonlySet<string>
  vim: boolean
  vi_mode: "insert" | "navigation" = "insert"
  vi_operator = ""
  vi_register: string | null = null
  clipboard = ""
  readonly registers = new Map<string, string>()
  menu: Array<MenuRow> = []
  menu_at = 0
  menu_closed = false
  help = false
  help_page = 0
  left = ""
  last_esc = 0
  last_ctrl_c = 0
  last_ctrl_d = 0
  ctrl_x = false
  waiting = false
  question: Question | null = null
  readonly backlog: Array<() => void> = []
  readonly log: ScreenLog | null
  readonly find = new InputBuffer()
  finding: "typing" | "moving" | null = null
  found: readonly [number, number] = [0, 0]
  on_expand: () => void = () => {}

  constructor(host: InputHost, columns = 80, options: InputOptions = {}) {
    this.host = host
    this.columns = columns
    this.rows = options.rows ?? 24
    this.commands = options.commands ?? {}
    this.files = options.files ?? null
    this.needs_arg = options.needs_arg ?? new Set()
    this.vim = options.vim ?? false
    this.buffer = new InputBuffer("", 0, options.history)
    this.log = options.log ?? null
  }

  start_find(): void {
    if (this.log === null) {
      this.flash("Search works on the full screen; scroll the terminal back instead", 2.0)
      return
    }
    this.finding = "typing"
    this.find.reset()
    this.found = [0, 0]
  }

  find_changed(): void {
    if (this.finding && this.log !== null) {
      this.finding = "typing"
      this.found = this.log.search(this.find.text)
    }
  }

  step_find(step: number): void {
    if (this.log !== null && this.find.text) this.found = this.log.search(this.find.text, step)
  }

  end_find(): void {
    this.finding = null
    this.log?.end_search()
  }

  find_key(k: Key): void {
    const f = this.find
    const name = k.name
    const moving = this.finding === "moving"
    if (name === "escape" || (k.ctrl && name === "c")) return this.end_find()
    if ((k.ctrl && (name === "f" || name === "p")) || name === "return" || name === "up" ||
      (moving && !k.ctrl && !k.meta && k.sequence === "n")) {
      this.finding = "moving"
      return this.step_find(-1)
    }
    if ((k.ctrl && name === "n") || name === "down" || (moving && !k.ctrl && !k.meta && k.sequence === "N")) {
      this.finding = "moving"
      return this.step_find(1)
    }
    if (name === "backspace") f.delete_before_cursor(point_before(f.text, f.cursor))
    else if (name === "delete") f.delete(point_after(f.text, f.cursor))
    else if (name === "left") f.cursor -= point_before(f.text, f.cursor)
    else if (name === "right") f.cursor += point_after(f.text, f.cursor)
    else if (name === "home" || (k.ctrl && name === "a")) f.cursor = 0
    else if (name === "end" || (k.ctrl && name === "e")) f.cursor = f.text.length
    else if (k.ctrl || k.meta) return
    else {
      const text = name === "space" ? " " : k.sequence
      if (!text || Array.from(text).some((ch) => ch.charCodeAt(0) < 32 || ch === "\u007f")) return
      f.insert_text(text)
    }
    this.find_changed()
  }

  screen_key(k: Key): boolean {
    const name = k.name
    const log = this.log
    if (k.ctrl && name === "o") this.on_expand()
    else if ((name === "pageup" || name === "pagedown") && !this.help && log !== null) {
      log.scroll(name === "pageup" ? log.page : -log.page)
    } else if (name === "end" && log !== null && log.offset > 0) log.bottom()
    else if (name === "up" && (k.ctrl || k.meta)) {
      if (log !== null && !log.to_mark(-1)) this.flash("No earlier message of yours", 1.5)
    } else if (name === "down" && (k.ctrl || k.meta)) log?.to_mark(1)
    else if (k.ctrl && name === "f" && !this.finding) this.start_find()
    else return false
    return true
  }

  set_vim(on: boolean): void {
    this.vim = on
    this.vi_mode = "insert"
  }

  flash(text: string, seconds = 4.0): void {
    this.flash_text = text
    this.flash_until = Date.now() / 1000 + seconds
    this.on_change()
  }

  shell_mode(): boolean {
    return this.buffer.text.startsWith("!")
  }

  placeholder(): string {
    return this.host.busy
      ? "Write to the model; it reads this before its next step"
      : "Ask anything · / commands · @ files"
  }

  press(key: Key): void {
    const question = this.question
    if (question) {
      question.press(key)
      this.on_change()
    } else this.feed(() => this.key(key))
  }

  paste(data: string): void {
    const question = this.question
    if (question) {
      question.paste(data)
      this.on_change()
    } else this.feed(() => this.pasted(data.replaceAll("\r\n", "\n").replaceAll("\r", "\n")))
  }

  prefill(text: string): void {
    this.feed(() => {
      if (!text) return
      if (this.buffer.text) this.give_back(text)
      else this.buffer.reset(text)
    })
  }

  give_back(text: string): void {
    const typed = this.buffer.text
    this.buffer.restore_document(text + (typed.trim() ? "\n\n" + typed : ""), text.length)
    this.text_changed()
    this.on_change()
  }

  clear_input(): void {
    this.buffer.history.append_string(this.buffer.text)
    this.buffer.reset()
    this.flash("Cleared · ↑ brings it back", 2.0)
  }

  feed(step: () => void): void {
    if (this.waiting) this.backlog.push(step)
    else this.step(step)
  }

  step(step: () => void): void {
    const before = this.buffer.text
    step()
    if (this.buffer.text !== before) this.text_changed()
    this.on_change()
  }

  later<A>(work: Effect.Effect<A>, then: (value: A) => void): void {
    this.waiting = true
    this.fork(Effect.flatMap(work, (value) => Effect.sync(() => this.step(() => then(value)))).pipe(
      Effect.ensuring(Effect.sync(() => {
        this.waiting = false
        while (!this.waiting && this.backlog.length) this.step(this.backlog.shift()!)
      }))
    ))
  }

  pasted(data: string): void {
    if (this.finding) {
      this.find.insert_text(data.replaceAll("\n", " "))
      return this.find_changed()
    }
    const on_paste = this.host.on_paste
    if (on_paste) this.later(on_paste.call(this.host, data), (token) => this.buffer.insert_text(token))
    else this.buffer.insert_text(data)
  }

  text_changed(): void {
    this.menu_closed = false
    this.help = false
    this.menu = this.suggest(this.buffer.before())
    this.menu_at = 0
  }

  suggest(before: string): Array<MenuRow> {
    if (before.startsWith("/") && !before.includes(" ") && !before.includes("\n")) {
      const names = Object.keys(this.commands)
      const starts = names.filter((c) => c.startsWith(before))
      const inside = names.filter((c) =>
        before.length > 1 && c.slice(1).includes(before.slice(1)) && !starts.includes(c))
      return [...starts, ...inside].map((c) => [c, c, this.commands[c]!])
    }
    const word = before && !/\s$/.test(before) ? before.split(/\s+/).at(-1)! : ""
    if (word.startsWith("@") && this.files !== null) {
      return this.files.matches(word.slice(1), 30).map((p) =>
        ["@" + p + (p.endsWith("/") ? "" : " "), p, p.endsWith("/") ? "folder" : ""] as const
      )
    }
    return []
  }

  menu_visible(): boolean {
    return this.menu.length > 0 && !this.menu_closed
  }

  accept_menu(): string {
    const insert = this.menu[this.menu_at]![0]
    const before = this.buffer.before()
    const token = insert.startsWith("/") ? before : before.split(/\s+/).at(-1)!
    this.buffer.delete_before_cursor(token.length)
    this.buffer.insert_text(insert)
    this.text_changed()
    this.menu_closed = !insert.endsWith("/")
    return insert
  }

  submit(result?: string | null): void {
    if (result !== undefined) {
      this.on_submit(result)
      return
    }
    const text = this.buffer.text
    if (text.trim()) {
      const kept = this.host.for_history ? this.host.for_history(text) : text
      const strings = this.buffer.history.strings()
      if (kept.trim() && strings.at(-1) !== kept) this.buffer.history.append_string(kept)
    }
    this.buffer.reset()
    this.vi_mode = "insert"
    this.log?.bottom()
    this.on_submit(text)
  }

  stoppable(): boolean {
    return this.host.busy || Boolean(this.host.running)
  }

  edit(): void {
    const edit = this.host.edit
    if (!edit) return
    this.later(edit.call(this.host, this.buffer.text), (text) => {
      if (text !== null) this.buffer.restore_document(text)
    })
  }

  newline(): void {
    this.buffer.insert_text("\n")
  }

  key(k: Key): void {
    const b = this.buffer
    const name = k.name
    const now = Date.now() / 1000
    const plain = !k.ctrl && !k.meta
    const vi_nav = this.vim && this.vi_mode === "navigation"
    const ctrl_x = this.ctrl_x
    this.ctrl_x = false
    const undoing = (vi_nav && plain && name === "u") || (k.ctrl && (name === "_" || (vi_nav && name === "r")))
    if (!undoing) b.save_to_undo_stack()
    if (ctrl_x && k.ctrl && name === "e") return this.edit()
    if (this.screen_key(k)) return
    if (this.finding) return this.find_key(k)
    if ((name === "return" && (k.meta || k.shift)) || name === "linefeed" || (k.ctrl && name === "j")) {
      return this.newline()
    }
    if (name === "return") {
      if (this.menu_visible()) {
        const insert = this.menu[this.menu_at]![0]
        if (!insert.startsWith("/")) return void this.accept_menu()
        this.accept_menu()
        if (this.needs_arg.has(insert)) return b.insert_text(" ")
        return this.submit()
      }
      if (b.before().endsWith("\\")) {
        b.delete_before_cursor(1)
        return this.newline()
      }
      return this.submit()
    }
    if (name === "tab" && this.menu_visible()) return void this.accept_menu()
    if (name === "escape" && this.vim && this.vi_mode === "insert") {
      this.vi_mode = "navigation"
      if (b.cursor > b.line_start()) b.cursor -= point_before(b.text, b.cursor)
      return
    }
    if (vi_nav && this.vi_key(k)) return
    if ((name === "up" && plain) || (k.ctrl && name === "p")) {
      if (this.menu_visible()) this.menu_at = (this.menu_at - 1 + this.menu.length) % this.menu.length
      else if (this.help && name === "up") this.help_page = Math.max(0, this.help_page - 1)
      else if (!b.text && this.host.busy && (this.host.queued?.length ?? 0) > 0) this.take_back()
      else b.auto_up()
      return
    }
    if ((name === "down" && plain) || (k.ctrl && name === "n")) {
      if (this.menu_visible()) this.menu_at = (this.menu_at + 1) % this.menu.length
      else if (this.help && name === "down") this.help_page += 1
      else b.auto_down()
      return
    }
    if (name === "escape" && plain) return this.escape(now)
    if (k.ctrl) return this.control(name, now)
    if (k.meta) return this.meta(name)
    if (name === "backspace") return void b.delete_before_cursor(point_before(b.text, b.cursor))
    if (name === "delete") return void b.delete(point_after(b.text, b.cursor))
    if (name === "left") b.cursor -= point_before(b.text, b.cursor)
    else if (name === "right") b.cursor += point_after(b.text, b.cursor)
    else if (name === "home") b.cursor = b.line_start()
    else if (name === "end") b.cursor = b.line_end()
    else if (name === "pageup" && this.help) this.help_page = Math.max(0, this.help_page - 1)
    else if (name === "pagedown" && this.help) this.help_page += 1
    else if (name === "?" && !b.text && !vi_nav) {
      this.help = !this.help
      this.help_page = 0
    } else if (!vi_nav) this.type(k)
  }

  type(k: Key): void {
    const text = k.name === "space" ? " " : k.sequence
    if (text && !Array.from(text).some((ch) => ch.charCodeAt(0) < 32 || ch === "\u007f")) this.buffer.insert_text(text)
  }

  take_back(): void {
    const text = this.host.take_back?.() ?? null
    if (text === null) this.flash("The model has read it already", 2.0)
    else this.buffer.set_document(text, text.length)
  }

  escape(now: number): void {
    if (this.menu_visible()) this.menu_closed = true
    else if (this.help) this.help = false
    else if (this.stoppable()) this.host.interrupt?.()
    else if (now - this.last_esc < 1.0) {
      this.last_esc = 0
      if (this.buffer.text) this.clear_input()
      else this.submit(REWIND)
    } else {
      this.last_esc = now
      this.flash(this.buffer.text ? "Esc again to clear the input" : "Esc again to rewind", 1.0)
    }
  }

  kill(start: number, end: number): void {
    const removed = this.buffer.remove(start, end)
    if (removed) this.clipboard = removed
  }

  control(name: string, now: number): void {
    const b = this.buffer
    if (name === "c") {
      if (this.stoppable()) this.host.interrupt?.()
      else if (b.text) this.clear_input()
      else if (now - this.last_ctrl_c < 1.5) this.submit(null)
      else {
        this.last_ctrl_c = now
        this.flash("Press Ctrl-C again to quit", 1.5)
      }
    } else if (name === "d") {
      if (b.text) b.delete(point_after(b.text, b.cursor))
      else if (this.host.busy && now - this.last_ctrl_d > 3.0) {
        this.last_ctrl_d = now
        this.flash("The model is working: Esc stops the turn; Ctrl-D again stops it and quits", 3.0)
      } else this.submit(null)
    } else if (name === "g" && !this.menu_visible()) {
      this.edit()
    } else if (name === "x") {
      this.ctrl_x = true
    } else if (name === "r" && !this.menu_visible()) {
      this.left = b.text
      b.reset()
      this.submit(HISTORY)
    } else if (name === "v") {
      const paste_image = this.host.paste_image
      if (paste_image) this.later(paste_image.call(this.host), (token) => token && b.insert_text(token))
    } else if (name === "w") {
      const m = /\S+\s*$/.exec(b.before())
      this.kill(m ? m.index : 0, b.cursor)
    } else if (name === "k") {
      this.kill(b.cursor, b.cursor === b.line_end() ? b.cursor + 1 : b.line_end())
    } else if (name === "u") {
      this.kill(b.cursor === b.line_start() ? Math.max(0, b.cursor - 1) : b.line_start(), b.cursor)
    } else if (name === "y") {
      if (this.clipboard) b.paste(this.clipboard)
    } else if (name === "a") {
      b.cursor = b.line_start()
    } else if (name === "e") {
      b.cursor = b.line_end()
    } else if (name === "b") {
      b.cursor -= point_before(b.text, b.cursor)
    } else if (name === "h") {
      b.delete_before_cursor(point_before(b.text, b.cursor))
    } else if (name === "_") {
      b.undo()
    }
  }

  meta(name: string): void {
    const b = this.buffer
    if (name === "d") this.kill(b.cursor, b.word_end())
    else if (name === "backspace") this.kill(b.word_start(), b.cursor)
    else if (name === "b") b.cursor = b.word_start()
    else if (name === "f") b.cursor = b.word_end()
    else if (name === "p" || name === "P") {
      if (this.host.busy) this.flash("Alt-P switches the model once it is done (esc stops it)", 2.0)
      else {
        this.left = b.text
        this.submit(MODEL)
      }
    }
  }

  vi_target(name: string): readonly [number, number] | "line" | null {
    const b = this.buffer
    if (name === "w" || name === "W") return [b.cursor, b.next_word()]
    if (name === "e") return [b.cursor, b.word_end()]
    if (name === "b") return [b.word_start(), b.cursor]
    if (name === "$") return [b.cursor, b.line_end()]
    if (name === "0") return [b.line_start(), b.cursor]
    if (name === "l" || name === "right") return [b.cursor, b.cursor + point_after(b.text, b.cursor)]
    if (name === "h" || name === "left") return [b.cursor - point_before(b.text, b.cursor), b.cursor]
    return null
  }

  vi_store(text: string): void {
    if (!text) return
    if (this.vi_register !== null) this.registers.set(this.vi_register, text)
    else this.clipboard = text
  }

  vi_put(after: boolean): void {
    const text = this.vi_register !== null ? this.registers.get(this.vi_register) ?? "" : this.clipboard
    this.vi_register = null
    if (!text) return
    const b = this.buffer
    b.paste(text, after && b.text.length > 0)
    b.cursor = Math.max(0, b.cursor - 1)
  }

  vi_key(k: Key): boolean {
    const b = this.buffer
    const name = k.sequence.length === 1 && !k.ctrl ? k.sequence : k.name
    if (k.ctrl && k.name === "r") {
      b.redo()
      return true
    }
    if (k.ctrl || k.meta) return false
    if (this.vi_operator === '"') {
      this.vi_register = name
      this.vi_operator = ""
      return true
    }
    if (this.vi_operator) {
      const op = this.vi_operator
      this.vi_operator = ""
      const target = name === op ? "line" : this.vi_target(op === "c" && name === "w" ? "e" : name)
      if (target === null) {
        this.vi_register = null
        return true
      }
      const [start, end] = target === "line" ? [b.line_start(), b.line_end()] : target
      const [s, e] = b.span(Math.min(start, end), Math.max(start, end))
      this.vi_store(b.text.slice(s, e))
      this.vi_register = null
      if (op !== "y") b.remove(s, e)
      if (op === "c") this.vi_mode = "insert"
      return true
    }
    if (["d", "c", "y", '"'].includes(name)) this.vi_operator = name
    else if (name === "i") this.vi_mode = "insert"
    else if (name === "a") {
      b.cursor += point_after(b.text, b.cursor)
      this.vi_mode = "insert"
    } else if (name === "I") {
      b.cursor = b.line_start()
      this.vi_mode = "insert"
    } else if (name === "A") {
      b.cursor = b.line_end()
      this.vi_mode = "insert"
    } else if (name === "x") {
      this.vi_store(b.delete(point_after(b.text, b.cursor)))
      this.vi_register = null
    } else if (name === "D" || name === "C") {
      this.vi_store(b.remove(b.cursor, b.line_end()))
      this.vi_register = null
      if (name === "C") this.vi_mode = "insert"
    } else if (name === "p" || name === "P") this.vi_put(name === "p")
    else if (name === "u") b.undo()
    else if (name === "j") b.auto_down()
    else if (name === "k") b.auto_up()
    else if (name === "h" || name === "left") {
      b.cursor = Math.max(b.cursor - point_before(b.text, b.cursor), b.line_start())
    } else if (name === "l" || name === "right") {
      b.cursor = Math.min(b.cursor + point_after(b.text, b.cursor), Math.max(b.line_end() - 1, b.line_start()))
    } else if (name === "0") b.cursor = b.line_start()
    else if (name === "$") b.cursor = Math.max(b.line_end() - 1, b.line_start())
    else if (name === "w" || name === "W") b.cursor = b.next_word()
    else if (name === "b") b.cursor = b.word_start()
    else if (name === "e") b.cursor = Math.max(b.word_end() - 1, b.cursor)
    else return false
    return true
  }

  hints(): Line {
    if (this.finding) {
      const [which, count] = this.found
      const got = this.find.text ? (count ? `${which} of ${count}` : "no match") : "type to search"
      return [["accent", got], ["dim", " · enter/n older · N newer · esc close"]]
    }
    if (this.vim && this.vi_mode === "navigation") return [["accent", "-- NORMAL --"], ["dim", " · i or a to type"]]
    if (this.shell_mode()) {
      return [["prompt.shell", "! shell"], ["dim", " · the model sees the output · !! keeps it private"]]
    }
    return this.host.busy ? [["dim", "enter queues a message"]] : [["dim", "? for shortcuts"]]
  }

  input_lines(width: number = this.columns, most = INPUT_ROWS): Lines {
    if (this.finding) {
      const f = this.find
      const head: Line = [["accent.bold", "⌕ "], ["dim", "search: "]]
      const after = f.text.slice(f.cursor)
      const at = after ? Array.from(after)[0]! : " "
      return [crop([...head, ["", f.text.slice(0, f.cursor)], ["reverse", at], ["", after.slice(at.length)]], width)]
    }
    const b = this.buffer
    const room = Math.max(width - 2, 1)
    const rows: Array<Array<Span>> = []
    let cursor_row = 0
    if (!b.text) {
      const [first = " ", ...rest] = Array.from(fit(this.placeholder(), room))
      return [[["accent.bold", "› "], ["placeholder reverse", first], ["placeholder", rest.join("")]]]
    }
    const shell = b.text.startsWith("!") ? (b.text.startsWith("!!") ? 2 : 1) : 0
    let row: Array<Span> = shell ? [["prompt.shell", "!".repeat(shell) + " "]] : [["accent.bold", "› "]]
    let used = shell ? shell + 1 - 2 : 0
    const put = (style: string, ch: string, w: number) => {
      if (used + w > room) {
        rows.push(row)
        row = [["", "  "]]
        used = 0
      }
      const last = row.at(-1)
      if (last && last[0] === style && row.length > 1) row[row.length - 1] = [style, last[1] + ch]
      else row.push([style, ch])
      used += w
    }
    let at = shell
    for (const ch of b.text.slice(shell)) {
      const here = at === b.cursor
      if (here) cursor_row = rows.length
      if (ch === "\n") {
        if (here) put("reverse", " ", 1)
        rows.push(row)
        row = [["", "  "]]
        used = 0
      } else {
        put(here ? "reverse" : "", ch, char_width(ch))
      }
      at += ch.length
    }
    if (b.cursor >= b.text.length) {
      cursor_row = rows.length + (used + 1 > room ? 1 : 0)
      put("reverse", " ", 1)
    }
    rows.push(row)
    if (rows.length <= most) return rows
    const start = Math.max(0, Math.min(cursor_row - most + 1, rows.length - most))
    return rows.slice(start, start + most)
  }

  menu_lines(width: number = this.columns): Lines {
    if (!this.menu.length) return []
    const start = Math.max(0, Math.min(this.menu_at - Math.floor(MENU_ROWS / 2), this.menu.length - MENU_ROWS))
    const rows = this.menu.slice(start, start + MENU_ROWS)
    const label_w = Math.min(Math.max(...this.menu.map((r) => cell_len(r[1]))) + 3, 40, Math.max(width - 4, 10))
    const out: Lines = rows.map(([, label, desc], n) => {
      const sel = start + n === this.menu_at
      const line: Array<Span> = [sel ? ["suggest.mark", " ❯ "] : ["", "   "],
        [sel ? "suggest.selected" : "suggest", pad(fit(label, label_w - 1), label_w)]]
      if (desc && width - label_w - 4 >= 12) {
        line.push([sel ? "suggest.desc.selected" : "suggest.desc", fit(desc, width - label_w - 4)])
      }
      return line
    })
    if (this.menu.length > MENU_ROWS) {
      out.push([["dim", `   ${this.menu_at + 1} of ${this.menu.length} · ↑↓ for more`]])
    }
    return out
  }

  help_lines(width: number = this.columns): Lines {
    const key_w = Math.max(...SHORTCUTS.map(([k]) => cell_len(k))) + 1
    const what_w = Math.max(...SHORTCUTS.map(([, w]) => cell_len(w))) + 1
    const cols = Math.max(1, Math.min(3, Math.floor((width - 1) / (2 + key_w + what_w))))
    const count_rows = Math.ceil(SHORTCUTS.length / cols)
    const lines: Lines = []
    for (let r = 0; r < count_rows; r++) {
      const line: Array<Span> = []
      for (let c = 0; c < cols; c++) {
        const shortcut = SHORTCUTS[c * count_rows + r]
        if (shortcut) line.push(["key", "  " + pad(shortcut[0], key_w)], ["dim", pad(shortcut[1], what_w)])
      }
      lines.push(line)
    }
    const available = Math.max(2, this.rows - 5 - (this.host.busy ? 2 : 0))
    const paged = lines.length > available
    const count = paged ? available - 1 : available
    const pages = Math.max(1, Math.ceil(lines.length / count))
    this.help_page = Math.min(this.help_page, pages - 1)
    const shown = lines.slice(this.help_page * count, (this.help_page + 1) * count)
    if (paged) shown.push([["dim", ` ${this.help_page + 1}/${pages} · ↑↓ more · esc close`]])
    return shown
  }

  footer(): Line {
    const width = this.columns
    const [model, level, tail] = this.host.footer_parts()
    const flashing = Date.now() / 1000 < this.flash_until
    const hint: Line = flashing && !this.finding ? [["flash", this.flash_text]] : this.hints()
    const flash = flashing || this.finding !== null
    const pieces = tail.split(" · ").filter(Boolean)
    const cost = pieces.filter((t) => t.includes("$"))
    const box = pieces.filter((t) => !t.includes("$"))
    const nominal = level !== null ? meter.bar_width(width, this.bar_kind) : 0
    const build = (n: number, with_cost: boolean, with_hint: boolean, with_box: boolean) => {
      const label = n ? "context " : level !== null ? `${round_(level * 100, 0)}% context` : ""
      const right: Array<Span> = label ? [["dim", label]] : []
      if (n) {
        const cells = meter.footer(level ?? 0, n, this.host.palette, this.bar_kind)
        if (this.slam) right.push(["", " ".repeat(cells.length)])
        else for (const c of cells) right.push([c.style(), c.ch])
      }
      for (const t of [...(with_cost ? cost : []), ...(with_box ? box : [])]) {
        right.push(["dim", (right.length ? "   " : "") + t])
      }
      right.push(["", "  "])
      const left: Array<Span> = [["dim", "  " + model], ...(with_hint ? [["", "   "] as const, ...hint] : [])]
      return [left, right, n, label] as const
    }
    let left: Line = []
    let right: Line = []
    let size = 0
    let label = ""
    let done = false
    for (const [with_bar, with_cost, with_hint, with_box] of [
      [true, true, true, true],
      [false, true, true, true],
      [false, false, true, true],
      [false, false, flash, true],
      [false, false, flash, false]
    ] as const) {
      let [l, r, n, lab] = build(with_bar ? nominal : 0, with_cost, with_hint, with_box)
      let over = line_len(l) + line_len(r) + 2 - width
      if (over > 0 && n - over >= BAR_MIN) {
        ;[l, r, n, lab] = build(n - over, with_cost, with_hint, with_box)
        over = 0
      }
      left = l
      right = r
      size = n
      label = lab
      if (over <= 0) {
        done = true
        break
      }
    }
    if (!done) {
      left = flash ? [["", "  "], ...hint] : [["dim", "  " + fit(model, Math.max(width - 4, 1))]]
      right = []
    }
    this.bar_origin = [Math.max(0, width - line_len(right)) + cell_len(label), size || 12]
    return [...left, ["", " ".repeat(Math.max(0, width - line_len(left) - line_len(right)))], ...right]
  }

  stage(): Lines {
    if (!this.slam) return []
    return meter.stage(this.slam, this.columns, this.host.palette, this.bar_origin, null, this.bar_kind)
      .map((row) => row.map((c): Span => [c.style(), c.ch]))
  }

  play_slam(before: number, after: number, note = "", by_model = true, on_done: (() => void) | null = null): void {
    const slam = new meter.Slam(before, after, note, null, by_model)
    this.slam = slam
    const tick: Effect.Effect<void> = Effect.suspend(() =>
      this.slam === slam && !slam.done()
        ? Effect.andThen(Effect.sync(() => this.on_change()), Effect.andThen(Effect.sleep(1000 / meter.REFRESH), tick))
        : Effect.void
    )
    this.fork(tick.pipe(Effect.ensuring(Effect.sync(() => {
      on_done?.()
      if (this.slam === slam) this.slam = null
      this.on_change()
    }))))
  }
}

export const PICKER_ROWS = 10
export const PICKER_SHORT = 6
export const PICKER_LABEL = 36
export const TAIL_LINES = 5
const OSC = new RegExp("\\u001b\\]" + "[^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)", "g")

export const wrap_words = (text: string, width: number): Array<string> => {
  const lines: Array<string> = []
  let line = ""
  for (let word of text.split(" ")) {
    while (cell_len(word) > width) {
      const room = width - cell_len(line) - (line ? 1 : 0)
      const head = room > 0 ? cells(word, 0, room) : ""
      lines.push((line && head ? line + " " : line) + head)
      line = ""
      word = word.slice(head.length)
    }
    if (line && cell_len(line) + 1 + cell_len(word) > width) {
      lines.push(line)
      line = word
    } else {
      line = line ? `${line} ${word}` : word
    }
  }
  return line || !lines.length ? [...lines, line] : lines
}

export interface PickerOptions {
  readonly subtitle?: string
  readonly hint?: string
  readonly height?: number | null
}

export const picker_body = (
  title: string,
  rows: ReadonlyArray<readonly [string, string]>,
  shown: ReadonlyArray<number>,
  at: number,
  width: number,
  options: PickerOptions = {}
): Lines => {
  const subtitle = options.subtitle ?? ""
  const hint = options.hint ?? ""
  const paragraphs = subtitle ? subtitle.split(/\r\n|\r|\n/) : []
  let out: Lines = [[["title", ` ${fit(title, Math.max(width - 2, 8))}`]]]
  for (const para of paragraphs) {
    for (const line of wrap_words(para.trim(), Math.max(width - 2, 8))) out.push([["dim", ` ${line}`]])
  }
  out.push([])
  if (!shown.length) out.push([["dim", "   nothing matches"]])
  const pos = Math.max(shown.indexOf(at), 0)
  const start = Math.max(0, Math.min(pos - Math.floor(PICKER_ROWS / 2), shown.length - PICKER_ROWS))
  const room = Math.max(width - 4, 12)
  const label_max = Math.max(0, ...shown.map((i) => cell_len(rows[i]![0])))
  const detail_max = Math.max(0, ...shown.map((i) => cell_len(rows[i]![1])))
  const short = rows.length <= PICKER_SHORT
  const stacked = detail_max > 0 && short && (label_max + 2 + detail_max > room || label_max > PICKER_LABEL)
  const label_w = Math.min(label_max, stacked || !detail_max ? room : Math.max(room - 14, 10))
  const detail_w = stacked ? 0 : Math.max(Math.min(detail_max, room - label_w - 2), 0)
  for (const i of shown.slice(start, start + PICKER_ROWS)) {
    const sel = i === at
    const [label, detail] = rows[i]!
    const band = sel ? " band" : ""
    const desc = (sel ? "suggest.desc.selected" : "suggest.desc") + band
    const look = (sel ? "suggest.selected" : "suggest") + band
    const [first, ...more] = short ? wrap_words(label, label_w) : [fit(label, label_w)]
    const line: Array<Span> = [sel ? ["suggest.mark" + band, " ❯ "] : ["", "   "], [look, pad(first!, label_w)]]
    if (detail_w) line.push([desc, "  " + pad(fit(detail, detail_w), detail_w)])
    if (sel) line.push([band.trim(), " ".repeat(Math.max(width - line_len(line), 0))])
    out.push(line)
    for (const extra of more) out.push([[look, pad("   " + extra, sel ? width : 0)]])
    if (stacked && detail) {
      for (const extra of wrap_words(detail, room - 2)) out.push([[desc, pad("     " + extra, sel ? width : 0)]])
    }
  }
  if (shown.length > PICKER_ROWS) out.push([["dim", `   ${pos + 1} of ${shown.length}`]])
  out.push([], [["dim", " " + fit(hint, Math.max(width - 2, 8))]])
  const height = options.height ?? null
  if (height !== null && out.length > height) {
    out = [[["title", ` ${fit(title, Math.max(width - 2, 1))}`]]]
    if (subtitle && height >= 6) out.push([["dim", " " + fit(subtitle.split(/\s+/).filter(Boolean).join(" "),
      Math.max(width - 2, 1))]])
    const count = Math.max(1, height - out.length - 2)
    const first = Math.max(0, Math.min(pos - Math.floor(count / 2), shown.length - count))
    for (const i of shown.slice(first, first + count)) {
      const selected = i === at
      out.push([[selected ? "suggest.mark" : "", selected ? " ❯ " : "   "],
        [selected ? "suggest.selected" : "suggest", fit(rows[i]![0], Math.max(width - 4, 1))]])
    }
    if (!shown.length) out.push([["dim", "   nothing matches"]])
    out.push([["dim", ` ${shown.length ? pos + 1 : 0} of ${shown.length}`]])
    out.push([["dim", " " + fit(hint, Math.max(width - 2, 1))]])
  }
  return out
}

export interface Question {
  readonly title: string
  lines(width: number, height: number): Lines
  press(key: Key): void
  paste(text: string): void
}

export type Picked = number | string | readonly [string, number | null] | null

export interface SelectOptions {
  readonly subtitle?: string
  readonly initial?: number
  readonly filterable?: boolean
  readonly typed?: readonly [string, string] | null
  readonly actions?: Readonly<Record<string, string>>
  readonly keys?: string
}

const printable = (text: string): boolean =>
  text.length > 0 && !Array.from(text).some((ch) => ch.charCodeAt(0) < 32 || ch === "\u007f")

const chord = (key: Key): string => (key.ctrl ? "c-" : "") + key.name

export class Select implements Question {
  readonly title: string
  readonly rows: ReadonlyArray<readonly [string, string]>
  readonly options: SelectOptions
  readonly done: (picked: Picked) => void
  at: number
  filter = ""

  constructor(
    title: string,
    rows: ReadonlyArray<readonly [string, string]>,
    options: SelectOptions,
    done: (picked: Picked) => void
  ) {
    this.title = title
    this.rows = rows
    this.options = options
    this.done = done
    this.at = Math.max(0, Math.min(options.initial ?? 0, rows.length - 1))
  }

  get filterable(): boolean {
    return this.options.filterable ?? true
  }

  offered(): boolean {
    const q = this.filter.trim()
    return Boolean(this.options.typed && q && !this.rows.some(([label]) => label === q))
  }

  every(): ReadonlyArray<readonly [string, string]> {
    const typed = this.options.typed
    return typed && this.offered() ? [...this.rows, [typed[0].replace("{}", this.filter.trim()), typed[1]]] : this.rows
  }

  shown(): Array<number> {
    const q = this.filter.toLowerCase()
    const found = this.rows.flatMap(([label, detail], i) =>
      label.toLowerCase().includes(q) || detail.toLowerCase().includes(q) ? [i] : []
    )
    return this.offered() ? [...found, this.rows.length] : found
  }

  move(step: number): void {
    const idx = this.shown()
    if (!idx.length) return
    const pos = Math.max(idx.indexOf(this.at), 0)
    this.at = idx[Math.max(0, Math.min(idx.length - 1, pos + step))]!
  }

  lines(width: number, height: number): Lines {
    const keys = this.options.keys
    let hint = "↑↓ move · enter select · esc cancel" + (keys ? ` · ${keys}` : "")
    if (this.filterable) hint += this.filter ? ` · filter: ${this.filter}` : " · type to filter"
    return picker_body(this.title, this.every(), this.shown(), this.at, width, {
      subtitle: this.options.subtitle ?? "",
      hint,
      height: Math.max(4, height)
    })
  }

  typed(text: string): void {
    if (!this.filterable || !printable(text)) return
    this.filter += text
    const idx = this.shown()
    if (idx.length && !idx.includes(this.at)) this.at = idx[0]!
  }

  press(key: Key): void {
    const name = key.name
    const actions = this.options.actions ?? {}
    const action = actions[chord(key)]
    if (action !== undefined) {
      const idx = this.shown()
      this.done([action, idx.includes(this.at) && this.at !== this.rows.length ? this.at : null])
    } else if (name === "up" || (key.ctrl && name === "p")) this.move(-1)
    else if (name === "down" || (key.ctrl && name === "n")) this.move(1)
    else if (name === "pageup") this.move(-PICKER_ROWS)
    else if (name === "pagedown") this.move(PICKER_ROWS)
    else if (name === "return") {
      const idx = this.shown()
      const at = idx.includes(this.at) ? this.at : idx.length ? idx[0]! : null
      this.done(at === this.rows.length && this.offered() ? this.filter.trim() : at)
    } else if (name === "escape" || (key.ctrl && (name === "c" || name === "d"))) this.done(null)
    else if (name === "backspace") this.filter = this.filter.slice(0, -1)
    else if (!key.ctrl && !key.meta) this.typed(name === "space" ? " " : key.sequence)
  }

  paste(text: string): void {
    this.typed(text.replace(/[\r\n]+/g, " "))
  }
}

export interface AskOptions {
  readonly subtitle?: string
  readonly default?: string
  readonly hidden?: boolean
}

export class Ask implements Question {
  readonly title: string
  readonly options: AskOptions
  readonly done: (text: string | null) => void
  readonly buffer: InputBuffer

  constructor(title: string, options: AskOptions, done: (text: string | null) => void) {
    this.title = title
    this.options = options
    this.done = done
    this.buffer = new InputBuffer(options.default ?? "")
  }

  lines(width: number): Lines {
    const hidden = this.options.hidden ?? false
    const subtitle = this.options.subtitle ?? ""
    const out: Lines = [[["title", ` ${this.title}`]]]
    for (const para of subtitle ? subtitle.split(/\r\n|\r|\n/) : []) {
      for (const line of wrap_words(para.trim(), Math.max(width - 2, 8))) out.push([["dim", ` ${line}`]])
    }
    const b = this.buffer
    const shown = hidden ? "•".repeat(Array.from(b.text).length) : b.text
    const at = hidden ? Array.from(b.text.slice(0, b.cursor)).length : b.cursor
    const before = shown.slice(0, at)
    const under = shown.slice(at) || " "
    const head = Array.from(under)[0]!
    out.push([["accent.bold", " › "], ["", before], ["reverse", head], ["", under.slice(head.length)]])
    const count = b.text && hidden ? `${b.text.length} characters · ` : ""
    out.push([], [["dim", ` ${count}enter ${hidden ? "save" : "done"} · esc cancel`]])
    return out
  }

  press(key: Key): void {
    const b = this.buffer
    const name = key.name
    if (name === "return") {
      const text = this.options.hidden ? b.text.split(/\s+/).join("") : b.text.trim()
      this.done(text || null)
    } else if (name === "escape" || (key.ctrl && (name === "c" || name === "d"))) this.done(null)
    else if (name === "backspace" || (key.ctrl && name === "h")) b.delete_before_cursor(point_before(b.text, b.cursor))
    else if (name === "delete") b.delete(point_after(b.text, b.cursor))
    else if (name === "left" || (key.ctrl && name === "b")) b.cursor -= point_before(b.text, b.cursor)
    else if (name === "right" || (key.ctrl && name === "f")) b.cursor += point_after(b.text, b.cursor)
    else if (name === "home" || (key.ctrl && name === "a")) b.cursor = 0
    else if (name === "end" || (key.ctrl && name === "e")) b.cursor = b.text.length
    else if (key.ctrl && name === "u") b.remove(0, b.cursor)
    else if (key.ctrl && name === "k") b.remove(b.cursor, b.text.length)
    else if (key.ctrl && name === "w") {
      const m = /\S+\s*$/.exec(b.before())
      b.remove(m ? m.index : 0, b.cursor)
    } else if (!key.ctrl && !key.meta) {
      const text = name === "space" ? " " : key.sequence
      if (printable(text)) b.insert_text(text)
    }
  }

  paste(text: string): void {
    const words = text.split(/\s+/).filter(Boolean)
    this.buffer.insert_text(this.options.hidden ? words.join("") : words.join(" "))
  }
}

export class Wait implements Question {
  readonly title: string
  readonly tail: (() => string) | null
  readonly stop: () => void
  readonly t0 = Date.now() / 1000
  whole = false

  constructor(label: string, tail: (() => string) | null, stop: () => void) {
    this.title = label
    this.tail = tail
    this.stop = stop
  }

  lines(width: number, height: number): Lines {
    const secs = Date.now() / 1000 - this.t0
    const keys = " · esc to stop waiting" + (this.tail ? " · ctrl+o all of it" : "")
    const out: Lines = [[["accent", ` ${SPIN[Math.trunc(secs * 8) % SPIN.length]} `], ["", this.title],
      ["dim", `  ${duration(secs)}${keys}`]]]
    const text = (this.tail ? this.tail() : "").replace(/\n+$/, "")
    let lines = text ? text.split(/\r\n|\r|\n/) : []
    const keep = this.whole ? Math.max(height - 6, 3) : TAIL_LINES
    if (lines.length > keep) lines = [`… +${lines.length - keep + 1} lines`, ...lines.slice(-(keep - 1))]
    for (const line of lines) {
      const shown = fit(line.replace(OSC, "").replace(/\t/g, "    "), Math.max(width - 6, 10))
      out.push([["rule", "   │ "], ["dim", shown]])
    }
    return out
  }

  press(key: Key): void {
    if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) this.stop()
    else if (key.ctrl && key.name === "o") this.whole = !this.whole
  }

  paste(): void {}
}
