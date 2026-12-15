import * as Config from "effect/Config"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"

export class PyFloat {
  readonly value: number
  constructor(value: number) {
    this.value = value
  }
}

export const float_ = (value: number): PyFloat => new PyFloat(value)

export type Dict = Record<string, unknown>

export const isDict = (value: unknown): value is Dict =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat)

export const field = (dict: Dict, key: string, fallback: unknown = null): unknown =>
  Object.hasOwn(dict, key) ? dict[key] : fallback

export const dict_set = (dict: Dict, key: string, value: unknown): void => {
  if (key === "__proto__") {
    Object.defineProperty(dict, key, { value, writable: true, enumerable: true, configurable: true })
  } else {
    dict[key] = value
  }
}

export const dict_update = (dict: Dict, other: unknown): void => {
  if (!isDict(other)) throw new TypeError(`${type_name(other)} object is not a mapping`)
  for (const key of Object.keys(other)) dict_set(dict, key, other[key])
}

export const unported = (ticket: number, what: string): never => {
  throw new Error(`not ported yet (ticket ${String(ticket).padStart(2, "0")}): ${what}`)
}

export class JSONDecodeError extends Data.TaggedError("JSONDecodeError")<{ readonly message: string }> {}

export const type_name = (value: unknown): string => {
  if (value === null || value === undefined) return "NoneType"
  if (typeof value === "boolean") return "bool"
  if (typeof value === "bigint") return "int"
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float"
  if (value instanceof PyFloat) return "float"
  if (typeof value === "string") return "str"
  if (Array.isArray(value)) return "list"
  return "dict"
}

export const truthy = (value: unknown): boolean => {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === "number") return value !== 0
  if (typeof value === "bigint") return value !== 0n
  if (typeof value === "string") return value.length > 0
  if (value instanceof PyFloat) return value.value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isDict(value)) return Object.keys(value).length > 0
  return true
}

export const is_number = (value: unknown): boolean =>
  typeof value === "number" || typeof value === "bigint" || typeof value === "boolean" || value instanceof PyFloat

const numeric = (value: unknown): number | undefined => {
  if (typeof value === "number") return value
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "bigint") return Number(value)
  if (value instanceof PyFloat) return value.value
  return undefined
}

export const py_eq = (left: unknown, right: unknown): boolean => {
  const a = numeric(left)
  const b = numeric(right)
  if (a !== undefined || b !== undefined) return a !== undefined && b !== undefined && a === b
  return left === right
}

export const py_in = (value: unknown, options: ReadonlyArray<unknown>): boolean =>
  options.some((option) => py_eq(value, option))

const WHITESPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000"
const STRIP = new RegExp(`^[${WHITESPACE}]+|[${WHITESPACE}]+$`, "g")

export const py_strip = (text: string): string => text.replace(STRIP, "")

const INT_LITERAL = /^[+-]?\d+(?:_\d+)*$/
const FLOAT_LITERAL = /^[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+(?:_\d+)*)?$/
const FLOAT_SPECIAL = /^([+-]?)(inf|infinity|nan)$/i

export const py_int = (value: unknown): number => {
  if (typeof value === "string") {
    const text = py_strip(value)
    if (!INT_LITERAL.test(text)) throw new Error(`invalid literal for int() with base 10: ${py_repr(value)}`)
    return Number(text.replaceAll("_", ""))
  }
  const number = numeric(value)
  if (number === undefined) {
    const name = type_name(value)
    throw new TypeError(`int() argument must be a string, a bytes-like object or a real number, not '${name}'`)
  }
  if (Number.isNaN(number)) throw new Error("cannot convert float NaN to integer")
  if (!Number.isFinite(number)) throw new Error("cannot convert float infinity to integer")
  return Math.trunc(number) || 0
}

export const py_float = (value: unknown): number => {
  if (typeof value === "string") {
    const text = py_strip(value)
    const special = FLOAT_SPECIAL.exec(text)
    if (special) {
      const magnitude = special[2]!.toLowerCase() === "nan" ? Number.NaN : Number.POSITIVE_INFINITY
      return special[1] === "-" ? -magnitude : magnitude
    }
    if (!FLOAT_LITERAL.test(text)) throw new Error(`could not convert string to float: ${py_repr(value)}`)
    return Number(text.replaceAll("_", ""))
  }
  const number = numeric(value)
  if (number === undefined) {
    throw new TypeError(`float() argument must be a string or a real number, not '${type_name(value)}'`)
  }
  return number
}

const exact = (x: number): readonly [bigint, number] => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, Math.abs(x))
  const high = view.getUint32(0)
  const bits = (high >>> 20) & 0x7ff
  const mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(view.getUint32(4))
  return bits === 0 ? [mantissa, -1074] : [mantissa | (1n << 52n), bits - 1075]
}

const negative = (x: number) => x < 0 || Object.is(x, -0)

export const format_fixed = (x: number, digits: number): string => {
  if (Number.isNaN(x)) return "nan"
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf"
  const [mantissa, exponent] = exact(x)
  const scaled = mantissa * 10n ** BigInt(digits)
  let quotient: bigint
  if (exponent >= 0) {
    quotient = scaled << BigInt(exponent)
  } else {
    const divisor = 1n << BigInt(-exponent)
    quotient = scaled / divisor
    const twice = (scaled % divisor) * 2n
    if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) quotient += 1n
  }
  const text = quotient.toString().padStart(digits + 1, "0")
  const whole = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`
  return (negative(x) ? "-" : "") + whole
}

export const round_ = (x: number, digits: number): number =>
  Number.isFinite(x) ? Number(format_fixed(x, digits)) : x

const shortest = (x: number): readonly [string, number] => {
  const text = String(x)
  const at = text.indexOf("e")
  if (at >= 0) return [text.slice(0, at).replace(".", ""), Number(text.slice(at + 1))]
  const [whole = "", fraction = ""] = text.split(".")
  if (whole !== "0") return [(whole + fraction).replace(/0+$/, ""), whole.length - 1]
  const zeros = fraction.length - fraction.replace(/^0+/, "").length
  return [fraction.slice(zeros), -zeros - 1]
}

export const float_repr = (x: number): string => {
  if (Number.isNaN(x)) return "nan"
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf"
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0"
  const [digits, exponent] = shortest(Math.abs(x))
  const sign = x < 0 ? "-" : ""
  const point = exponent + 1
  if (point > -4 && point <= 16) {
    if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`
    if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}.0`
    return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
  }
  const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`
  return `${sign}${mantissa}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`
}

export const group_thousands = (value: number | bigint): string => {
  const text = BigInt(value).toString()
  const sign = text.startsWith("-") ? "-" : ""
  return sign + text.slice(sign.length).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

const int_text = (value: number) => (Number.isSafeInteger(value) ? String(value || 0) : BigInt(value).toString())

const PRINTABLE_EXCEPTIONS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u

const str_repr = (text: string): string => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const char of text) {
    const code = char.codePointAt(0)!
    if (char === quote || char === "\\") out += `\\${char}`
    else if (char === "\t") out += "\\t"
    else if (char === "\n") out += "\\n"
    else if (char === "\r") out += "\\r"
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`
    else if (code < 0x7f || char === " " || !PRINTABLE_EXCEPTIONS.test(char)) out += char
    else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, "0")}`
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`
    else out += `\\U${code.toString(16).padStart(8, "0")}`
  }
  return out + quote
}

export const py_repr = (value: unknown): string => {
  if (value === null || value === undefined) return "None"
  if (value === true) return "True"
  if (value === false) return "False"
  if (typeof value === "string") return str_repr(value)
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "number") return Number.isInteger(value) ? int_text(value) : float_repr(value)
  if (value instanceof PyFloat) return float_repr(value.value)
  if (Array.isArray(value)) return `[${value.map(py_repr).join(", ")}]`
  if (isDict(value)) return `{${Object.entries(value).map(([k, v]) => `${str_repr(k)}: ${py_repr(v)}`).join(", ")}}`
  return String(value)
}

export const py_str = (value: unknown): string => (typeof value === "string" ? value : py_repr(value))

export const str_add = (text: string, addition: unknown): string => {
  if (typeof addition !== "string") {
    throw new TypeError(`can only concatenate str (not "${type_name(addition)}") to str`)
  }
  return text + addition
}

export const py_iter = (value: unknown): ReadonlyArray<unknown> => {
  if (Array.isArray(value)) return value
  if (typeof value === "string") return [...value]
  if (isDict(value)) return Object.keys(value)
  throw new TypeError(`'${type_name(value)}' object is not iterable`)
}

export const dict_of = (value: unknown): Dict => {
  if (!isDict(value)) throw new TypeError(`'${type_name(value)}' object has no attribute 'get'`)
  return value
}

const SURROGATE_PAIR = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g

export const py_len = (text: string): number => text.length - (text.match(SURROGATE_PAIR)?.length ?? 0)

export const py_head = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  let end = 0
  for (let count = 0; count < limit && end < text.length; count++) {
    const code = text.charCodeAt(end)
    const next = text.charCodeAt(end + 1)
    end += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1
  }
  return text.slice(0, end)
}

export const rstrip = (text: string, chars: string): string => {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1]!)) end--
  return text.slice(0, end)
}

const SHORT_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f"
}
const CONTROL = `${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}`
const NON_ASCII = `${String.fromCharCode(0x7f)}-${String.fromCharCode(0xffff)}`
const ESCAPE_ASCII = new RegExp(`[\\\\"${CONTROL}${NON_ASCII}]`, "g")
const ESCAPE = new RegExp(`[\\\\"${CONTROL}]`, "g")

const escape_char = (char: string) => SHORT_ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`

const json_string = (text: string, ensure_ascii: boolean) =>
  `"${text.replace(ensure_ascii ? ESCAPE_ASCII : ESCAPE, escape_char)}"`

const json_float = (x: number) => {
  if (Number.isNaN(x)) return "NaN"
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity"
  return float_repr(x)
}

const code_point_order = (left: string, right: string): number => {
  const a = [...left]
  const b = [...right]
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = a[i]!.codePointAt(0)! - b[i]!.codePointAt(0)!
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

export interface DumpsOptions {
  readonly indent?: number
  readonly ensure_ascii?: boolean
  readonly separators?: readonly [string, string]
  readonly sort_keys?: boolean
}

export const dumps = (value: unknown, options: DumpsOptions = {}): string => {
  const ensure_ascii = options.ensure_ascii ?? true
  const indent = options.indent
  const [item_separator, key_separator] = options.separators ?? (indent === undefined ? [", ", ": "] : [",", ": "])
  const encode = (item: unknown, level: number): string => {
    if (typeof item === "string") return json_string(item, ensure_ascii)
    if (item === null) return "null"
    if (item === true) return "true"
    if (item === false) return "false"
    if (typeof item === "number") return Number.isInteger(item) ? int_text(item) : json_float(item)
    if (typeof item === "bigint") return item.toString()
    if (item instanceof PyFloat) return json_float(item.value)
    const entries = Array.isArray(item)
      ? item.map((element) => encode(element, level + 1))
      : isDict(item)
        ? (options.sort_keys ? Object.keys(item).sort(code_point_order) : Object.keys(item)).map(
          (key) => json_string(key, ensure_ascii) + key_separator + encode(item[key], level + 1)
        )
        : undefined
    if (entries === undefined) throw new TypeError(`Object of type ${typeof item} is not JSON serializable`)
    const [open, close] = Array.isArray(item) ? ["[", "]"] : ["{", "}"]
    if (entries.length === 0) return open + close
    if (indent === undefined) return open + entries.join(item_separator) + close
    const inner = `\n${" ".repeat(indent * (level + 1))}`
    return open + inner + entries.join(item_separator + inner) + `\n${" ".repeat(indent * level)}` + close
  }
  return encode(value, 0)
}

const revive = (_key: string, value: unknown, context?: { readonly source?: string }): unknown => {
  if (typeof value !== "number" || context?.source === undefined) return value
  const source = context.source
  if (/[.eE]/.test(source)) return new PyFloat(value)
  if (!Number.isSafeInteger(value)) return BigInt(source)
  return value || 0
}

export const loads = (text: string): unknown =>
  JSON.parse(text, revive as (this: unknown, key: string, value: unknown) => unknown)

export const json_loads = (text: string): Effect.Effect<unknown, JSONDecodeError> =>
  Effect.try({ try: () => loads(text), catch: (error) => new JSONDecodeError({ message: String(error) }) })

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const lenient = new TextDecoder("utf-8", { ignoreBOM: true })

export const utf8_decode = (bytes: Uint8Array, errors: "strict" | "replace" = "strict"): string =>
  (errors === "strict" ? strict : lenient).decode(bytes)

export const read_text = (bytes: Uint8Array): string => utf8_decode(bytes).replace(/\r\n?/g, "\n")

export const utf8_encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const ROUND = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2
]

export const sha256_hex = (data: Uint8Array): string => {
  const length = data.length
  const padded = new Uint8Array((((length + 9 + 63) >> 6) << 6))
  padded.set(data)
  padded[length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000))
  view.setUint32(padded.length - 4, (length << 3) >>> 0)
  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const words = new Uint32Array(64)
  const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(block + i * 4)
    for (let i = 16; i < 64; i++) {
      const w15 = words[i - 15]!
      const w2 = words[i - 2]!
      const s0 = rotate(w15, 7) ^ rotate(w15, 18) ^ (w15 >>> 3)
      const s1 = rotate(w2, 17) ^ rotate(w2, 19) ^ (w2 >>> 10)
      words[i] = (words[i - 16]! + s0 + words[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = hash as [number, number, number, number, number, number, number, number]
    for (let i = 0; i < 64; i++) {
      const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)
      const t1 = (h + sum1 + ((e & f) ^ (~e & g)) + ROUND[i]! + words[i]!) >>> 0
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    const state = [a, b, c, d, e, f, g, h]
    for (let i = 0; i < 8; i++) hash[i] = (hash[i]! + state[i]!) >>> 0
  }
  return hash.map((word) => word.toString(16).padStart(8, "0")).join("")
}

export const urlparse_hostname = (url: string): string | null => {
  let start = 0
  while (start < url.length && url.charCodeAt(start) <= 0x20) start++
  const cleaned = url.slice(start).replace(/[\t\r\n]/g, "")
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(cleaned)
  const rest = scheme ? cleaned.slice(scheme[0].length) : cleaned
  if (!rest.startsWith("//")) return null
  const netloc = rest.slice(2).split(/[/?#]/, 1)[0]!
  const host = netloc.slice(netloc.lastIndexOf("@") + 1)
  const name = host.startsWith("[")
    ? host.slice(1, host.includes("]") ? host.indexOf("]") : undefined)
    : host.split(":")[0]!
  return name === "" ? null : name.toLowerCase()
}

export const pure_path = (text: string): string => {
  if (text === "") return "."
  const root = text.startsWith("//") && !text.startsWith("///") ? "//" : text.startsWith("/") ? "/" : ""
  const joined = text.split("/").filter((part) => part !== "" && part !== ".").join("/")
  return root + joined || root || "."
}

export const path_join = (base: string, name: string): string =>
  base === "." ? name : base.endsWith("/") ? base + name : `${base}/${name}`

export const getenv = (name: string): Effect.Effect<string | undefined> =>
  Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined), Effect.orDie)

export const uuid_text = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new TypeError("one of the hex, bytes, bytes_le, fields, or int arguments must be given")
  }
  const hex = value.replace("urn:", "").replace("uuid:", "").replace(/^\{+|\}+$/g, "").replaceAll("-", "")
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error("badly formed hexadecimal UUID string")
  const low = hex.toLowerCase()
  return `${low.slice(0, 8)}-${low.slice(8, 12)}-${low.slice(12, 16)}-${low.slice(16, 20)}-${low.slice(20)}`
}

export const py_or = (value: unknown, fallback: unknown): unknown => (truthy(value) ? value : fallback)

export const getpwuid = (uid: number): Effect.Effect<ReadonlyArray<string> | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const passwd = yield* fs.readFileString("/etc/passwd").pipe(Effect.orElseSucceed(() => ""))
    for (const line of passwd.split("\n")) {
      const fields = line.split(":")
      if (fields.length >= 7 && fields[2] === String(uid)) return fields
    }
    return null
  })

export const user_home: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const configured = yield* getenv("HOME")
  if (configured !== undefined) return configured
  const uid = process.getuid?.()
  const entry = uid === undefined ? null : yield* getpwuid(uid)
  if (entry === null) throw new Error("Could not determine home directory.")
  return entry[5]!
})
