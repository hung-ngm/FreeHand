import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient"
import * as BunPath from "@effect/platform-bun/BunPath"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as cli from "../src/freehand/cli.ts"
import { Agent, type SessionBusy } from "../src/freehand/runtime/agent.ts"
import { type Dict, dumps, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import * as session from "../src/freehand/session.ts"

export const PKG = join(import.meta.dirname, "..", "src", "freehand")
export const FIXTURES = join(import.meta.dirname, "fixtures")
export const PROMPT = join(PKG, "prompt.md")
export const TEST_PRICING = { input: 1e-5, cached_input: 1e-6, output: 5e-5 }

export const send_json = (status: number, payload: unknown, headers: Record<string, string> = {}): Response =>
  new Response(dumps(payload), { status, headers: { "Content-Type": "application/json", ...headers } })

export const stream_events = (resp: Dict): Array<Dict> => {
  const output = resp.output as Array<Dict>
  const events: Array<Dict> = [
    { type: "response.created", response: { id: resp.id, status: "in_progress", output: [] } }
  ]
  output.forEach((item, i) => {
    events.push({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress" } })
    if (item.type === "message") {
      for (const part of (item.content ?? []) as Array<Dict>) {
        events.push({ type: "response.output_text.delta", output_index: i, delta: part.text ?? "" })
      }
    }
    events.push({ type: "response.output_item.done", output_index: i, item })
  })
  events.push({ type: "response.completed", response: { ...resp, output: [] } })
  return events
}

export const send_sse = (events: ReadonlyArray<Dict>, content_type: string | null = "text/event-stream"): Response =>
  new Response(utf8_encode(events.map((ev) => `event: ${String(ev.type)}\ndata: ${dumps(ev)}\n\n`).join("")), {
    status: 200,
    headers: content_type === null ? {} : { "Content-Type": content_type }
  })

type ResponsesEntry = ReadonlyArray<Dict> | ((body: Dict) => ReadonlyArray<Dict>)

export class FakeResponses {
  readonly url = "http://127.0.0.1:9"
  readonly requests: Array<Dict> = []
  readonly raw_bodies: Array<Uint8Array> = []
  readonly paths: Array<string> = []
  readonly headers: Array<Record<string, string>> = []
  readonly script: ReadonlyArray<ResponsesEntry>
  readonly client: HttpClient.HttpClient

  constructor(script: ReadonlyArray<ResponsesEntry>) {
    this.script = script
    this.client = HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, this.respond(request, url)))
    )
  }

  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response {
    const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
    this.raw_bodies.push(raw)
    const body = JSON.parse(new TextDecoder().decode(raw)) as Dict
    this.requests.push(body)
    this.paths.push(url.pathname + url.search)
    this.headers.push({ ...request.headers })
    const k = this.requests.length - 1
    const entry = this.script[k]
    const output = entry === undefined ? [say("script exhausted")] : typeof entry === "function" ? entry(body) : entry
    const resp = {
      id: `resp${k}`,
      status: "completed",
      model: "fake",
      output: [{ type: "reasoning", id: `rs${k}`, summary: [], encrypted_content: `enc${k}` }, ...output],
      usage: {
        input_tokens: 1000 + k,
        input_tokens_details: { cached_tokens: 900 },
        output_tokens: 50,
        output_tokens_details: { reasoning_tokens: 20 }
      }
    }
    return body.stream ? send_sse(stream_events(resp)) : send_json(200, resp)
  }
}

interface FakeAuthOptions {
  readonly scope?: string
  readonly rotate_refresh_tokens?: boolean
}

export class FakeAuth {
  readonly url = "http://127.0.0.1:8"
  readonly forms: Array<Record<string, string>> = []
  readonly revoked: Array<Record<string, string>> = []
  readonly client_id = "oaiapp_test"
  readonly scope: string
  readonly rotate_refresh_tokens: boolean
  readonly client: HttpClient.HttpClient
  refresh_error: string | null = null
  issued = 0
  valid_refresh = "refresh-0"

  constructor(options: FakeAuthOptions = {}) {
    this.scope = options.scope ?? "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
    this.rotate_refresh_tokens = options.rotate_refresh_tokens ?? false
    this.client = HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, this.respond(request, url)))
    )
  }

  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response {
    if (request.method === "GET") {
      if (url.pathname === "/.well-known/openid-configuration") {
        return send_json(200, { revocation_endpoint: this.url + "/oauth/revoke" })
      }
      if (url.pathname === "/v1/models") {
        return send_json(200, {
          models: [
            { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
            { slug: "internal-x", display_name: "X", visibility: "hide" }
          ]
        })
      }
      return send_json(404, { error: "not found" })
    }
    const raw = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
    const form = Object.fromEntries(new URLSearchParams(new TextDecoder().decode(raw)))
    if (url.pathname === "/oauth/revoke") {
      this.revoked.push(form)
      return new Response(null, { status: 200 })
    }
    this.forms.push(form)
    if (form.grant_type === "refresh_token" && this.refresh_error !== null) {
      return send_json(400, { error: this.refresh_error })
    }
    const reused = this.rotate_refresh_tokens && form.refresh_token !== this.valid_refresh
    if (form.grant_type === "refresh_token" && reused) {
      return send_json(400, { error: "refresh_token_reused" })
    }
    this.issued += 1
    if (this.rotate_refresh_tokens) this.valid_refresh = `refresh-${this.issued}`
    return send_json(200, {
      access_token: `access-${this.issued}`,
      refresh_token: `refresh-${this.issued}`,
      token_type: "Bearer",
      expires_in: 3600,
      scope: this.scope
    })
  }
}

interface SignedIn {
  readonly access?: string
  readonly expires_in?: number
  readonly client_id?: string
  readonly plan?: boolean
}

export const signed_in_store = (home: string, options: SignedIn = {}): Effect.Effect<string> =>
  Effect.map(Clock.currentTimeMillis, (millis) => {
    const plan = options.plan ?? true
    const record = {
      subject: "user-1",
      email: "dev@example.com",
      client_id: options.client_id ?? "oaiapp_test",
      access_token: options.access ?? "access-0",
      refresh_token: "refresh-0",
      expires_at: millis / 1000 + (options.expires_in ?? 3600),
      plan_usage: plan,
      scopes: plan ? ["chatgpt.tokens.use.direct"] : []
    }
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "auth.json"), JSON.stringify({ active: "user-1", accounts: { "user-1": record } }))
    return join(home, "auth.json")
  })

interface Served {
  readonly url: string
  respond(request: HttpClientRequest.HttpClientRequest, url: URL): Response
}

export const serving = (...fakes: ReadonlyArray<Served>): HttpClient.HttpClient =>
  HttpClient.make((request, url) =>
    Effect.sync(() => {
      const fake = fakes.find((candidate) => new URL(candidate.url).origin === url.origin) ?? fakes.at(-1)!
      return HttpClientResponse.fromWeb(request, fake.respond(request, url))
    })
  )

export const call = (name: string, k: number, args: Dict): Dict => ({
  type: "function_call",
  id: `fc_${name}_${k}`,
  call_id: `call_${name}_${k}`,
  name,
  arguments: dumps(args)
})

export const say = (text: string): Dict => ({
  type: "message",
  id: "msg1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }]
})

export const make_session = (tmp_path: string, url: string, config: Dict = {}): string => {
  const h = join(tmp_path, "session")
  const work = join(tmp_path, "work")
  mkdirSync(work, { recursive: true })
  mkdirSync(h, { recursive: true })
  copyFileSync(PROMPT, join(h, "prompt.md"))
  writeFileSync(join(h, "task.md"), "Create hello.txt containing hello.\n")
  const cfg: Dict = {
    api_base: url,
    model: "fake",
    workdir: work,
    bash_timeout_s: 20,
    api_key_env: null,
    pricing_per_token: TEST_PRICING,
    ...config
  }
  writeFileSync(join(h, "config.json"), JSON.stringify(cfg))
  return h
}

export const expected_prompt = (h: string, image_part = "an input_image part"): string =>
  readFileSync(PROMPT, "utf8").replaceAll("{transcript_path}", join(h, "transcript.json")).replaceAll(
    "{image_part}",
    image_part
  )

export const transcript = (h: string): Array<Dict> =>
  JSON.parse(readFileSync(join(h, "transcript.json"), "utf8")).items

export const developer_texts = (items: ReadonlyArray<Dict>): Array<string> =>
  items.filter((i) => i.role === "developer").flatMap((i) =>
    (i.content as Array<Dict>).map((c) => (c.text ?? "") as string)
  )

export const meta = (h: string): Dict => JSON.parse(readFileSync(join(h, ".state", "meta.json"), "utf8"))

const inherited = (): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const name of ["PATH", "HOME"]) {
    const value = process.env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

export const agent_layer = (
  h: string,
  client: HttpClient.HttpClient,
  env: Record<string, string> = {},
  dialer: Layer.Layer<wsclient.Dialer> = wsclient.layer
) =>
  Layer.mergeAll(
    BunFileSystem.layer,
    BunChildProcessSpawner.layer.pipe(Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))),
    Stdio.layerTest({}),
    Digest.layerWebCrypto,
    dialer,
    Layer.succeed(HttpClient.HttpClient, client),
    ConfigProvider.layer(ConfigProvider.fromEnv({
      env: { ...inherited(), FREEHAND_HOME: join(h, "..", "home"), USER: "tester", ...env },
      preserveEmptyStrings: true
    }))
  )

export const run_agent = (
  h: string,
  client: HttpClient.HttpClient,
  env: Record<string, string> = {}
): Effect.Effect<number, SessionBusy> =>
  Effect.flatMap(Agent.make(h), (agent) => agent.run()).pipe(
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(agent_layer(h, client, env))
  )

let requests_in_flight = 0

const counted_fetch = (async (...[input, init]: Parameters<typeof fetch>) => {
  requests_in_flight += 1
  let open = true
  const finish = () => {
    if (open) requests_in_flight -= 1
    open = false
  }
  try {
    const response = await fetch(input, init)
    if (response.body === null) {
      finish()
      return response
    }
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read()
          if (done) {
            finish()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          finish()
          controller.error(error)
        }
      },
      cancel: (reason) => {
        finish()
        return reader.cancel(reason)
      }
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  } catch (error) {
    finish()
    throw error
  }
}) as typeof fetch

export const fetch_client: Effect.Effect<HttpClient.HttpClient> = Effect.service(HttpClient.HttpClient).pipe(
  Effect.provide(BunHttpClient.layer),
  Effect.map((client) =>
    HttpClient.transformResponse(client, Effect.provideService(BunHttpClient.Fetch, counted_fetch))
  )
)

export const serve = (fetch: (request: Request) => Response | Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })),
    (server) => Effect.promise(() => server.stop(true))
  )

export const alive = (pid: number): boolean => {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z")
  } catch {
    return false
  }
}

export const group_alive = (pgid: number): boolean =>
  execFileSync("ps", ["-e", "-o", "pgid=,stat="], { encoding: "utf8" }).split("\n").some((line) => {
    const [group, stat] = line.trim().split(/\s+/)
    return Number(group) === pgid && stat !== undefined && !stat.startsWith("Z")
  })

export const until = (ready: () => boolean): Effect.Effect<void> =>
  Effect.gen(function*() {
    while (!ready()) yield* Effect.yieldNow
  })

export const clocked = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<readonly [Exit.Exit<A, E>, Array<number>], never, R> =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(effect)
      const waits: Array<number> = []
      while (true) {
        const exit = fiber.pollUnsafe()
        if (exit !== undefined) return [exit, waits] as const
        const { sleeps, timestamp } = clock.stateUnsafe()
        if (sleeps.length === 0 || requests_in_flight > 0) {
          yield* Effect.yieldNow
          continue
        }
        const deadline = sleeps[0]![0]
        waits.push((deadline - timestamp) / 1000)
        yield* clock.setTime(deadline)
      }
    })
  )

const TIMES = /("(?:ts|t0)":\s*)-?\d[\d.eE+-]*/g
const DURATIONS = /("(?:elapsed_s|latency_s|duration_s|model_latency_s)":\s*)-?\d[\d.eE+-]*/g
const TOOL_SECONDS = /(\[exit -?\d+, )\d+\.\ds\]/g
const SAVED = { "transcript.json": "transcript.json", "journal.jsonl": join("log", "journal.jsonl") }

export const saved = (h: string, tmp_path: string): Record<string, string> => {
  const literals = [realpathSync(tmp_path), tmp_path].sort((a, b) => b.length - a.length)
  const normalise = (text: string) =>
    literals.reduce((out, literal) => out.replaceAll(literal, "<tmp>"), text).replace(TIMES, "$1<time>")
      .replace(DURATIONS, "$1<duration>").replace(TOOL_SECONDS, "$1<seconds>s]")
  return Object.fromEntries(
    Object.entries(SAVED).map(([name, path]) => [name, normalise(readFileSync(join(h, path), "utf8"))])
  )
}

export const interrupt_fixture = (name: string): Record<string, string> =>
  Object.fromEntries(
    Object.keys(SAVED).map((file) => [file, readFileSync(join(FIXTURES, "interrupt", name, file), "utf8")])
  )

export const in_tmp = <A, E, R>(use: (tmp_path: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "freehand-")))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

export const freehand_home = (tmp_path: string): string => join(tmp_path, "freehand-home")

export const cli_layer = (
  tmp_path: string,
  client: HttpClient.HttpClient = new FakeResponses([]).client,
  env: Record<string, string> = {},
  stdin = ""
) =>
  Layer.mergeAll(
    BunFileSystem.layer,
    BunChildProcessSpawner.layer.pipe(Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))),
    Stdio.layerTest({ stdin: Stream.make(utf8_encode(stdin)) }),
    Digest.layerWebCrypto,
    wsclient.layer,
    Layer.succeed(HttpClient.HttpClient, client),
    ConfigProvider.layer(ConfigProvider.fromEnv({
      env: { ...inherited(), FREEHAND_HOME: freehand_home(tmp_path), USER: "tester", ...env },
      preserveEmptyStrings: true
    }))
  )

export interface Ran {
  readonly rc: number
  readonly out: string
  readonly err: string
}

export const run_cli = (
  argv: ReadonlyArray<string>,
  cwd: string
): Effect.Effect<Ran, SessionBusy, cli.Services> =>
  Effect.suspend(() => {
    let out = ""
    let err = ""
    const output = cli.Output((text) => {
      out += text
    }, (text) => {
      err += text
    })
    return cli.main(output, argv).pipe(
      Effect.map((rc) => ({ rc, out, err })),
      Effect.provideService(session.Cwd, cwd),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false)
    )
  })
