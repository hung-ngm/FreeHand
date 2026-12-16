import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import { DEFAULT_CONFIG, tool_specs } from "../src/freehand/runtime/agent.ts"
import {
  b64decode,
  decimal_int,
  dumps,
  expanduser,
  float_,
  format_fixed,
  group_thousands,
  loads,
  loads_utf8,
  py_repr,
  read_text,
  round_,
  utf8_error
} from "../src/freehand/runtime/pycompat.ts"

const python = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "python_json.json"), "utf8"))

const NESTED = {
  name: "café",
  nested: {
    list: [1, 2.5, "中文", "😀", -7],
    empty: {},
    empty_list: [],
    none: null,
    flag: true,
    off: false
  },
  control: "\x00\x01\x1f\x7f\t\n\r\b\f\"\\/",
  wide: "  ﻿ "
}
const KEYS = { b: 1, B: 2, é: 3, a: 4, "😀": 5, "￿": 6, "": 7 }
const FLOATS = [
  0.0,
  1.0,
  1e-05,
  0.0043,
  1e16,
  1e15,
  -0.0,
  5e-324,
  0.0001,
  1.7976931348623157e308,
  123456789.123,
  0.1 + 0.2,
  1e22,
  2.5e-07,
  100.0,
  2 ** 53 + 2,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY
]

describe("dumps writes what Python's json.dumps writes", () => {
  it("escapes everything outside printable ASCII by default", () => {
    expect(dumps(NESTED)).toBe(python.nested_default)
  })

  it("keeps non-ASCII text with ensure_ascii off", () => {
    expect(dumps(NESTED, { ensure_ascii: false })).toBe(python.nested_unicode)
  })

  it("indents nested objects and lists the way write_json does", () => {
    expect(dumps(NESTED, { indent: 1, ensure_ascii: false })).toBe(python.nested_indent)
  })

  it("sorts keys by code point", () => {
    expect(dumps(NESTED, { sort_keys: true, ensure_ascii: false })).toBe(python.nested_sorted)
    expect(dumps(KEYS, { sort_keys: true, ensure_ascii: false })).toBe(python.keys_sorted)
  })

  it("takes custom separators", () => {
    expect(dumps(NESTED, { separators: [",", ":"], ensure_ascii: false })).toBe(python.nested_compact)
  })

  it("writes floats as Python's repr does", () => {
    expect(dumps(FLOATS.map(float_))).toBe(python.floats)
  })

  it("keeps the float, big integer and negative zero of what it loaded", () => {
    const text = "{\"a\": 1.0, \"b\": 1, \"c\": 12345678901234567890, \"d\": -0, \"e\": 1e5, " +
      "\"f\": \"\\u00e9\\ud83d\\ude00\", \"g\": [true, null], \"h\": -0.0, \"i\": 1E-3}"
    expect(dumps(loads(text))).toBe(python.loads_dumps)
  })

  it("writes the default config.json byte for byte", () => {
    expect(dumps(DEFAULT_CONFIG, { indent: 1, ensure_ascii: false }) + "\n").toBe(python.default_config)
  })

  it("writes the bash tool specification byte for byte", () => {
    expect(dumps(tool_specs("conformance"))).toBe(python.tools)
  })
})

describe("number formatting matches Python", () => {
  it("rounds half to even on the exact binary value", () => {
    const two = [0.125, 2.675, 1.005, 0.0043, 0.005, 1234.5, -0.001, 0.0]
    expect(two.map((x) => format_fixed(x, 2))).toEqual(python.fixed_2)
    const one = [0.05, 0.25, 0.35, 2.25, 59.95, 1e-9]
    expect(one.map((x) => format_fixed(x, 1))).toEqual(python.fixed_1)
    const cases: Array<readonly [number, number]> = [
      [0.1 + 0.2, 6],
      [2.675, 2],
      [0.0043, 6],
      [1.5, 1],
      [1234.5678, 1],
      [0.0005, 3],
      [12.0, 3]
    ]
    expect(cases.map(([x, n]) => py_repr(float_(round_(x, n))))).toEqual(python.rounded)
  })

  it("groups thousands with commas", () => {
    expect([0, 999, 1000, 1234567, -1234, 10n ** 18n].map(group_thousands)).toEqual(python.grouped)
  })
})

describe("text matches Python", () => {
  it("repr quotes and escapes strings the same way", () => {
    const texts = ["it's", "a'b\"c", "é\x00​\x7f", "tab\there", "😀", "\u0085 ", "plain"]
    expect(texts.map(py_repr)).toEqual(python.repr)
  })

  it("read_text translates newlines and keeps a byte order mark", () => {
    const raw = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a\r\nb\rc\n")])
    expect(read_text(raw)).toBe("﻿a\nb\nc\n")
  })
})

describe("decoding matches Python", () => {
  it("names the first byte that is not UTF-8 the way UnicodeDecodeError does", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<number>, string | null]> = [
      [[0x68, 0xc3, 0xa9, 0x6c, 0x6c, 0x6f], null],
      [[0x61, 0x80], "'utf-8' codec can't decode byte 0x80 in position 1: invalid start byte"],
      [[0xe2, 0x82], "'utf-8' codec can't decode bytes in position 0-1: unexpected end of data"],
      [[0xe0, 0x80, 0x80], "'utf-8' codec can't decode byte 0xe0 in position 0: invalid continuation byte"],
      [[0xf0, 0x9f, 0x98, 0x41], "'utf-8' codec can't decode bytes in position 0-2: invalid continuation byte"],
      [[0xed, 0xa0, 0x80], "'utf-8' codec can't decode byte 0xed in position 0: invalid continuation byte"],
      [[0xc3], "'utf-8' codec can't decode byte 0xc3 in position 0: unexpected end of data"],
      [[0xf4, 0x90, 0x80, 0x80], "'utf-8' codec can't decode byte 0xf4 in position 0: invalid continuation byte"],
      [[0x6f, 0x6b, 0xf5], "'utf-8' codec can't decode byte 0xf5 in position 2: invalid start byte"]
    ]
    expect(cases.map(([bytes]) => utf8_error(Uint8Array.from(bytes)))).toEqual(cases.map(([, message]) => message))
  })

  it("loads UTF-8 JSON with the error json.loads gives", () => {
    const failure = (raw: Uint8Array) => {
      try {
        return loads_utf8(raw)
      } catch (error) {
        return [(error as Error).name, (error as Error).message]
      }
    }
    const text = (value: string) => new TextEncoder().encode(value)
    expect(failure(text("not json"))).toEqual(["JSONDecodeError", "Expecting value: line 1 column 1 (char 0)"])
    expect(failure(text("﻿{}"))).toEqual([
      "JSONDecodeError",
      "Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)"
    ])
    expect(failure(Uint8Array.from([0x5b, 0xff, 0x5d]))).toEqual([
      "UnicodeDecodeError",
      "'utf-8' codec can't decode byte 0xff in position 1: invalid start byte"
    ])
    expect(failure(text("[1, 2]"))).toEqual([1, 2])
  })

  it("decodes base64 as b64decode does, skipping what is not base64", () => {
    const decoded = (text: string) => {
      const bytes = b64decode(text)
      return bytes === null ? null : [...bytes]
    }
    expect(["QUJD", "QU JD\n", "QQ==", "QQ==QQ==", "QQ", "Q", "QQ=", "é"].map(decoded)).toEqual([
      [65, 66, 67],
      [65, 66, 67],
      [65],
      [65, 4, 16],
      null,
      null,
      null,
      null
    ])
  })
})

describe("paths and numbers match Python", () => {
  it.effect("expanduser expands a leading tilde as os.path.expanduser does", () =>
    Effect.forEach(
      ["~", "~/a.png", "~//a.png", "~nobody-here/x", "a/~/b", "/~"],
      (path) => expanduser(path)
    ).pipe(
      Effect.map((expanded) =>
        expect(expanded).toEqual(["/home/me", "/home/me/a.png", "/home/me//a.png", "~nobody-here/x", "a/~/b", "/~"])
      ),
      Effect.provide(BunFileSystem.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: "/home/me/" } })))
    ))

  it("decimal_int reads what str.isdecimal accepts the way int does", () => {
    expect(["0007", "١٢", "𝟗𝟘", "", "12a", "notes", "00012345678901234567890"].map(decimal_int)).toEqual([
      7n,
      12n,
      90n,
      null,
      null,
      null,
      12345678901234567890n
    ])
  })
})
