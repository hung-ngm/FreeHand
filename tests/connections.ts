import { expect } from "@effect/vitest"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { cli_layer } from "./headless.ts"
import { type Answer as Reply, bench_get, bench_post, type Served, start } from "./web.ts"

export type Answer = (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0], url: URL) => Response | Error

export const fake = (answer: Answer) => {
  const asked: Array<string> = []
  const client = HttpClient.make((request, url) =>
    Effect.suspend(() => {
      asked.push(url.href)
      const got = answer(request, url)
      if (got instanceof Error) {
        return Effect.fail(
          new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause: got }) })
        )
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, got))
    })
  )
  return { asked, client }
}

export const listing = (...ids: Array<string>) => () =>
  Response.json({ data: (ids.length ? ids : ["fixture-model"]).map((id) => ({ id })) })

export const by_host = (lists: Record<string, ReadonlyArray<string>>): Answer => (_request, url) =>
  Response.json({ data: (lists[url.host] ?? []).map((id) => ({ id })) })

export const in_web = (
  tmp_path: string,
  client: HttpClient.HttpClient,
  body: (s: Served) => Effect.Effect<void, unknown, any>,
  env: Record<string, string> = {}
) =>
  Effect.scoped(Effect.gen(function*() {
    ui._models_seen.clear()
    const cwd = join(tmp_path, "project")
    mkdirSync(cwd, { recursive: true })
    const s = yield* start(cwd)
    yield* session.set_trust(cwd, true)
    yield* body(s)
  })).pipe(Effect.provide(cli_layer(tmp_path, client, env)))

export const WORK: Dict = { provider: "openai-chat", api_base: "https://work.example/v1", model: "custom" }

export const post = (s: Served, data: Dict): Effect.Effect<Reply> => bench_post(s, "connection", null, data)

export const add = (s: Served, config: Dict = WORK, extra: Dict = {}, name = "Work") =>
  Effect.map(post(s, { name, config, ...extra }), (made) => {
    expect(made.status).toBe(200)
    return String(made.data.id)
  })

export const state = (s: Served) =>
  Effect.map(bench_get(s, "connections"), (got) => {
    expect(got.status).toBe(200)
    return got.data
  })

export const item = (s: Served, cid: string) =>
  Effect.map(state(s), (data) => (data.items as Array<Dict>).find((p) => p.id === cid)!)
