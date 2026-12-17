import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as providers from "../src/freehand/runtime/providers.ts"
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

export const anthropic_params = (agent: providers.BodyAgent): Dict =>
  Effect.runSync(Effect.provide(new providers.Anthropic().params(agent), FileSystem.layerNoop({})))

export const thinking = (text: string, signature: string): Dict => ({ type: "thinking", thinking: text, signature })

export const text = (t: string): Dict => ({ type: "text", text: t })

export const tool_use = (name: string, n: number, input: Dict): Dict => ({
  type: "tool_use",
  id: `toolu_${name}_${n}`,
  name,
  input
})

type Blocks = ReadonlyArray<Dict>
export type AnthropicEntry =
  | Blocks
  | readonly [Blocks, string | null, Dict?]
  | readonly ["error", number, unknown]
  | readonly ["cut", Blocks]
  | ((body: Dict) => AnthropicEntry)

type AnthropicEvent = readonly [name: string, payload: Dict]

const anthropic_sse = (events: ReadonlyArray<AnthropicEvent>) =>
  new Response(events.map(([name, payload]) => `event: ${name}\ndata: ${dumps(payload)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" }
  })

export class FakeAnthropic {
  readonly url = "http://127.0.0.1:9"
  readonly requests: Array<Dict> = []
  readonly raw_bodies: Array<Uint8Array> = []
  readonly headers: Array<Record<string, string>> = []
  readonly paths: Array<string> = []
  readonly script: ReadonlyArray<AnthropicEntry>
  readonly usage: Dict
  readonly client: HttpClient.HttpClient

  constructor(script: ReadonlyArray<AnthropicEntry>, usage: Dict | null = null) {
    this.script = script
    this.usage = usage ?? { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 850 }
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
    let entry: AnthropicEntry = k < this.script.length ? this.script[k]! : [text("script exhausted")]
    while (typeof entry === "function") entry = entry(body)
    const model = body.model ?? null
    if (entry[0] === "error") return send_json(entry[1] as number, entry[2])
    if (entry[0] === "cut") {
      return anthropic_sse(
        this.events(entry[1] as Blocks, "end_turn", model).filter(([name, payload]) =>
          name !== "message_delta" && name !== "message_stop" &&
          (payload.delta as Dict | undefined)?.type !== "signature_delta"
        )
      )
    }
    const [blocks, stop, details] = Array.isArray(entry[0])
      ? entry as readonly [Blocks, string | null, Dict?]
      : [entry as Blocks, null, undefined]
    const reason = stop ?? (blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn")
    return anthropic_sse(this.events(blocks, reason, model, details))
  }

  events(blocks: Blocks, stop: string, model: unknown, details?: Dict): Array<AnthropicEvent> {
    const events: Array<AnthropicEvent> = [["message_start", {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...this.usage, output_tokens: 1 }
      }
    }]]
    const delta = (index: number, change: Dict): AnthropicEvent => [
      "content_block_delta",
      { type: "content_block_delta", index, delta: change }
    ]
    const start = (index: number, block: Dict): AnthropicEvent => [
      "content_block_start",
      { type: "content_block_start", index, content_block: block }
    ]
    blocks.forEach((b, i) => {
      if (b.type === "text") {
        events.push(start(i, { type: "text", text: "" }), delta(i, { type: "text_delta", text: b.text }))
      } else if (b.type === "thinking") {
        events.push(
          start(i, { type: "thinking", thinking: "", signature: "" }),
          delta(i, { type: "thinking_delta", thinking: b.thinking }),
          delta(i, { type: "signature_delta", signature: b.signature })
        )
      } else if (b.type === "tool_use") {
        events.push(start(i, { type: "tool_use", id: b.id, name: b.name, input: {} }))
        const raw = dumps(b.input)
        const half = Math.floor(raw.length / 2)
        for (const piece of [raw.slice(0, half), raw.slice(half)]) {
          events.push(delta(i, { type: "input_json_delta", partial_json: piece }))
        }
      }
      events.push(["content_block_stop", { type: "content_block_stop", index: i }])
    })
    events.push(["message_delta", {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null, ...(details ? { stop_details: details } : {}) },
      usage: { output_tokens: 40 }
    }], ["message_stop", { type: "message_stop" }])
    return events
  }
}

export const _dummy_agent = (
  model: string,
  api_base = "https://api.openai.com/v1",
  items: Array<Dict> | null = null,
  effort: string | null = "high"
) => {
  const events: Array<readonly [string, Dict]> = []
  return {
    cfg: {
      model,
      api_base,
      reasoning_effort: effort,
      stream: true,
      parallel_tool_calls: true,
      send_reasoning: "auto"
    } as Dict,
    prompt: "You are a test agent.",
    items: items ?? [],
    tools: [{
      type: "function",
      name: "bash",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }
    }],
    meta: { session_id: "00000000000040008000000000000001" },
    steerable: true,
    _ws_off: false,
    _on_stream: (k: string, d: Dict) => {
      events.push([k, d])
    },
    _events: events
  }
}
