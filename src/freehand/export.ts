import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as PlatformError from "effect/PlatformError"
import { image_mime } from "./runtime/agent.ts"
import {
  decimal_int,
  type Dict,
  dumps,
  field,
  isDict,
  loads,
  path_join,
  py_eq,
  py_head,
  py_int,
  py_or,
  py_str,
  py_strip,
  truthy,
  utf8_decode
} from "./runtime/pycompat.ts"
import { splitlines } from "./session.ts"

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

const read_optional_text = (path: string): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFile(path).pipe(
      Effect.map((raw) => utf8_decode(raw)),
      Effect.orElseSucceed(() => null)
    )
  })

export const journal = (d: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(read_optional_text(path_join(d, "log/journal.jsonl")), (text) => {
    const out: Array<Dict> = []
    for (const raw of text === null ? [] : splitlines(text)) {
      try {
        const event = loads(raw)
        if (isDict(event)) out.push(event)
      } catch {
        continue
      }
    }
    return out
  })

const _args = (raw: string, known: Map<string, Dict>): Dict => {
  try {
    const args = loads(raw || "{}")
    return isDict(args) ? args : {}
  } catch {
    const found = known.get(raw)
    if (found !== undefined) return found
  }
  const m = /^\{"(\w+)": "/.exec(raw)
  if (m) {
    const body = raw.slice(m[0].length)
    for (let cut = 0; cut < 8; cut++) {
      try {
        return { [m[1]!]: loads('"' + body.slice(0, body.length - cut) + '"'), _partial: true }
      } catch {
        continue
      }
    }
  }
  return { _truncated: raw }
}

export const user_text = (text: string): string => {
  let out = text
  if (out.startsWith("<context>")) {
    const cut = out.indexOf("</context>")
    out = cut >= 0 ? out.slice(cut + "</context>".length) : ""
  }
  return py_strip(out)
}

export const OLD_TEXT_CUT = 4000

const _known_calls = (d: string): Effect.Effect<Map<string, Dict | string>, never, FileSystem.FileSystem> =>
  Effect.map(read_optional_text(path_join(d, "transcript.json")), (text) => {
    const out = new Map<string, Dict | string>()
    let data: unknown
    try {
      data = text === null ? null : loads(text)
    } catch {
      return out
    }
    const items = isDict(data) ? data.items : data
    for (const it of Array.isArray(items) ? items : []) {
      if (isDict(it) && it.role === "assistant" && Array.isArray(it.content)) {
        const said = it.content.map((c) => isDict(c) ? py_str(py_or(field(c, "text"), "")) : "").join("")
        if (Array.from(said).length > OLD_TEXT_CUT) out.set("text:" + py_head(said, OLD_TEXT_CUT), said)
      }
      if (isDict(it) && typeof it.arguments === "string") {
        let args: unknown
        try {
          args = loads(it.arguments)
        } catch {
          continue
        }
        if (isDict(args)) out.set(dumps(args).slice(0, 3000), args)
      }
    }
    return out
  })

const pick = (ev: Dict, keys: ReadonlyArray<string>): Dict => Object.fromEntries(keys.map((k) => [k, field(ev, k)]))

const _timeline = (d: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const out: Array<Dict> = []
    let pending: Dict | null = null
    const known = yield* _known_calls(d)
    const calls = new Map<string, Dict>()
    for (const [key, value] of known) if (isDict(value)) calls.set(key, value)
    for (const ev of yield* journal(d)) {
      const kind = field(ev, "kind")
      if ((kind === "user" || kind === "interrupt" || kind === "assistant" || kind === "rewind") && pending) {
        pending.stopped = kind === "interrupt"
        out.push(pending)
        pending = null
      }
      if (kind === "user") {
        const text = py_str(field(ev, "text", ""))
        if (truthy(field(ev, "context_only"))) {
          out.push({ kind: "shared", text })
        } else {
          out.push({
            kind: "user",
            text: user_text(text),
            queued: truthy(field(ev, "queued")),
            images: py_int(py_or(field(ev, "images"), 0)),
            ts: field(ev, "ts")
          })
        }
      } else if (kind === "assistant") {
        const text = py_str(field(ev, "text", ""))
        const cut = Array.from(text).length === OLD_TEXT_CUT
        const whole = cut ? known.get("text:" + text) : undefined
        out.push({
          kind: "assistant",
          text: typeof whole === "string" && whole ? whole : text,
          partial: cut && !(typeof whole === "string" && whole),
          ts: field(ev, "ts")
        })
      } else if (kind === "tool_call") {
        if (pending) out.push(pending)
        const args = _args(py_str(py_or(field(ev, "args"), "")), calls)
        if (field(ev, "tool") === "finish") {
          pending = null
          out.push({
            kind: "finish",
            summary: py_str(field(args, "summary", "")),
            partial: truthy(field(args, "_partial")),
            ts: field(ev, "ts")
          })
        } else {
          pending = { kind: py_str(field(ev, "tool")), args, result: null }
        }
      } else if (kind === "tool_result") {
        if (pending && py_eq(pending.kind, field(ev, "tool"))) {
          pending.result = ev
          out.push(pending)
          pending = null
        }
      } else if (kind === "transcript_edit") {
        out.push({
          kind: "edit",
          you: field(ev, "when") === "between turns",
          before: field(ev, "items_before"),
          after: field(ev, "items_after"),
          tokens_before: field(ev, "tokens_before"),
          tokens_after_est: field(ev, "tokens_after_est"),
          images_before: field(ev, "images_before"),
          images_after: field(ev, "images_after"),
          viewed: field(ev, "viewed")
        })
      } else if (kind === "compaction" || kind === "compaction_failed") {
        out.push({ kind, ...pick(ev, ["tokens_before", "estimated_tokens_after", "error", "archive"]) })
      } else if (kind === "interrupt") {
        out.push({ kind: "interrupt", ts: field(ev, "ts") })
      } else if (kind === "reasoning") {
        out.push({ kind: "reasoning", text: py_str(field(ev, "text", "")), ts: field(ev, "ts") })
      } else if (kind === "changes") {
        out.push({
          kind: "changes",
          files: py_or(field(ev, "files"), []),
          commit: field(ev, "commit"),
          to: field(ev, "to")
        })
      } else if (kind === "rewind") {
        out.push({ kind: "rewind", users: field(ev, "users") })
      } else if (kind === "refusal") {
        out.push({ kind: "refusal", details: field(ev, "details") })
      } else if (kind === "turn_end") {
        out.push({
          kind: "turn_end",
          status: field(ev, "status"),
          summary: field(ev, "summary", ""),
          ts: field(ev, "ts")
        })
      } else if (kind === "model_call") {
        out.push({ kind: "step", ...pick(ev, ["model", "input_tokens", "cached_tokens", "output_tokens"]) })
      }
    }
    if (pending) out.push(pending)
    return out
  })

export const timeline = (d: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(_timeline(d), (entries) => {
    const out: Array<Dict> = []
    for (const e of entries) {
      if (e.kind !== "rewind") {
        out.push(e)
        continue
      }
      const starts = out.flatMap((x, i) => x.kind === "user" && !truthy(field(x, "queued")) ? [i] : [])
      const n = py_int(py_or(field(e, "users"), 0))
      out.splice(n < starts.length ? starts[n]! : out.length)
    }
    return out
  })

export const bash_output = (entry: Dict): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const result = py_or(field(entry, "result"), {})
    const text = yield* read_optional_text(py_str(isDict(result) ? field(result, "output") : null))
    if (text === null) return ""
    const args = field(entry, "args")
    const command = isDict(args) ? field(args, "command") : null
    const prefix = typeof command === "string" ? `$ ${command}\n` : null
    if (prefix && text.startsWith(prefix)) return text.slice(prefix.length)
    const cut = text.indexOf("\n")
    return cut >= 0 ? text.slice(cut + 1) : text
  })

export const stored_images = (d: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const folder = path_join(d, "images")
    const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => [] as Array<string>))
    return names.sort().map((name) => path_join(folder, name))
  })
