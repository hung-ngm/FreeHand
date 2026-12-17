import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import { base_model, cached_pricing, PRICING } from "./runtime/agent.ts"
import {
  type Dict,
  field,
  format_fixed,
  group_thousands,
  isDict,
  path_join,
  py_float,
  py_int,
  py_str,
  truthy,
  user_home,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export class Totals {
  sessions = new Set<string>()
  calls = 0
  input = 0
  cached = 0
  written = 0
  output = 0
  cost = 0.0
  unpriced = 0

  add(
    sid: string,
    model: unknown,
    calls: number,
    inp: number,
    cached: number,
    written: number,
    out: number,
    cost: number | null = null
  ): Effect.Effect<void, never, FileSystem.FileSystem> {
    return Effect.gen({ self: this }, function*() {
      this.sessions.add(sid)
      this.calls += calls
      this.input += inp
      this.cached += cached
      this.written += written
      this.output += out
      const priced = cost ?? (yield* estimate(model, inp, cached, written, out))
      if (priced === null) this.unpriced += inp
      else this.cost += priced
    })
  }
}

export const estimate = (
  model: unknown,
  inp: number,
  cached: number,
  written: number,
  out: number
): Effect.Effect<number | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const name = py_str(model || "")
    const pr = PRICING[name] ?? PRICING[base_model(name)] ?? (yield* cached_pricing(name))
    if (!pr) return null
    const plain = Math.max(inp - cached - written, 0)
    const price = (key: string) => py_float(pr[key])
    return plain * price("input") + cached * price("cached_input") +
      written * (Object.hasOwn(pr, "cache_write") ? price("cache_write") : price("input")) + out * price("output")
  })

const _lines = (path: string): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const raw = yield* Effect.option(fs.readFile(path))
    if (Option.isNone(raw)) return []
    const out: Array<Dict> = []
    for (const line of utf8_decode(raw.value, "replace").split("\n")) {
      try {
        const value = JSON.parse(line)
        if (value !== null && typeof value === "object") out.push(value as Dict)
      } catch {
        continue
      }
    }
    return out
  })

const get = (d: unknown, key: string): unknown => isDict(d) ? d[key] : undefined
const int_or_zero = (value: unknown): number => py_int(value || 0)
const tally = (by: Map<string, Totals>, key: string): Totals => {
  let t = by.get(key)
  if (!t) {
    t = new Totals()
    by.set(key, t)
  }
  return t
}

const mtime = (path: string): Effect.Effect<number | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    if (Option.isNone(info)) return null
    return (Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0) / 1000
  })

const is_dir = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    return Option.isSome(info) && info.value.type === "Directory"
  })

const list = (path: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(path).pipe(Effect.orElseSucceed(() => [])))

const stem = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(0, dot) : name
}

export const freehand = (since: number, by: Map<string, Totals>): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    for (const s of yield* session.all_sessions) {
      if (py_float(s.updated) < since) continue
      const m = isDict(s.meta) ? s.meta : {}
      let model: unknown = null
      const raw = yield* Effect.option(fs.readFileString(path_join(py_str(s.path), "config.json")))
      if (Option.isSome(raw)) {
        try {
          model = get(JSON.parse(raw.value), "model") ?? null
        } catch {
          model = null
        }
      }
      const cost = (Object.hasOwn(m, "cost_known") ? truthy(m.cost_known) : true) ? py_float(m.cost_usd || 0) : null
      yield* tally(by, `Freehand|${py_str(model)}`).add(
        py_str(s.id),
        model,
        int_or_zero(field(m, "model_calls")),
        int_or_zero(field(m, "input_tokens")),
        int_or_zero(field(m, "cached_tokens")),
        int_or_zero(field(m, "cache_write_tokens")),
        int_or_zero(field(m, "output_tokens")),
        cost
      )
    }
  })

const rollouts = (root: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const found: Array<string> = []
    const walk = (dir: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
      Effect.gen(function*() {
        for (const name of yield* list(dir)) {
          const path = path_join(dir, name)
          if (yield* is_dir(path)) yield* walk(path)
          else if (name.startsWith("rollout-") && name.endsWith(".jsonl")) found.push(path)
        }
      })
    yield* walk(root)
    return found
  })

export const codex = (
  since: number,
  by: Map<string, Totals>,
  root: string | null = null
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const top = root ?? path_join(path_join(yield* user_home, ".codex"), "sessions")
    if (!(yield* is_dir(top))) return
    for (const path of yield* rollouts(top)) {
      if (((yield* mtime(path)) ?? 0) < since) continue
      let model: unknown = null
      let total: unknown = null
      let calls = 0
      for (const ev of yield* _lines(path)) {
        const payload = get(ev, "payload") || {}
        if (ev.type === "turn_context" && truthy(get(payload, "model"))) model = get(payload, "model")
        else if (ev.type === "event_msg" && get(payload, "type") === "token_count" && truthy(get(payload, "info"))) {
          calls += 1
          total = get(get(payload, "info"), "total_token_usage") || total
        }
      }
      if (truthy(total)) {
        yield* tally(by, `Codex|${py_str(model)}`).add(
          stem(path),
          model,
          calls,
          int_or_zero(get(total, "input_tokens")),
          int_or_zero(get(total, "cached_input_tokens")),
          int_or_zero(get(total, "cache_write_input_tokens")),
          int_or_zero(get(total, "output_tokens"))
        )
      }
    }
  })

export const claude_code = (
  since: number,
  by: Map<string, Totals>,
  root: string | null = null
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const top = root ?? path_join(path_join(yield* user_home, ".claude"), "projects")
    if (!(yield* is_dir(top))) return
    for (const project of yield* list(top)) {
      const folder = path_join(top, project)
      if (!(yield* is_dir(folder))) continue
      for (const name of yield* list(folder)) {
        const path = path_join(folder, name)
        if (!name.endsWith(".jsonl") || (yield* is_dir(path))) continue
        if (((yield* mtime(path)) ?? 0) < since) continue
        const seen = new Set<string>()
        for (const ev of yield* _lines(path)) {
          const msg = get(ev, "message") || {}
          const u = get(msg, "usage")
          if (ev.type !== "assistant" || !truthy(u)) continue
          const key = JSON.stringify([get(msg, "id") ?? null, get(ev, "requestId") ?? null])
          if (seen.has(key)) continue
          seen.add(key)
          const read = int_or_zero(get(u, "cache_read_input_tokens"))
          const written = int_or_zero(get(u, "cache_creation_input_tokens"))
          const model = get(msg, "model") ?? null
          yield* tally(by, `Claude Code|${py_str(model)}`).add(
            stem(path),
            model,
            1,
            int_or_zero(get(u, "input_tokens")) + read + written,
            read,
            written,
            int_or_zero(get(u, "output_tokens"))
          )
        }
      }
    }
  })

export const collect = (days: number): Effect.Effect<Map<string, Totals>, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const since = (yield* Clock.currentTimeMillis) / 1000 - days * 86400
    const by = new Map<string, Totals>()
    yield* freehand(since, by)
    yield* codex(since, by)
    yield* claude_code(since, by)
    return by
  })

const money = (x: number): string => {
  const text = format_fixed(x, 2)
  const [whole, frac] = text.split(".")
  const negative = whole!.startsWith("-")
  return (negative ? "-" : "") + group_thousands(BigInt(whole!.replace("-", ""))) + "." + frac
}

export const report = (by: ReadonlyMap<string, Totals>, by_model: boolean): Array<string> => {
  const groups = new Map<string, Totals>()
  for (const [key, t] of by) {
    const bar = key.indexOf("|")
    const tool = key.slice(0, bar)
    const model = key.slice(bar + 1)
    const name = by_model ? `${tool} · ${model}` : tool
    const g = groups.get(name) ?? new Totals()
    groups.set(name, g)
    for (const sid of t.sessions) g.sessions.add(sid)
    g.calls += t.calls
    g.input += t.input
    g.cached += t.cached
    g.written += t.written
    g.output += t.output
    g.cost += t.cost
    g.unpriced += t.unpriced
  }
  const width = Math.max(...[...groups.keys()].map((n) => [...n].length), 8)
  const left = (text: string) => text + " ".repeat(Math.max(0, width - [...text].length))
  const right = (text: string, n: number) => " ".repeat(Math.max(0, n - [...text].length)) + text
  const rows = [`${left("")}  sessions   calls     input  cached    output  est. cost at API prices`]
  const sorted = [...groups.entries()].map((e, i) => [e, i] as const)
    .sort(([[, a], i], [[, b], j]) => b.input - a.input || i - j)
  for (const [[name, g]] of sorted) {
    const cached = g.input ? `${format_fixed(100 * g.cached / g.input, 0)}%` : "-"
    const cost = `$${money(g.cost)}` + (g.unpriced ? " + unpriced" : "")
    rows.push(`${left(name)}  ${right(String(g.sessions.size), 8)}  ${right(String(g.calls), 6)}  ` +
      `${right(format_fixed(g.input / 1e6, 2), 7)}M  ${right(cached, 6)}  ` +
      `${right(format_fixed(g.output / 1e6, 3), 7)}M  ${cost}`)
  }
  return rows
}
