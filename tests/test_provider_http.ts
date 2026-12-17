import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { version } from "../package.json"
import * as cli from "../src/freehand/cli.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeChat } from "./fake_providers.ts"
import { agent_layer, FakeResponses, fetch_client, make_session, meta, say, send_json, serve } from "./fakes.ts"

const RUNTIME = join(import.meta.dirname, "..", "src", "freehand", "runtime")
const OURS = `freehand/${version}`

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-http-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

interface Fake {
  readonly headers: Array<Record<string, string>>
  readonly paths: Array<string>
  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response
}

const no_stream = () => Effect.die("no stream")

const refused_by_gateway = (agent: string | null) => agent === null || agent.startsWith("Bun/")

const gateway_for = (srv: Fake) => async (request: Request) => {
  const body = new Uint8Array(await request.arrayBuffer())
  if (refused_by_gateway(request.headers.get("user-agent"))) {
    return new Response("error code: 1010", { status: 403 })
  }
  const url = new URL(request.url)
  const forwarded = HttpClientRequest.post(request.url).pipe(
    HttpClientRequest.setHeaders(Object.fromEntries(request.headers)),
    HttpClientRequest.bodyUint8Array(body, request.headers.get("content-type") ?? undefined)
  )
  return srv.respond(forwarded, url)
}

const standalone = (h: string, url_env: Record<string, string> = {}) =>
  Effect.promise(async () => {
    const child = Bun.spawn([process.execPath, join(RUNTIME, "agent.ts")], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FREEHAND_SESSION: h, ...url_env },
      stdout: "pipe",
      stderr: "pipe"
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    return [code, stderr] as const
  })

describe("test_provider_http_user_agent_passes_gateway_check", () => {
  for (const provider of ["openai-chat", "openai-responses"]) {
    for (const stream of [false, true]) {
      for (const alone of [false, true]) {
        it.effect(`${provider} stream=${stream} standalone=${alone}`, () =>
          temporary((tmp_path) =>
            Effect.scoped(Effect.gen(function*() {
              const entry = { content: "ok" }
              const srv = provider === "openai-chat"
                ? new FakeChat([stream ? entry : ["json", entry] as const])
                : new FakeResponses([[say("ok")]])
              const server = yield* serve(gateway_for(srv))
              const url = `http://127.0.0.1:${server.port}`
              const h = make_session(tmp_path, url + "/v1", { provider, stream })
              if (alone) {
                const [code, stderr] = yield* standalone(h, { FREEHAND_HOME: join(tmp_path, "home") })
                expect(code, stderr).toBe(0)
              } else {
                const client = yield* fetch_client
                const ran = runtime.Agent.make(h).pipe(Effect.flatMap((agent) => agent.run()))
                expect(yield* ran.pipe(Effect.provide(agent_layer(h, client)))).toBe(0)
              }
              expect(meta(h).finish_summary).toBe("ok")
              expect(srv.headers.length).toBe(1)
              const headers = srv.headers[0]!
              expect(headers["user-agent"]).toBe(OURS)
              expect(headers["content-type"]).toBe("application/json")
              const path = provider === "openai-chat" ? "/chat/completions" : "/responses"
              expect(srv.paths).toEqual(["/v1" + path])
            }))
          ))
      }
    }
  }
})

it.effect("test_post_user_agent_preserves_explicit_headers_and_uses_running_version", () =>
  Effect.forEach([null, "User-Agent", "user-agent", "USER-AGENT", "uSeR-aGeNt"], (header_name) =>
    temporary((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const received: Array<string | null> = []
        const seen: Array<Headers> = []
        const requests: Array<Dict> = []
        const server = yield* serve(async (request) => {
          received.push(request.headers.get("user-agent"))
          seen.push(request.headers)
          requests.push(await request.json() as Dict)
          return send_json(200, { ok: true })
        })
        const headers: Record<string, string> = { "Content-Type": "application/json", "X-Test-Header": "unchanged" }
        let expected = `freehand/${runtime.VERSION}`
        if (header_name) headers[header_name] = expected = "custom-client/1.0"
        const original_headers = { ...headers }
        const h = join(tmp_path, "session")
        const client = yield* fetch_client
        const agent = yield* runtime.Agent.make(h).pipe(Effect.provide(agent_layer(h, client)))
        agent.meta.version = "0.0.0"
        const body = { model: "fake", stream: false }
        const out = yield* providers._post(agent, `http://127.0.0.1:${server.port}`, headers, body, no_stream)
          .pipe(Effect.provideService(HttpClient.HttpClient, client))
        expect(out).toEqual({ ok: true })
        expect(received).toEqual([expected])
        expect(headers).toEqual(original_headers)
        expect(seen[0]!.get("x-test-header")).toBe("unchanged")
        expect(seen[0]!.get("content-type")).toBe("application/json")
        expect(requests).toEqual([body])
      }))
    )))

it.effect("test_post_user_agent_does_not_hide_unrelated_forbidden_errors", () =>
  temporary((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const agents: Array<string | null> = []
      const server = yield* serve((request) => {
        agents.push(request.headers.get("user-agent"))
        return send_json(403, { error: { message: "permission denied" } })
      })
      const h = join(tmp_path, "session")
      const client = yield* fetch_client
      const agent = yield* runtime.Agent.make(h).pipe(Effect.provide(agent_layer(h, client)))
      const exit = yield* providers._post(agent, `http://127.0.0.1:${server.port}`, {}, {}, no_stream)
        .pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
      const failure = error?._tag === "Fail" ? error.error : undefined
      expect(failure instanceof providers.HTTPStatusError).toBe(true)
      const status = failure as providers.HTTPStatusError
      expect(status.status).toBe(403)
      expect(status.body).toContain("permission denied")
      expect(agents).toEqual([OURS])
    }))
  ))

it.effect("test_mistral_hosted_deepseek_passes_strict_schema_and_tool_round_trip", () =>
  Effect.forEach(["none", "low"], (effort) =>
    temporary((tmp_path) => {
      const strict_reply = (body: Dict) => {
        if ("thinking" in body) {
          return ["error", 422, { detail: [{ type: "extra_forbidden", loc: ["body", "thinking"] }] }] as const
        }
        expect(body.reasoning_effort).toBe(effort)
        return { tool_calls: [["bash", { command: "echo freehand-check" }] as const] }
      }
      const srv = new FakeChat([strict_reply, { content: "ok" }])
      const urls: Array<string> = []
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          urls.push(url.href)
          return HttpClientResponse.fromWeb(request, srv.respond(request, url))
        })
      )
      const h = make_session(tmp_path, "https://api.mistral.ai/v1", {
        provider: "openai-chat",
        model: "deepseek-v4-1-flash-1017",
        reasoning_effort: effort
      })
      return Effect.gen(function*() {
        const agent = yield* runtime.Agent.make(h)
        expect(yield* agent.run()).toBe(0)
        expect(meta(h).finish_summary).toBe("ok")
        expect(urls).toEqual(Array(2).fill("https://api.mistral.ai/v1/chat/completions"))
        expect(srv.requests.length).toBe(2)
        expect(srv.requests.every((r) => !("thinking" in r) && r.reasoning_effort === effort)).toBe(true)
        const messages = srv.requests[1]!.messages as Array<Dict>
        const tool = messages.find((m) => m.role === "tool")!
        const call = (messages.find((m) => m.tool_calls)!.tool_calls as Array<Dict>)[0]!
        expect(tool.tool_call_id).toBe(call.id)
        expect(tool.content).toContain("freehand-check")
      }).pipe(Effect.provide(agent_layer(h, client)))
    })))

const gateway = () =>
  Effect.gen(function*() {
    const seen: Array<readonly [string, string, string]> = []
    const server = yield* serve(async (request) => {
      await request.arrayBuffer()
      const agent = request.headers.get("user-agent") ?? ""
      seen.push([request.method, new URL(request.url).pathname, agent])
      return refused_by_gateway(agent || null)
        ? new Response("error code: 1010", { status: 403 })
        : new Response('{"data": [{"id": "m1"}]}', { status: 200 })
    })
    return [`http://127.0.0.1:${server.port}`, seen] as const
  })

it.effect("test_model_list_and_sign_in_requests_pass_the_gateway_check", () =>
  Effect.scoped(Effect.gen(function*() {
    const [url, seen] = yield* gateway()
    const client = yield* fetch_client
    const listed = yield* auth.get_json(`${url}/v1/models`, "key").pipe(
      Effect.provideService(HttpClient.HttpClient, client)
    )
    expect(listed).toEqual({ data: [{ id: "m1" }] })
    const signed = yield* auth.post_form(`${url}/oauth/token`, { grant_type: "refresh_token" }).pipe(
      Effect.provideService(HttpClient.HttpClient, client)
    )
    expect(signed).toEqual({ data: [{ id: "m1" }] })
    expect(seen).toEqual([["GET", "/v1/models", OURS], ["POST", "/oauth/token", OURS]])
  })))

it.effect("test_standalone_auth_requests_pass_the_gateway_check", () =>
  Effect.scoped(Effect.gen(function*() {
    const [url, seen] = yield* gateway()
    const code = [
      `import * as BunHttpClient from "@effect/platform-bun/BunHttpClient"`,
      `import * as Effect from "effect/Effect"`,
      `import * as auth from ${JSON.stringify(join(RUNTIME, "auth.ts"))}`,
      `const url = process.env.GATEWAY ?? ""`,
      `await Effect.runPromise(Effect.gen(function*() {`,
      `  yield* auth.get_json(url + "/v1/models")`,
      `  yield* auth.post_form(url + "/oauth/token", {})`,
      `}).pipe(Effect.provide(BunHttpClient.layer)))`
    ].join("\n")
    const result = yield* Effect.promise(async () => {
      const child = Bun.spawn([process.execPath, "-e", code], {
        env: { PATH: process.env.PATH ?? "", GATEWAY: url },
        cwd: join(import.meta.dirname, ".."),
        stdout: "pipe",
        stderr: "pipe"
      })
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      return [exit, stderr] as const
    })
    expect(result[0], result[1]).toBe(0)
    expect(seen.map(([, , agent]) => agent)).toEqual([OURS, OURS])
  })))

it.effect("test_reasoning_check_sends_the_user_agent", () =>
  Effect.gen(function*() {
    const srv = new FakeResponses([[say("17:45")], [say("17:45")]])
    yield* cli.reasoning_round_trip("key", "m", srv.url + "/v1").pipe(
      Effect.provideService(HttpClient.HttpClient, srv.client)
    )
    expect(srv.headers.map((h) => h["user-agent"])).toEqual([OURS, OURS])
  }))
