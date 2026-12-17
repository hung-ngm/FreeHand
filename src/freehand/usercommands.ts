import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as auth from "./runtime/auth.ts"
import { path_join, py_head, py_split, py_strip, utf8_decode } from "./runtime/pycompat.ts"
import * as session from "./session.ts"

export const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/
export const BUILTIN: Record<string, readonly [string, string]> = {
  init: [
    "write an AGENTS.md for this repository",
    "Look through this repository and write an AGENTS.md at its root for coding agents that work here: " +
    "how to set it up, build, lint and run the tests (the exact commands), how the code is laid out, and " +
    "the conventions and rules that matter here. Keep it short and specific to this repository. If there " +
    "is an AGENTS.md already, improve it rather than starting over.\n\n$ARGUMENTS"
  ],
  review: [
    "review the uncommitted changes",
    "Review my uncommitted changes (`git diff` and `git diff --staged`, and new files) as a careful " +
    "reviewer would: bugs, missed cases, and anything that does not do what it seems to mean, most " +
    "important first, each with the file and line. Do not change any file.\n\n$ARGUMENTS"
  ]
}

export interface Command {
  readonly name: string
  readonly description: string
  readonly kind: "builtin" | "file" | "skill"
  readonly path: string
}

export const command_dirs = (cwd: string, project = true): Effect.Effect<Array<string>, never, session.Services> =>
  Effect.gen(function*() {
    const dirs = [path_join(yield* auth.home, "commands")]
    if (project) {
      const here = yield* session.resolve(cwd)
      for (const base of new Set([(yield* session.git_root(here)) ?? here, here])) {
        dirs.push(path_join(base, ".freehand/commands"))
      }
    }
    return dirs
  })

const by_code_point = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export const available = (
  cwd: string,
  project = true,
  taken: Iterable<string> = []
): Effect.Effect<Array<Command>, never, session.Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const found = new Map<string, Command>()
    for (const [name, [about]] of Object.entries(BUILTIN)) {
      found.set(name, { name, description: about, kind: "builtin", path: "" })
    }
    for (const skill of yield* session.skills(cwd, project)) {
      const name = String(skill.name).toLowerCase()
      if (NAME.test(name)) {
        const description = py_head(String(skill.description), 200)
        found.set(name, { name, description: description || "a skill", kind: "skill", path: String(skill.path) })
      }
    }
    for (const root of yield* command_dirs(cwd, project)) {
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => [] as Array<string>))
      for (const entry of names.filter((n) => n.endsWith(".md") && n.length > 3).sort(by_code_point)) {
        const f = path_join(root, entry)
        const name = entry.slice(0, -3).toLowerCase()
        if (!NAME.test(name)) continue
        const raw = yield* Effect.option(fs.readFile(f))
        if (Option.isNone(raw)) continue
        const text = py_head(utf8_decode(raw.value, "replace"), 20000)
        const about = session.front_matter(text).description || _first_line(text)
        found.set(name, { name, description: py_head(py_split(about).join(" "), 200), kind: "file", path: f })
      }
    }
    const gone = new Set([...taken].map((t) => t.replace(/^\/+/, "")))
    return [...found.values()].filter((c) => !gone.has(c.name)).sort((a, b) => by_code_point(a.name, b.name))
  })

export const expand = (
  cwd: string,
  text: string,
  project = true,
  taken: Iterable<string> = []
): Effect.Effect<string | null, never, session.Services> =>
  Effect.gen(function*() {
    const stripped = py_strip(text)
    const space = stripped.indexOf(" ")
    const head = space < 0 ? stripped : stripped.slice(0, space)
    const rest = space < 0 ? "" : stripped.slice(space + 1)
    if (!head.startsWith("/")) return null
    const name = head.slice(1).toLowerCase()
    const args = py_strip(rest)
    const command = (yield* available(cwd, project, taken)).find((c) => c.name === name)
    if (command === undefined) return null
    let body: string
    if (command.kind === "builtin") {
      body = BUILTIN[name]![1]
    } else if (command.kind === "skill") {
      body = `Use the \`${name}\` skill: read ${command.path} first and follow it.\n\n$ARGUMENTS`
    } else {
      const fs = yield* FileSystem.FileSystem
      const raw = yield* Effect.option(fs.readFile(command.path))
      if (Option.isNone(raw)) return null
      body = _without_front_matter(utf8_decode(raw.value, "replace"))
    }
    if (body.includes("$ARGUMENTS")) body = body.replaceAll("$ARGUMENTS", args)
    else if (args) body = body.replace(/\s+$/, "") + "\n\n" + args
    return py_strip(body)
  })

export const _without_front_matter = (text: string): string => {
  const lines = session.splitlines(text)
  if (lines.length && py_strip(lines[0]!) === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (py_strip(lines[i]!) === "---") return lines.slice(i + 1).join("\n")
    }
  }
  return text
}

export const _first_line = (text: string): string => {
  for (const line of session.splitlines(_without_front_matter(text))) {
    if (py_strip(line)) return py_strip(py_strip(line).replace(/^#+/, ""))
  }
  return ""
}
