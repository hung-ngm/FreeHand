import { expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as runtime from "../src/freehand/runtime/agent.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import * as usercommands from "../src/freehand/usercommands.ts"
import { cli_layer, in_tmp } from "./headless.ts"

it.live("test_commands_come_from_files_skills_and_freehand_and_expand_with_their_arguments", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const mine = join(yield* auth.home, "commands")
      mkdirSync(mine, { recursive: true })
      writeFileSync(
        join(mine, "fix-issue.md"),
        "---\ndescription: fix a GitHub issue\n---\nFix issue $ARGUMENTS, with a test."
      )
      writeFileSync(join(mine, "Bad Name.md"), "ignored")
      const project = join(tmp_path, "proj")
      mkdirSync(join(project, ".freehand", "commands"), { recursive: true })
      writeFileSync(
        join(project, ".freehand", "commands", "fix-issue.md"),
        "# The project's own\nFix it the project's way."
      )
      mkdirSync(join(project, ".agents", "skills", "deploy"), { recursive: true })
      writeFileSync(
        join(project, ".agents", "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: ship it\n---\nsteps"
      )
      const listed = yield* usercommands.available(project, true, ["/review"])
      const names = Object.fromEntries(listed.map((c) => [c.name, c]))
      expect(new Set(Object.keys(names))).toEqual(new Set(["init", "fix-issue", "deploy"]))
      expect(names["fix-issue"]!.description).toBe("The project's own")
      const expected = "# The project's own\nFix it the project's way.\n\n42"
      expect(yield* usercommands.expand(project, "/fix-issue 42", true)).toBe(expected)
      expect(yield* usercommands.expand(project, "/fix-issue 42", false)).toBe("Fix issue 42, with a test.")
      expect(yield* usercommands.expand(project, "/deploy staging", true)).toContain("deploy/SKILL.md first")
      expect(yield* usercommands.expand(project, "/deploy", false)).toBe(null)
      expect((yield* usercommands.expand(project, "/init", false))!.startsWith("Look through this repository"))
        .toBe(true)
      expect(yield* usercommands.expand(project, "/review", false)).toContain("Do not change any file.")
      expect(yield* usercommands.expand(project, "/nothing here", false)).toBe(null)
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_run_headless_uses_session_workdir_for_hooks_renderer_and_commands", () =>
  in_tmp((tmp_path) => {
    const project = join(tmp_path, "proj")
    const started = join(tmp_path, "started.json")
    const submit = runtime.Agent.prototype.submit
    const submitted: Array<string> = []
    return Effect.gen(function*() {
      mkdirSync(join(project, ".freehand", "commands"), { recursive: true })
      writeFileSync(join(project, ".freehand", "commands", "greet.md"), "Say hello to $ARGUMENTS")
      yield* session.set_trust(project, true)
      yield* session.save_setting("hooks", { on_session_start: [`cat > '${started}'`] })
      const session_dir = yield* session.create(project, { interactive: false })
      runtime.Agent.prototype.submit = function(text: string) {
        submitted.push(text)
        return Effect.succeed(["replied", "ok"] as const)
      } as typeof submit
      const [rc, summary] = yield* ui.run_headless(session_dir, { console: () => {}, message: "/greet world" })
      expect([rc, summary]).toEqual([0, "ok"])
      expect(JSON.parse(readFileSync(started, "utf8")).cwd).toBe(project)
      expect(submitted).toEqual(["Say hello to world"])
    }).pipe(
      Effect.ensuring(Effect.sync(() => {
        runtime.Agent.prototype.submit = submit
      })),
      Effect.provide(cli_layer(tmp_path, undefined, { OPENAI_API_KEY: "sk-test" }))
    )
  }))
