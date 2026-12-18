import { expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { Controller } from "../src/freehand/control.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { call as tool_call, FakeResponses, say } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"
import { call, post, type Served, start, wait_until } from "./web.ts"

const env = { OPENAI_API_KEY: "sk-test" }

const record = (d: string, text: string, when = 1) => {
  writeFileSync(join(d, "messages.json"), JSON.stringify([{ text, time: when }]))
  const data = JSON.parse(readFileSync(join(d, "session.json"), "utf8")) as Dict
  writeFileSync(join(d, "session.json"), JSON.stringify({ ...data, title: text }))
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Dict

const launched = (
  name: string,
  body: (s: Served, home: string) => Effect.Effect<void, unknown, server.ServerServices | Scope.Scope>,
  fake: FakeResponses = new FakeResponses([])
) =>
  it.live(name, () =>
    in_tmp((tmp_path) =>
      Effect.scoped(Effect.gen(function*() {
        const cwd = join(tmp_path, "launch-project")
        mkdirSync(cwd, { recursive: true })
        yield* session.save_setting("session_titles", "off")
        yield* body(yield* start(cwd), freehand_home(tmp_path))
      })).pipe(Effect.provide(cli_layer(tmp_path, fake.client, env)))
    ))

it.live("test_workspace_is_unique_persistent_and_separate_from_session_metadata", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const first = yield* session.create(null, {
        interactive: true,
        overrides: { workdir: "/", project_instructions: true }
      })
      const second = yield* session.create(null, { interactive: true })
      const a = yield* session.info(first)
      const b = yield* session.info(second)
      expect(a.project).toBeNull()
      expect(b.project).toBeNull()
      expect(a.cwd).toBe(join(freehand_home(tmp_path), "workspaces", basename(first)))
      expect(b.cwd).toBe(join(freehand_home(tmp_path), "workspaces", basename(second)))
      expect(a.cwd).not.toBe(b.cwd)
      expect(existsSync(String(a.cwd)) && existsSync(String(b.cwd))).toBe(true)
      const cfg = json(join(first, "config.json"))
      expect(cfg.workdir).toBe(a.cwd)
      expect(cfg.project_instructions).toBe(false)
      expect(existsSync(join(String(a.cwd), "transcript.json"))).toBe(false)
      const output = join(String(a.cwd), "kept.txt")
      writeFileSync(output, "keep this")
      expect((yield* (yield* Controller.make(first, String(a.cwd))).state()).project).toBeNull()
      yield* session.trash(first)
      expect(readFileSync(output, "utf8")).toBe("keep this")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_legacy_sessions_still_belong_to_their_folder", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const d = yield* session.create(tmp_path, { interactive: true })
      const data = json(join(d, "session.json"))
      expect(data.project).toBe(tmp_path)
      delete data.project
      writeFileSync(join(d, "session.json"), JSON.stringify(data))
      record(d, "older session")
      const hub = new server.Hub(tmp_path)
      expect((yield* (yield* hub.controller(basename(d))).state()).project).toBe(tmp_path)
      expect(((yield* hub.overview(tmp_path)).no_project as Dict).sessions).toEqual([])
      expect((((yield* hub.projects(tmp_path))[0]!.sessions as Array<Dict>)[0]!).id).toBe(basename(d))
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

launched("test_no_project_api_does_not_inherit_the_launch_folder_or_ask_for_trust", (s, home) =>
  Effect.gen(function*() {
    writeFileSync(join(s.hub.cwd, "launch.txt"), "not in the workspace")
    expect((yield* post(s, "/api/sessions")).data.code).toBe("needs_trust")
    const state = yield* call(s, "/api/state?no_project=1")
    expect(state.status).toBe(200)
    expect(state.data.cwd).toBeNull()
    expect(state.data.project).toBeNull()
    expect(state.data.git).toBeFalsy()
    expect((state.data.no_project as Dict).sessions).toEqual([])
    expect(existsSync(join(home, "workspaces"))).toBe(false)
    expect((yield* call(s, "/api/files?no_project=1")).data.files).toEqual([])
    const made = yield* post(s, "/api/sessions", { project: null })
    expect(made.status).toBe(200)
    const c = yield* s.hub.controller(String(made.data.id))
    expect(c.cwd).not.toBe(s.hub.cwd)
    expect((yield* c.state()).project).toBeNull()
    yield* c.shell("printf scratch > local.txt", false)
    expect(readFileSync(join(c.cwd, "local.txt"), "utf8")).toBe("scratch")
    expect(existsSync(join(s.hub.cwd, "local.txt"))).toBe(false)
    const query = encodeURIComponent(c.cwd)
    expect((yield* call(s, `/api/files?cwd=${query}&q=local`)).data.files).toEqual(["local.txt"])
    expect(yield* session.trust(c.cwd)).toBeNull()
  }))

launched("test_no_project_only_loads_personal_commands_and_skills", (s, home) =>
  Effect.gen(function*() {
    const folder = s.hub.cwd
    yield* session.set_trust(folder, true)
    for (const [base, name] of [[join(folder, ".freehand"), "projectonly"], [home, "personal"]] as const) {
      mkdirSync(join(base, "commands"), { recursive: true })
      writeFileSync(join(base, "commands", `${name}.md`), `A ${name} command`)
      mkdirSync(join(base, "skills", name), { recursive: true })
      writeFileSync(join(base, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nA skill`)
    }
    const names = (got: Dict) => new Set((got.commands as Array<Dict>).map((c) => c.name))
    let listed = names((yield* call(s, "/api/commands?no_project=1")).data)
    expect(listed.has("personal") && !listed.has("projectonly")).toBe(true)
    const skills = (yield* call(s, "/api/settings?no_project=1")).data.skills as Array<Dict>
    expect(skills.map((x) => x.name)).toEqual(["personal"])
    const saved = yield* post(s, "/api/settings", { project: null, key: "web_theme", value: "dark" })
    expect(saved.status).toBe(200)
    expect((saved.data.skills as Array<Dict>).map((x) => x.name)).toEqual(["personal"])
    listed = names((yield* call(s, "/api/commands")).data)
    expect(listed.has("projectonly")).toBe(true)
  }))

launched("test_no_project_group_pagination_pins_archives_and_search", (s, home) =>
  Effect.gen(function*() {
    const sessions: Array<string> = []
    for (let i = 0; i < server.MAX_LISTED - 2; i++) {
      const d = join(yield* session.sessions_dir, `19700101-000000-f${String(i).padStart(5, "0")}`)
      const cwd = join(home, "workspaces", basename(d))
      mkdirSync(d, { recursive: true })
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(d, "session.json"), JSON.stringify({ id: basename(d), cwd, project: null, interactive: true }))
      record(d, `filler ${i}`, (i + 1) / 1000)
    }
    for (let i = 0; i < 4; i++) {
      const c = yield* s.hub.create(null)
      record(c.dir, `scratch ${i}`, i + 1)
      sessions.push(basename(c.dir))
    }
    const total = server.MAX_LISTED + 2
    yield* s.hub.flag(sessions[0]!, "pinned", true)
    let state = (yield* call(s, "/api/state?no_project=1")).data
    expect(state.projects).toEqual([])
    expect((state.no_project as Dict).count).toBe(total)
    const listed = (state.sessions as Array<Dict>).map((x) => x.id)
    expect(listed).toHaveLength(server.MAX_LISTED)
    expect(listed.slice(0, 4)).toEqual([sessions[0], sessions[3], sessions[2], sessions[1]])
    state = (yield* call(s, "/api/state?no_project=1&all_no_project=1")).data
    expect(((state.no_project as Dict).sessions as Array<Dict>)).toHaveLength(total)
    yield* s.hub.flag(sessions[0]!, "archived", true)
    state = (yield* call(s, "/api/state?no_project=1")).data
    expect((state.no_project as Dict).count).toBe(total - 1)
    expect((state.no_project as Dict).archived).toBe(1)
    expect(((yield* call(s, "/api/archived?no_project=1")).data.hits as Array<Dict>)[0]!.id).toBe(sessions[0])
    const hits = (yield* call(s, "/api/search?no_project=1&q=scratch")).data.hits as Array<Dict>
    expect(hits).toHaveLength(4)
    expect(new Set(hits.map((x) => x.project))).toEqual(new Set(["No project"]))
    expect(yield* s.hub.search("no project")).toHaveLength(40)
    const c = yield* s.hub.create(null)
    c.busy = true
    try {
      expect(((yield* s.hub.overview(null)).no_project as Dict).count).toBe(total)
    } finally {
      c.busy = false
    }
  }))

const workspace = new FakeResponses([
  [tool_call("bash", 1, { command: "pwd; printf made > result.txt" })],
  [say("Saved result.txt.")]
])
launched("test_model_runs_in_workspace_and_reopen_and_branches_keep_it", (s) =>
  Effect.gen(function*() {
    yield* session.save_setting("api_base", workspace.url)
    yield* session.save_setting("api_key_env", "OPENAI_API_KEY")
    const sid = String((yield* post(s, "/api/sessions", { project: null })).data.id)
    const c = yield* s.hub.controller(sid)
    writeFileSync(join(c.cwd, "AGENTS.md"), "DO NOT LOAD THIS PROJECT INSTRUCTION")
    expect((yield* post(s, `/api/sessions/${sid}/message`, { text: "make a file" })).status).toBe(200)
    yield* wait_until(() => !c.busy, 10)
    expect(readFileSync(join(c.cwd, "result.txt"), "utf8")).toBe("made")
    const text = String((((workspace.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!).text)
    expect(text).toContain(`cwd: ${c.cwd}`)
    expect(text).not.toContain("DO NOT LOAD THIS")
    expect((yield* c.state()).undo_off).toBeNull()
    const reopened = yield* new server.Hub(s.hub.cwd).controller(sid)
    expect(reopened.cwd).toBe(c.cwd)
    expect((yield* reopened.state()).project).toBeNull()
    expect(reopened.agent.cfg.workdir).toBe(c.cwd)
    let branch = ""
    for (const made of [session.fork(c.dir), c.branch(0)]) {
      branch = yield* made
      const info = yield* session.info(branch)
      expect(info.project).toBeNull()
      expect(info.cwd).toBe(c.cwd)
      expect(json(join(branch, "config.json")).workdir).toBe(c.cwd)
    }
    yield* session.trash(c.dir)
    expect(readFileSync(join(c.cwd, "result.txt"), "utf8")).toBe("made")
    expect((yield* new server.Hub(s.hub.cwd).controller(basename(branch))).cwd).toBe(c.cwd)
  }), workspace)
