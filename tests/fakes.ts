import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunPath from "@effect/platform-bun/BunPath"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Stdio from "effect/Stdio"
import { Agent } from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"

export const PKG = join(import.meta.dirname, "..", "src", "freehand")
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
