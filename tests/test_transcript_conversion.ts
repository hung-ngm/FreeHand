import { expect, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as providers from "../src/freehand/runtime/providers.ts"
import { type Dict, dumps, float_, utf8_encode } from "../src/freehand/runtime/pycompat.ts"

type Arb<A> = Arbitrary.Arbitrary<A>

const RUNTIME = join(import.meta.dirname, "..", "src", "freehand", "runtime")
const FORMATS = [providers.RESPONSES, providers.ANTHROPIC, providers.CHAT, providers.COPILOT, "unknown"] as const
const RAISED = "raised"

const index = (n: number) => Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: n - 1 })))

const constant_of = <A>(...values: ReadonlyArray<A>): Arb<A> => Arbitrary.map(index(values.length), (i) => values[i]!)

const weighted = <A>(...options: ReadonlyArray<readonly [number, Arb<A>]>): Arb<A> => {
  const table = options.flatMap(([weight, arb]) => Array<Arb<A>>(weight).fill(arb))
  return Arbitrary.flatMap(index(table.length), (i) => table[i]!)
}

const ABSENT = Symbol("absent")

const maybe = (arb: Arb<unknown>): Arb<unknown> => weighted([3, arb], [1, Arbitrary.Constant(ABSENT)])

const present = (value: Record<string, unknown>): Dict =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== ABSENT))

const record = (fields: Record<string, Arb<unknown>>): Arb<Dict> => Arbitrary.map(Arbitrary.all(fields), present)

const once = (value: unknown) => Arbitrary.Constant(value)

const FALSY = constant_of<unknown>(null, 0, false, "", [], {}, { type: "text" })
const RAISING = constant_of<unknown>(7, -2.5, float_(1), true, 2n ** 70n)
const ODD = weighted([6, FALSY], [1, RAISING])

const TEXT = weighted<unknown>(
  [3, constant_of(
    "",
    "look",
    "Checking.",
    "a.txt\n[exit 0, 0.0s]",
    "[harness] turn 1",
    "ünïcødé ✓ 😀",
    "quote \" and \\ backslash",
    "tab\tand\nnewline",
    "\u0000",
    "\ud800 alone",
    "x".repeat(300)
  )],
  [1, Arbitrary.schema(Schema.String)]
)

const sha12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12)

const ID = weighted<unknown>(
  [6, constant_of(
    "call_1",
    "call_bash_1",
    "toolu_01ABC",
    "call_abc|item_xyz_" + "0".repeat(80),
    "a".repeat(64),
    "b".repeat(65),
    "call_1\n",
    "call_2\n\n",
    "call 1",
    `call_1_${sha12("call 1")}`,
    "call😀1",
    "|x|",
    "|||",
    "ünï",
    "😀",
    ""
  )],
  [1, Arbitrary.filter(Arbitrary.schema(Schema.String), (s) => s.isWellFormed())],
  [1, constant_of<unknown>(7, true, 0, null)]
)

const NAME = constant_of<unknown>("bash", "view", "", null, 3)

const KEY = constant_of("command", "path", "a", "b", "__proto__", "-1", "4294967295", "ünï", "x y", "")
const SCALAR = constant_of<unknown>(
  0,
  1,
  -3,
  2.5,
  1e-7,
  1e21,
  float_(1e300),
  float_(1),
  float_(-0),
  2n ** 64n,
  true,
  false,
  null,
  "",
  "ls",
  "ünï 😀",
  "\ud800"
)

const json_value = (depth: number): Arb<unknown> =>
  depth === 0
    ? SCALAR
    : weighted([3, SCALAR], [1, Arbitrary.array(json_value(depth - 1), { maxLength: 3 })], [1, json_object(depth - 1)])

const json_object = (depth: number): Arb<Dict> =>
  Arbitrary.map(Arbitrary.array(Arbitrary.all([KEY, json_value(depth)]), { maxLength: 4 }), Object.fromEntries)

const ARGS = weighted<unknown>(
  [4, Arbitrary.map(json_object(2), (o) => dumps(o))],
  [1, Arbitrary.map(json_value(2), (v) => dumps(v))],
  [2, constant_of(
    "",
    "{",
    "{\"a\": 1,}",
    "  {\"command\": \"ls\"}  ",
    "﻿{}",
    "NaN",
    "1e400",
    "{\"a\": 1, \"a\": 2}",
    "{\"a\": 1.0, \"b\": 10000000000000000000000}"
  )],
  [1, ODD]
)

const URL = constant_of<unknown>(
  "data:image/png;base64,QUJD",
  "data:image/jpeg;base64,",
  "data:;base64,xyz",
  "data:image/png;base64,a;base64,b",
  "data:text/plain,hello",
  "https://example.com/cat.png",
  "DATA:image/png;base64,QUJD",
  ["data:image/png;base64,QUJD"],
  "",
  null,
  5
)
const IMAGE_URL = weighted<unknown>([2, URL], [1, record({ url: maybe(URL), detail: maybe(constant_of("low")) })])

const SOURCE = weighted<unknown>(
  [5, record({
    type: maybe(constant_of<unknown>("base64", "url", null)),
    media_type: maybe(constant_of<unknown>("image/png", "image/webp", null, 5)),
    data: maybe(constant_of<unknown>("QUJD", "", null, float_(2))),
    url: maybe(URL)
  })],
  [1, ODD]
)

const TEXT_BLOCK = record({ type: once("text"), text: maybe(weighted([4, TEXT], [1, ODD])) })
const IMAGE_BLOCK = record({ type: once("image"), source: maybe(SOURCE) })

const PART = weighted<unknown>(
  [4, record({ type: constant_of("input_text", "output_text", "text"), text: maybe(weighted([4, TEXT], [1, ODD])) })],
  [1, record({ type: once("refusal"), refusal: maybe(TEXT) })],
  [3, record({ type: constant_of("input_image", "image_url"), image_url: maybe(IMAGE_URL) })],
  [1, IMAGE_BLOCK],
  [1, record({ type: constant_of("summary_text", "input_file"), text: maybe(TEXT) })],
  [1, TEXT],
  [1, ODD]
)

const content = (block: Arb<unknown>): Arb<unknown> =>
  weighted([3, TEXT], [6, Arbitrary.array(block, { maxLength: 4 })], [1, ODD])

const RESPONSES_ITEM = weighted<Dict>(
  [3, record({ type: maybe(once("message")), role: constant_of("user", "assistant"), content: content(PART) })],
  [1, record({ type: once("message"), role: constant_of("developer", "system"), content: content(PART) })],
  [1, record({ type: once("reasoning"), id: once("rs_1"), summary: once([]), encrypted_content: once("enc") })],
  [3, record({
    type: once("function_call"),
    id: maybe(once("fc_1")),
    call_id: maybe(ID),
    name: maybe(NAME),
    arguments: maybe(ARGS)
  })],
  [3, record({ type: once("function_call_output"), call_id: maybe(ID), output: maybe(content(PART)) })],
  [1, record({ type: constant_of("web_search_call", "message"), role: maybe(constant_of<unknown>("tool", null, 3)) })]
)

const TOOL_RESULT = record({
  type: once("tool_result"),
  tool_use_id: maybe(ID),
  content: maybe(content(weighted([3, TEXT_BLOCK], [2, IMAGE_BLOCK], [1, PART]))),
  is_error: maybe(constant_of(true, false))
})
const TOOL_USE = record({ type: once("tool_use"), id: maybe(ID), name: maybe(NAME), input: maybe(json_value(2)) })
const THINKING = weighted<unknown>(
  [2, record({ type: once("thinking"), thinking: TEXT, signature: once("sig") })],
  [1, record({ type: once("redacted_thinking"), data: once("abc") })]
)

const USER_BLOCK = weighted<unknown>([3, TEXT_BLOCK], [2, IMAGE_BLOCK], [4, TOOL_RESULT], [1, PART])
const ASSISTANT_BLOCK = weighted<unknown>([3, TEXT_BLOCK], [2, THINKING], [4, TOOL_USE], [1, PART])

const ANTHROPIC_ITEM = weighted<Dict>(
  [4, record({ role: once("user"), content: content(USER_BLOCK) })],
  [4, record({ role: once("assistant"), content: content(ASSISTANT_BLOCK) })],
  [1, record({ role: once("system"), content: content(TEXT_BLOCK) })],
  [1, record({
    role: constant_of<unknown>("developer", "tool", null),
    content: content(weighted([1, USER_BLOCK], [1, ASSISTANT_BLOCK]))
  })]
)

const CHAT_PART = weighted<unknown>(
  [3, TEXT_BLOCK],
  [2, record({ type: once("image_url"), image_url: maybe(IMAGE_URL) })],
  [1, PART]
)

const TOOL_CALL = weighted<unknown>(
  [8, record({
    id: maybe(ID),
    type: maybe(once("function")),
    function: maybe(weighted([6, record({ name: maybe(NAME), arguments: maybe(ARGS) })], [1, ODD]))
  })],
  [1, weighted([1, TEXT], [1, RAISING])]
)

const CHAT_ITEM = weighted<Dict>(
  [1, record({ role: constant_of("system", "developer"), content: content(CHAT_PART) })],
  [3, record({ role: once("user"), content: content(CHAT_PART) })],
  [3, record({
    role: once("assistant"),
    content: maybe(content(CHAT_PART)),
    tool_calls: maybe(weighted([8, Arbitrary.array(TOOL_CALL, { maxLength: 3 })], [1, ODD], [1, TEXT])),
    reasoning_content: maybe(TEXT)
  })],
  [3, record({ role: once("tool"), tool_call_id: maybe(ID), content: maybe(content(CHAT_PART)) })],
  [1, record({ role: constant_of<unknown>("function", null) })]
)

const ANY_ITEM = weighted([1, RESPONSES_ITEM], [1, ANTHROPIC_ITEM], [1, CHAT_ITEM])

const NATIVE: Record<(typeof FORMATS)[number], Arb<Dict>> = {
  [providers.RESPONSES]: RESPONSES_ITEM,
  [providers.ANTHROPIC]: ANTHROPIC_ITEM,
  [providers.CHAT]: CHAT_ITEM,
  [providers.COPILOT]: CHAT_ITEM,
  unknown: ANY_ITEM
}

const TRANSCRIPT = Arbitrary.flatMap(constant_of(...FORMATS), (src) =>
  Arbitrary.map(
    Arbitrary.array(weighted([5, NATIVE[src]], [1, ANY_ITEM]), { maxLength: 8 }),
    (items) => ({ src, items })
  ))

const there_and_back = (items: Array<Dict>, src: string) =>
  FORMATS.map((dst) => {
    let there: Array<Dict> | null
    try {
      there = providers.convert(items, src, dst)
    } catch {
      return [RAISED, null]
    }
    try {
      return [there, there === null ? null : providers.convert(there, dst, src)]
    } catch {
      return [there, RAISED]
    }
  })

const PYTHON_CONVERT = `
import json, sys
sys.path.insert(0, sys.argv[1])
import providers

def there_and_back(items, src):
    row = []
    for dst in json.loads(sys.argv[2]):
        try:
            there = providers.convert(items, src, dst)
        except Exception:
            row.append([${JSON.stringify(RAISED)}, None])
            continue
        try:
            row.append([there, None if there is None else providers.convert(there, dst, src)])
        except Exception:
            row.append([there, ${JSON.stringify(RAISED)}])
    return row

for case in json.load(sys.stdin):
    print(json.dumps(there_and_back(case["items"], case["src"])))
`

const python_there_and_back = (cases: ReadonlyArray<{ readonly src: string; readonly items: Array<Dict> }>) => {
  const python = Bun.spawnSync(["python3", "-I", "-B", "-c", PYTHON_CONVERT, RUNTIME, dumps(FORMATS)], {
    stdin: utf8_encode(dumps(cases))
  })
  if (python.exitCode !== 0) throw new Error(python.stderr.toString())
  return python.stdout.toString().trimEnd().split("\n")
}

it.effect("generated transcripts convert there and back exactly as the Python runtime converts them", () =>
  Effect.gen(function*() {
    const cases = yield* Arbitrary.sampleEffect(TRANSCRIPT, { count: 1500, seed: 16, size: 10 })
    const expected = python_there_and_back(cases)
    expect(expected.length).toBe(cases.length)
    const results = cases.map(({ src, items }) => there_and_back(items, src))
    const converted = results.flat().filter(([there]) => Array.isArray(there) && there.length > 0).length
    expect(converted).toBeGreaterThan(results.flat().length / 3)
    const mismatches = cases.map((c, i) => ({ input: dumps(c), typescript: dumps(results[i]), python: expected[i] }))
      .filter((m) => m.typescript !== m.python)
      .sort((a, b) => a.input.length - b.input.length)
    expect(mismatches.length, mismatches[0]?.input).toBe(0)
  }))
