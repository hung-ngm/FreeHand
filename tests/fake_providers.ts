import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"

type ToolCall = readonly [name: string, args: Dict, extra?: Dict]
interface ChatReply {
  readonly content?: string
  readonly tool_calls?: ReadonlyArray<ToolCall>
  readonly reasoning?: string
  readonly reasoning_details?: ReadonlyArray<Dict>
}
type ChatEntry =
  | ChatReply
  | readonly ["error", number, unknown]
  | readonly ["json", ChatReply]
  | ((body: Dict) => ChatEntry)

const send_json = (status: number, payload: unknown) =>
  new Response(dumps(payload), { status, headers: { "Content-Type": "application/json" } })

const _sse = (events: ReadonlyArray<unknown>) =>
  new Response(
    events.map((payload) => `data: ${typeof payload === "string" ? payload : dumps(payload)}\n\n`).join(""),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  )

export class FakeChat {
  readonly url = "http://127.0.0.1:9"
  readonly requests: Array<Dict> = []
  readonly raw_bodies: Array<Uint8Array> = []
  readonly headers: Array<Record<string, string>> = []
  readonly paths: Array<string> = []
  readonly script: ReadonlyArray<ChatEntry>
  readonly usage: Dict | null
  readonly client: HttpClient.HttpClient

  constructor(script: ReadonlyArray<ChatEntry>, usage: Dict | null = null) {
    this.script = script
    this.usage = usage
    this.client = HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, this.respond(request, url)))
    )
  }

  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response {
    const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
    this.raw_bodies.push(raw)
    const body = JSON.parse(new TextDecoder().decode(raw)) as Dict
    this.requests.push(body)
    this.headers.push({ ...request.headers })
    this.paths.push(url.pathname + url.search)
    const k = this.requests.length - 1
    let entry: ChatEntry = k < this.script.length ? this.script[k]! : { content: "script exhausted" }
    while (typeof entry === "function") entry = entry(body)
    if (Array.isArray(entry) && entry[0] === "error") return send_json(entry[1], entry[2])
    const u = this.usage !== null ? { ...this.usage } : {
      prompt_tokens: 1000 + k,
      completion_tokens: 30,
      prompt_tokens_details: { cached_tokens: 800 },
      completion_tokens_details: { reasoning_tokens: 5 }
    }
    const calls = (reply: ChatReply) =>
      (reply.tool_calls ?? []).map(([name, args, extra], n) => ({
        id: `call_${k}_${n}`,
        type: "function",
        function: { name, arguments: dumps(args) },
        ...extra
      }))
    if (Array.isArray(entry) && entry[0] === "json") {
      const e = entry[1] as ChatReply
      const msg: Dict = { role: "assistant", content: e.content ?? null }
      if (e.tool_calls?.length) msg.tool_calls = calls(e)
      return send_json(200, {
        model: body.model,
        usage: u,
        choices: [{ index: 0, message: msg, finish_reason: e.tool_calls?.length ? "tool_calls" : "stop" }]
      })
    }
    const reply = entry as ChatReply
    const chunks: Array<unknown> = []
    if (reply.reasoning) chunks.push({ choices: [{ index: 0, delta: { reasoning_content: reply.reasoning } }] })
    if (reply.reasoning_details?.length) {
      chunks.push({ choices: [{ index: 0, delta: { reasoning_details: reply.reasoning_details } }] })
    }
    if (reply.content) chunks.push({ choices: [{ index: 0, delta: { role: "assistant", content: reply.content } }] })
    for (const [n, [name, args, extra]] of (reply.tool_calls ?? []).entries()) {
      const text = dumps(args)
      chunks.push({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: n,
              id: `call_${k}_${n}`,
              type: "function",
              function: { name, arguments: text.slice(0, 5) },
              ...extra
            }]
          }
        }]
      })
      const rest = { index: n, function: { arguments: text.slice(5) } }
      chunks.push({ choices: [{ index: 0, delta: { tool_calls: [rest] } }] })
    }
    const finish_reason = reply.tool_calls?.length ? "tool_calls" : "stop"
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason }] })
    chunks.push({ choices: [], usage: u, model: body.model })
    return _sse([...chunks, "[DONE]"])
  }
}
