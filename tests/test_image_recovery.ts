import { expect, it } from "@effect/vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { Agent } from "../src/freehand/runtime/agent.ts"
import { type Dict, py_repr } from "../src/freehand/runtime/pycompat.ts"
import { agent_layer, call, clocked, make_session, meta, say, send_sse, stream_events, transcript } from "./fakes.ts"

const NORMALIZATION_ERROR = "input_image image_url normalization error: expected normalized " +
  "InputImageContentCore.image_url to contain an inline base64 image data URL; violation: must be a base64 data URL"

const temporary = <A, E, R>(use: (tmp_path: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-image-recovery-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const append_image = (url: string) =>
  [
    "python3 - <<'PY'",
    "import json, os",
    "from pathlib import Path",
    "p = Path(os.environ['FREEHAND_SESSION']) / 'transcript.json'",
    "t = json.loads(p.read_text())",
    "t['items'].append({'type': 'message', 'role': 'user', 'content': [",
    "    {'type': 'input_text', 'text': 'Keep the completed investigation.'},",
    "    {'type': 'input_image', 'image_url': " + py_repr(url) + "}]})",
    "p.write_text(json.dumps(t))",
    "PY"
  ].join("\n")

const images = (items: ReadonlyArray<Dict>): Array<Dict> =>
  items.flatMap((i) => (Array.isArray(i.content) ? i.content as Array<Dict> : [])).filter((p) =>
    p.type === "input_image"
  )

const texts = (items: ReadonlyArray<Dict>): Array<unknown> =>
  items.flatMap((item) => (Array.isArray(item.content) ? item.content as Array<Dict> : [])).map((p) => p.text)

const journal = (h: string) =>
  readFileSync(join(h, "log", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Dict)

const handler_client = (handler: (body: Dict) => Response) =>
  HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
    Effect.sync(() => {
      const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
      return HttpClientResponse.fromWeb(request, handler(JSON.parse(new TextDecoder().decode(raw)) as Dict))
    })
  )

it.effect("test_streamed_image_rejection_allows_the_agent_to_fix_the_input", () =>
  Effect.forEach(
    ["response.failed", "error"].flatMap((event) => [true, false].map((edited) => [event, edited] as const)),
    ([event, edited]) =>
      temporary((tmp_path) => {
        const requests: Array<Dict> = []
        const bad_url = "file:///tmp/diagnostic-image.png"
        const good_url = "data:image/png;base64,iVBORw0KGgo="
        const client = handler_client((body) => {
          requests.push(body)
          const parts = images(body.input as Array<Dict>)
          if (parts.some((p) => p.image_url === bad_url)) {
            const error = { code: "unknown_error", message: NORMALIZATION_ERROR }
            const failure = event === "response.failed"
              ? { type: event, response: { status: "failed", error } }
              : { type: event, error }
            return send_sse([failure])
          }
          const output = parts.length > 0
            ? [say("recovered")]
            : requests.length === 1
            ? [call("bash", 1, { command: append_image(bad_url) })]
            : [call("bash", 2, { command: append_image(good_url) })]
          return send_sse(stream_events({
            id: "r",
            status: "completed",
            output,
            usage: { input_tokens: 10, output_tokens: 1 }
          }))
        })
        const h = make_session(tmp_path, "http://127.0.0.1:9", { auth: "none", max_turns: 8 })
        return Effect.gen(function*() {
          const agent = yield* Agent.make(h)
          yield* agent.start()
          if (!edited) {
            agent.items.push(agent.provider.user([
              { type: "input_text", text: "Keep the completed investigation." },
              { type: "input_image", image_url: bad_url }
            ]))
            yield* agent.save_transcript()
            yield* agent.save_meta()
          }
          const events: Array<readonly [string, Dict]> = []
          agent.observer = (kind, data) => void events.push([kind, data])
          expect(yield* agent.run()).toBe(0)
          expect(requests.length).toBe(edited ? 4 : 3)
          const rejected = requests.findIndex((body) =>
            images(body.input as Array<Dict>).some((p) => p.image_url === bad_url)
          )
          const recovered = requests[rejected + 1]!.input as Array<Dict>
          expect(images(recovered)).toEqual([])
          const removed = "removed because the API rejected it as invalid image data"
          expect(texts(recovered).some((t) => String(t).includes(removed))).toBe(true)
          expect(texts(recovered)).toContain("Keep the completed investigation.")
          expect(events.filter(([kind]) => kind === "retry")).toEqual([])
          expect(images(transcript(h)).some((p) => p.image_url === good_url)).toBe(true)
          expect(meta(h).status).toBe("done")
          expect(meta(h).finish_summary).toBe("recovered")
          expect(meta(h).bash_calls).toBe(edited ? 2 : 1)
          expect(journal(h).filter((item) => item.kind === "image_strip").length).toBe(1)
        }).pipe(Effect.provide(agent_layer(h, client)))
      }),
    { discard: true }
  ))

it.effect("test_image_recovery_stops_if_there_are_no_image_parts_to_remove", () =>
  temporary((tmp_path) => {
    const attempts: Array<Array<Dict>> = []
    const client = handler_client((body) => {
      attempts.push(body.input as Array<Dict>)
      return send_sse([{ type: "error", error: { code: "unknown_error", message: NORMALIZATION_ERROR } }])
    })
    const h = make_session(tmp_path, "https://example.invalid/v1", { auth: "none" })
    return Effect.gen(function*() {
      const [exit, waits] = yield* clocked(Effect.flatMap(Agent.make(h), (agent) => agent.run()))
      expect(Exit.isSuccess(exit) && exit.value).toBe(1)
      expect(attempts.length).toBe(1)
      expect(waits).toEqual([])
      expect(meta(h).status).toBe("error")
      expect((transcript(h)[0]!.content as Array<Dict>)[0]!.text).toBe(readFileSync(join(h, "task.md"), "utf8"))
      expect(journal(h).filter((item) => item.kind === "image_strip")).toEqual([])
    }).pipe(Effect.provide(agent_layer(h, client)))
  }))
