import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as auth from "./runtime/auth.ts"
import { type Dict, isDict, loads, path_join, py_head, py_strip, which } from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import {
  fail,
  git,
  git_root,
  git_slow,
  require,
  run,
  type Services,
  WorkbenchError
} from "./workbench.ts"

export const PR_TTL = 60.0

export const tools = { which }

const PRS = new Map<string, readonly [number, Dict | null]>()

const monotonic: Effect.Effect<number> = Effect.map(Clock.currentTimeNanos, (ns) => Number(ns) / 1e9)

export const web_url = (remote: string): string | null => {
  const trimmed = py_strip(remote)
  const found = /^[\p{L}\p{N}_.-]+@([\p{L}\p{N}_.-]+):([\p{L}\p{N}_./-]+?)(?:\.git)?\/?$/u.exec(trimmed) ??
    /^(?:https|ssh):\/\/(?:[^@/]+@)?([\p{L}\p{N}_.-]+)(?::\p{Nd}+)?\/([\p{L}\p{N}_./-]+?)(?:\.git)?\/?$/u
      .exec(trimmed)
  return found ? `https://${found[1]}/${found[2]}` : null
}

const attempt = (root: string, ...args: Array<string>): Effect.Effect<string, never, Services> =>
  git(root, ...args).pipe(Effect.map(py_strip), Effect.catchTag("WorkbenchError", () => Effect.succeed("")))

export const default_branch = (root: string, remote: string): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const head = remote ? yield* attempt(root, "symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`) : ""
    if (head) return head.includes("/") ? head.slice(head.indexOf("/") + 1) : head
    const branches = new Set(session.splitlines(
      yield* attempt(root, "for-each-ref", "--format=%(refname:short)", "refs/heads")
    ))
    return ["main", "master", "trunk"].find((b) => branches.has(b)) ?? ""
  })

export const pull_request = (root: string, branch: string): Effect.Effect<Dict | null, never, Services> =>
  Effect.gen(function*() {
    if (!branch || branch.startsWith("-") || (yield* tools.which("gh")) === null) return null
    const key = `${root}\0${branch}`
    const cached = PRS.get(key)
    if (cached && (yield* monotonic) - cached[0] < PR_TTL) return cached[1]
    const found = yield* run(root, ["gh", "pr", "view", branch, "--json", "number,url,state,title"], 8).pipe(
      Effect.map((out) => {
        try {
          const data = loads(out)
          return isDict(data) && data.url
            ? Object.fromEntries(["number", "url", "state", "title"].map((k) => [k, data[k] ?? null]))
            : null
        } catch {
          return null
        }
      }),
      Effect.catchTag("WorkbenchError", () => Effect.succeed(null))
    )
    PRS.set(key, [yield* monotonic, found])
    return found
  })

export const forget_pull_request = (root: string, branch: string): void => {
  PRS.delete(`${root}\0${branch}`)
}

export const main_worktree = (root: string): Effect.Effect<string, never, Services> =>
  Effect.gen(function*() {
    const listing = yield* attempt(root, "worktree", "list", "--porcelain")
    const first = listing.split("\n", 1)[0]!
    return first.startsWith("worktree ") ? yield* session.resolve(first.slice("worktree ".length)) : root
  })

export type Summarize = (cwd: string, pr?: boolean) => Effect.Effect<Dict, WorkbenchError, Services>

export const summary: Summarize = (cwd, pr = true) =>
  Effect.gen(function*() {
    const found = yield* Effect.option(git_root(cwd))
    if (found._tag === "None") return { repo: false }
    const root = found.value
    const branch = yield* attempt(root, "branch", "--show-current")
    const files = session.splitlines(yield* git(root, "status", "--porcelain=v1", "--untracked-files=normal"))
      .filter((line) => line)
    const remotes = session.splitlines(yield* attempt(root, "remote"))
    const upstream = yield* attempt(root, "rev-parse", "--abbrev-ref", "@{upstream}")
    let ahead = 0
    let behind = 0
    if (upstream) {
      const counts = (yield* attempt(root, "rev-list", "--left-right", "--count", "HEAD...@{upstream}"))
        .split(/\s+/).filter((c) => c)
      if (counts.length === 2) {
        ahead = Number(counts[0])
        behind = Number(counts[1])
      }
    } else {
      ahead = branch ? Number((yield* attempt(root, "rev-list", "--count", "HEAD")) || 0) : 0
    }
    const remote = upstream
      ? upstream.split("/", 1)[0]!
      : remotes.includes("origin") ? "origin" : remotes[0] ?? ""
    const base = yield* default_branch(root, remote)
    const main = yield* main_worktree(root)
    const out: Dict = {
      repo: true,
      root,
      branch,
      changes: files.length,
      upstream,
      changed: files.slice(0, 20).map((line) => {
        const name = line.slice(3).split(" -> ").at(-1)!
        return name.replace(/^"+|"+$/g, "")
      }),
      ahead,
      behind,
      remote,
      default: base,
      web: remote ? web_url(yield* attempt(root, "remote", "get-url", remote)) : null,
      worktree: main !== root,
      main,
      gh: (yield* tools.which("gh")) !== null,
      branches: session.splitlines(
        yield* attempt(root, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads")
      ),
      pr: pr && remote && branch && branch !== base ? yield* pull_request(root, branch) : null
    }
    out.quick = quick_action(out)
    return out
  })

export const quick_action = (s: Dict): Dict => {
  const hint = (label: string, why: string): Dict => ({ label, action: null, hint: why })
  if (!s.repo) return hint("Commit", "This folder is not a Git repository.")
  if (!s.branch) return hint("Commit", "Switch to a branch first (the repository is on a detached HEAD).")
  const pr = s.pr
  const open_pr = Boolean(isDict(pr) && String(pr.state ?? "").toUpperCase() === "OPEN")
  const on_default = s.branch === s.default
  if (s.changes) {
    if (!s.remote || s.behind) return { label: "Commit", action: "commit" }
    if (open_pr || on_default) return { label: "Commit & push", action: "commit-push" }
    return { label: "Commit, push & PR", action: "commit-push-pr" }
  }
  if (!s.remote) return hint("Commit", "Nothing to commit, and no remote to push to.")
  if (s.behind && s.ahead) {
    return hint("Sync", "The branch and its upstream have diverged: pull or rebase in the terminal.")
  }
  if (s.behind) return { label: "Pull", action: "pull" }
  if (s.ahead) {
    if (open_pr || on_default) return { label: "Push", action: "push" }
    return { label: "Push & create PR", action: "push-pr" }
  }
  if (open_pr) return { label: "View PR", action: "view-pr" }
  if (!on_default && s.upstream) return { label: "Create PR", action: "pr" }
  return hint("Up to date", "Nothing to commit or push.")
}

export const commit_all = (root: string, message: unknown): Effect.Effect<string, WorkbenchError, Services> =>
  Effect.gen(function*() {
    yield* require(typeof message === "string" && py_strip(message), "Write a commit message.")
    yield* git(root, "add", "--all")
    return yield* git_slow(root, 120, "commit", "-m", py_head(message as string, 10000))
  })

export const push = (root: string): Effect.Effect<string, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const branch = yield* attempt(root, "branch", "--show-current")
    yield* require(branch, "Switch to a branch before pushing.")
    yield* require(!branch.startsWith("-"), "Invalid branch name.")
    if (yield* attempt(root, "rev-parse", "--abbrev-ref", "@{upstream}")) return yield* git_slow(root, 120, "push")
    const remotes = session.splitlines(yield* attempt(root, "remote"))
    yield* require(remotes.length, "Add a remote in the Git panel before pushing.")
    const remote = remotes.includes("origin") ? "origin" : remotes[0]!
    yield* require(!remote.startsWith("-"), "Invalid remote name.")
    return yield* git_slow(root, 120, "push", "--set-upstream", "--", remote, branch)
  })

const quote = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

export const create_pr = (
  root: string,
  title = "",
  body = "",
  summarize: Summarize = summary
): Effect.Effect<Dict, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const s = yield* summarize(root, false)
    yield* require(
      s.branch && s.branch !== s.default,
      `Create a branch for this work first: pull requests go into ${s.default || "the default branch"}.`
    )
    if (!s.upstream || s.ahead) yield* push(root)
    forget_pull_request(root, String(s.branch))
    if (s.gh) {
      const args = ["gh", "pr", "create", "--head", String(s.branch)]
      if (s.default) args.push("--base", String(s.default))
      if (py_strip(title)) args.push("--title", py_head(title, 300), "--body", py_head(body, 20000))
      else args.push("--fill")
      const out = yield* run(root, args, 120)
      const url = out.split(/\s+/).filter((w) => w).reverse().find((w) => w.startsWith("https://")) ?? ""
      return { url, output: out, created: true }
    }
    yield* require(s.web, "Install the GitHub CLI (gh), or add a GitHub remote, to open a pull request from here.")
    const base = quote(String(s.default || "main"))
    const head = quote(String(s.branch))
    return { url: `${s.web}/compare/${base}...${head}?expand=1`, created: false }
  })

export const branch_name = (raw: unknown): Effect.Effect<string, WorkbenchError> =>
  Effect.gen(function*() {
    yield* require(typeof raw === "string" && py_strip(raw), "Name the branch.")
    const name = py_strip(raw as string)
    yield* require(!name.startsWith("-") && Array.from(name).length <= 200, "Invalid branch name.")
    return name
  })

export const new_worktree = (
  project: string,
  raw_branch: unknown,
  base = ""
): Effect.Effect<string, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const root = yield* git_root(project)
    const branch = yield* branch_name(raw_branch)
    yield* git(root, "check-ref-format", "--branch", branch)
    const branches = session.splitlines(yield* attempt(root, "for-each-ref", "--format=%(refname:short)", "refs/heads"))
    yield* require(!branches.includes(branch), `A branch named ${branch} already exists. Choose another name.`, 409)
    if (base) {
      yield* require(!base.startsWith("-"), "Invalid base branch.")
      yield* git(root, "rev-parse", "--verify", "--quiet", base + "^{commit}")
    }
    const repository = root.slice(root.lastIndexOf("/") + 1).replace(/[^A-Za-z0-9_.-]/g, "-") || "repository"
    const parent = path_join(path_join(yield* auth.home, "worktrees"), repository)
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.orDie)
    const suffix = (Number((yield* Clock.currentTimeNanos) % 16777216n)).toString(16).padStart(6, "0")
    const target = path_join(parent, py_head(branch.replace(/[^A-Za-z0-9_.-]/g, "-"), 60) + "-" + suffix)
    yield* git_slow(root, 120, "worktree", "add", "-b", branch, target, ...(base ? [base] : []))
    return yield* session.resolve(target)
  })

export const merge_back = (worktree: string): Effect.Effect<Dict, WorkbenchError, Services> =>
  Effect.gen(function*() {
    const root = yield* git_root(worktree)
    const main = yield* main_worktree(root)
    yield* require(main !== root, "This conversation is not in a linked worktree.")
    const branch = yield* attempt(root, "branch", "--show-current")
    yield* require(branch, "The worktree is not on a branch.")
    yield* require(!branch.startsWith("-"), "Invalid branch name.")
    yield* require(!py_strip(yield* git(root, "status", "--porcelain=v1", "--untracked-files=no")),
      "Commit the worktree's changes first: only commits are merged.", 409)
    const target = yield* attempt(main, "branch", "--show-current")
    yield* require(target, "The main folder is not on a branch.", 409)
    yield* require(target !== branch, "The main folder has this branch checked out already.", 409)
    yield* require(!py_strip(yield* git(main, "status", "--porcelain=v1", "--untracked-files=no")),
      `The main folder (${main}) has uncommitted changes. Commit or stash them, then merge again.`, 409)
    const out = yield* git_slow(main, 120, "merge", "--no-ff", "--no-edit", branch).pipe(
      Effect.catchTag("WorkbenchError", (error) =>
        Effect.andThen(
          attempt(main, "merge", "--abort"),
          fail(`The merge into ${target} conflicts, so it was undone; nothing changed in ${main}. ` +
            `Merge in a terminal to resolve it.\n\n${error.message}`, 409)
        ))
    )
    return { output: out, into: target, main, branch }
  })
