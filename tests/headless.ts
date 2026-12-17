import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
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
import * as Stream from "effect/Stream"
import * as cli from "../src/freehand/cli.ts"
import type { SessionBusy } from "../src/freehand/runtime/agent.ts"
import { utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"
import * as session from "../src/freehand/session.ts"
import { FakeResponses, inherited } from "./fakes.ts"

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
