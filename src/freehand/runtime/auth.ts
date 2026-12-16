import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import { field, getenv, isDict, loads, path_join, pure_path, py_or, user_home } from "./pycompat.ts"

export const USAGE_URL = "https://chatgpt.com/settings/usage"

const _PRIVATE_HOMES = new Set<string>()

export const home: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const configured = yield* getenv("FREEHAND_HOME")
  const path = pure_path(configured || path_join(pure_path(yield* user_home), ".freehand"))
  if (!_PRIVATE_HOMES.has(path)) {
    _PRIVATE_HOMES.add(path)
    const fs = yield* FileSystem.FileSystem
    yield* Effect.ignore(Effect.gen(function*() {
      yield* fs.makeDirectory(path, { recursive: true, mode: 0o700 })
      const info = yield* fs.stat(path)
      if (info.mode & 0o077 && Option.getOrUndefined(info.uid) === process.getuid?.()) yield* fs.chmod(path, 0o700)
    }))
  }
  return path
})

export const error_code = (body: string): unknown => {
  let data: unknown
  try {
    data = loads(body)
  } catch {
    return null
  }
  if (!isDict(data)) return null
  const err = field(data, "error")
  if (isDict(err)) return py_or(field(err, "code"), field(err, "type"))
  return typeof err === "string" ? err : field(data, "code")
}
