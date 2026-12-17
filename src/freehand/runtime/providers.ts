import * as Clock from "effect/Clock"
import type * as Digest from "effect/crypto/Digest"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { Base64 } from "effect/encoding"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Semaphore from "effect/Semaphore"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as _auth from "./auth.ts"
import * as _copilot from "./copilot.ts"
import { mark_cache_points } from "./calltrace.ts"
import {
  type Dict,
  dict_of,
  dict_set,
  dict_update,
  dumps,
  errno_text,
  exception_str,
  expanduser,
  field,
  format_g,
  getenv,
  isDict,
  is_number,
  json_loads,
  type JSONDecodeError,
  loads,
  path_join,
  pure_path,
  py_eq,
  py_error,
  py_float,
  py_head,
  py_in,
  py_int,
  py_iter,
  py_or,
  py_repr,
  py_str,
  py_strip,
  rstrip,
  sha256_hex,
  str_add,
  truthy,
  type_name,
  urlparse_hostname,
  utf8_decode,
  utf8_encode,
  uuid_text
} from "./pycompat.ts"
import * as wsclient from "./wsclient.ts"

export const COPILOT = "copilot"
export const RESPONSES = "openai-responses"
export const ANTHROPIC = "anthropic"
export const CHAT = "openai-chat"

export class StreamFailure extends Data.TaggedError("StreamFailure")<{
  readonly code: string | null
  readonly body: string
  readonly retry_after: number | null
}> {
  override get message(): string {
    return `${this.code || "error"}: ${py_head(this.body, 2000)}`
  }
}

export const stream_failure = (code: unknown, body: string, retry_after: number | null = null): StreamFailure => {
  let seconds = retry_after
  if (seconds === null) {
    try {
      const data = loads(body)
      const error = truthy(dict_of(data).error) ? dict_of(data).error : data
      const fields = dict_of(error)
      const milliseconds = py_float(Object.hasOwn(fields, "retry_after_ms") ? fields.retry_after_ms : undefined)
      seconds = _retry_after({ "Retry-After": milliseconds / 1000 }, 0)
    } catch {
      seconds = null
    }
  }
  return new StreamFailure({ code: truthy(code) ? py_str(code) : null, body, retry_after: seconds })
}

export class StreamInterrupted extends Data.TaggedError("StreamInterrupted")<{ readonly message: string }> {}

export class HTTPStatusError extends Data.TaggedError("HTTPStatusError")<{
  readonly status: number
  readonly body: string
  readonly retry_after: number | null
}> {
  override get message(): string {
    return `HTTP ${this.status}`
  }
}

export class NetworkError extends Data.TaggedError("NetworkError")<{
  readonly kind:
    | "refused"
    | "dns"
    | "unreachable"
    | "timeout"
    | "stalled"
    | "certificate"
    | "closed"
    | "reset"
    | "connection"
    | "other"
  readonly text: string
}> {
  override get message(): string {
    return this.text
  }
}

export type SendError = StreamFailure | StreamInterrupted | HTTPStatusError | JSONDecodeError | NetworkError

const VERIFY: Record<string, string> = {
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "unable to get local issuer certificate",
  UNABLE_TO_GET_ISSUER_CERT: "unable to get issuer certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "unable to verify the first certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in certificate chain",
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
  CERT_HAS_EXPIRED: "certificate has expired",
  CERT_NOT_YET_VALID: "certificate is not yet valid"
}

const CERTIFICATE = "CERTIFICATE_VERIFY_FAILED] certificate verify failed:"

export const network_error = (error: HttpClientError.HttpClientError): Effect.Effect<never, NetworkError> => {
  const reason = error.reason
  if (reason._tag !== "TransportError" && reason._tag !== "DecodeError") return Effect.die(error)
  const cause = reason.cause
  const code = Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : ""
  const text = cause instanceof Error ? cause.message : reason.message
  if (reason._tag === "DecodeError") {
    return Effect.fail(new NetworkError({ kind: "reset", text: errno_text("ECONNRESET")! }))
  }
  if (code === "ECONNREFUSED") return Effect.fail(new NetworkError({ kind: "refused", text: errno_text(code)! }))
  if (code === "ENOTFOUND" || code.startsWith("EAI_") || code === "DNSException") {
    return Effect.fail(new NetworkError({ kind: "dns", text }))
  }
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "ENETDOWN") {
    return Effect.fail(new NetworkError({ kind: "unreachable", text: errno_text(code)! }))
  }
  if (code === "ETIMEDOUT" || code === "ConnectionTimeout" || code === "TimeoutError") {
    return Effect.fail(new NetworkError({ kind: "timeout", text: "timed out" }))
  }
  if (code === "ECONNRESET" || code === "ConnectionClosed" || code === "EPIPE") {
    return Effect.fail(new NetworkError({ kind: "closed", text: "Remote end closed connection without response" }))
  }
  if (Object.hasOwn(VERIFY, code) || /CERT/.test(code)) {
    const why = VERIFY[code] ?? text
    return Effect.fail(new NetworkError({ kind: "certificate", text: `[SSL: ${CERTIFICATE} ${why}` }))
  }
  return Effect.fail(new NetworkError({ kind: "other", text }))
}

const NEWLINE = 0x0a

export const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export const byte_lines = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
  Stream.mapAccum(
    bytes,
    (): ReadonlyArray<Uint8Array> => [],
    (pending, chunk) => {
      const lines: Array<Uint8Array> = []
      let parts = pending
      let start = 0
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, start)) {
        lines.push(concat([...parts, chunk.subarray(start, at + 1)]))
        parts = []
        start = at + 1
      }
      return [start < chunk.length ? [...parts, chunk.slice(start)] : parts, lines]
    },
    { onHalt: (pending) => (pending.length > 0 ? [concat(pending)] : []) }
  )

const lines_of = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<string, E, R> =>
  Stream.map(byte_lines(bytes), (line) => rstrip(utf8_decode(line, "replace"), "\r\n"))

export type SSEvent = readonly [event: string | null, data: string]

interface SSEState {
  event: string | null
  data: Array<string>
}

const flushed = (state: SSEState): ReadonlyArray<SSEvent> =>
  state.data.length > 0 ? [[state.event, state.data.join("\n")]] : []

export const iter_sse = <E, R>(lines: Stream.Stream<Uint8Array, E, R>): Stream.Stream<SSEvent, E, R> =>
  Stream.mapAccum(
    lines_of(lines),
    (): SSEState => ({ event: null, data: [] }),
    (state: SSEState, line: string): readonly [SSEState, ReadonlyArray<SSEvent>] => {
      if (!line) return [{ event: null, data: [] }, flushed(state)]
      if (line.startsWith(":")) return [state, []]
      const colon = line.indexOf(":")
      const name = colon === -1 ? line : line.slice(0, colon)
      const raw = colon === -1 ? "" : line.slice(colon + 1)
      const value = raw.startsWith(" ") ? raw.slice(1) : raw
      if (name === "event") state.event = value
      else if (name === "data") state.data.push(value)
      return [state, []]
    },
    { onHalt: flushed }
  )

export const check_json_reply = (
  data: unknown,
  complete: (data: Dict) => boolean
): Effect.Effect<Dict, StreamInterrupted | StreamFailure> =>
  Effect.suspend((): Effect.Effect<Dict, StreamInterrupted | StreamFailure> => {
    if (!isDict(data)) {
      return Effect.fail(
        new StreamInterrupted({ message: `the API returned ${type_name(data)} instead of a response object` })
      )
    }
    if (truthy(field(data, "error"))) {
      const err = isDict(data.error) ? data.error : { message: py_str(data.error) }
      const code = truthy(field(err, "code")) ? field(err, "code") : field(err, "type")
      return Effect.fail(stream_failure(code, dumps({ error: err })))
    }
    if (!complete(data)) {
      return Effect.fail(
        new StreamInterrupted({ message: "the API returned an unfinished response: " + py_head(dumps(data), 500) })
      )
    }
    return Effect.succeed(data)
  })

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const ZONES: Record<string, number> = {
  UT: 0,
  UTC: 0,
  GMT: 0,
  Z: 0,
  AST: -400,
  ADT: -300,
  EST: -500,
  EDT: -400,
  CST: -600,
  CDT: -500,
  MST: -700,
  MDT: -600,
  PST: -800,
  PDT: -700
}
const RFC_DATE = new RegExp(
  "^\\s*(?:[A-Za-z]{3},?\\s+)?(\\d{1,2})\\s+([A-Za-z]{3})[A-Za-z]*\\s+(\\d{2,4})\\s+" +
    "(\\d{1,2}):(\\d{1,2})(?::(\\d{1,2}))?(?:\\s+(\\S+))?\\s*$"
)

const parsedate_seconds = (text: string): number | null => {
  const match = RFC_DATE.exec(text)
  const month = match ? MONTHS.indexOf(match[2]!.toLowerCase()) : -1
  if (!match || month < 0) return null
  const short = Number(match[3])
  const year = short >= 100 ? short : short + (short > 68 ? 1900 : 2000)
  const [day, hour, minute, second] = [match[1], match[4], match[5], match[6] ?? "0"].map(Number) as [
    number,
    number,
    number,
    number
  ]
  const zone = match[7]?.toUpperCase()
  const offset = zone === undefined
    ? null
    : Object.hasOwn(ZONES, zone)
    ? ZONES[zone]!
    : /^[+-]\d{4}$/.test(zone) && zone !== "-0000"
    ? Number(zone)
    : null
  if (offset === null) return new Date(year, month, day, hour, minute, second).getTime() / 1000
  return Date.UTC(year, month, day, hour, minute, second) / 1000 - (Math.trunc(offset / 100) * 60 + offset % 100) * 60
}

export const _retry_after = (headers: Dict | null, now_s: number): number | null => {
  let raw = headers ? field(headers, "Retry-After") : null
  if (raw === null && headers) raw = field(headers, "retry-after")
  if (raw === null) return null
  let seconds: number
  try {
    seconds = py_float(raw)
  } catch {
    const parsed = parsedate_seconds(py_str(raw))
    if (parsed === null) return null
    seconds = parsed - now_s
  }
  return Number.isFinite(seconds) ? Math.max(0, seconds) : null
}

export const response_timeout = (agent: { readonly cfg: Dict }): number => {
  const value = field(agent.cfg, "stream_idle_timeout_ms")
  const seconds = py_float(value === null ? 300000 : value) / 1000
  return seconds > 0.001 ? seconds : 0.001
}

export const KEEPALIVE_GRACE = 4

export const stall_timeout = (agent: { readonly cfg: Dict }): number => response_timeout(agent) * KEEPALIVE_GRACE

const starts_with_bytes = (data: Uint8Array, prefix: ReadonlyArray<number>, at = 0): boolean =>
  prefix.every((byte, i) => data[at + i] === byte)

const ascii_bytes = (text: string): Array<number> => [...text].map((char) => char.charCodeAt(0))

export const image_mime = (data: Uint8Array): string => {
  if (starts_with_bytes(data, [0x89, ...ascii_bytes("PNG\r\n\x1a\n")])) return "image/png"
  if (starts_with_bytes(data, [0xff, 0xd8, 0xff])) return "image/jpeg"
  if (starts_with_bytes(data, ascii_bytes("GIF87a")) || starts_with_bytes(data, ascii_bytes("GIF89a"))) {
    return "image/gif"
  }
  if (starts_with_bytes(data, ascii_bytes("RIFF")) && starts_with_bytes(data, ascii_bytes("WEBP"), 8)) {
    return "image/webp"
  }
  return ""
}

export const _data_url = (url: string): readonly [string, string] | null => {
  if (!url.startsWith("data:") || !url.includes(";base64,")) return null
  const rest = url.slice(5)
  const at = rest.indexOf(";base64,")
  return [rest.slice(0, at), rest.slice(at + 8)]
}

const _text = (parts: unknown): string => {
  if (typeof parts === "string") return parts
  let out = ""
  for (const part of truthy(parts) ? py_iter(parts) : []) {
    if (isDict(part) && py_in(field(part, "type"), ["text", "output_text"])) out = str_add(out, field(part, "text", ""))
  }
  return out
}

export const IMAGE_REMOVED =
  "[harness] an attached image was removed because the API rejected it as invalid image data]"

export interface StreamAgent {
  _on_stream(kind: string, data: Dict): void
}

export interface BodyAgent {
  readonly cfg: Dict
  readonly prompt: string
  readonly items: ReadonlyArray<Dict>
  readonly tools: ReadonlyArray<Dict>
  readonly _no_stream_options?: boolean
}

export type Steer = (text: string) => Effect.Effect<boolean>

export interface SteerAgent {
  readonly cfg: Dict
  readonly steerable?: boolean
  readonly _ws_off?: boolean
}

export interface SendAgent extends BodyAgent, StreamAgent, SteerAgent {
  readonly meta: Dict
  readonly user_agent: string
  _no_stream_options: boolean
  _response_started: boolean
  _last_transport: string | null
  _steer: Steer | null
  request_ends: Array<number>
  sending(
    body: Dict,
    key: string,
    cache_points?: ReadonlyArray<number> | null
  ): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest>
  fallback_http(detail: string): Effect.Effect<void, never, FileSystem.FileSystem | Stdio.Stdio>
  account(resp: Dict): Effect.Effect<void, never, FileSystem.FileSystem>
}

export type SendServices =
  | HttpClient.HttpClient
  | wsclient.Dialer
  | Digest.Digest
  | FileSystem.FileSystem
  | Stdio.Stdio
  | ChildProcessSpawner.ChildProcessSpawner

export interface NoteAgent {
  readonly cfg: Dict
  readonly items: Array<Dict>
}

export interface Provider {
  readonly name: string
  readonly api_base: string
  readonly api_key_env: string
  readonly image_part: string
  user(parts: ReadonlyArray<Dict>): Dict
  note(text: string): Dict
  add_note(agent: NoteAgent, text: string): void
  tool_result(call_id: unknown, output: string): Dict
  pair_calls(items: Array<Dict>, text: string): number
  digest(resp: Dict, keep_reasoning?: boolean): readonly [Array<Dict>, Array<Dict>, string]
  open_calls(items: ReadonlyArray<Dict>): Array<unknown>
  strip_images(items: Array<Dict>): number
  strip_reasoning(items: Array<Dict>): number
  send(agent: SendAgent, token: string | null, kind: string): Effect.Effect<Dict, SendError, SendServices>
  readonly close?: Effect.Effect<void>
}

export const read_stream = <E, R>(
  lines: Stream.Stream<Uint8Array, E, R>,
  listener: ((kind: string, data: Dict) => void) | null = null
): Effect.Effect<Dict, E | StreamFailure | StreamInterrupted, R> =>
  Effect.suspend(() => {
    const items: Array<readonly [number, Dict]> = []
    let final: Dict | null = null
    const event_of = ([event, data]: SSEvent): Effect.Effect<boolean, StreamFailure> => {
      if (py_strip(data) === "[DONE]") return Effect.succeed(false)
      let parsed: unknown
      try {
        parsed = loads(data)
      } catch {
        return Effect.succeed(true)
      }
      const d = dict_of(parsed)
      const kind = py_or(py_or(field(d, "type"), event), "")
      if (listener) listener(py_str(kind), d)
      const item = field(d, "item")
      if (kind === "response.output_item.done" && isDict(item)) {
        items.push([py_int(field(d, "output_index", items.length)), item])
      } else if (kind === "response.completed" || kind === "response.incomplete") {
        final = { ...dict_of(py_or(field(d, "response"), {})) }
        if (items.length > 0) final.output = [...items].sort((a, b) => a[0] - b[0]).map(([, it]) => it)
        return Effect.succeed(false)
      } else if (kind === "response.failed") {
        const err = py_or(field(dict_of(py_or(field(d, "response"), {})), "error"), {})
        return Effect.fail(stream_failure(field(dict_of(err), "code"), dumps({ error: err })))
      } else if (kind === "error") {
        const code = truthy(field(d, "code")) ? d.code : field(dict_of(py_or(field(d, "error"), {})), "code")
        return Effect.fail(stream_failure(code, data))
      }
      return Effect.succeed(true)
    }
    return Stream.runForEachWhile(iter_sse(lines), (sse) => Effect.suspend(() => event_of(sse))).pipe(
      Effect.flatMap(() =>
        final === null
          ? Effect.fail(new StreamInterrupted({ message: "the stream ended before response.completed" }))
          : Effect.succeed(final)
      )
    )
  })

const UNSENT_ID = ["message", "reasoning", "function_call"]

const responses_complete = (d: Dict): boolean =>
  py_in(field(d, "status"), ["completed", "incomplete"]) && Array.isArray(field(d, "output", []))

export class Responses implements Provider {
  readonly name = RESPONSES
  readonly api_base = "https://api.openai.com/v1"
  readonly api_key_env = "OPENAI_API_KEY"
  readonly image_part = "an input_image part"

  user(parts: ReadonlyArray<Dict>): Dict {
    return { type: "message", role: "user", content: parts }
  }

  note(text: string): Dict {
    return { type: "message", role: "developer", content: [{ type: "input_text", text }] }
  }

  add_note(agent: NoteAgent, text: string): void {
    agent.items.push(this.note(text))
  }

  pair_calls(items: Array<Dict>, text: string): number {
    const have = new Set(
      items.filter((it) => field(it, "type") === "function_call_output").map((it) => field(it, "call_id"))
    )
    const out: Array<Dict> = []
    let pending: Array<unknown> = []
    let added = 0
    for (const it of [...items, {}]) {
      if (pending.length > 0 && !py_in(field(it, "type"), ["function_call", "function_call_output"])) {
        out.push(...pending.map((c) => ({ type: "function_call_output", call_id: c, output: text })))
        added += pending.length
        pending = []
      }
      if (truthy(it)) out.push(it)
      if (field(it, "type") === "function_call" && !have.has(field(it, "call_id"))) pending.push(field(it, "call_id"))
    }
    items.splice(0, items.length, ...out)
    return added
  }

  tool_result(call_id: unknown, output: string): Dict {
    return { type: "function_call_output", call_id, output }
  }

  digest(resp: Dict, keep_reasoning = true): readonly [Array<Dict>, Array<Dict>, string] {
    const picked = (it: Dict, keys: ReadonlyArray<string>): Dict =>
      Object.fromEntries(keys.filter((k) => Object.hasOwn(it, k)).map((k) => [k, it[k]]))
    const output = py_iter(py_or(field(resp, "output"), [])).map(dict_of)
    const kept: Array<Dict> = []
    let text = ""
    for (const it of output) {
      const t = field(it, "type")
      if (t === "reasoning") {
        if (keep_reasoning && truthy(field(it, "encrypted_content"))) {
          kept.push(picked(it, ["type", "id", "summary", "encrypted_content", "content"]))
        }
      } else if (t === "message" && field(it, "role") === "user") {
        kept.push(it)
      } else if (t === "message") {
        kept.push({
          type: "message",
          role: field(it, "role", "assistant"),
          id: field(it, "id"),
          content: field(it, "content", [])
        })
        text += _text(field(it, "content"))
      } else if (t === "function_call") {
        kept.push(picked(it, ["type", "id", "call_id", "name", "arguments"]))
      } else {
        kept.push(it)
      }
    }
    const calls = output.filter((it) => field(it, "type") === "function_call").map((it) => ({
      call_id: field(it, "call_id"),
      name: field(it, "name"),
      arguments: py_or(field(it, "arguments"), "{}")
    }))
    return [kept, calls, text]
  }

  open_calls(items: ReadonlyArray<Dict>): Array<unknown> {
    const answered = new Set(
      items.filter((i) => field(i, "type") === "function_call_output").map((i) => field(i, "call_id"))
    )
    return items.filter((i) => field(i, "type") === "function_call" && !answered.has(field(i, "call_id"))).map((i) =>
      field(i, "call_id")
    )
  }

  strip_images(items: Array<Dict>): number {
    let removed = 0
    for (const it of items) {
      const content = field(it, "content")
      if (!Array.isArray(content)) continue
      it.content = content.map((part) => {
        if (isDict(part) && field(part, "type") === "input_image") {
          removed += 1
          return { type: "input_text", text: IMAGE_REMOVED }
        }
        return part
      })
    }
    return removed
  }

  strip_reasoning(items: Array<Dict>): number {
    const kept = items.filter((it) => field(it, "type") !== "reasoning")
    const removed = items.length - kept.length
    items.splice(0, items.length, ...kept)
    return removed
  }

  static sendable(items: ReadonlyArray<Dict>): Array<Dict> {
    return items.filter((it) =>
      !(isDict(it) && field(it, "type") === "reasoning" && !truthy(field(it, "encrypted_content")))
    )
  }

  body(agent: BodyAgent & { readonly meta: Dict }, plan: boolean): Dict {
    const cfg = agent.cfg
    const items = Responses.sendable(agent.items).map((it) =>
      py_in(field(dict_of(it), "type"), UNSENT_ID) && Object.hasOwn(it, "id")
        ? Object.fromEntries(Object.entries(it).filter(([k]) => k !== "id"))
        : it
    )
    const reasoning: Dict = { effort: py_or(field(cfg, "reasoning_effort"), "medium") }
    const body: Dict = {
      model: deployment(cfg.model, field(cfg, "accounts")),
      instructions: agent.prompt,
      input: items,
      tools: agent.tools,
      parallel_tool_calls: truthy(field(cfg, "parallel_tool_calls", true)),
      reasoning,
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: truthy(field(cfg, "stream", true)) || plan
    }
    if (field(cfg, "service_tier") !== null) body.service_tier = cfg.service_tier
    if (truthy(field(cfg, "reasoning_summary"))) reasoning.summary = cfg.reasoning_summary
    if (truthy(field(cfg, "prompt_cache_key", true))) body.prompt_cache_key = field(agent.meta, "session_id")
    if (truthy(field(cfg, "max_output_tokens")) && !plan) body.max_output_tokens = py_int(cfg.max_output_tokens)
    return body
  }

  send(agent: SendAgent, token: string | null, kind: string): Effect.Effect<Dict, SendError, SendServices> {
    return Effect.gen({ self: this }, function*() {
      const cfg = agent.cfg
      const body = this.body(agent, kind === "chatgpt")
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (token) headers.Authorization = `Bearer ${token}`
      if (truthy(field(cfg, "prompt_cache_key", true))) headers.session_id = uuid_text(field(agent.meta, "session_id"))
      const url = rstrip(py_str(field(cfg, "api_base")), "/") + "/responses"
      yield* agent.sending(body, "input")
      if (this.steerable(agent)) {
        const sent = yield* this.send_ws(agent, url, headers, body).pipe(
          Effect.catchTags({
            HandshakeError: (exc) =>
              exc.status === 401 || exc.status === 429 || exc.status >= 500
                ? Effect.flatMap(POST_TIME, (now_s) =>
                  Effect.fail(
                    new HTTPStatusError({
                      status: exc.status,
                      body: exc.body,
                      retry_after: _retry_after(exc.headers, now_s)
                    })
                  ))
                : Effect.as(agent.fallback_http(`WebSocket mode refused (HTTP ${exc.status}).`), null),
            Closed: (exc) => Effect.as(agent.fallback_http(`WebSocket connection failed (${exc.message}).`), null),
            OSError: (exc) => Effect.as(agent.fallback_http(`WebSocket connection failed (${exc.message}).`), null)
          })
        )
        if (sent !== null) return sent
      }
      agent._last_transport = "http"
      agent._response_started = false
      const out = yield* _post(agent, url, headers, body, (lines) =>
        read_stream(lines, (event, data) => agent._on_stream(event, data)))
      return yield* check_json_reply(out, responses_complete)
    })
  }

  steerable(agent: SteerAgent): boolean {
    const cfg = agent.cfg
    const setting = field(cfg, "mid_turn_steering", "auto")
    if (py_in(setting, [false, "off"]) || !truthy(agent.steerable ?? false) || truthy(agent._ws_off ?? false)) {
      return false
    }
    if (py_in(setting, [true, "on"])) return true
    const host = urlparse_hostname(py_str(py_or(field(cfg, "api_base"), "")))
    const slug = py_str(py_or(field(cfg, "model"), "")).split("/").at(-1)!.toLowerCase()
    return host === "api.openai.com" && /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/.test(slug)
  }

  send_ws(
    agent: SendAgent,
    url: string,
    headers: Record<string, string>,
    body: Dict
  ): Effect.Effect<
    Dict,
    SendError | wsclient.HandshakeError | wsclient.Closed | wsclient.OSError,
    SendServices
  > {
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      agent._last_transport = "websocket"
      const ws = yield* wsclient.WebSocket.make(
        url.startsWith("http") ? "ws" + url.slice("http".length) : url,
        headers,
        response_timeout(agent)
      )
      agent._response_started = true
      const request: Dict = Object.fromEntries(
        Object.entries(body).filter(([key]) => key !== "stream" && key !== "background")
      )
      request.type = "response.create"
      const lock = Semaphore.makeUnsafe(1)
      const state = {
        current: null as unknown,
        pending: [] as Array<string>,
        accepted: [] as Array<string>,
        early: [] as Array<string>,
        open: true
      }
      const send_steer = (text: string): Effect.Effect<boolean> =>
        Effect.match(ws.send_json({ type: "response.steer", previous_response_id: state.current, input: text }), {
          onFailure: () => false,
          onSuccess: () => {
            state.pending.push(text)
            return true
          }
        })
      const steer: Steer = (text) =>
        lock.withPermit(Effect.suspend(() => {
          if (!state.open) return Effect.succeed(false)
          if (state.current === null) {
            state.early.push(text)
            return Effect.succeed(true)
          }
          return send_steer(text)
        }))
      const output: Array<Dict> = []
      const consumed: Array<string> = []
      let items: Array<readonly [number, Dict]> = []
      let last: Dict | null = null
      let streaming = true
      const limit = stall_timeout(agent)
      yield* Effect.addFinalizer(() =>
        lock.withPermit(Effect.sync(() => {
          state.open = false
        })).pipe(
          Effect.andThen(Effect.sync(() => {
            agent._steer = null
          })),
          Effect.andThen(ws.close())
        )
      )
      agent._steer = steer
      yield* ws.send_json(request)
      let seen = yield* MONOTONIC_MS
      while (true) {
        const left = seen + limit * 1000 - (yield* MONOTONIC_MS)
        const d = yield* Effect.timeoutOrElse(ws.recv_json(), {
          duration: Math.max(0, left),
          orElse: () =>
            Effect.fail(
              new StreamInterrupted({
                message: `the WebSocket stalled: only keep-alives and no reply data for ${format_g(limit)} s`
              })
            )
        }).pipe(
          Effect.catchTags({
            Closed: (exc) => Effect.fail(closed_early(exc)),
            OSError: (exc) => Effect.fail(closed_early(exc))
          })
        )
        seen = yield* MONOTONIC_MS
        if (!isDict(d)) continue
        const kind = py_str(py_or(field(d, "type"), ""))
        let ended = false
        if (kind === "response.steer.accepted") {
          yield* lock.withPermit(Effect.sync(() => {
            if (state.pending.length > 0) state.accepted.push(state.pending.shift()!)
          }))
        } else if (kind === "response.steer.failed") {
          yield* lock.withPermit(Effect.sync(() => {
            state.pending.shift()
          }))
        } else {
          if (kind === "response.created") {
            yield* lock.withPermit(Effect.gen({ self: this }, function*() {
              if (state.current !== null) {
                output.push(...state.accepted.map((text) => this.user([{ type: "input_text", text }])))
                consumed.push(...state.accepted)
                state.accepted = []
              }
              state.current = field(dict_of(py_or(field(d, "response"), {})), "id")
              const early = state.early
              state.early = []
              for (const text of early) yield* send_steer(text)
            }))
            items = []
            streaming = true
          }
          agent._on_stream(kind, d)
          if (kind === "response.output_item.done" && isDict(field(d, "item"))) {
            items.push([py_int(field(d, "output_index", items.length)), d.item as Dict])
          } else if (kind === "response.completed" || kind === "response.incomplete") {
            const final: Dict = { ...dict_of(py_or(field(d, "response"), {})) }
            if (items.length > 0) final.output = [...items].sort((a, b) => a[0] - b[0]).map(([, it]) => it)
            output.push(...py_iter(py_or(field(final, "output"), [])) as Array<Dict>)
            if (last !== null) yield* agent.account(last)
            last = final
            streaming = false
            ended = true
          } else if (kind === "response.failed") {
            const err = py_or(field(dict_of(py_or(field(d, "response"), {})), "error"), {})
            return yield* stream_failure(field(dict_of(err), "code"), dumps({ error: err }))
          } else if (kind === "error") {
            const code = py_or(field(d, "code"), field(dict_of(py_or(field(d, "error"), {})), "code"))
            return yield* stream_failure(code, dumps(d))
          }
        }
        if (!streaming && (ended || kind.startsWith("response.steer."))) {
          const done = yield* lock.withPermit(Effect.sync(() => {
            const calls = py_iter(py_or(field(last!, "output"), [])).some((it) =>
              py_eq(field(dict_of(it), "type"), "function_call")
            )
            if (calls || !(state.pending.length > 0 || state.accepted.length > 0)) {
              state.current = null
              state.open = false
              return true
            }
            return false
          }))
          if (done) break
        }
      }
      const result: Dict = { ...last }
      result.output = output
      result._steered = consumed
      return result
    }))
  }
}

const closed_early = (exc: wsclient.Closed | wsclient.OSError) =>
  new StreamInterrupted({ message: `the WebSocket closed before the response finished (${exc.message})` })

const POST_TIME = Effect.map(Clock.currentTimeMillis, (millis) => millis / 1000)

const _KEEPALIVE_DATA = /^data:[ \t\n\r\f\v]*\{[ \t\n\r\f\v]*"type"[ \t\n\r\f\v]*:[ \t\n\r\f\v]*"(?:ping|keepalive)"/

export const _reply_data = (line: Uint8Array): boolean => {
  const text = utf8_decode(line, "replace")
  return text.startsWith("data:") && !_KEEPALIVE_DATA.test(text)
}

const MONOTONIC_MS = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1e6)

export const _stall_watch = <E, R>(
  lines: Stream.Stream<Uint8Array, E, R>,
  limit: number
): Stream.Stream<Uint8Array, E | NetworkError, R> =>
  Stream.transformPull(lines, (pull) =>
    Effect.map(MONOTONIC_MS, (started) => {
      let seen = started
      const stalled = new NetworkError({
        kind: "stalled",
        text: `only keep-alives and no reply data for ${format_g(limit)} s`
      })
      return Effect.gen(function*() {
        const left = seen + limit * 1000 - (yield* MONOTONIC_MS)
        const chunk = yield* Effect.timeoutOrElse(pull, {
          duration: Math.max(0, left),
          orElse: () => Effect.fail(stalled)
        })
        if (chunk.some(_reply_data)) seen = yield* MONOTONIC_MS
        return chunk
      })
    }))

const timed_out = () => new NetworkError({ kind: "timeout", text: "timed out" })

export interface PostAgent {
  readonly cfg: Dict
  readonly user_agent: string
  _response_started: boolean
}

export type BodyLines = Stream.Stream<Uint8Array, HttpClientError.HttpClientError | NetworkError>

export const _post = (
  agent: PostAgent,
  url: string,
  headers: Record<string, string>,
  body: Dict,
  read_stream: (
    lines: BodyLines
  ) => Effect.Effect<Dict, StreamFailure | StreamInterrupted | HttpClientError.HttpClientError | NetworkError>
): Effect.Effect<unknown, SendError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const timeout = Duration.seconds(response_timeout(agent))
    const named = (name: string) => Object.keys(headers).find((key) => key.toLowerCase() === name)
    const content_type = named("content-type")
    const user_agent = named("user-agent") === undefined ? { "User-Agent": agent.user_agent } : {}
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ ...headers, ...user_agent, "Accept-Encoding": "identity", Connection: "close" }),
      HttpClientRequest.bodyText(
        dumps(body),
        content_type === undefined ? "application/x-www-form-urlencoded" : headers[content_type]
      )
    )
    const response = yield* Effect.timeoutOrElse(client.execute(request), {
      duration: timeout,
      orElse: () => Effect.fail(timed_out())
    })
    const bytes = response.stream.pipe(
      Stream.catchReason("HttpClientError", "EmptyBodyError", () => Stream.empty),
      Stream.timeoutOrElse({ duration: timeout, orElse: () => Stream.fail(timed_out()) })
    )
    if (response.status < 200 || response.status >= 300) {
      const text = utf8_decode(yield* Stream.mkUint8Array(bytes), "replace")
      const retry_after = _retry_after(response.headers, yield* POST_TIME)
      return yield* new HTTPStatusError({ status: response.status, body: text, retry_after })
    }
    agent._response_started = true
    const ctype = response.headers["content-type"] ?? ""
    if (ctype.includes("event-stream") || (truthy(field(body, "stream")) && !ctype.includes("json"))) {
      return yield* read_stream(_stall_watch(byte_lines(bytes), stall_timeout(agent))).pipe(
        Effect.catchTag("StreamFailure", (exc) =>
          exc.retry_after !== null ? Effect.fail(exc) : Effect.flatMap(POST_TIME, (now_s) =>
            Effect.fail(new StreamFailure({ ...exc, retry_after: _retry_after(response.headers, now_s) }))
          )
        )
      )
    }
    return yield* json_loads(utf8_decode(yield* Stream.mkUint8Array(bytes)))
  }).pipe(Effect.catchTag("HttpClientError", network_error))

const _INTERLEAVED_HOSTS = [
  "deepseek.com",
  "moonshot.ai",
  "moonshot.cn",
  "kimi.ai",
  "kimi.com",
  "bigmodel.cn",
  "z.ai",
  "minimax.io",
  "minimax.cn",
  "minimaxi.com",
  "aliyuncs.com",
  "qwencloud.com"
]
const _INTERLEAVED_RE =
  /^(?:deepseek-(?:reasoner|r\d|v3\.2|v[4-9]|flash)|kimi-k[2-9]|glm-(?:4\.[5-9]|[5-9])|minimax-m[2-9]|qwen[3-9]|qwq)/i
const _FILL_EMPTY_HOSTS = ["deepseek.com", "moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com", "bigmodel.cn", "z.ai"]
const _MISTRAL_MODELS = ["mistral", "codestral", "devstral", "ministral", "pixtral"]

const starts = (text: string, prefixes: ReadonlyArray<string>) => prefixes.some((prefix) => text.startsWith(prefix))
const ends = (text: string, suffixes: ReadonlyArray<string>) => suffixes.some((suffix) => text.endsWith(suffix))

export const _chat_target = (api_base: unknown, model: unknown): readonly [string, string, string] => {
  const host = (urlparse_hostname(py_str(truthy(api_base) ? api_base : "")) ?? "").toLowerCase()
  const raw = py_str(truthy(model) ? model : "").toLowerCase()
  const slug = raw.slice(raw.lastIndexOf("/") + 1).split("@", 1)[0]!
  return [host, raw, slug]
}

export const _chat_sends_reasoning = (
  setting: unknown,
  host: string,
  slug: string,
  items: ReadonlyArray<unknown>
): readonly [boolean, boolean] => {
  const interleaved = _INTERLEAVED_HOSTS.some((h) => host.endsWith(h)) ||
    _INTERLEAVED_RE.test(slug) ||
    items.some((i) => isDict(i) && truthy(field(i, "reasoning_details")))
  const fill_empty = ends(host, _FILL_EMPTY_HOSTS) ||
    /^(?:deepseek-(?:reasoner|r\d|v[4-9])|kimi-k[2-9]|glm-)/.test(slug)
  if (py_in(setting, [true, "on", "true", "always"])) return [true, fill_empty]
  if (py_in(setting, [false, "off", "false", "never"])) return [false, false]
  return [interleaved || host.includes("openrouter.ai"), fill_empty]
}

export const _chat_effort = (effort: unknown, host: string, slug: string): Dict => {
  if (!truthy(effort)) return {}
  const eff = py_str(effort)
  const off = eff === "none" || eff === "off"
  if (host.includes("openrouter.ai")) return { reasoning: { effort: off ? "none" : eff } }
  if (host.endsWith(".mistral.ai") && slug.startsWith("deepseek-v4")) return { reasoning_effort: off ? "none" : eff }
  if (host.endsWith("deepseek.com") || starts(slug, ["deepseek-reasoner", "deepseek-v3.2", "deepseek-v4"])) {
    if (off) return { thinking: { type: "disabled" } }
    const out: Dict = { thinking: { type: "enabled" } }
    if (starts(slug, ["deepseek-v4", "deepseek-flash"])) out.reasoning_effort = eff
    return out
  }
  if (ends(host, ["moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com"]) || starts(slug, ["kimi-k2", "kimi-k3"])) {
    if (slug.startsWith("kimi-k3")) return off ? {} : { reasoning_effort: eff }
    if (slug.startsWith("kimi-k2.7")) return { thinking: { type: "enabled" } }
    if (starts(slug, ["kimi-k2.5", "kimi-k2.6"])) return { thinking: { type: off ? "disabled" : "enabled" } }
    return {}
  }
  if (ends(host, ["bigmodel.cn", "z.ai"]) || starts(slug, ["glm-4.5", "glm-4.6", "glm-4.7", "glm-5"])) {
    if (/^glm-(?:5\.[3-9]|[6-9])/.test(slug)) {
      return off ? { thinking: { type: "enabled" } } : { thinking: { type: "enabled" }, reasoning_effort: eff }
    }
    if (slug.startsWith("glm-5.2") && !off) return { thinking: { type: "enabled" }, reasoning_effort: eff }
    return { thinking: { type: off ? "disabled" : "enabled" } }
  }
  if (slug === "minimax-m4" && ["api.minimax.io", "api.minimax.cn", "api.minimaxi.com"].includes(host)) {
    return ["low", "medium", "high", "xhigh", "max"].includes(eff) ? { reasoning_effort: eff } : {}
  }
  if (ends(host, ["minimax.io", "minimax.cn", "minimaxi.com"]) || starts(slug, ["minimax-m2", "minimax-m3"])) {
    if (slug.startsWith("minimax-m3.1")) return off ? {} : { reasoning_effort: eff }
    if (slug.startsWith("minimax-m3")) return { thinking: { type: off ? "disabled" : "adaptive" } }
    return {}
  }
  if (ends(host, ["aliyuncs.com", "qwencloud.com"])) {
    if (off) return { enable_thinking: false }
    const qwen_out: Dict = { enable_thinking: true }
    if (starts(slug, ["qwen3.8", "qwen4"])) qwen_out.reasoning_effort = eff
    return qwen_out
  }
  if (host.endsWith("mistral.ai") || starts(slug, ["mistral-large-4", "mistral-medium-26", "mistral-medium-3"])) {
    if (slug.startsWith("mistral-large-4")) return off ? {} : { reasoning_effort: eff }
    if (starts(slug, ["mistral-medium-26", "mistral-medium-3"])) return { reasoning_effort: off ? "none" : eff }
    return {}
  }
  if (host.endsWith("groq.com") && starts(slug, ["gpt-oss", "qwen3"])) {
    if (off) return slug.startsWith("qwen3") ? { reasoning_effort: "none" } : {}
    return { reasoning_effort: eff }
  }
  if (
    host.includes("generativelanguage.googleapis.com") ||
    starts(slug, ["gemini-2.5", "gemini-3", "gemini-4", "o1", "o3", "o4", "gpt-5", "gpt-6", "grok-3-mini", "grok-4",
      "qwen3", "qwen4"])
  ) {
    if (off && host.includes("generativelanguage.googleapis.com")) return {}
    return { reasoning_effort: eff }
  }
  return {}
}

const ALNUM = /[\p{L}\p{N}]/u

export const _mistral_id = (raw: unknown, mapping: Map<string, string>): string => {
  const s = py_str(truthy(raw) ? raw : "")
  const known = mapping.get(s)
  if (known !== undefined) return known
  const clean = [...s].filter((char) => ALNUM.test(char))
  const digest = sha256_hex(utf8_encode(s))
  let cand = (clean.length >= 9 ? clean.slice(0, 9).join("") : [...clean, ...digest].slice(0, 9).join("")) ||
    "call00001"
  const used = new Set(mapping.values())
  while (used.has(cand)) cand = sha256_hex(utf8_encode(cand + "x")).slice(0, 9)
  mapping.set(s, cand)
  return cand
}

export const _merge_stream_list = (acc: Array<Dict>, incoming: unknown): void => {
  if (!Array.isArray(incoming)) return
  for (const item of incoming) {
    if (!isDict(item)) continue
    const raw = field(item, "index")
    const idx = typeof raw === "boolean" ? Number(raw) : raw
    if (
      typeof idx === "number" && Number.isInteger(idx) && 0 <= idx && idx < acc.length &&
      py_eq(field(acc[idx]!, "type"), field(item, "type"))
    ) {
      const cur = acc[idx]!
      for (const [k, v] of Object.entries(item)) {
        if (["text", "summary", "data", "signature"].includes(k) && typeof v === "string") {
          dict_set(cur, k, str_add(py_str(truthy(field(cur, k)) ? field(cur, k) : ""), v))
        } else if (v !== null) {
          dict_set(cur, k, v)
        }
      }
    } else {
      acc.push({ ...item })
    }
  }
}

export const _chat_mark_anthropic_cache = (messages: ReadonlyArray<Dict>): Array<Dict> => {
  const out = messages.map((m) => ({ ...m }))
  const targets = [0, ...(out.length > 1 ? [out.length - 1] : [])]
  for (const idx of targets) {
    const c = field(out[idx]!, "content")
    if (typeof c === "string" && c) {
      out[idx] = { ...out[idx], content: [{ type: "text", text: c, cache_control: { type: "ephemeral" } }] }
    } else if (Array.isArray(c) && c.length > 0 && isDict(c.at(-1)) && !Object.hasOwn(c.at(-1), "cache_control")) {
      const blocks = [...c]
      blocks[blocks.length - 1] = { ...(blocks.at(-1) as Dict), cache_control: { type: "ephemeral" } }
      out[idx] = { ...out[idx], content: blocks }
    }
  }
  return out
}

const REASONING_KEYS = ["reasoning_content", "reasoning", "reasoning_details"]

const chat_complete = (d: Dict): boolean => {
  if (!truthy(field(d, "choices"))) return false
  const choices = field(d, "choices")
  if (!Array.isArray(choices)) throw new TypeError(`'${type_name(choices)}' object is not subscriptable by 0`)
  const first = truthy(choices[0]) ? dict_of(choices[0]) : {}
  return isDict(field(first, "message")) && field(first, "finish_reason") !== null
}

export class Chat implements Provider {
  readonly name: string = CHAT
  readonly api_base: string = ""
  readonly api_key_env: string = "OPENAI_API_KEY"
  readonly image_part: string = "an image_url part"

  user(parts: ReadonlyArray<Dict>): Dict {
    if (parts.every((p) => field(p, "type") === "input_text")) {
      return { role: "user", content: parts.reduce((text: string, p) => str_add(text, field(p, "text", "")), "") }
    }
    const content: Array<Dict> = []
    for (const p of parts) {
      content.push(
        field(p, "type") === "input_image"
          ? { type: "image_url", image_url: { url: field(p, "image_url") } }
          : { type: "text", text: field(p, "text", "") }
      )
    }
    return { role: "user", content }
  }

  note(text: string): Dict {
    return { role: "user", content: text }
  }

  add_note(agent: NoteAgent, text: string): void {
    agent.items.push(this.note(text))
  }

  tool_result(call_id: unknown, output: string): Dict {
    return { role: "tool", tool_call_id: call_id, content: output }
  }

  pair_calls(items: Array<Dict>, text: string): number {
    const missing = new Set(this.open_calls(items))
    let added = 0
    let i = 0
    while (i < items.length) {
      const item = items[i]!
      const ids = field(item, "role") === "assistant"
        ? py_iter(py_or(field(item, "tool_calls"), [])).map((c) => field(dict_of(c), "id"))
        : []
      const fresh = ids.filter((c) => missing.has(c)).map((c) => ({ role: "tool", tool_call_id: c, content: text }))
      items.splice(i + 1, 0, ...fresh)
      added += fresh.length
      i += 1 + fresh.length
    }
    return added
  }

  digest(resp: Dict, keep_reasoning = true): readonly [Array<Dict>, Array<Dict>, string] {
    const output = field(resp, "output")
    const msg: Dict = { ...dict_of(truthy(output) ? output : { role: "assistant", content: "" }) }
    if (!keep_reasoning) for (const k of REASONING_KEYS) delete msg[k]
    const calls = py_iter(truthy(field(msg, "tool_calls")) ? field(msg, "tool_calls") : []).map((call) => {
      const c = dict_of(call)
      const fn = dict_of(truthy(field(c, "function")) ? field(c, "function") : {})
      return {
        call_id: field(c, "id"),
        name: field(fn, "name"),
        arguments: truthy(field(fn, "arguments")) ? field(fn, "arguments") : "{}"
      }
    })
    return [[msg], calls, _text(field(msg, "content"))]
  }

  open_calls(items: ReadonlyArray<Dict>): Array<unknown> {
    const answered = new Set(items.filter((i) => field(i, "role") === "tool").map((i) => field(i, "tool_call_id")))
    const out: Array<unknown> = []
    for (const i of items) {
      if (field(i, "role") !== "assistant") continue
      for (const c of py_iter(truthy(field(i, "tool_calls")) ? field(i, "tool_calls") : [])) {
        const id = field(dict_of(c), "id")
        if (!answered.has(id)) out.push(id)
      }
    }
    return out
  }

  strip_images(items: Array<Dict>): number {
    let removed = 0
    for (const it of items) {
      const content = field(it, "content")
      if (!Array.isArray(content)) continue
      it.content = content.map((part) => {
        if (isDict(part) && py_in(field(part, "type"), ["image_url", "input_image", "image"])) {
          removed += 1
          return { type: "text", text: IMAGE_REMOVED }
        }
        return part
      })
    }
    return removed
  }

  strip_reasoning(items: Array<Dict>): number {
    let removed = 0
    for (const it of items) {
      for (const key of REASONING_KEYS) {
        if (Object.hasOwn(it, key)) {
          delete it[key]
          removed += 1
        }
      }
    }
    return removed
  }

  tools(specs: ReadonlyArray<Dict>): Array<Dict> {
    return specs.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }))
  }

  static normalize_parts(items: ReadonlyArray<Dict>): Array<Dict> {
    const part = (block: unknown): unknown => {
      if (!isDict(block)) return block
      const kind = field(block, "type")
      const cache: Dict = Object.hasOwn(block, "cache_control") ? { cache_control: block.cache_control } : {}
      if (py_in(kind, ["input_text", "output_text"]) && typeof field(block, "text") === "string") {
        return { type: "text", text: block.text, ...cache }
      }
      if (!py_in(kind, ["image_url", "input_image", "image"])) return block
      let raw = field(block, "image_url")
      if (kind === "image_url" && isDict(raw) && typeof field(raw, "url") === "string" && raw.url) return block
      let detail = field(block, "detail")
      if (kind === "image") {
        const source = field(block, "source")
        raw = null
        if (Anthropic.valid_image_source(source)) {
          const s = source as Dict
          raw = s.type === "url" ? s.url : `data:${py_str(s.media_type)};base64,${py_str(s.data)}`
        }
      }
      while (isDict(raw)) {
        detail = field(raw, "detail", detail)
        if (typeof field(raw, "url") === "string" && raw.url) {
          raw = raw.url
          break
        }
        raw = field(raw, "image_url")
      }
      if (typeof raw === "string" && raw) {
        const url: Dict = { url: raw }
        if (py_in(detail, ["auto", "low", "high"])) url.detail = detail
        return { type: "image_url", image_url: url, ...cache }
      }
      return { type: "text", text: "[harness] image not sent: missing or invalid image URL or source.", ...cache }
    }
    return items.map((m) => {
      const content = field(m, "content")
      return Array.isArray(content) ? { ...m, content: content.map(part) } : m
    })
  }

  body(agent: BodyAgent): Dict {
    const cfg = agent.cfg
    const [host, raw, slug] = _chat_target(field(cfg, "api_base"), field(cfg, "model"))
    const setting = field(cfg, "send_reasoning", "auto")
    const [send_reasoning, fill_empty] = _chat_sends_reasoning(setting, host, slug, agent.items)
    const mistral = host.endsWith("mistral.ai") || starts(slug, _MISTRAL_MODELS)
    const id_map = new Map<string, string>()
    let messages: Array<Dict> = [{ role: "system", content: agent.prompt }]
    for (const it of Chat.normalize_parts(agent.items)) {
      const role = field(it, "role")
      if (role === "assistant") {
        const m: Dict = send_reasoning ? { ...it } : Object.fromEntries(
          Object.entries(it).filter(([k]) => !REASONING_KEYS.includes(k))
        )
        const has_reasoning = truthy(field(m, "reasoning_content")) || truthy(field(m, "reasoning")) ||
          truthy(field(m, "reasoning_details"))
        const empty = !truthy(field(m, "content")) && !truthy(field(m, "tool_calls"))
        if (empty && !(send_reasoning && has_reasoning)) continue
        if (field(m, "content") === null) m.content = ""
        if (send_reasoning && fill_empty && truthy(field(m, "tool_calls")) && !Object.hasOwn(m, "reasoning_content")) {
          m.reasoning_content = py_str(truthy(field(m, "reasoning")) ? field(m, "reasoning") : "")
        }
        if (mistral && truthy(field(m, "tool_calls"))) {
          m.tool_calls = py_iter(m.tool_calls).map((tc) => ({
            ...dict_of(tc),
            id: _mistral_id(field(dict_of(tc), "id"), id_map)
          }))
        }
        messages.push(m)
      } else if (role === "tool" && mistral) {
        messages.push({ ...it, tool_call_id: _mistral_id(field(it, "tool_call_id"), id_map) })
      } else {
        if (mistral && role === "user" && messages.length > 0 && field(messages.at(-1)!, "role") === "tool") {
          messages.push({ role: "assistant", content: "Done." })
        }
        messages.push(role === "tool" ? { ...it, content: _plain(field(it, "content")) } : it)
      }
    }
    if (host.includes("openrouter.ai") && (raw.includes("anthropic/") || slug.startsWith("claude-"))) {
      messages = _chat_mark_anthropic_cache(messages)
    }
    const stream = truthy(field(cfg, "stream", true))
    const body: Dict = {
      model: deployment(cfg.model, field(cfg, "accounts")),
      messages,
      tools: this.tools(agent.tools),
      stream
    }
    if (stream && !agent._no_stream_options) body.stream_options = { include_usage: true }
    if (truthy(field(cfg, "max_output_tokens"))) {
      const key = starts(slug, ["o1", "o3", "o4", "gpt-5", "gpt-6"]) ? "max_completion_tokens" : "max_tokens"
      body[key] = py_int(cfg.max_output_tokens)
    }
    dict_update(body, _chat_effort(field(cfg, "reasoning_effort"), host, slug))
    dict_update(body, truthy(field(cfg, "request_extra")) ? cfg.request_extra : {})
    return body
  }

  send(
    agent: SendAgent,
    token: string | null,
    _kind: string
  ): Effect.Effect<Dict, SendError, SendServices> {
    return Effect.gen({ self: this }, function*() {
      const api_base = field(agent.cfg, "api_base")
      if (!truthy(api_base)) {
        const message = "openai-chat needs api_base, e.g. https://openrouter.ai/api/v1"
        return yield* new HTTPStatusError({ status: 400, body: dumps({ error: { message } }), retry_after: null })
      }
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (token) headers.Authorization = `Bearer ${token}`
      if ((urlparse_hostname(py_str(api_base)) ?? "").toLowerCase().includes("openrouter.ai")) {
        headers["x-session-id"] = uuid_text(agent.meta.session_id)
      }
      const url = rstrip(py_str(api_base), "/") + "/chat/completions"
      let body = this.body(agent)
      yield* agent.sending(body, "messages")
      const read = (lines: BodyLines) => this.read_stream(lines, agent)
      const out = yield* _post(agent, url, headers, body, read).pipe(
        Effect.catchTag("HTTPStatusError", (exc) => {
          if (!(exc.status === 400 && exc.body.includes("stream_options") && truthy(field(body, "stream_options")))) {
            return Effect.fail(exc)
          }
          agent._no_stream_options = true
          body = this.body(agent)
          return Effect.andThen(agent.sending(body, "messages"), _post(agent, url, headers, body, read))
        })
      )
      if (isDict(out) && Object.hasOwn(out, "output") && Object.hasOwn(out, "usage")) return out
      return this.from_json(yield* check_json_reply(out, chat_complete))
    })
  }

  from_json(data: Dict): Dict {
    const choices = truthy(field(data, "choices")) ? field(data, "choices") : [{}]
    if (!Array.isArray(choices)) throw new TypeError(`'${type_name(choices)}' object is not subscriptable by 0`)
    const choice = dict_of(choices[0])
    const msg = dict_of(truthy(field(choice, "message")) ? field(choice, "message") : {})
    const out: Dict = { role: "assistant", content: truthy(field(msg, "content")) ? field(msg, "content") : "" }
    if (truthy(field(msg, "tool_calls"))) out.tool_calls = msg.tool_calls
    if (truthy(field(msg, "reasoning_content")) || truthy(field(msg, "reasoning"))) {
      out.reasoning_content = py_or(field(msg, "reasoning_content"), field(msg, "reasoning"))
    }
    if (truthy(field(msg, "reasoning_details"))) out.reasoning_details = msg.reasoning_details
    const finish = field(choice, "finish_reason")
    return {
      output: out,
      usage: Chat.usage(dict_of(truthy(field(data, "usage")) ? field(data, "usage") : {})),
      model: field(data, "model"),
      status: finish === "length" ? "incomplete" : "completed",
      refusal: truthy(field(msg, "refusal")) || finish === "content_filter" ? { type: "refusal" } : null,
      incomplete_details: finish === "length" ? { reason: "length" } : null
    }
  }

  static usage(u: Dict): Dict {
    const details = dict_of(truthy(field(u, "prompt_tokens_details")) ? field(u, "prompt_tokens_details") : {})
    const first = (...values: Array<unknown>) => values.find(truthy) ?? 0
    const cached = py_int(first(field(details, "cached_tokens"), field(u, "prompt_cache_hit_tokens")))
    const written = py_int(first(field(details, "cache_write_tokens")))
    const completion = dict_of(py_or(field(u, "completion_tokens_details"), {}))
    const out: Dict = {
      input_tokens: py_int(first(field(u, "prompt_tokens"))),
      input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
      output_tokens: py_int(first(field(u, "completion_tokens"))),
      output_tokens_details: { reasoning_tokens: py_int(first(field(completion, "reasoning_tokens"))) }
    }
    if (is_number(field(u, "cost"))) out.cost_usd = py_float(u.cost)
    return out
  }

  read_stream<E, R>(
    lines: Stream.Stream<Uint8Array, E, R>,
    agent: StreamAgent
  ): Effect.Effect<Dict, E | StreamFailure | StreamInterrupted, R> {
    return Effect.suspend(() => {
      let content = ""
      let reasoning = ""
      let model: unknown = null
      let finish: unknown = null
      const reasoning_details: Array<Dict> = []
      const calls = new Map<number, Dict>()
      let usage: unknown = {}
      let done = false
      let started_reasoning = false
      let refused = false
      const chunk_of = (data: string): Effect.Effect<boolean, StreamFailure> => {
        if (py_strip(data) === "[DONE]") {
          done = true
          return Effect.succeed(false)
        }
        let parsed: unknown
        try {
          parsed = loads(data)
        } catch {
          return Effect.succeed(true)
        }
        const chunk = dict_of(parsed)
        if (truthy(field(chunk, "error"))) {
          const err = isDict(chunk.error) ? chunk.error : { message: py_str(chunk.error) }
          const code = truthy(field(err, "code")) ? field(err, "code") : field(err, "type")
          return Effect.fail(stream_failure(code, dumps({ error: err })))
        }
        if (truthy(field(chunk, "model"))) model = chunk.model
        if (truthy(field(chunk, "usage"))) usage = chunk.usage
        for (const entry of py_iter(truthy(field(chunk, "choices")) ? chunk.choices : [])) {
          const choice = dict_of(entry)
          const delta = dict_of(truthy(field(choice, "delta")) ? field(choice, "delta") : {})
          refused = refused || truthy(field(delta, "refusal"))
          if (truthy(field(delta, "reasoning_details"))) _merge_stream_list(reasoning_details, delta.reasoning_details)
          if (truthy(field(delta, "reasoning_content")) || truthy(field(delta, "reasoning"))) {
            const piece = py_or(field(delta, "reasoning_content"), field(delta, "reasoning"))
            if (typeof piece === "string") {
              if (!started_reasoning) {
                started_reasoning = true
                agent._on_stream("response.reasoning_summary_part.added", {})
              }
              reasoning += piece
              agent._on_stream("response.reasoning_summary_text.delta", { delta: piece })
            }
          }
          if (truthy(field(delta, "content"))) {
            content = str_add(content, delta.content)
            agent._on_stream("response.output_text.delta", { delta: delta.content })
          }
          for (const raw_tc of py_iter(truthy(field(delta, "tool_calls")) ? delta.tool_calls : [])) {
            const tc = dict_of(raw_tc)
            const index = py_int(field(tc, "index", calls.size))
            if (!calls.has(index)) {
              calls.set(index, { id: null, type: "function", function: { name: "", arguments: "" } })
            }
            const slot = calls.get(index)!
            if (truthy(field(tc, "id"))) slot.id = tc.id
            const fn = dict_of(truthy(field(tc, "function")) ? field(tc, "function") : {})
            const target = slot.function as Dict
            target.name = str_add(target.name as string, truthy(field(fn, "name")) ? fn.name : "")
            target.arguments = str_add(target.arguments as string, truthy(field(fn, "arguments")) ? fn.arguments : "")
            for (const [k, v] of Object.entries(tc)) {
              if (["index", "id", "type", "function"].includes(k) || v === null) continue
              if (isDict(v) && isDict(field(slot, k))) dict_set(slot, k, { ...(slot[k] as Dict), ...v })
              else dict_set(slot, k, v)
            }
          }
          if (truthy(field(choice, "finish_reason"))) finish = choice.finish_reason
        }
        return Effect.succeed(true)
      }
      return Stream.runForEachWhile(iter_sse(lines), ([, data]) => Effect.suspend(() => chunk_of(data))).pipe(
        Effect.flatMap(() =>
          Effect.suspend(() => {
            if (!done && finish === null) {
              return Effect.fail(new StreamInterrupted({ message: "the stream ended before its final chunk" }))
            }
            if (started_reasoning) agent._on_stream("response.reasoning_summary_part.done", {})
            agent._on_stream("response.output_item.done", {})
            agent._on_stream("response.completed", {})
            const msg: Dict = { role: "assistant", content: content || (calls.size > 0 ? "" : null) }
            if (calls.size > 0) {
              const ordered = [...calls.keys()].sort((a, b) => a - b).map((i) => calls.get(i)!)
              ordered.forEach((c, n) => {
                if (!truthy(c.id)) c.id = `call_${n}`
              })
              msg.tool_calls = ordered
            }
            if (reasoning) msg.reasoning_content = reasoning
            if (reasoning_details.length > 0) msg.reasoning_details = reasoning_details
            return Effect.succeed({
              output: msg,
              usage: Chat.usage(dict_of(usage)),
              model,
              status: finish === "length" ? "incomplete" : "completed",
              refusal: refused || finish === "content_filter" ? { type: "refusal" } : null,
              incomplete_details: finish === "length" ? { reason: "length" } : null
            })
          })
        )
      )
    })
  }
}

export const MAX_TOKENS = 128000
export const CACHE_BREAKPOINTS = 4

export const SYSTEM_MESSAGES = [
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-mythos"
]

export const claude_name = (model: unknown): string => {
  const name = py_str(truthy(model) ? model : "")
  const i = name.indexOf("claude-")
  return i >= 0 ? name.slice(i) : name
}

export const deployment = (model: unknown, accounts: unknown): string => {
  const name = py_str(truthy(model) ? model : "")
  for (const [prefix, account] of isDict(accounts) ? Object.entries(accounts) : []) {
    if (prefix && truthy(account) && name.startsWith(prefix) && name.length > prefix.length) {
      return `${rstrip(prefix, "-")}/${name.slice(prefix.length)}@${py_str(account)}`
    }
  }
  return name
}

export const takes_system = (model: string): boolean => {
  const name = claude_name(model).toLowerCase()
  return starts(name, SYSTEM_MESSAGES) || /^claude-(?:opus|sonnet|haiku|fable)-(?:[6-9]|\d{2,})/.test(name)
}

export const NO_ADAPTIVE_THINKING = [
  "claude-haiku-4-5",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4-0",
  "claude-sonnet-4-0",
  "claude-3"
]

export const VERTEX = /^(?<root>https?:\/\/[^/]+\/v1)\/projects\/(?<project>[^/]+)\/locations\/(?<location>[^/]+)\/?$/

export interface AnthropicClient {
  readonly headers: Record<string, string>
  readonly vertex: boolean
  url(model: unknown): string
}

const merged_headers = (...layers: ReadonlyArray<Record<string, string>>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) {
      for (const key of Object.keys(out)) if (key.toLowerCase() === name.toLowerCase()) delete out[key]
      dict_set(out, name, value)
    }
  }
  return out
}

const custom_headers = (text: string | undefined): Record<string, string> => {
  const parsed: Record<string, string> = {}
  for (const line of text === undefined ? [] : text.split("\n")) {
    const colon = line.indexOf(":")
    const name = colon >= 0 ? py_strip(line.slice(0, colon)) : ""
    if (name) dict_set(parsed, name, py_strip(line.slice(colon + 1)))
  }
  return parsed
}

export const anthropic_client = (
  api_key: string,
  base_url: string,
  user_agent: string,
  google = false
): Effect.Effect<AnthropicClient> =>
  Effect.gen(function*() {
    const transport = { "Accept-Encoding": "gzip, deflate", Connection: "keep-alive" }
    const sdk = { Accept: "application/json", "Content-Type": "application/json", "User-Agent": user_agent }
    if (google) {
      const vertex = VERTEX.exec(base_url)?.groups
      if (vertex === undefined) {
        return yield* Effect.die(py_error(
          "ValueError",
          `${base_url} is not a Vertex AI address like ` +
            "https://aiplatform.googleapis.com/v1/projects/<project>/locations/global"
        ))
      }
      const location = `${vertex.root}/projects/${vertex.project}/locations/${vertex.location}`
      return {
        headers: merged_headers(transport, sdk, { Authorization: `Bearer ${api_key}` }),
        vertex: true,
        url: (model: unknown) => `${location}/publishers/anthropic/models/${py_str(model)}:streamRawPredict`
      }
    }
    const custom = custom_headers(yield* getenv("ANTHROPIC_CUSTOM_HEADERS"))
    const base = base_url.endsWith("/") ? base_url : `${base_url}/`
    return {
      headers: merged_headers(transport, sdk, { "X-Api-Key": api_key, "anthropic-version": "2023-06-01" }, custom),
      vertex: false,
      url: () => `${base}v1/messages?beta=true`
    }
  })

const INCOMPLETE = Symbol("incomplete")
const ESCAPES = "\"\\/bfnrtu"
const HEX4 = /^[0-9a-fA-F]{4}$/
const JSON_BLANK = " \t\n\r"

const is_digit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9"

export const partial_json = (text: string, trailing_strings = false): unknown => {
  let at = 0
  let eof_in = "value"
  const fail = (what: string, pos = at): never => {
    const lines = text.slice(0, pos).split("\n")
    const column = lines.at(-1)!.length + (pos < text.length ? 1 : 0)
    throw new SyntaxError(`${what} at line ${lines.length} column ${column}`)
  }
  const blank = () => {
    while (at < text.length && JSON_BLANK.includes(text[at]!)) at++
  }
  const decoded = (quoted: string, start: number): string => {
    try {
      return JSON.parse(quoted) as string
    } catch {
      return fail("control character (\\u0000-\\u001F) found while parsing a string", start)
    }
  }
  const unfinished = (start: number): string => {
    let cut = text.length
    const escape = text.lastIndexOf("\\")
    if (escape > start && (escape + 1 >= text.length || (text[escape + 1] === "u" && escape + 6 > text.length))) {
      let backslashes = 0
      while (text[escape - backslashes] === "\\") backslashes++
      if (backslashes % 2 === 1) cut = escape
    }
    const value = decoded(`"${text.slice(start + 1, cut)}"`, start)
    const last = value.charCodeAt(value.length - 1)
    return last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value
  }
  const string = (key: boolean): string | typeof INCOMPLETE => {
    const start = at
    at += 1
    while (at < text.length && text[at] !== "\"") {
      if (text[at] !== "\\") {
        at += 1
      } else if (at + 1 < text.length && !ESCAPES.includes(text[at + 1]!)) {
        fail("invalid escape", at + 1)
      } else if (text[at + 1] === "u" && at + 6 <= text.length && !HEX4.test(text.slice(at + 2, at + 6))) {
        fail("invalid escape", at + 2)
      } else {
        at = Math.min(text.length, at + (text[at + 1] === "u" ? 6 : 2))
      }
    }
    if (at >= text.length) {
      eof_in = "string"
      return key || !trailing_strings ? INCOMPLETE : unfinished(start)
    }
    at += 1
    return decoded(text.slice(start, at), start)
  }
  const digits = (): boolean => {
    const from = at
    while (is_digit(text[at])) at++
    return at > from
  }
  const number = (): unknown => {
    const start = at
    if (text[at] === "-") at++
    if (at >= text.length) return INCOMPLETE
    if (text[at] === "0") {
      at++
      if (is_digit(text[at])) fail("invalid number")
    } else if (!digits()) {
      fail("invalid number")
    }
    if (text[at] === ".") {
      at++
      if (at >= text.length) return INCOMPLETE
      if (!digits()) fail("invalid number")
    }
    if (text[at] === "e" || text[at] === "E") {
      at++
      if (text[at] === "+" || text[at] === "-") at++
      if (at >= text.length) return INCOMPLETE
      if (!digits()) fail("invalid number")
    }
    return loads(text.slice(start, at))
  }
  const literal = (word: string, result: unknown): unknown => {
    for (let i = 0; i < word.length; i++) {
      if (at + i >= text.length) {
        at = text.length
        return INCOMPLETE
      }
      if (text[at + i] !== word[i]) fail("expected ident", at + i)
    }
    at += word.length
    return result
  }
  const members = <T>(close: string, out: T, member: () => boolean): T => {
    at += 1
    for (let first = true;; first = false) {
      blank()
      if (at >= text.length) return out
      if (text[at] === close) {
        if (!first) fail("trailing comma")
        at += 1
        return out
      }
      if (!member()) return out
      blank()
      if (at < text.length && text[at] === close) {
        at += 1
        return out
      }
      if (at >= text.length || text[at] !== ",") {
        at = text.length
        return out
      }
      at += 1
    }
  }
  const value = (): unknown => {
    blank()
    if (at >= text.length) return INCOMPLETE
    const c = text[at]!
    if (c === "{") {
      const out: Dict = {}
      return members("}", out, () => {
        if (text[at] !== "\"") fail("key must be a string")
        const key = string(true)
        blank()
        if (key === INCOMPLETE || at >= text.length) return false
        if (text[at] !== ":") fail("expected `:`")
        at += 1
        const item = value()
        if (item === INCOMPLETE) return false
        dict_set(out, key, item)
        return true
      })
    }
    if (c === "[") {
      const out: Array<unknown> = []
      return members("]", out, () => {
        const item = value()
        if (item === INCOMPLETE) return false
        out.push(item)
        return true
      })
    }
    if (c === "\"") return string(false)
    if (c === "t") return literal("true", true)
    if (c === "f") return literal("false", false)
    if (c === "n") return literal("null", null)
    if (c === "-" || is_digit(c)) return number()
    return fail("expected value")
  }
  const result = value()
  return result === INCOMPLETE ? fail(`EOF while parsing a ${eof_in}`, text.length) : result
}

const CR = 0x0d

interface SDKLines {
  pending: Array<Uint8Array>
  cr: boolean
}

const sdk_lines = <E, R>(chunks: Stream.Stream<Uint8Array, E, R>): Stream.Stream<string, E, R> =>
  Stream.mapAccum(
    chunks,
    (): SDKLines => ({ pending: [], cr: false }),
    (state: SDKLines, chunk: Uint8Array): readonly [SDKLines, ReadonlyArray<string>] => {
      const lines: Array<string> = []
      let start = 0
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]!
        const after_cr = state.cr
        state.cr = byte === CR
        if (byte === NEWLINE && after_cr) start = i + 1
        else if (byte === CR || byte === NEWLINE) {
          lines.push(utf8_decode(concat([...state.pending, chunk.subarray(start, i)]), "replace"))
          state.pending = []
          start = i + 1
        }
      }
      if (start < chunk.length) state.pending.push(chunk.slice(start))
      return [state, lines]
    }
  )

export const sdk_sse = <E, R>(chunks: Stream.Stream<Uint8Array, E, R>): Stream.Stream<SSEvent, E, R> =>
  Stream.mapAccum(
    sdk_lines(chunks),
    (): SSEState => ({ event: null, data: [] }),
    (state: SSEState, line: string): readonly [SSEState, ReadonlyArray<SSEvent>] => {
      if (!line) {
        const dispatched = Boolean(state.event) || state.data.length > 0
        const sse: ReadonlyArray<SSEvent> = dispatched ? [[state.event, state.data.join("\n")]] : []
        return [{ event: null, data: [] }, sse]
      }
      if (line.startsWith(":")) return [state, []]
      const colon = line.indexOf(":")
      const name = colon === -1 ? line : line.slice(0, colon)
      const raw = colon === -1 ? "" : line.slice(colon + 1)
      const value = raw.startsWith(" ") ? raw.slice(1) : raw
      if (name === "event") state.event = value
      else if (name === "data") state.data.push(value)
      return [state, []]
    }
  )

const MESSAGE_EVENTS = [
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message"
]

const TOOL_INPUT_BLOCKS = ["tool_use", "server_tool_use", "mcp_tool_use"]

const TOOL_RESULT_FIELDS = ["content", "tool_use_id", "type"]

const BLOCK_FIELDS: Record<string, ReadonlyArray<string>> = {
  text: ["citations", "text", "type", "parsed_output"],
  thinking: ["signature", "thinking", "type"],
  redacted_thinking: ["data", "type"],
  tool_use: ["id", "input", "name", "type", "caller", "toolset_name"],
  server_tool_use: ["id", "input", "name", "type", "caller"],
  web_search_tool_result: [...TOOL_RESULT_FIELDS, "caller"],
  web_fetch_tool_result: [...TOOL_RESULT_FIELDS, "caller"],
  advisor_tool_result: TOOL_RESULT_FIELDS,
  code_execution_tool_result: TOOL_RESULT_FIELDS,
  bash_code_execution_tool_result: TOOL_RESULT_FIELDS,
  text_editor_code_execution_tool_result: TOOL_RESULT_FIELDS,
  tool_search_tool_result: TOOL_RESULT_FIELDS,
  mcp_tool_use: ["id", "input", "name", "server_name", "type"],
  mcp_tool_result: ["content", "is_error", "tool_use_id", "type"],
  container_upload: ["file_id", "type"],
  compaction: ["content", "encrypted_content", "type", "signature", "tool_changes"],
  mcp_tool_listing: ["mcp_server_name", "tools", "type"],
  fallback: ["from", "to", "trigger", "type"]
}

const STOP_DETAILS_FIELDS = [
  "category",
  "explanation",
  "fallback_credit_token",
  "fallback_has_prefill_claim",
  "recommended_model",
  "type"
]

const INPUT_TRANSFORMATION_FIELDS = ["path", "reason", "type"]

const USAGE_UPDATES = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "server_tool_use",
  "output_tokens_details",
  "iterations",
  "fallback_credit"
]

const declared = (value: unknown, fields: ReadonlyArray<string>): unknown => {
  if (!isDict(value)) return value
  const out: Dict = {}
  for (const key of [...fields, ...Object.keys(value)]) {
    if (Object.hasOwn(value, key) && !Object.hasOwn(out, key)) dict_set(out, key, value[key])
  }
  return out
}

const block_at = (snapshot: Dict, index: unknown): readonly [number, Dict] => {
  const content = snapshot.content as Array<Dict>
  const i = py_int(index)
  const at = i < 0 ? content.length + i : i
  if (at < 0 || at >= content.length) throw py_error("IndexError", "list index out of range")
  return [at, content[at]!]
}

const extend = (block: Dict, key: string, piece: unknown): void => {
  block[key] = str_add(py_str(field(block, key, "")), piece)
}

export interface MessageSnapshot {
  message: Dict | null
  readonly inputs: Map<number, string>
}

export const accumulate_event = (event: unknown, snapshot: MessageSnapshot): void => {
  const e = dict_of(event)
  const kind = field(e, "type")
  const message = snapshot.message
  if (message === null) {
    if (kind !== "message_start") {
      throw py_error("RuntimeError", `Unexpected event order, got ${py_str(kind)} before "message_start"`)
    }
    const start = { ...dict_of(field(e, "message")) }
    start.content = py_iter(py_or(field(start, "content"), [])).map((block) => ({ ...dict_of(block) }))
    start.usage = { ...dict_of(field(start, "usage", {})) }
    snapshot.message = start
  } else if (kind === "content_block_start") {
    const block = { ...dict_of(field(e, "content_block")) }
    ;(message.content as Array<Dict>).push(block)
    if (field(block, "type") === "fallback") message.model = field(dict_of(field(block, "to")), "model")
  } else if (kind === "content_block_delta") {
    const [at, content] = block_at(message, field(e, "index"))
    const delta = dict_of(field(e, "delta"))
    const type = field(content, "type")
    const change = field(delta, "type")
    if (change === "text_delta" && type === "text") {
      extend(content, "text", field(delta, "text"))
    } else if (change === "input_json_delta" && py_in(type, TOOL_INPUT_BLOCKS)) {
      snapshot.inputs.set(at, str_add(snapshot.inputs.get(at) ?? "", field(delta, "partial_json")))
    } else if (change === "citations_delta" && type === "text") {
      const citations = field(content, "citations")
      if (Array.isArray(citations) && citations.length > 0) citations.push(field(delta, "citation"))
      else content.citations = [field(delta, "citation")]
    } else if (change === "thinking_delta" && type === "thinking") {
      extend(content, "thinking", field(delta, "thinking"))
    } else if (change === "signature_delta" && type === "thinking") {
      content.signature = field(delta, "signature")
    } else if (change === "compaction_delta" && type === "compaction") {
      content.content = field(delta, "content")
      content.encrypted_content = field(delta, "encrypted_content")
    }
  } else if (kind === "content_block_stop") {
    block_at(message, field(e, "index"))
  } else if (kind === "message_delta") {
    const delta = dict_of(field(e, "delta"))
    const usage = dict_of(field(e, "usage"))
    const totals = dict_of(message.usage)
    message.stop_reason = field(delta, "stop_reason")
    message.stop_sequence = field(delta, "stop_sequence")
    message.stop_details = field(delta, "stop_details")
    if (field(delta, "container") !== null) message.container = delta.container
    totals.output_tokens = field(usage, "output_tokens")
    if (field(e, "context_management") !== null) message.context_management = e.context_management
    if (field(e, "input_transformations") !== null) message.input_transformations = e.input_transformations
    for (const key of USAGE_UPDATES) if (field(usage, key) !== null) totals[key] = usage[key]
  }
}

const final_message = (message: Dict, inputs: Map<number, string>, trailing_strings: boolean): Dict => {
  const content = (message.content as Array<Dict>).map((block, at) => {
    const buffer = inputs.get(at)
    const kind = field(block, "type")
    const fields = BLOCK_FIELDS[typeof kind === "string" && Object.hasOwn(BLOCK_FIELDS, kind) ? kind : "text"]!
    if (!buffer) return declared(block, fields)
    let input: unknown
    try {
      input = partial_json(buffer, trailing_strings)
    } catch (error) {
      throw py_error(
        "ValueError",
        "Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. " +
          `Error: ${error instanceof Error ? error.message : py_str(error)}. JSON: ${buffer}`
      )
    }
    return declared({ ...block, input }, fields)
  })
  const transformations = field(message, "input_transformations")
  return {
    ...message,
    content,
    stop_details: declared(field(message, "stop_details"), STOP_DETAILS_FIELDS),
    input_transformations: Array.isArray(transformations)
      ? transformations.map((entry) => declared(entry, INPUT_TRANSFORMATION_FIELDS))
      : transformations
  }
}

const status_error_body = (status: number, text: string): string => {
  const stripped = py_strip(text)
  let parsed: unknown
  try {
    parsed = loads(stripped)
  } catch {
    return stripped || `Error code: ${status}`
  }
  if (isDict(parsed) || Array.isArray(parsed)) return dumps(parsed)
  return truthy(parsed) ? py_str(parsed) : `Error code: ${status} - ${py_str(parsed)}`
}

const stream_error_body = (status: number, data: string): string => {
  let parsed: unknown
  try {
    parsed = loads(data)
  } catch {
    return data || `Error code: ${status}`
  }
  return isDict(parsed) || Array.isArray(parsed) ? dumps(parsed) : py_str(parsed)
}

const connection_failed = (error: NetworkError): NetworkError => {
  if (error.kind === "timeout") return new NetworkError({ kind: "timeout", text: "the Anthropic API timed out" })
  const cause = error.kind === "closed" ? "Server disconnected without sending a response." : error.text
  return new NetworkError({ kind: "connection", text: `Anthropic API connection failed: Connection error. (${cause})` })
}

const MESSAGES_BODY = [
  "max_tokens",
  "messages",
  "model",
  "cache_control",
  "output_config",
  "system",
  "thinking",
  "tools",
  "tool_choice"
]

const FINE_GRAINED_TOOL_STREAMING = "fine-grained-tool-streaming-2025-05-14"

const _messages_stream = (
  agent: SendAgent,
  client: AnthropicClient,
  params: Dict
): Effect.Effect<Dict, SendError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const http = yield* HttpClient.HttpClient
    const timeout = Duration.seconds(response_timeout(agent))
    const body: Dict = {}
    for (const key of MESSAGES_BODY) if (Object.hasOwn(params, key)) body[key] = params[key]
    body.stream = true
    const model = body.model
    if (client.vertex) {
      delete body.model
      body.anthropic_version = "vertex-2023-10-16"
    }
    const request = HttpClientRequest.post(client.url(model)).pipe(
      HttpClientRequest.setHeaders(client.headers),
      HttpClientRequest.bodyText(dumps(body, { ensure_ascii: false, separators: [",", ":"] }), "application/json")
    )
    const response = yield* Effect.timeoutOrElse(http.execute(request), {
      duration: timeout,
      orElse: () => Effect.fail(connection_failed(timed_out()))
    }).pipe(Effect.catchTag("HttpClientError", (error) => Effect.mapError(network_error(error), connection_failed)))
    const bytes = response.stream.pipe(
      Stream.catchReason("HttpClientError", "EmptyBodyError", () => Stream.empty),
      Stream.timeoutOrElse({ duration: timeout, orElse: () => Stream.fail(timed_out()) })
    )
    if (response.status < 200 || response.status >= 300) {
      const text = utf8_decode(yield* Stream.mkUint8Array(bytes), "replace")
      const retry_after = _retry_after(response.headers, yield* POST_TIME)
      const body = status_error_body(response.status, text)
      return yield* new HTTPStatusError({ status: response.status, body, retry_after })
    }
    agent._response_started = true
    const beta = Object.entries(client.headers).find(([name]) => name.toLowerCase() === "anthropic-beta")?.[1] ?? ""
    const snapshot: MessageSnapshot = { message: null, inputs: new Map() }
    const kinds = new Map<unknown, unknown>()
    const events = sdk_sse(_stall_watch(byte_lines(bytes), stall_timeout(agent)))
    yield* Stream.runForEach(events, ([event, data]) =>
      Effect.gen(function*() {
        if (event !== null && MESSAGE_EVENTS.includes(event)) {
          const parsed = yield* json_loads(data)
          if (isDict(parsed) && !Object.hasOwn(parsed, "type")) dict_set(parsed, "type", event)
          accumulate_event(parsed, snapshot)
          Anthropic.relay(agent, dict_of(parsed), kinds)
        } else if (event === "error") {
          const retry_after = _retry_after(response.headers, yield* POST_TIME)
          return yield* new HTTPStatusError({
            status: response.status,
            body: stream_error_body(response.status, data),
            retry_after
          })
        }
      }))
    if (snapshot.message === null) return yield* Effect.die(py_error("AssertionError", ""))
    return final_message(snapshot.message, snapshot.inputs, beta.includes(FINE_GRAINED_TOOL_STREAMING))
  }).pipe(Effect.catchTag("HttpClientError", network_error))

export class Anthropic implements Provider {
  readonly name = ANTHROPIC
  readonly api_base = "https://api.anthropic.com"
  readonly api_key_env = "ANTHROPIC_API_KEY"
  readonly image_part = "an image block"

  user(parts: ReadonlyArray<Dict>): Dict {
    const content: Array<Dict> = []
    for (const p of parts) {
      const data = field(p, "type") === "input_image" ? _data_url(py_str(field(p, "image_url", ""))) : null
      if (data === null) content.push({ type: "text", text: field(p, "text", "") })
      else content.push({ type: "image", source: { type: "base64", media_type: data[0], data: data[1] } })
    }
    return { role: "user", content }
  }

  note(text: string): Dict {
    return { role: "user", content: [{ type: "text", text }] }
  }

  add_note(agent: NoteAgent, text: string): void {
    const items = agent.items
    const last: Dict = items.at(-1) ?? {}
    const system = takes_system(py_str(py_or(field(agent.cfg, "model"), "")))
    const content = field(last, "content")
    if (system && field(last, "role") === "system" && typeof content === "string") last.content = `${content}\n${text}`
    else if (system && field(last, "role") === "user") items.push({ role: "system", content: text })
    else items.push(this.note(text))
  }

  pair_calls(items: Array<Dict>, text: string): number {
    const missing = new Set(this.open_calls(items))
    let added = 0
    for (let i = 0; i < items.length; i++) {
      const content = field(items[i]!, "content")
      const ids = field(items[i]!, "role") === "assistant" && Array.isArray(content)
        ? content.filter((b) => isDict(b) && field(b, "type") === "tool_use").map((b) => field(b as Dict, "id"))
        : []
      const blocks = ids.filter((t) => missing.has(t)).map((t) => ({
        type: "tool_result",
        tool_use_id: t,
        content: text,
        is_error: true
      }))
      if (blocks.length > 0) {
        items.splice(i + 1, 0, { role: "user", content: blocks })
        added += blocks.length
        i += 1
      }
    }
    return added
  }

  static cache_points(ends: ReadonlyArray<number>, messages: ReadonlyArray<Dict>): Array<number> {
    const cacheable = (m: Dict): boolean => {
      const c = field(m, "content")
      if (!py_in(field(m, "role"), ["user", "assistant"]) || !Array.isArray(c) || c.length === 0) return false
      const last: unknown = c.at(-1)
      return isDict(last) && !py_in(field(last, "type"), ["thinking", "redacted_thinking"]) &&
        !(field(last, "type") === "text" && !truthy(field(last, "text"))) && !Object.hasOwn(last, "cache_control")
    }
    let used = 0
    for (const m of messages) {
      const c = field(m, "content")
      if (Array.isArray(c)) used += c.filter((b) => isDict(b) && Object.hasOwn(b, "cache_control")).length
    }
    const points: Array<number> = []
    for (const end of [...new Set(ends)].sort((a, b) => b - a)) {
      if (points.length >= CACHE_BREAKPOINTS - 1 - used) break
      let i = Math.min(end - 1, messages.length - 2)
      while (i >= 0 && !cacheable(messages[i]!)) i -= 1
      if (i >= 0 && !points.includes(i)) points.push(i)
    }
    return points.sort((a, b) => a - b)
  }

  tool_result(call_id: unknown, output: string): Dict {
    return { role: "user", content: [{ type: "tool_result", tool_use_id: call_id, content: output }] }
  }

  static clean_block(block: Dict): Dict {
    return Object.fromEntries(Object.entries(block).filter(([, v]) => v !== null))
  }

  digest(resp: Dict, keep_reasoning = true): readonly [Array<Dict>, Array<Dict>, string] {
    const blocks = py_iter(py_or(field(resp, "output"), [])).map(dict_of).filter((b) =>
      keep_reasoning || !py_in(field(b, "type"), ["thinking", "redacted_thinking"])
    ).map(Anthropic.clean_block)
    let text = ""
    for (const b of blocks) if (field(b, "type") === "text") text = str_add(text, field(b, "text", ""))
    const cut = py_in(field(resp, "stop_reason"), ["max_tokens", "refusal"])
    const calls = blocks.filter((b) => field(b, "type") === "tool_use").map((b) => ({
      call_id: field(b, "id"),
      name: field(b, "name"),
      arguments: dumps(field(b, "input")),
      invalid: cut ? "the response was cut off before this call was complete; it was not run" : null
    }))
    return [blocks.length > 0 ? [{ role: "assistant", content: blocks }] : [], calls, text]
  }

  open_calls(items: ReadonlyArray<Dict>): Array<unknown> {
    const blocks = (role: string, type: string): Array<Dict> =>
      items.flatMap((i) => {
        const c = field(i, "content")
        return field(i, "role") === role && Array.isArray(c)
          ? c.filter((b): b is Dict => isDict(b) && field(b, "type") === type)
          : []
      })
    const answered = new Set(blocks("user", "tool_result").map((b) => field(b, "tool_use_id")))
    return blocks("assistant", "tool_use").filter((b) => !answered.has(field(b, "id"))).map((b) => field(b, "id"))
  }

  strip_images(items: Array<Dict>): number {
    let removed = 0
    const clean = (content: ReadonlyArray<unknown>): Array<unknown> =>
      content.map((b) => {
        if (!isDict(b)) return b
        if (field(b, "type") === "image") {
          removed += 1
          return { type: "text", text: IMAGE_REMOVED }
        }
        const inner = field(b, "content")
        return field(b, "type") === "tool_result" && Array.isArray(inner) ? { ...b, content: clean(inner) } : b
      })
    for (const it of items) {
      const content = field(it, "content")
      if (Array.isArray(content)) it.content = clean(content)
    }
    return removed
  }

  strip_reasoning(items: Array<Dict>): number {
    let removed = 0
    for (const it of items) {
      const content = field(it, "content")
      if (field(it, "role") === "assistant" && Array.isArray(content)) {
        const kept = content.filter((b) => !(isDict(b) && py_in(field(b, "type"), ["thinking", "redacted_thinking"])))
        removed += content.length - kept.length
        it.content = kept
      }
    }
    return removed
  }

  static sendable(items: ReadonlyArray<Dict>): Array<Dict> {
    const ok = (b: unknown): boolean => {
      if (!isDict(b)) return true
      const kind = field(b, "type")
      if (kind === "thinking") return truthy(field(b, "signature"))
      if (kind === "redacted_thinking") return truthy(field(b, "data"))
      if (kind === "text") return truthy(field(b, "text"))
      return true
    }
    const out: Array<Dict> = []
    for (const m of items) {
      const c = field(m, "content")
      if (Array.isArray(c)) {
        const kept = c.filter(ok)
        if (kept.length > 0) out.push(kept.length === c.length ? m : { ...m, content: kept })
      } else if (truthy(c)) {
        out.push(m)
      }
    }
    return out
  }

  static joined_results(messages: ReadonlyArray<Dict>): Array<Dict> {
    const results = (m: Dict): boolean => {
      const c = field(m, "content")
      return field(m, "role") === "user" && Array.isArray(c) && c.length > 0 &&
        c.every((b) => isDict(b) && field(b, "type") === "tool_result")
    }
    const out: Array<Dict> = []
    for (const m of messages) {
      const last = out.at(-1)
      if (last !== undefined && results(m) && results(last)) {
        const content = [...(last.content as Array<unknown>), ...(m.content as Array<unknown>)]
        out[out.length - 1] = { ...last, content }
      } else {
        out.push(m)
      }
    }
    return out
  }

  tools(specs: ReadonlyArray<Dict>): Array<Dict> {
    return specs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      eager_input_streaming: true
    }))
  }

  static valid_image_source(source: unknown): boolean {
    if (!isDict(source)) return false
    if (field(source, "type") === "url") return typeof field(source, "url") === "string" && Boolean(source.url)
    return field(source, "type") === "base64" &&
      py_in(field(source, "media_type"), ["image/png", "image/jpeg", "image/gif", "image/webp"]) &&
      typeof field(source, "data") === "string" && Boolean(source.data)
  }

  materialize_images(
    items: ReadonlyArray<Dict>,
    workdir: string
  ): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> {
    const image = (block: Dict): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
      Effect.gen(function*() {
        if (Anthropic.valid_image_source(field(block, "source"))) return block
        const cache: Dict = Object.hasOwn(block, "cache_control") ? { cache_control: block.cache_control } : {}
        const unavailable = (reason: string): Dict => ({
          type: "text",
          text: "[harness] image not sent: " + reason,
          ...cache
        })
        const raw = field(block, "path")
        if (typeof raw !== "string" || !raw) return unavailable("missing or invalid source and no local image path.")
        if (raw.includes("\x00")) return unavailable("local image path contains a NUL byte.")
        const expanded = yield* expanduser(pure_path(raw))
        if (expanded.startsWith("~")) {
          return unavailable(`could not read ${py_repr(raw)}: Could not determine home directory.`)
        }
        const path = pure_path(expanded.startsWith("/") ? expanded : path_join(workdir, expanded))
        const fs = yield* FileSystem.FileSystem
        const info = yield* Effect.option(fs.stat(path))
        if (Option.getOrUndefined(info)?.type !== "File") {
          return unavailable(`${py_repr(raw)} does not exist or is not a regular file.`)
        }
        return yield* Effect.scoped(Effect.gen(function*() {
          const file = yield* fs.open(path)
          const head = Option.getOrElse(yield* file.readAlloc(12), () => new Uint8Array())
          const mime = image_mime(head)
          if (!mime) return unavailable(`${py_repr(raw)} is not a supported PNG, JPEG, GIF or WEBP image.`)
          const chunks = [head]
          while (true) {
            const chunk = yield* file.readAlloc(65536)
            if (Option.isNone(chunk)) break
            chunks.push(chunk.value)
          }
          const data = Base64.encode(concat(chunks))
          return { type: "image", source: { type: "base64", media_type: mime, data }, ...cache }
        })).pipe(
          Effect.catch((exc) => Effect.succeed(unavailable(`could not read ${py_repr(raw)}: ${exception_str(exc)}`)))
        )
      })
    const content = (blocks: ReadonlyArray<unknown>): Effect.Effect<Array<unknown>, never, FileSystem.FileSystem> =>
      Effect.forEach(blocks, (b) => {
        if (!isDict(b)) return Effect.succeed(b)
        if (field(b, "type") === "image") return image(b)
        const inner = field(b, "content")
        return field(b, "type") === "tool_result" && Array.isArray(inner)
          ? Effect.map(content(inner), (sent) => ({ ...b, content: sent }))
          : Effect.succeed(b)
      })
    return Effect.forEach(items, (m) => {
      const c = field(m, "content")
      return Array.isArray(c) ? Effect.map(content(c), (sent) => ({ ...m, content: sent })) : Effect.succeed(m)
    })
  }

  params(agent: BodyAgent): Effect.Effect<Dict, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      const cfg = agent.cfg
      const model = field(cfg, "model")
      const old = starts(claude_name(model), NO_ADAPTIVE_THINKING)
      const max_tokens = py_int(py_or(field(cfg, "max_output_tokens"), old ? 64000 : MAX_TOKENS))
      const sent = yield* this.materialize_images(
        Anthropic.joined_results(Anthropic.sendable(agent.items)),
        py_str(py_or(field(cfg, "workdir"), "/app"))
      )
      const system = takes_system(py_str(py_or(model, "")))
      const messages = sent.map((m, i) =>
        field(m, "role") === "system" &&
          !(system && (i + 1 === sent.length || field(sent[i + 1]!, "role") === "assistant"))
          ? { ...m, role: "user" }
          : m
      )
      const params: Dict = {
        model: deployment(model, field(cfg, "accounts")),
        max_tokens,
        system: agent.prompt,
        messages,
        tools: this.tools(agent.tools),
        cache_control: { type: "ephemeral" }
      }
      const effort = py_str(py_or(field(cfg, "reasoning_effort"), "medium"))
      if (!old && (effort === "none" || effort === "off")) {
        params.thinking = { type: "disabled" }
      } else if (!old) {
        const thinking: Dict = { type: "adaptive" }
        if (truthy(field(cfg, "reasoning_summary"))) thinking.display = "summarized"
        params.thinking = thinking
        params.output_config = { effort }
      }
      if (!truthy(field(cfg, "parallel_tool_calls", true))) {
        params.tool_choice = { type: "auto", disable_parallel_tool_use: true }
      }
      return params
    })
  }

  send(
    agent: SendAgent,
    token: string | null,
    _kind: string
  ): Effect.Effect<Dict, SendError, HttpClient.HttpClient | FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      if (!token) {
        const env = key_env(agent.cfg, this)
        const need = env ? `set ${env}` : "name the variable that holds the key for this address (\"api_key_env\")"
        const body = dumps({ error: { type: "authentication_error", message: need } })
        return yield* new HTTPStatusError({ status: 401, body, retry_after: null })
      }
      const api_base = py_str(py_or(field(agent.cfg, "api_base"), this.api_base))
      const client = yield* anthropic_client(token, api_base, agent.user_agent, field(agent.cfg, "auth") === "google")
      const params = yield* this.params(agent)
      const messages = params.messages as Array<Dict>
      const points = Anthropic.cache_points(agent.request_ends, messages)
      yield* agent.sending(params, "messages", points)
      const wire = points.length > 0 ? { ...params, messages: mark_cache_points(messages, points) } : params
      const data = yield* _messages_stream(agent, client, wire)
      if (!truthy(field(data, "stop_reason"))) {
        return yield* new StreamInterrupted({ message: "the stream ended before message_stop (no stop_reason)" })
      }
      agent.request_ends = [...agent.request_ends, messages.length].slice(-3)
      const u = dict_of(py_or(field(data, "usage"), {}))
      const read = py_int(py_or(field(u, "cache_read_input_tokens"), 0))
      const written = py_int(py_or(field(u, "cache_creation_input_tokens"), 0))
      const stop = field(data, "stop_reason")
      const details: Dict = { reason: stop }
      if (truthy(field(data, "stop_details"))) details.stop_details = data.stop_details
      return {
        output: py_or(field(data, "content"), []),
        model: field(data, "model"),
        stop_reason: stop,
        status: py_in(stop, ["max_tokens", "model_context_window_exceeded"]) ? "incomplete" : "completed",
        incomplete_details: py_in(stop, ["max_tokens", "refusal", "model_context_window_exceeded"]) ? details : null,
        refusal: stop === "refusal" ? py_or(field(data, "stop_details"), { type: "refusal" }) : null,
        input_transformations: field(data, "input_transformations"),
        usage: {
          input_tokens: py_int(py_or(field(u, "input_tokens"), 0)) + read + written,
          input_tokens_details: { cached_tokens: read, cache_write_tokens: written },
          output_tokens: py_int(py_or(field(u, "output_tokens"), 0)),
          output_tokens_details: { reasoning_tokens: 0 }
        }
      }
    })
  }

  static relay(agent: StreamAgent, event: Dict, kinds: Map<unknown, unknown>): void {
    const t = field(event, "type", "")
    if (t === "content_block_start") {
      const block = dict_of(field(event, "content_block"))
      kinds.set(field(event, "index"), field(block, "type"))
      if (field(block, "type") === "thinking") agent._on_stream("response.reasoning_summary_part.added", {})
    } else if (t === "content_block_delta") {
      const d = dict_of(field(event, "delta"))
      if (field(d, "type") === "text_delta") {
        agent._on_stream("response.output_text.delta", { delta: field(d, "text") })
      } else if (field(d, "type") === "thinking_delta") {
        agent._on_stream("response.reasoning_summary_text.delta", { delta: field(d, "thinking") })
      }
    } else if (t === "content_block_stop") {
      const done = kinds.get(field(event, "index")) === "thinking"
      agent._on_stream(done ? "response.reasoning_summary_part.done" : "response.output_item.done", {})
    } else if (t === "message_stop") {
      agent._on_stream("response.completed", {})
    }
  }
}

export class Copilot extends Chat {
  override readonly name: string = COPILOT
  override readonly api_base: string = "https://api.githubcopilot.com"
  override readonly api_key_env: string = "COPILOT_GITHUB_TOKEN"

  bridge: _copilot.Bridge | null = null

  get close(): Effect.Effect<void> {
    return this.bridge !== null ? this.bridge.close : Effect.void
  }

  override send(agent: SendAgent): Effect.Effect<Dict, SendError, SendServices> {
    return Effect.gen({ self: this }, function*() {
      const cfg = agent.cfg
      if (
        truthy(field(cfg, "gateway")) ||
        rstrip(py_str(py_or(field(cfg, "api_base"), this.api_base)), "/") !== this.api_base ||
        !py_in(field(cfg, "auth"), [null, "auto"]) || truthy(field(cfg, "request_extra")) ||
        truthy(field(cfg, "max_output_tokens"))
      ) {
        return yield* new HTTPStatusError({
          status: 400,
          body: "Copilot uses the official SDK sign-in; custom endpoints, authentication " +
            "modes, request_extra and max_output_tokens are not supported.",
          retry_after: null
        })
      }
      if (this.bridge === null) this.bridge = new _copilot.Bridge()
      const body: Dict = {
        model: field(cfg, "model"),
        prompt: agent.prompt,
        items: agent.items,
        tools: agent.tools,
        effort: field(cfg, "reasoning_effort")
      }
      yield* agent.sending(body, "items")
      agent._last_transport = "copilot-sdk"
      const notify = (message: Dict): Effect.Effect<void> =>
        Effect.sync(() => {
          if (truthy(field(message, "event"))) {
            agent._response_started = true
            agent._on_stream(py_str(message.event), dict_of(py_or(field(message, "data"), {})))
          }
        })
      const out = yield* this.bridge.request("call", body, { timeout: response_timeout(agent), notify }).pipe(
        Effect.mapError((exc) => new HTTPStatusError({ status: exc.status, body: exc.message, retry_after: null }))
      )
      return dict_of(out)
    })
  }
}

export const PROVIDERS: Record<string, new() => Provider> = {
  [RESPONSES]: Responses,
  [CHAT]: Chat,
  [ANTHROPIC]: Anthropic,
  [COPILOT]: Copilot
}

export const FORMAT_NAMES: Record<string, string> = {
  [RESPONSES]: "OpenAI Responses",
  [ANTHROPIC]: "Anthropic Messages",
  [CHAT]: "Chat Completions"
}

const _OTHER_URL_IMAGE = "[harness] an image that was not inline data was left out when the transcript changed format"
const _ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]{1,64}\n?$/

const _anthropic_id = (raw: unknown, mapping: Map<string, string>): string => {
  const s = py_str(py_or(raw, ""))
  const known = mapping.get(s)
  if (known !== undefined) return known
  if (_ANTHROPIC_TOOL_ID.test(s) && ![...mapping.values()].includes(s)) {
    mapping.set(s, s)
    return s
  }
  const stem = s.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 48).replace(/^_+|_+$/g, "") || "call"
  const cand = `${stem}_${sha256_hex(utf8_encode(s)).slice(0, 12)}`.slice(0, 64)
  mapping.set(s, cand)
  return cand
}

const _plain = (content: unknown): string => {
  if (typeof content === "string") return content
  let out = ""
  for (const p of truthy(content) ? py_iter(content) : []) {
    if (isDict(p) && py_in(field(p, "type"), ["text", "input_text", "output_text"])) {
      out += py_str(truthy(field(p, "text")) ? field(p, "text") : "")
    }
  }
  return out
}

const _anthropic_parts = (content: unknown): Array<Dict> => {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  const out: Array<Dict> = []
  for (const p of truthy(content) ? py_iter(content) : []) {
    if (!isDict(p)) continue
    const t = field(p, "type")
    if (py_in(t, ["input_text", "output_text", "text"]) && truthy(field(p, "text"))) {
      out.push({ type: "text", text: p.text })
    } else if (t === "refusal" && truthy(field(p, "refusal"))) {
      out.push({ type: "text", text: p.refusal })
    } else if (py_in(t, ["input_image", "image_url"])) {
      const raw_url = field(p, "image_url")
      const url = isDict(raw_url) ? field(raw_url, "url") : raw_url
      const data = _data_url(py_str(py_or(url, "")))
      out.push(
        data
          ? { type: "image", source: { type: "base64", media_type: data[0], data: data[1] } }
          : { type: "text", text: _OTHER_URL_IMAGE }
      )
    }
  }
  return out
}

export const to_anthropic = (items: ReadonlyArray<Dict>): Array<Dict> => {
  const out: Array<Dict> = []
  const id_map = new Map<string, string>()
  let assistant: Array<Dict> | null = null
  const push = (role: string, blocks: Array<Dict>) => {
    if (blocks.length === 0) return
    if (role === "assistant" && assistant !== null) {
      assistant.push(...blocks)
      return
    }
    const content = [...blocks]
    out.push({ role, content })
    assistant = role === "assistant" ? content : null
  }
  for (const it of items) {
    const t = field(it, "type")
    const role = field(it, "role")
    if (t === "function_call") {
      const raw = py_or(field(it, "arguments"), "{}")
      if (typeof raw !== "string") {
        throw new TypeError(`the JSON object must be str, bytes or bytearray, not ${type_name(raw)}`)
      }
      let inp: unknown
      try {
        inp = loads(raw)
      } catch {
        inp = {}
      }
      push("assistant", [{
        type: "tool_use",
        id: _anthropic_id(field(it, "call_id"), id_map),
        name: field(it, "name"),
        input: isDict(inp) ? inp : {}
      }])
    } else if (t === "function_call_output") {
      const o = field(it, "output")
      push("user", [{
        type: "tool_result",
        tool_use_id: _anthropic_id(field(it, "call_id"), id_map),
        content: typeof o === "string" ? o : py_or(_anthropic_parts(o), "")
      }])
    } else if (t === "reasoning") {
      continue
    } else if (py_in(role, ["developer", "system"])) {
      out.push({ role: "system", content: _plain(field(it, "content")) })
      assistant = null
    } else if (role === "user" || role === "assistant") {
      push(role, _anthropic_parts(field(it, "content")))
    }
  }
  return out
}

const _responses_parts = (blocks: unknown): Array<Dict> => {
  const out: Array<Dict> = []
  for (const b of py_iter(blocks)) {
    if (!isDict(b)) continue
    const t = field(b, "type")
    if (py_in(t, ["text", "input_text", "output_text"]) && truthy(field(b, "text"))) {
      out.push({ type: "input_text", text: b.text })
    } else if (t === "image") {
      const src = dict_of(py_or(field(b, "source"), {}))
      out.push(
        field(src, "type") === "base64"
          ? {
            type: "input_image",
            image_url: `data:${py_str(field(src, "media_type"))};base64,${py_str(field(src, "data"))}`
          }
          : { type: "input_text", text: _OTHER_URL_IMAGE }
      )
    } else if (t === "image_url") {
      const raw_url = field(b, "image_url")
      const url = isDict(raw_url) ? field(raw_url, "url") : raw_url
      if (truthy(url)) out.push({ type: "input_image", image_url: py_str(url) })
    } else if (t === "input_image" && truthy(field(b, "image_url"))) {
      out.push({ type: "input_image", image_url: py_str(b.image_url) })
    }
  }
  return out
}

export const to_responses = (items: ReadonlyArray<Dict>): Array<Dict> => {
  const out: Array<Dict> = []
  for (const it of items) {
    const role = field(it, "role")
    const c = field(it, "content")
    if (role === "system") {
      out.push({ type: "message", role: "developer", content: [{ type: "input_text", text: _plain(c) }] })
      continue
    }
    const blocks = typeof c === "string" ? [{ type: "text", text: c }] : (truthy(c) ? py_iter(c) : []).filter(isDict)
    if (role === "assistant") {
      let texts: Array<Dict> = []
      for (const b of blocks) {
        if (field(b, "type") === "text" && truthy(field(b, "text"))) {
          texts.push({ type: "output_text", text: b.text })
        } else if (field(b, "type") === "tool_use") {
          if (texts.length > 0) {
            out.push({ type: "message", role: "assistant", content: texts })
            texts = []
          }
          out.push({
            type: "function_call",
            call_id: field(b, "id"),
            name: field(b, "name"),
            arguments: dumps(py_or(field(b, "input"), {}))
          })
        }
      }
      if (texts.length > 0) out.push({ type: "message", role: "assistant", content: texts })
    } else if (role === "user") {
      const parts: Array<Dict> = []
      for (const b of blocks) {
        if (field(b, "type") === "tool_result") {
          const rc = field(b, "content")
          const sub = Array.isArray(rc) ? _responses_parts(rc) : []
          const text = Array.isArray(rc) ? _plain(rc) : py_str(py_or(rc, ""))
          out.push({ type: "function_call_output", call_id: field(b, "tool_use_id"), output: text })
          const images = sub.filter((p) => p.type === "input_image")
          if (images.length > 0) out.push({ type: "message", role: "user", content: images })
        } else {
          parts.push(..._responses_parts([b]))
        }
      }
      if (parts.length > 0) out.push({ type: "message", role: "user", content: parts })
    }
  }
  return out
}

type ChatAssistant = { role: "assistant"; content: string; tool_calls?: Array<Dict> }

export const responses_to_chat = (items: ReadonlyArray<Dict>): Array<Dict> => {
  const out: Array<Dict> = []
  const chat = new Chat()
  let assistant: ChatAssistant | null = null
  const add = (message: Dict) => {
    out.push(message)
    assistant = null
  }
  for (const it of items) {
    const t = field(it, "type")
    const role = field(it, "role")
    if (t === "reasoning") continue
    if (t === "function_call") {
      const call = {
        id: field(it, "call_id"),
        type: "function",
        function: { name: py_or(field(it, "name"), ""), arguments: py_or(field(it, "arguments"), "{}") }
      }
      if (assistant === null) {
        assistant = { role: "assistant", content: "", tool_calls: [call] }
        out.push(assistant)
      } else if (assistant.tool_calls === undefined) {
        assistant.tool_calls = [call]
      } else {
        assistant.tool_calls.push(call)
      }
    } else if (t === "function_call_output") {
      const o = field(it, "output")
      add({ role: "tool", tool_call_id: field(it, "call_id"), content: typeof o === "string" ? o : _plain(o) })
    } else if (py_in(role, ["developer", "system"])) {
      add(chat.note(_plain(field(it, "content"))))
    } else if (role === "user") {
      const c = field(it, "content")
      add(typeof c === "string" ? { role: "user", content: c } : chat.user(_responses_parts(py_or(c, []))))
    } else if (role === "assistant") {
      const text = _plain(field(it, "content"))
      if (!text) continue
      if (assistant !== null && assistant.tool_calls === undefined) {
        assistant.content += text
      } else {
        assistant = { role: "assistant", content: text }
        out.push(assistant)
      }
    }
  }
  return out
}

export const chat_to_responses = (items: ReadonlyArray<Dict>): Array<Dict> => {
  const out: Array<Dict> = []
  for (const it of items) {
    const role = field(it, "role")
    const c = field(it, "content")
    if (py_in(role, ["system", "developer"])) {
      out.push({ type: "message", role: "developer", content: [{ type: "input_text", text: _plain(c) }] })
    } else if (role === "user") {
      const parts = typeof c === "string" ? [{ type: "input_text", text: c }] : _responses_parts(py_or(c, []))
      if (parts.length > 0) out.push({ type: "message", role: "user", content: parts })
    } else if (role === "assistant") {
      const text = _plain(c)
      if (text) out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })
      for (const tc of py_iter(py_or(field(it, "tool_calls"), []))) {
        const call = dict_of(tc)
        const fn = dict_of(py_or(field(call, "function"), {}))
        out.push({
          type: "function_call",
          call_id: field(call, "id"),
          name: field(fn, "name"),
          arguments: py_or(field(fn, "arguments"), "{}")
        })
      }
    } else if (role === "tool") {
      out.push({
        type: "function_call_output",
        call_id: field(it, "tool_call_id"),
        output: typeof c === "string" ? c : _plain(c)
      })
    }
  }
  return out
}

const _same = (items: Array<Dict>): Array<Dict> => items

const _TO_RESPONSES: Record<string, (items: Array<Dict>) => Array<Dict>> = {
  [RESPONSES]: _same,
  [ANTHROPIC]: to_responses,
  [CHAT]: chat_to_responses,
  [COPILOT]: chat_to_responses
}

const _FROM_RESPONSES: Record<string, (items: Array<Dict>) => Array<Dict>> = {
  [RESPONSES]: _same,
  [ANTHROPIC]: to_anthropic,
  [CHAT]: responses_to_chat,
  [COPILOT]: responses_to_chat
}

export const convert = (items: Array<Dict>, src: string, dst: string): Array<Dict> | null => {
  if (src === dst && Object.hasOwn(PROVIDERS, src)) return items
  const to_resp = Object.hasOwn(_TO_RESPONSES, src) ? _TO_RESPONSES[src] : undefined
  const from_resp = Object.hasOwn(_FROM_RESPONSES, dst) ? _FROM_RESPONSES[dst] : undefined
  return to_resp && from_resp ? from_resp(to_resp(items)) : null
}

export const get = (name: unknown): Provider => {
  const key = truthy(name) ? name : RESPONSES
  if (typeof key === "string" && Object.hasOwn(PROVIDERS, key)) return new PROVIDERS[key]!()
  throw new Error(`unknown provider ${py_repr(key)}; choose one of ${Object.keys(PROVIDERS).join(", ")}`)
}

export const key_env = (cfg: Dict, provider: Provider): string | null => {
  const named = field(cfg, "api_key_env")
  if (truthy(named)) return py_str(named)
  const own = rstrip(provider.api_base || "", "/")
  const configured = truthy(field(cfg, "api_base")) ? py_str(cfg.api_base) : own
  return own && rstrip(configured, "/") === own ? provider.api_key_env : null
}

export const api_key = (env_name: string | null): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (!env_name) return null
    const value = yield* getenv(env_name)
    if (value) return value
    const saved = yield* Effect.flatMap(_auth.Store.make(), (store) => store.api_keys()).pipe(
      Effect.catchDefect(() => Effect.succeed<Record<string, string>>({}))
    )
    return Object.hasOwn(saved, env_name) ? saved[env_name]! : null
  })
