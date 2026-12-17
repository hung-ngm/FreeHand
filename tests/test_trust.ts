import { describe, expect, it } from "@effect/vitest"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { FileIndex } from "../src/freehand/inputs.ts"
import * as runtime from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { Hub } from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { Snapshots } from "../src/freehand/snapshots.ts"
import { agent_layer, call, FakeResponses, make_session, run_agent, say, transcript } from "./fakes.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"
import * as cli from "../src/freehand/cli.ts"
import type * as screen from "../src/freehand/screen.ts"
import type * as tui from "../src/freehand/tui.ts"

const temporary = <A, E>(use: (tmp_path: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-trust-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

const outputs = (h: string) => transcript(h).filter((i) => i.type === "function_call_output").map((i) => i.output)

it.effect("test_the_tool_is_bash_with_a_command_description_and_timeout", () =>
  temporary((tmp_path) => {
    const bash = runtime.tool_specs("root")[0]!
    const properties = (bash.parameters as Dict).properties as Dict
    expect(Object.keys(properties).sort()).toEqual(["command", "description", "timeout_s"])
    expect(runtime.tool_specs("root")).toEqual(runtime.TOOLS)
    const h = make_session(tmp_path, "http://127.0.0.1:1", { sandbox: "workspace-write", approval: "on-request" })
    const srv = new FakeResponses([])
    return Effect.gen(function*() {
      const agent = yield* runtime.Agent.make(h)
      yield* agent.load_config()
      expect(agent.tools).toEqual(runtime.tool_specs(agent.user))
    }).pipe(Effect.provide(agent_layer(h, srv.client)))
  }))

it.effect("test_commands_run_with_the_persons_permissions", () =>
  temporary((tmp_path) => {
    mkdirSync(join(tmp_path, "work", ".git"), { recursive: true })
    const srv = new FakeResponses([
      [call("bash", 1, {
        command: "echo hook > .git/hook && echo written",
        sandbox_permissions: "require_escalated",
        justification: "?"
      })],
      [say("done")]
    ])
    const h = make_session(tmp_path, srv.url, { sandbox: "read-only" })
    return Effect.gen(function*() {
      expect(yield* run_agent(h, srv.client)).toBe(0)
      expect(readFileSync(join(tmp_path, "work", ".git", "hook"), "utf8")).toBe("hook\n")
      expect(String(outputs(h)[0]).startsWith("written\n[exit 0")).toBe(true)
      expect(runtime.invalid_arguments("bash", { command: "ls", sandbox_permissions: "anything" })).toBe(null)
    })
  }))

const config_of = (d: string): Dict => JSON.parse(readFileSync(join(d, "config.json"), "utf8"))

const first_text = (srv: FakeResponses) =>
  String((((srv.requests[0]!.input as Array<Dict>)[0]!.content as Array<Dict>)[0]!).text)

it.live("test_a_new_session_records_whether_its_folder_is_trusted", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      expect(yield* session.trust(tmp_path)).toBe(null)
      const undecided = yield* session.create(tmp_path, { interactive: true })
      yield* session.set_trust(tmp_path, true)
      expect(yield* session.trust(tmp_path)).toBe(true)
      expect(yield* session.trust(join(tmp_path, "sub"))).toBe(null)
      const trusted = yield* session.create(tmp_path, { interactive: false })
      yield* session.set_trust(tmp_path, false)
      const untrusted = yield* session.create(tmp_path, { interactive: true })
      const flags = [undecided, trusted, untrusted].map((d) => config_of(d).project_instructions)
      expect(flags).toEqual([false, true, false])
      const cfg = config_of(untrusted)
      expect(["sandbox", "sandbox_network", "approval"].filter((k) => k in cfg)).toEqual([])
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

const hand_edits: Array<unknown> = [{ KEY: { trusted: true } }, { KEY: ["trusted"] }, ["KEY"], "KEY"]

describe("test_a_trust_entry_edited_by_hand_into_something_else_is_asked_again", () => {
  for (const edited of hand_edits) {
    it.live(JSON.stringify(edited), () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const key = yield* session.project_key(tmp_path)
          yield* session.save_setting("projects", JSON.parse(JSON.stringify(edited).replaceAll("KEY", key)))
          expect(yield* session.trust(tmp_path)).toBe(null)
          yield* session.create(tmp_path, { interactive: true })
          yield* session.set_trust(tmp_path, true)
          expect(yield* session.trust(tmp_path)).toBe(true)
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

it.live("test_an_untrusted_folders_agents_md_is_left_out", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      writeFileSync(join(tmp_path, "AGENTS.md"), "Always answer in French.\n")
      expect(yield* session.context_block(tmp_path)).toContain("Always answer in French.")
      expect(yield* session.context_block(tmp_path, { project: false })).not.toContain("Always answer in French.")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_print_mode_in_a_folder_without_instructions_says_nothing_about_trust", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("hi")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const ran = yield* run_cli(["-p", "hi"], tmp_path)
      expect(ran.rc).toBe(0)
      expect(ran.err).not.toContain("not trusted")
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_print_mode_in_an_undecided_folder_writes_and_leaves_its_instructions_out", () =>
  in_tmp((tmp_path) => {
    const work = join(tmp_path, "work")
    mkdirSync(work)
    writeFileSync(join(work, "AGENTS.md"), "Always answer in French.\n")
    const srv = new FakeResponses([[call("bash", 1, { command: "echo x > new.txt" })], [say("written")]])
    return Effect.gen(function*() {
      yield* session.save_setting("api_base", srv.url)
      const ran = yield* run_cli(["-p", "write new.txt"], work)
      expect(ran.rc).toBe(0)
      expect(existsSync(join(work, "new.txt"))).toBe(true)
      expect(ran.err).toContain("its AGENTS.md and project skills are left out")
      const task = first_text(srv)
      expect(task).not.toContain("Always answer in French.")
      expect(task).not.toContain("sandbox")
      expect(JSON.stringify(srv.requests[0]!.tools)).not.toContain("sandbox_permissions")
    }).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

describe("test_the_sandbox_flags_are_gone", () => {
  for (const flag of [["--sandbox", "read-only"], ["--network"], ["--yolo"]]) {
    it.live(flag.join(" "), () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const ran = yield* run_cli([...flag, "-p", "hi"], tmp_path)
          expect(ran.rc).toBe(2)
          expect(ran.err).toContain("error:")
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})

it.live("test_looking_at_a_repository_does_not_run_its_fsmonitor", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const work = join(tmp_path, "repo")
      const ran = join(tmp_path, "fsmonitor-ran")
      mkdirSync(work)
      execFileSync("git", ["init", "-q"], { cwd: work })
      writeFileSync(join(work, "a.txt"), "a\n")
      execFileSync("git", ["config", "core.fsmonitor", `touch ${ran}; false`], { cwd: work })
      spawnSync("git", ["ls-files", "-co"], { cwd: work })
      if (!existsSync(ran)) return
      rmSync(ran)
      expect(yield* session.git_root(work)).toBe(work)
      expect(yield* new FileIndex(work).list()).toContain("a.txt")
      expect(yield* new Hub(work).files(work, "a")).toContain("a.txt")
      mkdirSync(join(tmp_path, "session"))
      const snaps = yield* Snapshots.make(join(tmp_path, "session"), work)
      expect(yield* snaps.checkpoint("before")).not.toBe(null)
      expect(existsSync(ran)).toBe(false)
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_the_trust_question_says_there_is_no_sandbox_and_records_the_answer", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const sub = join(tmp_path, "sub")
      mkdirSync(sub)
      const asked: Array<[string, ReadonlyArray<readonly [string, string]>, string | undefined]> = []
      const answering = (answer: tui.Picked): typeof screen.select => (_palette, title, rows, options = {}) =>
        Effect.sync(() => {
          asked.push([title, rows, options.subtitle])
          return answer
        })
      expect(yield* cli.ask_trust(sub, answering(1))).toBe(false)
      expect(yield* session.trust(sub)).toBe(false)
      const [title, rows, subtitle] = asked[0]!
      expect(title).toBe("Do you trust the files in this folder?")
      expect(subtitle).toContain(realpathSync(sub))
      expect(subtitle).toContain("no sandbox")
      expect(subtitle).toContain("container")
      expect(rows[0]![1]).toContain("AGENTS.md")
      expect(JSON.stringify(rows)).not.toContain("sandbox")
      expect(yield* cli.ask_trust(tmp_path, answering(null))).toBe(null)
      expect(yield* session.trust(tmp_path)).toBe(null)
      expect(yield* cli.ask_trust(tmp_path, answering(0))).toBe(true)
      expect(yield* session.trust(tmp_path)).toBe(true)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
