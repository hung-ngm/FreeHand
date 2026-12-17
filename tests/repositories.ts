import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import * as Effect from "effect/Effect"
import type { Controller } from "../src/freehand/control.ts"
import * as session from "../src/freehand/session.ts"
import type { Snapshots } from "../src/freehand/snapshots.ts"
import { post, type Served } from "./web.ts"

export const git = (cwd: string, ...args: Array<string>): string =>
  execFileSync("git", [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@localhost",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    ...args
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

export const repository = (path: string, git_dir: string | null = null): void => {
  mkdirSync(path, { recursive: true })
  git(path, "init", "-q", ...(git_dir ? [`--separate-git-dir=${git_dir}`] : []))
  writeFileSync(join(path, "tracked.txt"), "original\n")
  git(path, "add", "tracked.txt")
  git(path, "commit", "-qm", "initial")
}

export const advance = (path: string): void => {
  writeFileSync(join(path, "tracked.txt"), "local commit\n")
  git(path, "add", "tracked.txt")
  git(path, "commit", "-qm", "local-only commit")
  writeFileSync(join(path, "tracked.txt"), "uncommitted edit\n")
  writeFileSync(join(path, "draft.txt"), "untracked draft\n")
}

export const finish = (snaps: Snapshots, commit: string) =>
  Effect.flatMap(snaps.diff(commit, null, 0), (d) => snaps.finish(commit, String(d.to)))

export const contents = (path: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const info = lstatSync(full)
      if (info.isDirectory()) walk(full)
      else if (info.isFile()) out[relative(path, full)] = readFileSync(full, "latin1")
    }
  }
  walk(path)
  return out
}

export const conversation = (s: Served) =>
  Effect.gen(function*() {
    yield* session.set_trust(s.hub.cwd, true)
    const made = yield* post(s, "/api/sessions")
    return yield* s.hub.controller(String(made.data.id))
  })

export const message = (c: Controller, text: string) =>
  Effect.gen(function*() {
    const commit = yield* c.snaps.checkpoint(text)
    yield* c.save_messages([...(yield* c.messages()), { text, commit, items: c.agent.items.length }])
    c.agent.items.push(c.agent.provider.user([{ type: "input_text", text }]))
    yield* c.agent.journal("user", { text })
    yield* c.agent.save_transcript()
    yield* c.mine()
    return commit!
  })

export const nested_turn = (s: Served) =>
  Effect.gen(function*() {
    const c = yield* conversation(s)
    writeFileSync(join(c.cwd, "homepage.html"), "<h1>Original homepage</h1>\n")
    repository(join(c.cwd, "tools", "helper"))
    const commit = yield* message(c, "Update the homepage and commit changes in tools/helper")
    writeFileSync(join(c.cwd, "homepage.html"), "<h1>Updated homepage</h1>\n")
    advance(join(c.cwd, "tools", "helper"))
    const changes = yield* c.snaps.diff(commit, null, 0)
    yield* c.snaps.finish(commit, String(changes.to))
    yield* c.agent.journal("changes", { files: changes.files, commit, to: changes.to })
    yield* c.mine()
    return c
  })
