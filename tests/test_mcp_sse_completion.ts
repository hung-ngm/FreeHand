import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as mcp from "../src/freehand/mcp.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { fetch_client, serve } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { failure } from "./mcp_fakes.ts"

const streamed = (failed: boolean) =>
  in_tmp((tmp_path) =>
    Effect.flatMap(fetch_client, (client) =>
      Effect.scoped(Effect.gen(function*() {
        let released = false
        const release = Promise.withResolvers<void>()
        const http = yield* serve(async (request) => {
          const message = await request.json() as Dict
          const reply = failed ? { error: { code: -32603, message: "tool failed" } } : { result: { ok: true } }
          const events = [
            { jsonrpc: "2.0", method: "notifications/progress" },
            { jsonrpc: "2.0", id: 999, result: { wrong: true } },
            { jsonrpc: "2.0", id: message.id, ...reply }
          ]
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const e of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`))
              await Promise.race([release.promise, Bun.sleep(3000)])
              controller.close()
            }
          })
          return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })
        })
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released = true
            release.resolve()
          })
        )
        const c = yield* mcp.Client.create("stream", { url: `http://127.0.0.1:${http.port}/mcp` }, 0.25)
        if (failed) expect(yield* failure(c.request("tools/call"))).toBe("tool failed")
        else expect(yield* c.request("tools/call")).toEqual({ ok: true })
        expect(released).toBe(false)
      })).pipe(Effect.provide(cli_layer(tmp_path, client)))
    )
  )

describe("test_http_returns_the_matching_reply_before_a_long_lived_stream_closes", () => {
  it.live("failed=False", () => streamed(false))
  it.live("failed=True", () => streamed(true))
})

