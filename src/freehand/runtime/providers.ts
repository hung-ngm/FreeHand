import * as Clock from "effect/Clock"
import type * as Digest from "effect/crypto/Digest"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Predicate from "effect/Predicate"
import * as Semaphore from "effect/Semaphore"
import type * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import {
  type Dict,
  dict_of,
  dict_set,
  dict_update,
  dumps,
  errno_text,
  field,
  format_g,
  getenv,
  isDict,
  is_number,
  json_loads,
  type JSONDecodeError,
  loads,
  py_eq,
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
  unported,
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

const network_error = (error: HttpClientError.HttpClientError): Effect.Effect<never, NetworkError> => {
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

const byte_lines = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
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
  sending(body: Dict, key: string): void
  fallback_http(detail: string): Effect.Effect<void, never, FileSystem.FileSystem | Stdio.Stdio>
  account(resp: Dict): Effect.Effect<void, never, FileSystem.FileSystem>
}

export type SendServices =
  | HttpClient.HttpClient
  | wsclient.Dialer
  | Digest.Digest
  | FileSystem.FileSystem
  | Stdio.Stdio

export interface NoteAgent {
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
}

const unported_provider = (ticket: number, name: string) => (): never => unported(ticket, `the ${name} provider`)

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
      agent.sending(body, "input")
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

  send(agent: SendAgent, token: string | null, _kind: string): Effect.Effect<Dict, SendError, HttpClient.HttpClient> {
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
      agent.sending(body, "messages")
      const read = (lines: BodyLines) => this.read_stream(lines, agent)
      const out = yield* _post(agent, url, headers, body, read).pipe(
        Effect.catchTag("HTTPStatusError", (exc) => {
          if (!(exc.status === 400 && exc.body.includes("stream_options") && truthy(field(body, "stream_options")))) {
            return Effect.fail(exc)
          }
          agent._no_stream_options = true
          body = this.body(agent)
          agent.sending(body, "messages")
          return _post(agent, url, headers, body, read)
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

export class Anthropic implements Provider {
  readonly name = ANTHROPIC
  readonly api_base = "https://api.anthropic.com"
  readonly api_key_env = "ANTHROPIC_API_KEY"
  readonly image_part = "an image block"
  user = unported_provider(12, ANTHROPIC)
  note = unported_provider(12, ANTHROPIC)
  add_note = unported_provider(12, ANTHROPIC)
  tool_result = unported_provider(12, ANTHROPIC)
  pair_calls = unported_provider(12, ANTHROPIC)
  digest = unported_provider(12, ANTHROPIC)
  open_calls = unported_provider(12, ANTHROPIC)
  strip_images = unported_provider(12, ANTHROPIC)
  strip_reasoning = unported_provider(12, ANTHROPIC)
  send = unported_provider(12, ANTHROPIC)

  static valid_image_source(source: unknown): boolean {
    if (!isDict(source)) return false
    if (field(source, "type") === "url") return typeof field(source, "url") === "string" && Boolean(source.url)
    return field(source, "type") === "base64" &&
      py_in(field(source, "media_type"), ["image/png", "image/jpeg", "image/gif", "image/webp"]) &&
      typeof field(source, "data") === "string" && Boolean(source.data)
  }
}

export class Copilot extends Chat {
  override readonly name: string = COPILOT
  override readonly api_base: string = "https://api.githubcopilot.com"
  override readonly api_key_env: string = "COPILOT_GITHUB_TOKEN"

  override send(): Effect.Effect<Dict, SendError, HttpClient.HttpClient> {
    return Effect.sync(() => unported(31, "the Copilot provider"))
  }
}

export const PROVIDERS: Record<string, new() => Provider> = {
  [RESPONSES]: Responses,
  [CHAT]: Chat,
  [ANTHROPIC]: Anthropic,
  [COPILOT]: Copilot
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

export const api_key = (env_name: string | null): Effect.Effect<string | null> =>
  Effect.gen(function*() {
    if (!env_name) return null
    const value = yield* getenv(env_name)
    if (value) return value
    return unported(13, `an API key saved with freehand login (${env_name} is not set)`)
  })
