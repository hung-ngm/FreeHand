import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as PlatformError from "effect/PlatformError"
import * as Clock from "effect/Clock"
import MarkdownIt from "markdown-it"
import { image_mime, VERSION } from "./runtime/agent.ts"
import {
  decimal_int,
  type Dict,
  dumps,
  format_fixed,
  group_thousands,
  field,
  isDict,
  loads,
  path_join,
  py_eq,
  py_float,
  pure_path,
  py_head,
  py_int,
  py_or,
  py_str,
  py_strip,
  truthy,
  utf8_decode
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import { splitlines } from "./session.ts"
import * as ui from "./ui.ts"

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

export const _args = (raw: string, known: Map<string, Dict>): Dict => {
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

export const _known_calls = (d: string): Effect.Effect<Map<string, Dict | string>, never, FileSystem.FileSystem> =>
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

export const MAX_OUTPUT_LINES = 400

export const CSS = `
:root { --bg:#ffffff; --fg:#1f2328; --dim:#6e7781; --card:#f6f8fa; --line:#d8dee4; --accent:#0e8a7e; --ok:#1a7f37;
  --err:#cf222e; --add:#dafbe1; --del:#ffebe9; --code:#eff1f3; --you:#eef6f5; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --dim:#8b949e; --card:#161b22; --line:#30363d;
  --accent:#4fd1c5; --ok:#4eba65; --err:#ff6b6b; --add:#12301d; --del:#3d1a20; --code:#1f242c; --you:#122624; } }
${"*"} { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",
  Helvetica,Arial,sans-serif; }
main { max-width:880px; margin:0 auto; padding:40px 20px 80px; }
header h1 { font-size:24px; line-height:1.3; margin:0 0 8px; }
.meta { color:var(--dim); font-size:13px; }
.stats { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 32px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:6px 12px; font-size:13px; }
.stat b { display:block; font-size:16px; }
.entry { margin:18px 0; }
.you { background:var(--you); border-left:3px solid var(--accent); border-radius:6px; padding:10px 14px;
  white-space:pre-wrap; overflow-wrap:anywhere; }
.label { font-size:12px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; margin-bottom:4px; }
.reply > :first-child { margin-top:0; } .reply > :last-child { margin-bottom:0; }
.reply pre, pre.out { background:var(--code); border-radius:6px; padding:10px 12px; overflow-x:auto; font-size:13px;
  line-height:1.45; }
code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:.92em; }
.reply :not(pre) > code { background:var(--code); padding:1px 5px; border-radius:4px; }
.reply table { border-collapse:collapse; } .reply td, .reply th { border:1px solid var(--line); padding:4px 10px; }
details.tool { border:1px solid var(--line); border-radius:8px; background:var(--card); }
details.tool > summary { cursor:pointer; padding:8px 12px; list-style:none; display:flex; gap:8px; align-items:baseline;
  font-size:14px; }
details.tool > summary::-webkit-details-marker { display:none; }
details.tool[open] > summary { border-bottom:1px solid var(--line); }
.dot { color:var(--ok); } .bad .dot { color:var(--err); }
.name { font-weight:600; } .arg { font-family:ui-monospace,Menlo,monospace; font-size:13px; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; } .side { color:var(--dim); font-size:12px; white-space:nowrap; }
details.tool .body { padding:4px 12px 12px; }
pre.out { margin:8px 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.diff { font-family:ui-monospace,Menlo,monospace; font-size:13px; line-height:1.45; overflow-x:auto; margin-top:8px; }
.diff div { white-space:pre; padding:0 8px; } .diff .a { background:var(--add); } .diff .d { background:var(--del); }
.diff .f { color:var(--dim); padding-top:6px; }
.note { color:var(--dim); font-size:13px; text-align:center; margin:22px 0; }
.note::before, .note::after { content:"—"; margin:0 8px; color:var(--line); }
.done { border-left:3px solid var(--ok); padding:2px 14px; }
img.att { max-width:100%; border-radius:6px; border:1px solid var(--line); margin-top:8px; display:block; }
footer { color:var(--dim); font-size:12px; margin-top:48px; text-align:center; }
`

export const html_escape = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")

let markdown: MarkdownIt | null = null

export const _md = (text: string): string =>
  (markdown ??= new MarkdownIt("commonmark", { html: false, linkify: false }).enable("table").enable("strikethrough"))
    .render(text)

const _b64 = (data: Uint8Array): string => {
  let out = ""
  for (let i = 0; i < data.length; i += 0x8000) out += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(out)
}

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

export const _img = (path: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const data = yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => null))
    if (data === null) return ""
    const mime = image_mime(data)
    if (!mime || data.length > 8_000_000) return ""
    return `<img class="att" alt="${html_escape(basename(path))}" src="data:${mime};base64,${_b64(data)}">`
  })

export const _tool = (cls: string, name: string, arg: string, side: string, body: string, open = false): string =>
  `<details class="tool ${cls}"${open ? " open" : ""}><summary><span class="dot">●</span>` +
  `<span class="name">${html_escape(name)}</span><span class="arg">${html_escape(arg)}</span>` +
  `<span class="side">${html_escape(side)}</span></summary><div class="body">${body}</div></details>`

export const _diff = (patch: string): string => {
  const rows: Array<string> = []
  for (const line of splitlines(patch)) {
    if (line === "*** Begin Patch" || line === "*** End Patch") continue
    const cls = line.startsWith("***") || line.startsWith("@@")
      ? "f"
      : line.startsWith("+")
      ? "a"
      : line.startsWith("-")
      ? "d"
      : ""
    rows.push(`<div class="${cls}">${html_escape(line) || " "}</div>`)
  }
  return `<div class="diff">${rows.join("")}</div>`
}

const read_config = (d: string): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.map(read_optional_text(path_join(d, "config.json")), (text) => {
    try {
      const data = text === null ? {} : loads(text)
      return isDict(data) ? data : {}
    } catch {
      return {}
    }
  })

const relative_to = (path: string, cwd: string): string => {
  if (!path.startsWith("/")) return path
  const p = pure_path(path)
  const root = pure_path(cwd)
  if (p === root) return "."
  const prefix = root.endsWith("/") ? root : root + "/"
  return p.startsWith(prefix) ? p.slice(prefix.length) : path
}

const half_lines = (lines: Array<string>, most: number): Array<string> => {
  if (lines.length <= most) return lines
  const half = Math.floor(most / 2)
  return [...lines.slice(0, half), `… ${lines.length - most} lines …`, ...lines.slice(lines.length - half)]
}

const strip_newlines = (text: string): string => text.replace(/\n+$/, "")

export const export_html = (d: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const s = yield* session.info(d)
    const meta = isDict(s.meta) && truthy(s.meta) ? s.meta : {}
    const cfg = yield* read_config(d)
    const name = basename(d)
    const title = py_str(py_or(field(s, "title"), name))
    const images = yield* stored_images(d)
    const cwd = pure_path(py_str(py_or(field(s, "cwd"), "/")))
    const rel = (path: string) => relative_to(path, cwd)
    const out: Array<string> = []
    for (const e of yield* timeline(d)) {
      const k = e.kind
      const args = isDict(e.args) ? e.args : {}
      const r = isDict(e.result) ? e.result : {}
      if (k === "user") {
        let pics = ""
        for (let i = 0; i < py_int(e.images); i++) {
          const p = images.shift()
          if (p !== undefined) pics += yield* _img(p)
        }
        const label = "You" + (truthy(e.queued) ? " · sent while the model worked" : "")
        out.push(`<div class="entry"><div class="label">${label}</div><div class="you">${html_escape(py_str(e.text))}` +
          `</div>${pics}</div>`)
      } else if (k === "shared") {
        out.push(`<div class="entry"><div class="label">You · shared output</div><pre class="out">` +
          `${html_escape(py_str(e.text))}</pre></div>`)
      } else if (k === "assistant") {
        out.push(`<div class="entry reply">${_md(py_str(e.text))}</div>`)
      } else if (k === "bash") {
        const command = py_str(py_or(py_or(field(args, "command"), field(args, "_truncated")), ""))
        const ok = py_eq(field(r, "exit_code"), 0) && !truthy(field(r, "killed"))
        const side = truthy(r)
          ? (truthy(field(r, "killed")) ? "killed (timeout)" : `exit ${py_str(field(r, "exit_code"))}`) +
            (field(r, "duration_s") !== null ? ` · ${py_str(field(r, "duration_s"))}s` : "")
          : "interrupted"
        const lines = half_lines(splitlines(strip_newlines(yield* bash_output(e))), MAX_OUTPUT_LINES)
        const body = `<pre class="out"><code>$ ${html_escape(command)}</code></pre>` +
          (lines.length ? `<pre class="out">${html_escape(lines.join("\n"))}</pre>` : "")
        out.push('<div class="entry">' +
          _tool(ok ? "" : "bad", "Bash", command ? (splitlines(command)[0] ?? "") : "", side, body) + "</div>")
      } else if (k === "apply_patch") {
        const patch = py_str(py_or(py_or(field(args, "patch"), field(args, "_truncated")), ""))
        const listed = field(r, "files")
        const files: Array<unknown> = truthy(listed) && Array.isArray(listed)
          ? listed
          : splitlines(patch).filter((ln) =>
            ln.startsWith("*** Update File:") || ln.startsWith("*** Add File:") || ln.startsWith("*** Delete File:")
          ).map((ln) => py_strip(ln.slice(ln.indexOf(":") + 1)))
        const adds = splitlines(patch).filter((ln) => ln.startsWith("+")).length
        const dels = splitlines(patch).filter((ln) => ln.startsWith("-")).length
        const ok = (Object.hasOwn(r, "ok") ? r.ok : true) !== false
        const body = _diff(patch) + (ok ? "" : `<pre class="out">${html_escape(py_str(py_or(field(r, "error"), "")))}` +
          "</pre>")
        out.push('<div class="entry">' +
          _tool(ok ? "" : "bad", "Edit", files.map((f) => rel(py_str(f))).join(", "), `+${adds} −${dels}`, body) +
          "</div>")
      } else if (k === "view_image") {
        const path = pure_path(py_str(py_or(py_or(field(r, "path"), field(args, "path")), "")))
        const ok = (Object.hasOwn(r, "ok") ? r.ok : true) !== false
        out.push('<div class="entry">' + _tool(ok ? "" : "bad", "View", rel(path), "", ok ? yield* _img(path) : "") +
          "</div>")
      } else if (k === "finish") {
        const cut = truthy(e.partial) ? '<p class="note">… the rest of this reply was not kept in the log</p>' : ""
        out.push(`<div class="entry done reply">${_md(py_str(e.summary))}${cut}</div>`)
      } else if (k === "edit" && truthy(e.viewed)) {
        out.push('<div class="entry">' + _tool("", "View", ui.viewed_note(e.viewed as Array<Dict>), "", "") + "</div>")
      } else if (k === "edit") {
        const who = truthy(e.you) ? "You edited the context" : "The model edited its context"
        out.push(`<div class="note">✂ ${who}: ${html_escape(ui.edit_note(e))}</div>`)
      } else if (k === "compaction" || k === "compaction_failed") {
        out.push(`<div class="note">${html_escape(ui.compaction_note(e))}</div>`)
      } else if (k === "interrupt") {
        out.push('<div class="note">Interrupted</div>')
      } else if (k === "refusal") {
        out.push('<div class="note">The model declined to continue</div>')
      }
    }
    let stats: Array<readonly [string, string]> = []
    if (truthy(meta)) {
      const inp = py_int(py_or(field(meta, "input_tokens"), 0))
      const cached = inp ? `${format_fixed(100 * py_int(py_or(field(meta, "cached_tokens"), 0)) / inp, 0)}%` : "–"
      const chatgpt = field(meta, "auth") === "chatgpt"
      const cost = (Object.hasOwn(meta, "cost_known") ? truthy(meta.cost_known) : true)
        ? (chatgpt ? "≈" : "") + `$${format_fixed(py_float(py_or(field(meta, "cost_usd"), 0)), 2)}`
        : "unknown"
      stats = [
        ["Model calls", py_str(Object.hasOwn(meta, "model_calls") ? meta.model_calls : 0)],
        ["Tool calls", py_str(Object.hasOwn(meta, "tool_calls") ? meta.tool_calls : 0)],
        ["Input tokens", group_thousands(inp)],
        ["Cached", cached],
        ["Output tokens", group_thousands(py_int(py_or(field(meta, "output_tokens"), 0)))],
        [chatgpt ? "Cost at API prices" : "Cost", cost],
        ["Context edits", py_str(Object.hasOwn(meta, "transcript_edits") ? meta.transcript_edits : 0)]
      ]
    }
    const started = Array.from(py_str(py_or(field(s, "created"), "")).replace("T", " ")).slice(0, 16).join("")
    const head = `<header><h1>${html_escape(title)}</h1><div class="meta">` +
      `${html_escape(py_str(py_or(field(cfg, "model"), "")))} · ` +
      `${html_escape(py_str(py_or(field(cfg, "reasoning_effort"), "")))} · ` +
      `${html_escape(py_str(py_or(field(s, "cwd"), "")))} · started ${html_escape(started)}</div></header>` +
      '<div class="stats">' +
      stats.map(([k, v]) => `<div class="stat"><b>${html_escape(v)}</b>${html_escape(k)}</div>`).join("") + "</div>"
    const now = yield* Clock.currentTimeMillis
    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      `<title>${html_escape(title)} · Freehand</title><style>${CSS}</style></head><body><main>${head}` +
      out.join("\n") +
      `<footer>Exported from Freehand ${VERSION} on ${session.strftime("%Y-%m-%d %H:%M", now)} · session ` +
      `${html_escape(name)}</footer></main></body></html>\n`
  })
