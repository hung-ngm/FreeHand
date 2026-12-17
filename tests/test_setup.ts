import { describe, expect, it } from "@effect/vitest"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as cli from "../src/freehand/cli.ts"
import * as auth from "../src/freehand/runtime/auth.ts"
import * as providers from "../src/freehand/runtime/providers.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import { call, FakeResponses, meta, say } from "./fakes.ts"
import { cli_layer, freehand_home, in_tmp, new_config, run_cli } from "./headless.ts"
import { Driver, wait_until as drive_until } from "./repl_driver.ts"
import { wait_until } from "./web.ts"

interface Setup {
  readonly client?: HttpClient.HttpClient
  readonly env?: Record<string, string>
  readonly stdin?: string
}

const run = (tmp_path: string, cwd: string, argv: ReadonlyArray<string>, setup: Setup = {}) =>
  run_cli(argv, cwd).pipe(Effect.provide(cli_layer(tmp_path, setup.client, setup.env, setup.stdin)))

const at_home = <A, E>(tmp_path: string, effect: Effect.Effect<A, E, any>) =>
  effect.pipe(Effect.provide(cli_layer(tmp_path))) as Effect.Effect<A, E>

const users = (request: Dict): Array<string> =>
  (request.input as Array<Dict>).filter((i) => i.role === "user")
    .map((i) => ((i.content as Array<Dict>)[0] as Dict).text as string)

const lines = (out: string): Array<Dict> => out.split("\n").filter((l) => l).map((l) => JSON.parse(l))

it.effect("test_settings_that_are_not_valid_json_stop_the_command_line_and_are_never_written_over", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const home = freehand_home(tmp_path)
      mkdirSync(home, { recursive: true })
      const broken = "{\"model\": \"gpt-6-astra\", \"gateway\": {\"api_base\": \"http://127.0.0.1:4000/v1\"},\n " +
        "\"theme\": \"dark\",}\n"
      writeFileSync(join(home, "config.json"), broken)
      const ran = yield* run(tmp_path, tmp_path, ["sessions"])
      expect(ran.rc).toBe(2)
      expect(ran.err).toContain("config.json is not valid JSON (line 2, column ")
      expect(ran.err).toContain("Fix it")
      const failed = yield* at_home(tmp_path, Effect.flip(session.save_setting("theme", "light")))
      expect(failed).toBeInstanceOf(session.SettingsError)
      expect(readFileSync(join(home, "config.json"), "utf8")).toBe(broken)
      expect(yield* at_home(tmp_path, session.load_settings)).toEqual({})
    })
  ))

it.effect("test_settings_must_be_a_json_object", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      mkdirSync(freehand_home(tmp_path), { recursive: true })
      writeFileSync(join(freehand_home(tmp_path), "config.json"), "[\"model\"]\n")
      const ran = yield* run(tmp_path, tmp_path, ["status"])
      expect(ran.rc).toBe(2)
      expect(ran.err).toContain("must hold a JSON object")
    })
  ))

it.effect("test_a_setting_is_saved_next_to_the_others", () =>
  in_tmp((tmp_path) =>
    at_home(
      tmp_path,
      Effect.gen(function*() {
        yield* session.save_setting("model", "gpt-6-astra")
        yield* session.save_setting("theme", "light")
        const home = freehand_home(tmp_path)
        expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")))
          .toEqual({ model: "gpt-6-astra", theme: "light" })
        const names = readdirSync(home)
        expect(names).toContain("config.json")
        expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([])
      })
    )
  ))

it.effect("test_print_mode_without_credentials_says_how_to_get_them_and_sends_nothing", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      let ran = yield* run(tmp_path, tmp_path, ["-p", "say hi"])
      expect(ran.rc).toBe(2)
      for (const said of ["freehand login ", "freehand login openai", "freehand login anthropic"]) {
        expect(ran.err).toContain(said)
      }
      ran = yield* run(tmp_path, tmp_path, ["--provider", "anthropic", "-p", "say hi"])
      expect(ran.rc).toBe(2)
      expect(ran.err).toContain("freehand login anthropic")
      const sessions = yield* at_home(tmp_path, session.sessions_dir)
      expect(existsSync(sessions) ? readdirSync(sessions) : []).toEqual([])
    })
  ))

it.effect("test_a_gateway_or_a_local_server_needs_no_credentials", () =>
  in_tmp((tmp_path) =>
    at_home(
      tmp_path,
      Effect.gen(function*() {
        const gateway = { provider: "openai-responses", api_base: "http://127.0.0.1:4000/v1" }
        expect(yield* session.credentials_problem(gateway)).toBe(null)
        expect(yield* session.credentials_problem({ provider: "openai-chat", api_base: "http://127.0.0.1:11434/v1" }))
          .toBe(null)
        expect(yield* session.credentials_problem({ provider: "openai-responses", auth: "none" })).toBe(null)
        expect(yield* session.credentials_problem({ provider: "openai-responses" })).toContain("freehand login")
      })
    )
  ))

it.effect("test_a_saved_api_key_signs_requests_and_is_never_printed", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      expect((yield* run(tmp_path, tmp_path, ["login", "openai"], { stdin: "sk-saved-key\n" })).rc).toBe(0)
      expect(statSync(join(freehand_home(tmp_path), "auth.json")).mode & 0o777).toBe(0o600)
      expect(yield* at_home(tmp_path, providers.api_key("OPENAI_API_KEY"))).toBe("sk-saved-key")
      expect(yield* at_home(tmp_path, session.credentials_problem({ provider: "openai-responses" }))).toBe(null)
      const status = yield* run(tmp_path, tmp_path, ["status"])
      expect(status.rc).toBe(0)
      expect(status.out).toContain("API key OPENAI_API_KEY: saved")
      expect(status.out + status.err).not.toContain("sk-saved-key")
      const srv = new FakeResponses([[say("hi")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      yield* at_home(tmp_path, session.save_setting("api_key_env", "OPENAI_API_KEY"))
      expect((yield* run(tmp_path, tmp_path, ["-p", "say hi"], { client: srv.client })).rc).toBe(0)
      expect(srv.headers[0]!.authorization).toBe("Bearer sk-saved-key")
      const env = { OPENAI_API_KEY: "sk-from-env" }
      expect((yield* run(tmp_path, tmp_path, ["-p", "say hi"], { client: srv.client, env })).rc).toBe(0)
      expect(srv.headers[1]!.authorization).toBe("Bearer sk-from-env")
      const logout = yield* run(tmp_path, tmp_path, ["logout", "openai"])
      expect(logout.rc).toBe(0)
      expect(logout.out).toContain("Removed")
      expect(yield* at_home(tmp_path, Effect.flatMap(auth.Store.make(), (store) => store.api_keys()))).toEqual({})
    })
  ))

it.effect("test_the_only_credential_decides_the_provider_of_new_sessions", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      yield* at_home(tmp_path, session.save_setting("model", "gpt-6-astra"))
      const anthropic = yield* run(tmp_path, tmp_path, ["login", "anthropic"], { stdin: "sk-ant-saved\n" })
      expect(anthropic.rc).toBe(0)
      expect(anthropic.out).toContain("New sessions use Anthropic")
      const settings = yield* at_home(tmp_path, session.load_settings)
      expect([settings.provider, "model" in settings]).toEqual(["anthropic", false])
      expect((((settings.connections as Dict).current as Dict).config as Dict).model).toBe("gpt-6-astra")
      const cfg = yield* at_home(tmp_path, new_config(tmp_path))
      expect([cfg.provider, cfg.model]).toEqual(["anthropic", "claude-opus-5-5"])
      const openai = yield* run(tmp_path, tmp_path, ["login", "openai"], { stdin: "sk-openai\n" })
      expect(openai.rc).toBe(0)
      expect((yield* at_home(tmp_path, session.load_settings)).provider).toBe("anthropic")
      expect(openai.out).toContain("--default")
      expect((yield* run(tmp_path, tmp_path, ["login", "openai", "--default"], { stdin: "sk-openai\n" })).rc).toBe(0)
      expect((yield* at_home(tmp_path, session.load_settings)).provider).toBe("openai-responses")
    })
  ))

it.effect("test_a_key_for_another_service_is_saved_under_the_name_config_json_uses", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const saved = yield* run(tmp_path, tmp_path, ["login", "--key-env", "GATEWAY_API_KEY"], { stdin: "gw-key\n" })
      expect(saved.rc).toBe(0)
      expect(yield* at_home(tmp_path, providers.api_key("GATEWAY_API_KEY"))).toBe("gw-key")
      expect(saved.out).toContain("\"api_key_env\": \"GATEWAY_API_KEY\"")
      expect((yield* run(tmp_path, tmp_path, ["logout", "--key-env", "GATEWAY_API_KEY"])).rc).toBe(0)
      expect(yield* at_home(tmp_path, providers.api_key("GATEWAY_API_KEY"))).toBe(null)
    })
  ))

it.effect("test_the_persons_own_instructions_come_before_the_projects", () =>
  in_tmp((tmp_path) =>
    at_home(
      tmp_path,
      Effect.gen(function*() {
        const work = join(tmp_path, "work")
        mkdirSync(work)
        writeFileSync(join(work, "AGENTS.md"), "project rules")
        const plain = yield* session.context_block(work)
        expect(plain).not.toContain("user_instructions")
        expect(plain).not.toContain("<skills>")
        const home = freehand_home(tmp_path)
        mkdirSync(home, { recursive: true })
        writeFileSync(join(home, "AGENTS.md"), "always answer in French\n")
        const block = yield* session.context_block(work)
        const mine = join(home, "AGENTS.md")
        expect(block).toContain(`<user_instructions path="${mine}">\nalways answer in French\n</user_instructions>`)
        expect(block.indexOf("always answer in French")).toBeLessThan(block.indexOf("project rules"))
        expect(yield* session.context_block(work, { project: false })).toContain("always answer in French")
      })
    )
  ))

it.effect("test_skills_are_named_with_their_description_and_the_projects_only_in_a_trusted_folder", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const work = join(tmp_path, "work")
      const mine = join(freehand_home(tmp_path), "skills", "release")
      mkdirSync(mine, { recursive: true })
      writeFileSync(
        join(mine, "SKILL.md"),
        "---\nname: release\ndescription: >\n  Cut a release:\n  tag, build, publish.\n---\n# Steps\n"
      )
      const theirs = join(work, ".agents", "skills", "db-migrations")
      mkdirSync(theirs, { recursive: true })
      writeFileSync(join(theirs, "SKILL.md"), "---\ndescription: \"Write and test a schema migration\"\n---\nbody\n")
      mkdirSync(join(work, ".agents", "skills", "not-a-skill"))
      yield* at_home(
        tmp_path,
        Effect.gen(function*() {
          const found = yield* session.skills(work)
          expect(found.map((s) => [s.name, s.description])).toEqual([
            ["release", "Cut a release: tag, build, publish."],
            ["db-migrations", "Write and test a schema migration"]
          ])
          const block = yield* session.context_block(work)
          expect(block).toContain(`- release: Cut a release: tag, build, publish. (${join(mine, "SKILL.md")})`)
          expect(block).toContain(`- db-migrations: Write and test a schema migration (${join(theirs, "SKILL.md")})`)
          expect(block).not.toContain("# Steps")
          const untrusted = yield* session.context_block(work, { project: false })
          expect(untrusted).toContain("release")
          expect(untrusted).not.toContain("db-migrations")
        })
      )
      let ran = yield* run(tmp_path, work, ["skills"])
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("release")
      expect(ran.out).not.toContain("db-migrations")
      yield* at_home(tmp_path, session.set_trust(work, true))
      ran = yield* run(tmp_path, work, ["skills"])
      expect(ran.rc).toBe(0)
      for (const said of ["release", "db-migrations", join(theirs, "SKILL.md")]) expect(ran.out).toContain(said)
    })
  ))

it.effect("test_print_mode_expands_slash_commands_that_are_messages", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      mkdirSync(join(freehand_home(tmp_path), "commands"), { recursive: true })
      writeFileSync(join(freehand_home(tmp_path), "commands", "fix-issue.md"), "Fix issue $ARGUMENTS, with a test.")
      const work = join(tmp_path, "work")
      mkdirSync(join(work, ".freehand", "commands"), { recursive: true })
      writeFileSync(join(work, ".freehand", "commands", "theirs.md"), "The project's own way.")
      const srv = new FakeResponses([[say("one")], [say("two")], [say("three")], [say("four")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      for (
        const argv of [["-p", "/fix-issue 42"], ["-c", "-p", "/review"], ["-c", "-p", "/theirs"], [
          "-c",
          "-p",
          "/fix-issue"
        ]]
      ) {
        expect((yield* run(tmp_path, work, argv, { client: srv.client })).rc).toBe(0)
      }
      const said = users(srv.requests[3]!)
      expect(said[0]!.endsWith("\n\nFix issue 42, with a test.\n")).toBe(true)
      expect(said[0]).not.toContain("/fix-issue")
      expect(said[1]).toContain("Do not change any file.")
      expect(said[1]!.startsWith("/review")).toBe(false)
      expect(said[2]).toBe("/theirs")
      expect(said[3]!.startsWith("Fix issue ")).toBe(true)
    })
  ))

it.effect("test_print_mode_uses_a_trusted_projects_commands", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const work = join(tmp_path, "work")
      mkdirSync(join(work, ".freehand", "commands"), { recursive: true })
      writeFileSync(join(work, ".freehand", "commands", "theirs.md"), "The project's own way.")
      yield* at_home(tmp_path, session.set_trust(work, true))
      const srv = new FakeResponses([[say("done")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      expect((yield* run(tmp_path, work, ["-p", "/theirs now"], { client: srv.client })).rc).toBe(0)
      expect(users(srv.requests[0]!)[0]!.endsWith("The project's own way.\n\nnow\n")).toBe(true)
    })
  ))

it.effect("test_print_mode_continues_the_last_session_of_the_directory", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("first done")], [say("The second answer.")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      const first = yield* run(tmp_path, tmp_path, ["-p", "first task"], { client: srv.client })
      const second = yield* run(tmp_path, tmp_path, ["-c", "--model", "other-model", "-p", "and now this"], {
        client: srv.client
      })
      expect([first.rc, second.rc]).toEqual([0, 0])
      expect(first.out + second.out).toBe("first done\nThe second answer.\n")
      const said = users(srv.requests[1]!)
      expect(said[0]!.endsWith("first task\n")).toBe(true)
      expect(said[1]).toBe("and now this")
      expect(srv.requests[1]!.model).toBe("other-model")
      const found = yield* at_home(tmp_path, session.for_cwd(tmp_path, false))
      expect(found.length).toBe(1)
      expect((found[0]!.meta as Dict).status).toBe("idle")
      expect((yield* run(tmp_path, tmp_path, ["--resume", "no-such-session", "-p", "x"])).rc).toBe(2)
    })
  ))

describe("test_print_mode_resume_gets_a_full_max_turns_budget", () => {
  for (const previous_calls of [1, 2, 3]) {
    it.effect(String(previous_calls), () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const script = Array.from({ length: previous_calls - 1 }, (_, i) => [
            call("bash", i + 1, { command: "true" })
          ])
          script.push([say("first done")], [call("bash", previous_calls, { command: "true" })], [say("second done")])
          const srv = new FakeResponses(script)
          yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
          const ran = yield* run(tmp_path, tmp_path, ["-p", "first task", "--json"], { client: srv.client })
          expect(ran.rc).toBe(0)
          const first = lines(ran.out)
          const d = (yield* at_home(tmp_path, session.find(first[0]!.id as string)))!
          expect(d).not.toBe(null)
          expect(meta(d).turn).toBe(previous_calls)
          const config = JSON.parse(readFileSync(join(d, "config.json"), "utf8"))
          config.max_turns = 2
          writeFileSync(join(d, "config.json"), JSON.stringify(config))
          const resumed = yield* run(tmp_path, tmp_path, ["--resume", basename(d), "-p", "-", "--json"], {
            client: srv.client,
            stdin: "second task\n"
          })
          expect(resumed.rc).toBe(0)
          const second = lines(resumed.out)
          expect(first.at(-1)!.status).toBe("done")
          expect([second[0]!.id, second[0]!.resumed]).toEqual([first[0]!.id, true])
          expect([second.at(-1)!.status, second.at(-1)!.summary]).toEqual(["replied", "second done"])
          expect((second.at(-1)!.usage as Dict).model_calls).toBe(previous_calls + 2)
          expect([meta(d).turn, srv.requests.length]).toEqual([previous_calls + 2, previous_calls + 2])
          expect(meta(d).status).toBe("idle")
          const said = users(srv.requests[previous_calls]!)
          expect(said.length).toBe(2)
          expect(said[0]!.endsWith("first task\n")).toBe(true)
          expect(said[1]).toBe("second task")
          expect((srv.requests[previous_calls]!.input as Array<Dict>).some((i) =>
            i.role === "assistant" && ((i.content as Array<Dict>)[0] as Dict).text === "first done"
          )).toBe(true)
        })
      ))
  }
})

it.effect("test_print_mode_reads_the_task_from_standard_input", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[say("read it")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      const stdin = "explain this failure:\nTraceback ...\n"
      expect((yield* run(tmp_path, tmp_path, ["-p", "-"], { client: srv.client, stdin })).rc).toBe(0)
      expect((yield* run(tmp_path, tmp_path, ["-p", "-"], { client: srv.client, stdin: "" })).rc).toBe(2)
      expect(users(srv.requests[0]!)[0]!.endsWith(stdin)).toBe(true)
      expect(srv.requests.length).toBe(1)
    })
  ))

it.effect("test_the_json_stream_opens_with_the_session_and_closes_with_the_result", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const srv = new FakeResponses([[call("bash", 1, { command: "echo hi" })], [say("said hi")], [say("Again.")]])
      yield* at_home(tmp_path, session.save_setting("api_base", srv.url))
      const ran = yield* run(tmp_path, tmp_path, ["-p", "say hi", "--json"], { client: srv.client })
      const again = yield* run(tmp_path, tmp_path, ["-c", "-p", "again", "--json"], { client: srv.client })
      expect([ran.rc, again.rc]).toEqual([0, 0])
      const first = lines(ran.out)
      const second = lines(again.out)
      expect([first[0]!.type, first[0]!.schema, first[0]!.resumed]).toEqual(["session", 1, false])
      expect(first.map((e) => e.type).filter((t) => t === "tool_start" || t === "tool_end"))
        .toEqual(["tool_start", "tool_end"])
      expect([first.at(-1)!.type, first.at(-1)!.status, first.at(-1)!.summary]).toEqual(["result", "done", "said hi"])
      expect([second[0]!.id, second[0]!.resumed]).toEqual([first[0]!.id, true])
      expect([second.at(-1)!.status, second.at(-1)!.summary]).toEqual(["replied", "Again."])
    })
  ))

it.live("test_signing_in_over_ssh_says_how_the_browser_gets_back_and_opens_none", () =>
  in_tmp((tmp_path) => {
    const spawned: Array<unknown> = []
    const recording = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        spawned.push(command)
        return Effect.die(new Error("nothing may be spawned"))
      })
    )
    const ssh = { SSH_CONNECTION: "10.0.0.2 50000 10.0.0.3 22" }
    return Effect.gen(function*() {
      expect(yield* cli.remote_sign_in().pipe(Effect.provide(cli_layer(tmp_path, undefined, ssh))))
        .toContain("ssh -L 1455:127.0.0.1:1455")
      let out = ""
      let err = ""
      const output = cli.Output((text) => {
        out += text
      }, (text) => {
        err += text
      })
      const signing = yield* Effect.forkChild(
        cli.main(output, ["login", "--port", "0"]).pipe(
          Effect.provideService(session.Cwd, tmp_path),
          Effect.provide(Layer.merge(cli_layer(tmp_path, undefined, ssh), recording))
        )
      )
      yield* wait_until(() => out.includes("/api/accounts/authorize?"))
      yield* Effect.sleep("100 millis")
      expect(err).toContain("ssh -L 0:127.0.0.1:0")
      expect(spawned).toEqual([])
      yield* Fiber.interrupt(signing)
      const here = yield* cli.remote_sign_in().pipe(Effect.provide(cli_layer(tmp_path)))
      expect(here === null || here.includes("container")).toBe(true)
    })
  }))

it.live("test_a_message_without_credentials_is_kept_in_the_input_and_nothing_is_sent", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const store = yield* auth.Store.make()
      yield* store.set_api_key("OPENAI_API_KEY", "sk-about-to-go")
      yield* session.set_trust(tmp_path, true)
      const drv = yield* Driver.make(yield* session.create(tmp_path, { interactive: true }), tmp_path)
      yield* store.set_api_key("OPENAI_API_KEY", null)
      drv.send("hello there\r")
      yield* drive_until(() => drv.app.asking === "Set up Freehand", "the ways to sign in")
      drv.send("\x1b")
      yield* drive_until(() => drv.app.reading && drv.input.text === "hello there", "the message back in the input")
      expect(drv.app.busy).toBe(false)
      expect(drv.app.prefill).toBe("")
      expect(drv.app.turns_started).toBe(0)
      expect(drv.out).toContain("Nothing to sign requests with yet: /login brings the choices back.")
      drv.send("\x15")
      yield* drv.quit()
    })).pipe(Effect.provide(cli_layer(tmp_path)))))
