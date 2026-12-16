import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as PlatformError from "effect/PlatformError"
import { image_mime } from "./runtime/agent.ts"
import { decimal_int, path_join } from "./runtime/pycompat.ts"

const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp"
}

const stem = (name: string): string => {
  const dot = name.lastIndexOf(".")
  return dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name
}

export const store_image = (
  d: string,
  data: Uint8Array
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const folder = path_join(d, "images")
    yield* fs.makeDirectory(folder, { recursive: true })
    const ext = EXTENSIONS[image_mime(data)] ?? ".bin"
    const numbers = (yield* fs.readDirectory(folder)).map((name) => decimal_int(stem(name)))
    let number = numbers.reduce<bigint>((most, n) => (n !== null && n > most ? n : most), 0n) + 1n
    while (true) {
      const path = path_join(folder, `${String(number).padStart(4, "0")}${ext}`)
      const written = yield* fs.writeFile(path, data, { flag: "wx" }).pipe(
        Effect.as(true),
        Effect.catch((error) => error.reason._tag === "AlreadyExists" ? Effect.succeed(false) : Effect.fail(error))
      )
      if (written) return path
      number += 1n
    }
  })
