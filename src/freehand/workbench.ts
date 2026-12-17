import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type { Controller } from "./control.ts"
import type { AgentServices } from "./runtime/agent.ts"
import { type Dict, expanduser, field, isDict, path_join, py_or, py_str, unported } from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import * as workbench_state from "./workbench_state.ts"

export class WorkbenchError extends Data.TaggedError("WorkbenchError")<{
  readonly message: string
  readonly status: number
  readonly code: string
}> {}

export const fail = (message: string, status = 400, code = "workbench"): Effect.Effect<never, WorkbenchError> =>
  Effect.fail(new WorkbenchError({ message, status, code }))

export const require = (condition: unknown, message: string, status = 400): Effect.Effect<void, WorkbenchError> =>
  condition ? Effect.void : fail(message, status)

const within = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith("/") ? root : root + "/")

export const inside = (
  root: string,
  raw: unknown = ".",
  exists = true
): Effect.Effect<string, WorkbenchError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    yield* require(typeof raw === "string" && !Array.from(raw).some((c) => c.codePointAt(0)! < 32), "Invalid path.")
    const base = yield* session.resolve(root)
    const given = raw as string
    const path = yield* session.resolve(given.startsWith("/") ? given : path_join(base, given))
    yield* require(within(base, path), "That path is outside this working folder.", 403)
    const fs = yield* FileSystem.FileSystem
    yield* require(!exists || (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))),
      "That path no longer exists.", 404)
    return path
  })

export const scripts = (project: string | null): Effect.Effect<Array<Dict>, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const saved = field(settings, "project_scripts")
    const items = project && isDict(saved) ? field(saved, project) : null
    return Array.isArray(items) ? items.filter(isDict) : []
  })

export interface WorkbenchHub {
  readonly cwd: string
  controller(sid: string): Effect.Effect<Controller, unknown, session.Services | AgentServices>
  projects(cwd: string | null, limit: number): Effect.Effect<Array<Dict>, never, session.Services>
  credentials(): Effect.Effect<Array<Dict>, never, session.Services>
}

const GIT_ACTIONS = new Set(["git", "git-commit", "git-diff"])
const LATER_GET = new Set(["connections", "health", "trash", "workspaces", "usage", "tasks", "model-metadata",
  "advanced", "skills", "terminals", "csv"])

const LATER_POST = new Set(["restore", "cleanup", "purge", "endpoint-key", "advanced", "skill", "repair-config",
  "scripts", "open-folder", "editor", "save-as", "promote", "git"])

export class Workbench {
  readonly hub: WorkbenchHub

  constructor(hub: WorkbenchHub) {
    this.hub = hub
  }

  context(data: Dict) {
    return Effect.gen({ self: this }, function*() {
      const sid = field(data, "session")
      yield* require(typeof sid === "string" && sid, "Open or create a conversation first.", 409)
      const c = yield* this.hub.controller(sid as string)
      const cwd = yield* session.resolve(yield* expanduser(py_str(py_or(field(c.agent.cfg, "workdir"), c.cwd))))
      const fs = yield* FileSystem.FileSystem
      const info = yield* Effect.option(fs.stat(cwd))
      yield* require(Option.isSome(info) && info.value.type === "Directory",
        "The working folder is missing. Restore it or start a conversation in another folder.", 409)
      return [c, cwd] as const
    })
  }

  place(data: Dict) {
    return Effect.gen({ self: this }, function*() {
      if (field(data, "session")) {
        const [c, cwd] = yield* this.context(data)
        return [c, cwd, session.project_path(yield* session.info(c.dir))] as const
      }
      const raw = field(data, "folder")
      yield* require(typeof raw === "string" && raw, "Choose a project first.", 409)
      const folder = yield* session.resolve(yield* expanduser(raw as string))
      const listed = new Set<string>()
      for (const p of yield* this.hub.projects(this.hub.cwd, 10 ** 6)) {
        listed.add(yield* session.resolve(py_str(p.path)))
      }
      const fs = yield* FileSystem.FileSystem
      const info = yield* Effect.option(fs.stat(folder))
      yield* require(listed.has(folder) && Option.isSome(info) && info.value.type === "Directory",
        "That folder is not a project of the sidebar.", 404)
      return [null, folder, folder] as const
    })
  }

  get(action: string, data: Dict) {
    return Effect.gen({ self: this }, function*() {
      if (action === "state") return yield* workbench_state.read
      if (LATER_GET.has(action)) return unported(action === "terminals" || action === "csv" ? 28 : 27, action)
      if (action === "limits") {
        const rows: Array<Dict> = []
        for (const cred of yield* this.hub.credentials()) {
          if (cred.present) unported(27, "the limits of a service")
        }
        return { items: rows }
      }
      if (action === "git-summary" || action === "scripts") {
        const [, cwd, project] = yield* this.place(data)
        if (action === "scripts") return { items: yield* scripts(project), project }
        if ((yield* session.git_root(cwd)) === null) return { repo: false }
        return unported(26, "the Git summary of a repository")
      }
      const [c, cwd] = yield* this.context(data)
      if (action === "files") {
        const base = field(data, "root") === "session" ? yield* session.resolve(c.dir) : cwd
        const folder = yield* inside(base, py_or(field(data, "path"), "."))
        const fs = yield* FileSystem.FileSystem
        const info = yield* Effect.option(fs.stat(folder))
        yield* require(Option.isSome(info) && info.value.type === "Directory", "Select a directory.")
        const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => [] as Array<string>))
        const entries: Array<{ name: string; path: string; directory: boolean }> = []
        for (const name of names) {
          const path = path_join(folder, name)
          const stat = yield* Effect.option(fs.stat(path))
          entries.push({ name, path, directory: Option.isSome(stat) && stat.value.type === "Directory" })
        }
        entries.sort((a, b) =>
          a.directory !== b.directory
            ? (a.directory ? -1 : 1)
            : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0
        )
        const rows: Array<Dict> = []
        for (const entry of entries) {
          if (rows.length >= 2000) break
          if (entry.name === ".git" || !within(base, yield* session.resolve(entry.path))) continue
          const stat = yield* Effect.option(fs.stat(entry.path))
          const link = yield* Effect.option(fs.readLink(entry.path))
          if (Option.isNone(stat)) continue
          rows.push({
            name: entry.name,
            path: entry.path,
            directory: entry.directory,
            bytes: Number(stat.value.size),
            modified: (Option.getOrUndefined(stat.value.mtime)?.getTime() ?? 0) / 1000,
            symlink: Option.isSome(link)
          })
        }
        return { root: base, folder, items: rows, cut: rows.length === 2000 }
      }
      if (GIT_ACTIONS.has(action)) return unported(26, action)
      return yield* fail("Not found.", 404)
    })
  }

  post(action: string, data: Dict) {
    return Effect.gen(function*() {
      if (action === "state") {
        return yield* workbench_state.patch(field(data, "changes"), field(data, "client", ""), field(data, "seq", 0))
          .pipe(Effect.catchTag("InvalidState", (error) => fail(error.message)))
      }
      if (action === "connection" || action === "connection-models" || action === "limits-install") {
        return unported(27, action)
      }
      if (action === "terminal") return unported(28, "terminals")
      if (LATER_POST.has(action)) return unported(26, `the workbench action ${action}`)
      return yield* fail("Not found.", 404)
    })
  }
}
