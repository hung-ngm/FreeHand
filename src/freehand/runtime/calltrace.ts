import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { type Dict, dumps, float_, isDict, loads, path_join, pure_path, round_, utf8_encode } from "./pycompat.ts"

export const HOLE = "<items>"

const parent_of = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at < 0 ? "." : at === 0 ? "/" : path.slice(0, at)
}

const name_of = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export const trace_dir = (root: string): string => {
  const path = pure_path(root)
  const parent = parent_of(path)
  if (name_of(parent) === "sessions") return path_join(path_join(parent_of(parent), "trace"), name_of(path))
  return path_join(parent, `.${name_of(path)}.trace`)
}

const _json = (v: unknown): string => dumps(v, { ensure_ascii: false, separators: [",", ":"] })

const _sha = (data: Uint8Array): Effect.Effect<string, never, Digest.Digest> =>
  Effect.gen(function*() {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, data)
  })

export const mark_cache_points = (items: Array<Dict>, points: ReadonlyArray<number> | null): Array<Dict> => {
  if (!points || points.length === 0) return items
  const out = [...items]
  for (const i of points) {
    const content = [...(out[i]!.content as ReadonlyArray<Dict>)]
    content[content.length - 1] = { ...content.at(-1)!, cache_control: { type: "ephemeral" } }
    out[i] = { ...out[i]!, content }
  }
  return out
}

const append = (path: string, text: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFile(path, utf8_encode(text), { flag: "a" }).pipe(Effect.orDie)
  })

const text_lines = (path: string): Stream.Stream<string, never, FileSystem.FileSystem> =>
  Stream.unwrap(Effect.map(Effect.service(FileSystem.FileSystem), (fs) =>
    fs.stream(path).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.catch((error) => error.reason._tag === "NotFound" ? Stream.empty : Stream.die(error))
    )))

const _lines = (path: string): Stream.Stream<Dict, never, FileSystem.FileSystem> =>
  Stream.filterMap(text_lines(path), (line) => {
    try {
      const rec = loads(line)
      return isDict(rec) ? Result.succeed(rec) : Result.failVoid
    } catch {
      return Result.failVoid
    }
  })

export class Trace {
  readonly dir: string
  readonly blobs: string
  readonly requests: string
  readonly seen = new Set<string>()
  n = 0
  last: Array<string> = []
  readonly clock: Clock.Clock
  pending = ""

  constructor(directory: string, clock: Clock.Clock) {
    this.dir = directory
    this.blobs = path_join(directory, "blobs.jsonl")
    this.requests = path_join(directory, "requests.jsonl")
    this.clock = clock
  }

  static open(directory: string): Effect.Effect<Trace, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
      const trace = new Trace(directory, yield* Clock.Clock)
      yield* Stream.runForEach(text_lines(trace.blobs), (line) =>
        Effect.sync(() => {
          if (line.startsWith("{\"h\":\"")) trace.seen.add(line.slice(6, 70))
        }))
      yield* Stream.runForEach(_lines(trace.requests), (rec) =>
        Effect.sync(() => {
          if (rec.kind === "request") {
            trace.n = rec.n as number
            trace.last = [...trace.last.slice(0, rec.keep as number), ...(rec.add as Array<string>)]
          }
        }))
      return trace
    })
  }

  ts(): unknown {
    return float_(round_(this.clock.currentTimeMillisUnsafe() / 1000, 3))
  }

  put(value: unknown): Effect.Effect<string, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const text = _json(value)
      const h = yield* _sha(utf8_encode(text))
      if (!this.seen.has(h)) {
        yield* append(this.blobs, `{"h":"${h}","v":${text}}\n`)
        this.seen.add(h)
      }
      return h
    })
  }

  request(
    body: Dict,
    key: string,
    turn: number,
    cache_points: ReadonlyArray<number> | null = null
  ): Effect.Effect<number, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const items = (body[key] || []) as Array<Dict>
      const hs = yield* Effect.forEach(items, (item) => this.put(item))
      let keep = 0
      while (keep < Math.min(hs.length, this.last.length) && hs[keep] === this.last[keep]) keep += 1
      const marked = cache_points !== null && cache_points.length > 0
      const sent = marked ? { ...body, [key]: mark_cache_points(items, cache_points) } : body
      const raw = utf8_encode(dumps(sent))
      const sha = yield* _sha(raw)
      this.n += 1
      const frame: Dict = {}
      for (const [k, v] of Object.entries(body)) frame[k] = k === key ? HOLE : v
      yield* this._write({
        n: this.n,
        kind: "request",
        ts: this.ts(),
        turn,
        frame: yield* this.put(frame),
        key,
        keep,
        add: hs.slice(keep),
        items: hs.length,
        sha,
        bytes: raw.length,
        ...(marked ? { cache_points: [...cache_points] } : {})
      })
      this.last = hs
      return this.n
    })
  }

  response(n: number, ok: boolean, fields: Dict): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const rec: Dict = { n, kind: "response", ts: this.ts(), ok, ...fields }
      if (Array.isArray(fields.output)) rec.output = yield* Effect.forEach(fields.output, (item) => this.put(item))
      yield* this._write(rec)
    })
  }

  queue_note(n: number | null, kind: string, fields: Dict): void {
    this.pending += _json({ n, kind, ts: this.ts(), ...fields }) + "\n"
  }

  note(n: number | null, kind: string, fields: Dict): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.suspend(() => this._write({ n, kind, ts: this.ts(), ...fields }))
  }

  edit(
    turn: number,
    when: string,
    old: ReadonlyArray<Dict>,
    items: ReadonlyArray<Dict>
  ): Effect.Effect<void, never, FileSystem.FileSystem | Digest.Digest> {
    return Effect.gen({ self: this }, function*() {
      const before = yield* Effect.forEach(old, (item) => this.put(item))
      const after = yield* Effect.forEach(items, (item) => this.put(item))
      const [in_before, in_after] = [new Set(before), new Set(after)]
      yield* this._write({
        kind: "edit",
        ts: this.ts(),
        turn,
        when,
        removed: before.filter((h) => !in_after.has(h)),
        added: after.filter((h) => !in_before.has(h)),
        after
      })
    })
  }

  _write(rec: Dict): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.suspend(() => {
      const text = this.pending + _json(rec) + "\n"
      this.pending = ""
      return append(this.requests, text)
    })
  }
}

export class Reader {
  readonly blobs = new Map<string, unknown>()
  readonly requests = new Map<number, Dict>()
  readonly responses = new Map<number, Array<Dict>>()
  readonly edits: Array<Dict> = []
  readonly notes: Array<Dict> = []

  static open(directory: string): Effect.Effect<Reader, never, FileSystem.FileSystem> {
    return Effect.gen(function*() {
      const reader = new Reader()
      yield* Stream.runForEach(_lines(path_join(directory, "blobs.jsonl")), (rec) =>
        Effect.sync(() => reader.blobs.set(rec.h as string, rec.v)))
      let last: Array<string> = []
      yield* Stream.runForEach(_lines(path_join(directory, "requests.jsonl")), (rec) =>
        Effect.sync(() => {
          if (rec.kind === "request") {
            rec.list = last = [...last.slice(0, rec.keep as number), ...(rec.add as Array<string>)]
            reader.requests.set(rec.n as number, rec)
          } else if (rec.kind === "edit") {
            reader.edits.push(rec)
          } else if (rec.kind === "response") {
            const n = rec.n as number
            reader.responses.set(n, [...(reader.responses.get(n) ?? []), rec])
          } else {
            reader.notes.push(rec)
          }
        }))
      return reader
    })
  }

  body(n: number): Dict {
    const rec = this.requests.get(n)!
    const frame: Dict = { ...(this.blobs.get(rec.frame as string) as Dict) }
    const items = (rec.list as Array<string>).map((h) => this.blobs.get(h) as Dict)
    frame[rec.key as string] = mark_cache_points(items, (rec.cache_points ?? null) as Array<number> | null)
    return frame
  }

  check(n: number): Effect.Effect<boolean, never, Digest.Digest> {
    return Effect.map(_sha(utf8_encode(dumps(this.body(n)))), (sha) => sha === this.requests.get(n)!.sha)
  }

  output(n: number): Array<unknown> | null {
    for (const rec of this.responses.get(n) ?? []) {
      if (rec.ok && Array.isArray(rec.output)) return rec.output.map((h: string) => this.blobs.get(h))
    }
    return null
  }
}
