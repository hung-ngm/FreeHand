import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"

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

export const py_error = (name: string, message: string): Error => Object.assign(new Error(message), { name })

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

export const py_equal = (left: unknown, right: unknown): boolean => {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => py_equal(item, right[index]))
  }
  if (isDict(left) || isDict(right)) {
    if (!isDict(left) || !isDict(right)) return false
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && py_equal(left[key], right[key]))
  }
  return py_eq(left ?? null, right ?? null)
}

export const py_in = (value: unknown, options: ReadonlyArray<unknown>): boolean =>
  options.some((option) => py_eq(value, option))

const WHITESPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000"
const STRIP = new RegExp(`^[${WHITESPACE}]+|[${WHITESPACE}]+$`, "g")

export const py_strip = (text: string): string => text.replace(STRIP, "")

export const py_title = (text: string): string => {
  let out = ""
  let cased = false
  for (const char of text) {
    const upper = char.toUpperCase()
    const lower = char.toLowerCase()
    const [head = "", ...rest] = upper
    out += cased ? lower : head + rest.join("").toLowerCase()
    cased = upper !== lower
  }
  return out
}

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

const significant = (x: number, precision: number): readonly [string, number] => {
  const [mantissa, exponent] = exact(x)
  const num = exponent >= 0 ? mantissa << BigInt(exponent) : mantissa
  const den = exponent >= 0 ? 1n : 1n << BigInt(-exponent)
  const below = (power: number) => power >= 0 ? num < den * 10n ** BigInt(power) : num * 10n ** BigInt(-power) < den
  let point = Math.floor(Math.log10(x))
  while (below(point)) point--
  while (!below(point + 1)) point++
  const shift = precision - 1 - point
  const top = shift >= 0 ? num * 10n ** BigInt(shift) : num
  const bottom = shift >= 0 ? den : den * 10n ** BigInt(-shift)
  let digits = top / bottom
  const twice = (top % bottom) * 2n
  if (twice > bottom || (twice === bottom && digits % 2n === 1n)) digits += 1n
  if (digits === 10n ** BigInt(precision)) return [(digits / 10n).toString(), point + 1]
  return [digits.toString(), point]
}

export const format_g = (x: number, precision = 6): string => {
  if (Number.isNaN(x)) return "nan"
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf"
  const sign = negative(x) ? "-" : ""
  if (x === 0) return `${sign}0`
  const [digits, point] = significant(Math.abs(x), precision)
  const trim = (text: string) => text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text
  if (point >= -4 && point < precision) {
    const fixed = point >= 0
      ? `${digits.slice(0, point + 1)}.${digits.slice(point + 1)}`
      : `0.${"0".repeat(-point - 1)}${digits}`
    return sign + trim(fixed)
  }
  const exponent = `${point < 0 ? "-" : "+"}${String(Math.abs(point)).padStart(2, "0")}`
  return `${sign}${trim(`${digits[0]}.${digits.slice(1)}`)}e${exponent}`
}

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

export const py_tail = (text: string, count: number): string => {
  let start = text.length
  for (let n = 0; n < count && start > 0; n++) {
    const low = text.charCodeAt(start - 1)
    const high = text.charCodeAt(start - 2)
    start -= low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1
  }
  return text.slice(start)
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
  Effect.try({
    try: () => loads(text),
    catch: (error) => new JSONDecodeError({ message: json_error(text) ?? String(error) })
  })

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const lenient = new TextDecoder("utf-8", { ignoreBOM: true })

export const utf8_decode = (bytes: Uint8Array, errors: "strict" | "replace" = "strict"): string =>
  (errors === "strict" ? strict : lenient).decode(bytes)

export const utf8_error = (bytes: Uint8Array): string | null => {
  const fail = (start: number, end: number, reason: string): string =>
    end === start + 1
      ? `'utf-8' codec can't decode byte 0x${bytes[start]!.toString(16).padStart(2, "0")} in position ${start}: ` +
        reason
      : `'utf-8' codec can't decode bytes in position ${start}-${end - 1}: ${reason}`
  let i = 0
  while (i < bytes.length) {
    const lead = bytes[i]!
    if (lead < 0x80) {
      i += 1
      continue
    }
    if (lead < 0xc2 || lead > 0xf4) return fail(i, i + 1, "invalid start byte")
    const size = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf
    for (let k = 1; k < size; k++) {
      if (i + k >= bytes.length) return fail(i, bytes.length, "unexpected end of data")
      const byte = bytes[i + k]!
      if (k === 1 ? byte < low || byte > high : (byte & 0xc0) !== 0x80) {
        return fail(i, i + k, "invalid continuation byte")
      }
    }
    i += size
  }
  return null
}

export const loads_utf8 = (raw: Uint8Array): unknown => {
  const undecodable = utf8_error(raw)
  if (undecodable !== null) throw py_error("UnicodeDecodeError", undecodable)
  const text = utf8_decode(raw)
  const invalid = json_error(text)
  if (invalid !== null) throw py_error("JSONDecodeError", invalid)
  return loads(text)
}

export const int_from_bytes = (bytes: Uint8Array, order: "big" | "little"): number => {
  const digits = order === "big" ? [...bytes] : [...bytes].reverse()
  return digits.reduce((n, byte) => n * 256 + byte, 0)
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

export const b64decode = (text: string): Uint8Array | null => {
  if (/[\u0080-\uffff]/.test(text)) return null
  const out: Array<number> = []
  let quad = 0
  let left = 0
  let pads = 0
  for (const char of text) {
    if (char === "=") {
      pads += 1
      continue
    }
    const value = BASE64.indexOf(char)
    if (value < 0) continue
    pads = 0
    if (quad === 1) out.push(((left << 2) | (value >> 4)) & 0xff)
    else if (quad === 2) out.push(((left << 4) | (value >> 2)) & 0xff)
    else if (quad === 3) out.push(((left << 6) | value) & 0xff)
    left = value & (quad === 0 ? 0x3f : quad === 1 ? 0x0f : 0x03)
    quad = (quad + 1) % 4
  }
  return quad === 0 || (quad >= 2 && quad + pads >= 4) ? Uint8Array.from(out) : null
}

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

export const urlsplit = (url: string): {
  readonly scheme: string
  readonly netloc: string
  readonly path: string
  readonly query: string
} => {
  let start = 0
  while (start < url.length && url.charCodeAt(start) <= 0x20) start++
  const cleaned = url.slice(start).replace(/[\t\r\n]/g, "")
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(cleaned)
  const rest = scheme ? cleaned.slice(scheme[0].length) : cleaned
  const netloc = rest.startsWith("//") ? rest.slice(2).split(/[/?#]/, 1)[0]! : ""
  const after = rest.startsWith("//") ? rest.slice(2 + netloc.length) : rest
  const path = after.split(/[?#]/, 1)[0]!
  const tail = after.slice(path.length)
  const query = tail.startsWith("?") ? tail.slice(1).split("#", 1)[0]! : ""
  return { scheme: scheme ? scheme[0].slice(0, -1).toLowerCase() : "", netloc, path, query }
}

const hostinfo = (netloc: string): readonly [string, string | null] => {
  const info = netloc.slice(netloc.lastIndexOf("@") + 1)
  const open = info.indexOf("[")
  let port: string
  if (open >= 0) {
    const bracketed = info.slice(open + 1)
    const close = bracketed.indexOf("]")
    const after = close >= 0 ? bracketed.slice(close + 1) : ""
    const colon = after.indexOf(":")
    port = colon >= 0 ? after.slice(colon + 1) : ""
    return [close >= 0 ? bracketed.slice(0, close) : bracketed, port || null]
  }
  const colon = info.indexOf(":")
  port = colon >= 0 ? info.slice(colon + 1) : ""
  return [colon >= 0 ? info.slice(0, colon) : info, port || null]
}

export const urlparse_port = (url: string): number | null => {
  const port = hostinfo(urlsplit(url).netloc)[1]
  if (port === null) return null
  if (!/^[0-9]+$/.test(port)) {
    throw py_error("ValueError", `Port could not be cast to integer value as ${py_repr(port)}`)
  }
  const number = Number(port)
  if (number > 65535) throw py_error("ValueError", "Port out of range 0-65535")
  return number
}

export const urlparse_userinfo = (url: string): readonly [username: string | null, password: string | null] => {
  const { netloc } = urlsplit(url)
  const at = netloc.lastIndexOf("@")
  if (at < 0) return [null, null]
  const userinfo = netloc.slice(0, at)
  const colon = userinfo.indexOf(":")
  return colon < 0 ? [userinfo, null] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)]
}

export const unquote = (text: string): string =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    utf8_decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16)), "replace"))

export const latin1_decode = (bytes: Uint8Array): string => {
  let out = ""
  for (const byte of bytes) out += String.fromCharCode(byte)
  return out
}

export const py_split = (text: string): Array<string> => {
  const stripped = py_strip(text)
  return stripped === "" ? [] : stripped.split(new RegExp(`[${WHITESPACE}]+`))
}

const ERRNO: Record<string, readonly [linux: number, darwin: number, text: string]> = {
  ECONNREFUSED: [111, 61, "Connection refused"],
  ECONNRESET: [104, 54, "Connection reset by peer"],
  ENETUNREACH: [101, 51, "Network is unreachable"],
  EHOSTUNREACH: [113, 65, "No route to host"],
  ENETDOWN: [100, 50, "Network is down"],
  EPIPE: [32, 32, "Broken pipe"],
  ETIMEDOUT: [110, 60, "Connection timed out"]
}

export const errno_text = (code: string): string | null => {
  const known = ERRNO[code]
  if (known === undefined) return null
  const [linux, darwin, text] = known
  return `[Errno ${process.platform === "darwin" ? darwin : linux}] ${text}`
}

export const urlparse_hostname = (url: string): string | null => {
  const { netloc } = urlsplit(url)
  if (netloc === "") return null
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

const DECIMAL = /^\p{Nd}$/u

export const decimal_int = (text: string): bigint | null => {
  const digits = [...text]
  if (digits.length === 0 || !digits.every((char) => DECIMAL.test(char))) return null
  return digits.reduce((total, char) => {
    let zero = char.codePointAt(0)!
    while (DECIMAL.test(String.fromCodePoint(zero - 1))) zero -= 1
    return total * 10n + BigInt((char.codePointAt(0)! - zero) % 10)
  }, 0n)
}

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

export const getpwnam = (name: string): Effect.Effect<ReadonlyArray<string> | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const passwd = yield* fs.readFileString("/etc/passwd").pipe(Effect.orElseSucceed(() => ""))
    for (const line of passwd.split("\n")) {
      const fields = line.split(":")
      if (fields.length >= 7 && fields[0] === name) return fields
    }
    return null
  })

export const expanduser = (path: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (!path.startsWith("~")) return path
    const end = path.indexOf("/", 1) < 0 ? path.length : path.indexOf("/", 1)
    let home: string | undefined
    if (end === 1) {
      home = yield* getenv("HOME")
      const uid = process.getuid?.()
      if (home === undefined && uid !== undefined) home = (yield* getpwuid(uid))?.[5]
    } else {
      home = (yield* getpwnam(path.slice(1, end)))?.[5]
    }
    return home === undefined ? path : rstrip(home, "/") + path.slice(end) || "/"
  })

export const user_home: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const configured = yield* getenv("HOME")
  if (configured !== undefined) return configured
  const uid = process.getuid?.()
  const entry = uid === undefined ? null : yield* getpwuid(uid)
  if (entry === null) throw new Error("Could not determine home directory.")
  return entry[5]!
})

export const environ: Effect.Effect<Record<string, string>> = Effect.gen(function*() {
  const provider = yield* ConfigProvider.ConfigProvider
  const out: Record<string, string> = {}
  const visit = (path: ReadonlyArray<string>): Effect.Effect<void> =>
    Effect.gen(function*() {
      const node = yield* Effect.orDie(provider.load(path))
      if (node === undefined) return
      if (path.length > 0 && node.value !== undefined) dict_set(out, path.join("_"), node.value)
      const children = node._tag === "Record"
        ? [...node.keys]
        : node._tag === "Array"
        ? Array.from({ length: node.length }, (_, i) => String(i))
        : []
      for (const child of children) yield* visit([...path, child])
    })
  yield* visit([])
  return out
})

export const which = (cmd: string): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const runnable = (name: string) =>
      Effect.map(
        Effect.option(fs.stat(name)),
        (info) => Option.isSome(info) && info.value.type !== "Directory" && (info.value.mode & 0o111) !== 0
      )
    if (cmd.includes("/")) return (yield* runnable(cmd)) ? cmd : null
    const path = (yield* getenv("PATH")) ?? "/bin:/usr/bin"
    const seen = new Set<string>()
    for (const dir of path ? path.split(":") : []) {
      if (seen.has(dir)) continue
      seen.add(dir)
      const name = dir === "" ? cmd : dir.endsWith("/") ? dir + cmd : `${dir}/${cmd}`
      if (yield* runnable(name)) return name
    }
    return null
  })

const SIGNALS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGIOT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGFPE: 8,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGTTIN: 21,
  SIGTTOU: 22
}
const SIGNALS_LINUX: Record<string, number> = {
  SIGBUS: 7,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGSTKFLT: 16,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGURG: 23,
  SIGIO: 29,
  SIGPOLL: 29,
  SIGPWR: 30,
  SIGSYS: 31,
  SIGUNUSED: 31
}
const SIGNALS_DARWIN: Record<string, number> = {
  SIGEMT: 7,
  SIGBUS: 10,
  SIGSYS: 12,
  SIGURG: 16,
  SIGSTOP: 17,
  SIGTSTP: 18,
  SIGCONT: 19,
  SIGCHLD: 20,
  SIGIO: 23,
  SIGINFO: 29,
  SIGUSR1: 30,
  SIGUSR2: 31
}

export const signal_number = (signal: string): number =>
  (globalThis.process.platform === "darwin" ? SIGNALS_DARWIN : SIGNALS_LINUX)[signal] ?? SIGNALS[signal] ?? 0

const OS_ERRORS: Record<string, readonly [string, string]> = {
  ENOENT: ["FileNotFoundError", "No such file or directory"],
  EEXIST: ["FileExistsError", "File exists"],
  ENOTDIR: ["NotADirectoryError", "Not a directory"],
  EISDIR: ["IsADirectoryError", "Is a directory"],
  EACCES: ["PermissionError", "Permission denied"],
  EPERM: ["PermissionError", "Operation not permitted"],
  ENOSPC: ["OSError", "No space left on device"],
  EROFS: ["OSError", "Read-only file system"],
  ENAMETOOLONG: ["OSError", "File name too long"],
  ELOOP: ["OSError", "Too many levels of symbolic links"]
}

export const strerror = (code: string): string | null => OS_ERRORS[code]?.[1] ?? ERRNO[code]?.[2] ?? null

const os_error = (error: PlatformError.PlatformError): readonly [string, string] => {
  const reason = error.reason
  if (reason instanceof PlatformError.BadArgument) {
    const nul = /NUL character|null bytes/.test(reason.description ?? "")
    return ["ValueError", nul ? "embedded null byte" : reason.message]
  }
  const cause = reason.cause
  const code = Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : ""
  const errno = Predicate.hasProperty(cause, "errno") && typeof cause.errno === "number" ? Math.abs(cause.errno) : 0
  const path = Predicate.hasProperty(cause, "path") && typeof cause.path === "string"
    ? cause.path
    : reason.pathOrDescriptor
  const known = OS_ERRORS[code]
  if (known === undefined || errno === 0) return ["OSError", reason.message]
  return [known[0], `[Errno ${errno}] ${known[1]}${path === undefined ? "" : `: ${py_repr(path)}`}`]
}

export const exception_text = (error: unknown): string => {
  if (PlatformError.isPlatformError(error)) return os_error(error).join(": ")
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return `Exception: ${py_str(error)}`
}

export const exception_str = (error: unknown): string => {
  if (PlatformError.isPlatformError(error)) return os_error(error)[1]
  if (error instanceof Error) return error.message
  return py_str(error)
}

class JsonFailure {
  readonly message: string
  readonly pos: number
  constructor(message: string, pos: number) {
    this.message = message
    this.pos = pos
  }
}

class JsonStop {
  readonly pos: number
  constructor(pos: number) {
    this.pos = pos
  }
}

const JSON_SPACE = new Set([" ", "\t", "\n", "\r"])
const JSON_ESCAPES = new Set(["\"", "\\", "/", "b", "f", "n", "r", "t"])
const is_digit = (c: string | undefined): boolean => c !== undefined && c.length === 1 && c >= "0" && c <= "9"
const is_hex = (c: string | undefined): boolean => c !== undefined && /^[0-9a-fA-F]$/.test(c)

const json_scan = (s: ReadonlyArray<string>): JsonFailure | null => {
  const n = s.length
  const space = (i: number): number => {
    while (i < n && JSON_SPACE.has(s[i]!)) i++
    return i
  }
  const word = (idx: number, text: string): boolean =>
    idx + text.length <= n && s.slice(idx, idx + text.length).join("") === text
  const hex4 = (from: number, at: number): number => {
    let code = 0
    for (let i = from; i < from + 4; i++) {
      if (!is_hex(s[i])) throw new JsonFailure("Invalid \\uXXXX escape", at)
      code = code * 16 + Number.parseInt(s[i]!, 16)
    }
    return code
  }
  const string = (start: number): number => {
    const begin = start - 1
    let end = start
    while (true) {
      let next = end
      while (next < n && s[next] !== "\"" && s[next] !== "\\") {
        if (s[next]!.codePointAt(0)! <= 0x1f) throw new JsonFailure("Invalid control character at", next)
        next++
      }
      if (next >= n) throw new JsonFailure("Unterminated string starting at", begin)
      if (s[next] === "\"") return next + 1
      next++
      if (next === n) throw new JsonFailure("Unterminated string starting at", begin)
      if (s[next] !== "u") {
        end = next + 1
        if (!JSON_ESCAPES.has(s[next]!)) throw new JsonFailure("Invalid \\escape", end - 2)
        continue
      }
      next++
      end = next + 4
      if (end > n) throw new JsonFailure("Invalid \\uXXXX escape", next - 1)
      const code = hex4(next, end - 5)
      if (code >= 0xd800 && code <= 0xdbff && end + 6 < n && s[end] === "\\" && s[end + 1] === "u") {
        const low = hex4(end + 2, end + 1)
        if (low >= 0xdc00 && low <= 0xdfff) end += 6
      }
    }
  }
  const number = (start: number): number => {
    let idx = start
    if (s[idx] === "-") {
      idx++
      if (idx >= n) throw new JsonStop(start)
    }
    const first = s[idx]
    if (is_digit(first) && first !== "0") {
      idx++
      while (is_digit(s[idx])) idx++
    } else if (first === "0") {
      idx++
    } else {
      throw new JsonStop(start)
    }
    if (idx < n - 1 && s[idx] === "." && is_digit(s[idx + 1])) {
      idx += 2
      while (is_digit(s[idx])) idx++
    }
    if (idx < n - 1 && (s[idx] === "e" || s[idx] === "E")) {
      const e_start = idx
      idx++
      if (idx < n - 1 && (s[idx] === "-" || s[idx] === "+")) idx++
      while (is_digit(s[idx])) idx++
      if (!is_digit(s[idx - 1])) idx = e_start
    }
    return idx
  }
  const container = (start: number, close: string, kind: string): number => {
    let idx = space(start)
    if (idx < n && s[idx] === close) return idx + 1
    while (true) {
      if (close === "}") {
        if (idx >= n || s[idx] !== "\"") {
          throw new JsonFailure("Expecting property name enclosed in double quotes", idx)
        }
        idx = space(string(idx + 1))
        if (idx >= n || s[idx] !== ":") throw new JsonFailure("Expecting ':' delimiter", idx)
        idx = space(idx + 1)
      }
      idx = space(value(idx))
      if (idx < n && s[idx] === close) return idx + 1
      if (idx >= n || s[idx] !== ",") throw new JsonFailure("Expecting ',' delimiter", idx)
      const comma = idx
      idx = space(idx + 1)
      if (idx < n && s[idx] === close) throw new JsonFailure(`Illegal trailing comma before end of ${kind}`, comma)
    }
  }
  const value = (idx: number): number => {
    if (idx >= n) throw new JsonStop(idx)
    const c = s[idx]
    if (c === "\"") return string(idx + 1)
    if (c === "{") return container(idx + 1, "}", "object")
    if (c === "[") return container(idx + 1, "]", "array")
    for (const constant of ["null", "true", "false", "NaN", "Infinity", "-Infinity"]) {
      if (c === constant[0] && word(idx, constant)) return idx + constant.length
    }
    return number(idx)
  }
  if (s[0] === "﻿") return new JsonFailure("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0)
  try {
    const end = space(value(space(0)))
    return end === n ? null : new JsonFailure("Extra data", end)
  } catch (error) {
    if (error instanceof JsonStop) return new JsonFailure("Expecting value", error.pos)
    if (error instanceof JsonFailure) return error
    throw error
  }
}

export const json_error = (text: string): string | null => {
  const chars = Array.from(text)
  let failure: JsonFailure | null
  try {
    failure = json_scan(chars)
  } catch {
    return null
  }
  if (failure === null) return null
  const before = chars.slice(0, failure.pos)
  const line = before.filter((c) => c === "\n").length + 1
  const column = failure.pos - before.lastIndexOf("\n")
  return `${failure.message}: line ${line} column ${column} (char ${failure.pos})`
}

export const json_prefix = (text: string): unknown => {
  const chars = Array.from(text)
  const failure = json_scan(chars)
  if (failure === null) return loads(text)
  if (failure.message !== "Extra data") throw new Error(failure.message)
  return loads(chars.slice(0, failure.pos).join(""))
}
