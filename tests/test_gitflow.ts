import { describe, expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as gitflow from "../src/freehand/gitflow.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { SnapshotError } from "../src/freehand/snapshots.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { bench_get, bench_post, call, create, git, post, start } from "./web.ts"

const client = (tmp_path: string) =>
  Effect.gen(function*() {
    const cwd = join(tmp_path, "project")
    mkdirSync(cwd, { recursive: true })
    const s = yield* start(cwd)
    yield* session.set_trust(s.hub.cwd, true)
    return s
  })

const repo = (cwd: string, remote: string | null = null) => {
  git(cwd, "init", "-b", "main")
  git(cwd, "config", "user.name", "Test")
  git(cwd, "config", "user.email", "test@example.invalid")
  git(cwd, "config", "commit.gpgsign", "false")
  writeFileSync(join(cwd, "a.txt"), "one\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-m", "initial")
  if (remote) {
    mkdirSync(remote)
    git(remote, "init", "--bare", "-b", "main")
    git(cwd, "remote", "add", "origin", remote)
    git(cwd, "push", "-u", "origin", "main")
  }
}

const many_branches = (cwd: string, count = 205): Array<string> => {
  repo(cwd)
  const head = git(cwd, "rev-parse", "HEAD").trim()
  const branches = Array.from({ length: count }, (_, i) => `feature/${String(i).padStart(3, "0")}`)
  execFileSync("git", ["update-ref", "--stdin"], {
    cwd,
    input: branches.map((b) => `create refs/heads/${b} ${head}\n`).join(""),
    stdio: "pipe"
  })
  git(cwd, "switch", branches[0]!)
  return [...branches, "main"]
}

it.live("test_summary_lists_every_local_branch_even_beyond_two_hundred", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const branches = many_branches(s.hub.cwd)
      const got = yield* bench_get(s, "git-summary", null, { folder: s.hub.cwd, pr: "0" })
      expect(got.status).toBe(200)
      expect(got.data.branch).toBe("feature/000")
      expect(got.data.branches).toEqual(branches)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

describe("test_the_quick_action_follows_the_branch", () => {
  const cases: Array<readonly [string, Dict, string | null]> = [
    ["no repo", { repo: false }, null],
    ["detached", { branch: "", changes: 1 }, null],
    ["no remote", { changes: 2, remote: "" }, "commit"],
    ["behind with changes", { changes: 2, behind: 1 }, "commit"],
    ["changes on main", { changes: 2, branch: "main" }, "commit-push"],
    ["changes on a feature", { changes: 2, branch: "feature" }, "commit-push-pr"],
    ["changes with an open PR", { changes: 2, branch: "feature", pr: { state: "OPEN" } }, "commit-push"],
    ["behind", { behind: 3 }, "pull"],
    ["diverged", { behind: 3, ahead: 1 }, null],
    ["ahead on main", { ahead: 1, branch: "main" }, "push"],
    ["ahead on a feature", { ahead: 1, branch: "feature" }, "push-pr"],
    ["open PR", { branch: "feature", pr: { state: "OPEN" } }, "view-pr"],
    ["a pushed feature", { branch: "feature" }, "pr"],
    ["main up to date", { branch: "main" }, null]
  ]
  for (const [name, state, expected] of cases) {
    it(name, () => {
      const base = {
        repo: true,
        branch: "feature",
        changes: 0,
        remote: "origin",
        upstream: "origin/x",
        ahead: 0,
        behind: 0,
        default: "main",
        pr: null
      }
      const found = gitflow.quick_action({ ...base, ...state })
      expect(found.action).toBe(expected)
      expect(found.label).toBeTruthy()
      expect(expected || found.hint).toBeTruthy()
    })
  }
})

it("test_web_addresses_of_remotes", () => {
  expect(gitflow.web_url("git@github.com:me/proj.git")).toBe("https://github.com/me/proj")
  expect(gitflow.web_url("https://github.com/me/proj.git")).toBe("https://github.com/me/proj")
  expect(gitflow.web_url("ssh://git@gitlab.example.com:22/team/proj.git")).toBe("https://gitlab.example.com/team/proj")
  expect(gitflow.web_url("/some/local/path")).toBe(null)
})

it.live("test_commit_and_push_from_the_header_and_the_pr_page_without_gh", () =>
  in_tmp((tmp_path) => {
    const real = gitflow.tools.which
    gitflow.tools.which = (name) => Effect.succeed(name === "gh" ? null : "/usr/bin/" + name)
    return Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const cwd = s.hub.cwd
      const remote = join(tmp_path, "remote.git")
      repo(cwd, remote)
      git(cwd, "remote", "set-url", "--push", "origin", remote)
      const sid = yield* create(s)
      writeFileSync(join(cwd, "b.txt"), "two\n")
      const got = yield* bench_get(s, "git-summary", sid)
      expect([got.status, got.data.branch, got.data.changes, got.data.changed]).toEqual([200, "main", 1, ["b.txt"]])
      expect((got.data.quick as Dict).action).toBe("commit-push")
      expect((yield* bench_post(s, "git", sid, { action: "commit-push", message: "add b" })).status).toBe(400)
      const done = yield* bench_post(s, "git", sid, { action: "commit-push", message: "add b", confirm: true })
      expect(done.status).toBe(200)
      expect(git(remote, "log", "--format=%s", "-1")).toContain("add b")
      git(cwd, "switch", "-c", "feature")
      writeFileSync(join(cwd, "c.txt"), "three\n")
      expect(((yield* bench_get(s, "git-summary", sid)).data.quick as Dict).action).toBe("commit-push-pr")
      git(cwd, "remote", "set-url", "origin", "git@github.com:me/proj.git")
      git(cwd, "remote", "set-url", "--push", "origin", remote)
      const pr = yield* bench_post(s, "git", sid, { action: "create-pr", message: "add c", confirm: true })
      expect(pr.status).toBe(200)
      expect(pr.data.url).toBe("https://github.com/me/proj/compare/main...feature?expand=1")
      expect(pr.data.created).toBe(false)
      expect(git(remote, "branch")).toContain("feature")
    })).pipe(
      Effect.ensuring(Effect.sync(() => {
        gitflow.tools.which = real
      })),
      Effect.provide(cli_layer(tmp_path))
    )
  }))

it.live("test_a_conversation_in_a_new_worktree_is_listed_under_its_project_and_merges_back", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const cwd = s.hub.cwd
      repo(cwd)
      const made = yield* post(s, "/api/sessions", { cwd, worktree: { branch: "fh/task" } })
      expect(made.status).toBe(200)
      const sid = String(made.data.id)
      const info = yield* session.info(join(yield* session.sessions_dir, sid))
      const work = String(info.cwd)
      expect(info.project).toBe(cwd)
      expect((info.worktree as Dict).branch).toBe("fh/task")
      expect(work).not.toBe(cwd)
      expect(git(work, "branch", "--show-current").trim()).toBe("fh/task")
      expect((yield* s.hub.controller(sid)).agent.cfg.project_instructions).toBe(true)
      const again = yield* post(s, "/api/sessions", { cwd, worktree: { branch: "fh/task" } })
      expect(again.status).toBe(409)
      expect(String(again.data.error)).toContain("already exists")
      writeFileSync(join(work, "a.txt"), "from the worktree\n")
      const summary = (yield* bench_get(s, "git-summary", sid)).data
      expect(summary.worktree).toBe(true)
      expect(summary.main).toBe(cwd)
      const refused = yield* bench_post(s, "git", sid, { action: "merge-back", confirm: true })
      expect(refused.status).toBe(409)
      expect(String(refused.data.error)).toContain("Commit the worktree")
      git(work, "commit", "-am", "work")
      const merged = yield* bench_post(s, "git", sid, { action: "merge-back", confirm: true })
      expect([merged.status, merged.data.into]).toEqual([200, "main"])
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("from the worktree\n")
      const listed = { ...(yield* session.info(join(yield* session.sessions_dir, sid))), has_messages: true }
      const projects = yield* s.hub.projects(null, undefined, [], [listed])
      expect(projects.map((p) => [p.path, (p.sessions as Array<Dict>).map((r) => r.branch)]))
        .toEqual([[cwd, ["fh/task"]]])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_one_file_is_put_back_and_the_rest_stay", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const sid = yield* create(s)
      const c = yield* s.hub.controller(sid)
      writeFileSync(join(c.cwd, "keep.txt"), "before")
      writeFileSync(join(c.cwd, "back.txt"), "before")
      const commit = yield* c.snaps.checkpoint("turn A")
      writeFileSync(join(c.cwd, "keep.txt"), "after")
      writeFileSync(join(c.cwd, "back.txt"), "after")
      writeFileSync(join(c.cwd, "new.txt"), "made")
      yield* c.report_changes(commit)
      const done = yield* post(s, `/api/sessions/${sid}/revert-files`, { paths: ["back.txt", "new.txt"] })
      expect(done.status).toBe(200)
      expect((done.data.files as Array<Dict>).map((f) => String(f.path)).sort()).toEqual(["back.txt", "new.txt"])
      expect(readFileSync(join(c.cwd, "back.txt"), "utf8")).toBe("before")
      expect(existsSync(join(c.cwd, "new.txt"))).toBe(false)
      expect(readFileSync(join(c.cwd, "keep.txt"), "utf8")).toBe("after")
      expect(c.agent.notes.some((n) => n.includes("back.txt"))).toBe(true)
      const left = (yield* call(s, `/api/sessions/${sid}/changes`)).data.files as Array<Dict>
      expect(left.map((f) => f.path)).toEqual(["keep.txt"])
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_an_unreadable_checkpoint_is_explained_not_dumped", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const sid = yield* create(s)
      const c = yield* s.hub.controller(sid)
      yield* c.snaps.checkpoint("turn")
      c.snaps.diff = () => Effect.fail(new SnapshotError({ message: "fatal: bad object 1234" }))
      const got = yield* call(s, `/api/sessions/${sid}/changes`)
      expect(got.status).toBe(409)
      expect(String(got.data.error)).not.toContain("ControlError")
      expect(String(got.data.error)).toContain("Git panel")
      expect(String(got.data.detail)).toContain("bad object")
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_push_rejects_leading_dash_branch_name", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const cwd = s.hub.cwd
      repo(cwd)
      const evil = join(cwd, "evil.sh")
      writeFileSync(evil, "#!/bin/sh\ntouch PWNED_BY_GITFLOW_PUSH\n")
      chmodSync(evil, 0o755)
      git(cwd, "update-ref", "refs/heads/--receive-pack=./evil.sh", "HEAD")
      git(cwd, "symbolic-ref", "HEAD", "refs/heads/--receive-pack=./evil.sh")
      git(cwd, "remote", "add", "origin", ".")
      const pushed = yield* Effect.exit(gitflow.push(cwd))
      expect(Exit.isFailure(pushed)).toBe(true)
      expect(JSON.stringify(pushed)).toContain("Invalid branch name")
      expect(existsSync(join(cwd, "PWNED_BY_GITFLOW_PUSH"))).toBe(false)
      const sid = yield* create(s)
      const got = yield* bench_post(s, "git", sid, { action: "push", upstream: "origin", confirm: true })
      expect(got.status).toBe(400)
      expect(String(got.data.error)).toContain("Invalid branch name")
      expect(existsSync(join(cwd, "PWNED_BY_GITFLOW_PUSH"))).toBe(false)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_project_scripts_are_the_persons_and_run_in_a_terminal", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const s = yield* client(tmp_path)
      const cwd = s.hub.cwd
      const command = "printf 'hi-%s\\n' there"
      const saved = yield* bench_post(s, "scripts", null, {
        folder: cwd,
        items: [{ name: "Say hi", command, setup: true }]
      })
      expect([saved.status, (saved.data.items as Array<Dict>)[0]!.setup]).toEqual([200, true])
      expect((yield* bench_post(s, "scripts", null, { folder: "/" })).status).toBe(404)
      expect((yield* bench_post(s, "scripts", null, { folder: cwd, items: [{ name: "x", command: "a\nb" }] })).status)
        .toBe(400)
      const sid = yield* create(s)
      expect(((yield* bench_get(s, "scripts", sid)).data.items as Array<Dict>)[0]!.name).toBe("Say hi")
      const scripts = (yield* session.load_settings).project_scripts as Record<string, Array<Dict>>
      expect(scripts[cwd]![0]!.command).toBe(command)
      const term = yield* bench_post(s, "terminal", sid, { action: "start", command, name: "Say hi" })
      expect([term.status, term.data.name]).toEqual([200, "Say hi"])
      const deadline = Date.now() + 20_000
      while (true) {
        const items = (yield* bench_get(s, "terminals", sid, { id: String(term.data.id) })).data.items as Array<Dict>
        if (String(items[0]!.output).includes("hi-there")) break
        if (Date.now() > deadline) throw new Error("the script's output never came")
        yield* Effect.sleep("20 millis")
      }
      yield* bench_post(s, "terminal", sid, { action: "close", id: String(term.data.id) })
    })).pipe(Effect.provide(cli_layer(tmp_path)))))
