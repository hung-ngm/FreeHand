import type * as FileSystem from "effect/FileSystem"
import * as Effect from "effect/Effect"
import { type Dict, isDict, py_float, py_strip } from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const EVENTS = ["on_session_start", "pre_bash", "post_bash", "post_turn"] as const
export const DEFAULT_TIMEOUT_S = 15.0
export const MAX_TIMEOUT_S = 120.0

export const configured = (event: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const raw = settings.hooks
    if (!isDict(raw)) return []
    let entries = raw[event]
    if (typeof entries === "string" || isDict(entries)) entries = [entries]
    if (!Array.isArray(entries)) return []
    const out: Array<Dict> = []
    for (const item of entries) {
      if (typeof item === "string" && py_strip(item)) {
        out.push({ command: py_strip(item), timeout_s: DEFAULT_TIMEOUT_S })
      } else if (isDict(item) && typeof item.command === "string" && py_strip(item.command)) {
        let t: number
        try {
          t = Math.max(1.0, Math.min(py_float(Object.hasOwn(item, "timeout_s") ? item.timeout_s : DEFAULT_TIMEOUT_S),
            MAX_TIMEOUT_S))
        } catch {
          t = DEFAULT_TIMEOUT_S
        }
        out.push({ command: py_strip(item.command), timeout_s: t })
      }
    }
    return out
  })
