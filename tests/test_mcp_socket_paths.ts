import { expect, it } from "@effect/vitest"
import { dirname } from "node:path"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as mcp from "../src/freehand/mcp.ts"

const layer = (env: Record<string, string>) =>
  Layer.merge(
    FileSystem.layerNoop({ makeDirectory: () => Effect.void }),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env }))
  )

it.effect("test_unicode_home_uses_the_short_socket_fallback", () =>
  Effect.gen(function*() {
    const path = yield* mcp._socket_path("server", { command: "fake" })
    expect(dirname(path)).toBe("/tmp")
    expect(Buffer.byteLength(path)).toBeLessThanOrEqual(96)
  }).pipe(Effect.provide(layer({ FREEHAND_HOME: "/home/" + "用".repeat(30), TMPDIR: "/tmp" }))))

it.effect("test_short_ascii_home_keeps_its_private_socket_directory", () =>
  Effect.gen(function*() {
    const path = yield* mcp._socket_path("server", { command: "fake" })
    expect(dirname(path)).toBe("/home/test/.freehand/mcp")
  }).pipe(Effect.provide(layer({ FREEHAND_HOME: "/home/test/.freehand" }))))
