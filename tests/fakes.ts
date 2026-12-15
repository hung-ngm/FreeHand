import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient"
import * as BunPath from "@effect/platform-bun/BunPath"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Stdio from "effect/Stdio"
import * as TestClock from "effect/testing/TestClock"
import { Agent } from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"

export const PKG = join(import.meta.dirname, "..", "src", "freehand")
export const FIXTURES = join(import.meta.dirname, "fixtures")
export const PROMPT = join(PKG, "prompt.md")
export const TEST_PRICING = { input: 1e-5, cached_input: 1e-6, output: 5e-5 }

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

export const meta = (h: string): Dict => JSON.parse(readFileSync(join(h, ".state", "meta.json"), "utf8"))

const inherited = (): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const name of ["PATH", "HOME"]) {
    const value = process.env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

export const agent_layer = (h: string, client: HttpClient.HttpClient, env: Record<string, string> = {}) =>
  Layer.mergeAll(
    BunFileSystem.layer,
    BunChildProcessSpawner.layer.pipe(Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))),
    Stdio.layerTest({}),
    Digest.layerWebCrypto,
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
): Effect.Effect<number> =>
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
