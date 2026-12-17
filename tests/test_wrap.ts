import { expect, it } from "@effect/vitest"
import * as tui from "../src/freehand/tui.ts"

const TEXT = "刚才我按你的要求执行了 sleep 30; echo done（超时设置为 60 秒），但这个命令还没跑完就被你中断了。" +
  "因此这次它并没有输出 done，我目前也没法告诉你它已经完成。如果需要，我可以重新运行一次。"

const lines = (text: string, width: number): Array<string> =>
  tui.markdown(text)(width).map((line) => tui.plain(line).trimEnd()).filter((line) => line.trim())

it("test_a_chinese_paragraph_fills_every_line_but_its_last", () => {
  for (const width of [40, 60, 100]) {
    const shown = lines(TEXT, width)
    expect(shown.join("").replaceAll(" ", "")).toBe(TEXT.replaceAll(" ", ""))
    for (const line of shown.slice(0, -1)) expect(tui.cell_len(line)).toBeGreaterThanOrEqual(width - 4)
  }
})

it("test_no_line_starts_with_closing_punctuation_or_ends_with_opening", () => {
  for (let width = 30; width < 90; width++) {
    for (const line of lines(TEXT, width)) {
      expect(["，", "。", "）", "、"].some((p) => line.startsWith(p))).toBe(false)
      expect(line.endsWith("（")).toBe(false)
    }
  }
})

it("test_english_still_wraps_at_spaces", () => {
  const text = "Plain English text wraps as before, at spaces and never inside a word like supercalifragilistic."
  for (const line of lines(text, 40)) {
    expect(line.endsWith("supercalifr")).toBe(false)
    expect(line.endsWith("insi")).toBe(false)
  }
  expect(lines(text, 40)[0]).toBe("Plain English text wraps as before, at")
})
