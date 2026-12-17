import { expect, it } from "@effect/vitest"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as limits from "../src/freehand/limits.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"
import * as ui from "../src/freehand/ui.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { bench_get as get, bench_post, create, type Served, start } from "./web.ts"

const FAKE = `const reply = JSON.parse(process.argv[2])
let pending = ""
for await (const chunk of process.stdin) {
  pending += chunk
  let at
  while ((at = pending.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(pending.slice(0, at))
    pending = pending.slice(at + 1)
    if (!("id" in msg)) continue
    if (msg.method === "account/rateLimits/read") {
      console.log(JSON.stringify({ id: msg.id, ...reply }))
    } else {
      console.log(JSON.stringify({ method: "noise" }))
      console.log(JSON.stringify({ id: msg.id, result: {} }))
    }
  }
}
`
const SNAPSHOT = {
  limitId: "codex",
  planType: "plus",
  primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 1796487151 },
  secondary: { usedPercent: 41.5, windowDurationMins: 10080, resetsAt: 1797074431 }
}

const executable = (path: string, text: string) => {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}

const codex = (tmp_path: string) => {
  const bin = join(tmp_path, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(tmp_path, "codex.js"), FAKE)
  return (reply: Dict) =>
    executable(
      join(bin, "codex"),
      `#!/bin/sh\nexec '${process.execPath}' '${join(tmp_path, "codex.js")}' '${JSON.stringify(reply)}'\n`
    )
}

const with_tools = <A, E, R>(tools: Partial<typeof limits.tools>, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const real = { ...limits.tools }
      Object.assign(limits.tools, tools)
      limits._cache.clear()
      return real
    }),
    () => effect,
    (real) =>
      Effect.sync(() => {
        Object.assign(limits.tools, real)
        limits._cache.clear()
      })
  )

const on_path = (tmp_path: string) => ({ PATH: `${join(tmp_path, "bin")}:${process.env.PATH ?? ""}` })

const in_web = (tmp_path: string, body: (s: Served) => Effect.Effect<void, unknown, any>, env = {}) =>
  Effect.scoped(Effect.gen(function*() {
    const cwd = join(tmp_path, "project")
    mkdirSync(cwd, { recursive: true })
    yield* session.set_trust(cwd, true)
    yield* body(yield* start(cwd))
  })).pipe(Effect.provide(cli_layer(tmp_path, undefined, env)))

it.live("test_chatgpt_limits_come_from_the_codex_app_server", () =>
  in_tmp((tmp_path) => {
    const install = codex(tmp_path)
    return with_tools({}, Effect.gen(function*() {
      install({ result: { rateLimits: {}, rateLimitsByLimitId: { codex: SNAPSHOT } } })
      const found = (yield* limits.read("chatgpt"))!
      expect([found.state, found.plan, found.source]).toEqual(["ok", "plus", "Codex CLI"])
      expect(found.service).toBe("ChatGPT plan")
      expect(JSON.parse(JSON.stringify(found.windows))).toEqual([
        { id: "primary", used_percent: 4.0, minutes: 300, resets_at: 1796487151.0 },
        { id: "secondary", used_percent: 41.5, minutes: 10080, resets_at: 1797074431.0 }
      ])
      install({ error: { code: -32603, message: "should not be asked again within the cache time" } })
      expect(yield* limits.read("chatgpt")).toBe(found)
      expect((yield* limits.read("chatgpt", true))!.state).toBe("error")
    })).pipe(Effect.provide(cli_layer(tmp_path, undefined, on_path(tmp_path))))
  }))

it.live("test_an_expired_codex_sign_in_asks_for_a_login", () =>
  in_tmp((tmp_path) => {
    const install = codex(tmp_path)
    return with_tools({}, Effect.gen(function*() {
      install({ error: { code: -32603, message: "failed to fetch codex rate limits: 401 Unauthorized; body=..." } })
      const found = (yield* limits.read("chatgpt"))!
      expect([found.state, found.login]).toEqual(["signed_out", "codex login"])
      expect(Object.hasOwn(found, "windows")).toBe(false)
    })).pipe(Effect.provide(cli_layer(tmp_path, undefined, on_path(tmp_path))))
  }))

it.live("test_without_codex_the_row_says_how_to_get_it", () =>
  in_tmp((tmp_path) =>
    with_tools({ find_codex: Effect.succeed(null) }, Effect.gen(function*() {
      const found = (yield* limits.read("chatgpt", true))!
      expect([found.state, found.install]).toEqual(["missing", "npm install -g @openai/codex"])
      expect(found.manage).toBe("https://chatgpt.com/settings/usage")
      expect(yield* limits.read("anthropic")).toBe(null)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_limits_lists_only_services_in_use_that_can_report", () =>
  in_tmp((tmp_path) =>
    with_tools({ find_codex: Effect.succeed(null) }, in_web(tmp_path, (s) =>
      Effect.gen(function*() {
        const rows: Array<Dict> = [
          { id: "chatgpt", name: "ChatGPT", present: false },
          { id: "anthropic", name: "Anthropic", present: true }
        ]
        s.hub.credentials = () => Effect.succeed(rows)
        expect((yield* get(s, "limits")).data).toEqual({ items: [] })
        rows[0]!.present = true
        const items = (yield* get(s, "limits")).data.items as Array<Dict>
        expect(items.map((r) => [r.id, r.name, r.state])).toEqual([["chatgpt", "ChatGPT", "missing"]])
      })))
  ))

it.live("test_install_runs_the_fixed_npm_command_only_when_confirmed", () =>
  in_tmp((tmp_path) => {
    const bin = join(tmp_path, "bin")
    const log = join(tmp_path, "npm.log")
    mkdirSync(bin, { recursive: true })
    executable(
      join(bin, "npm"),
      `#!/bin/sh\nprintf '%s' "$*" > '${log}'\nprintf '#!/bin/sh\\n' > '${join(bin, "codex")}'\n` +
        `chmod 755 '${join(bin, "codex")}'\n`
    )
    return with_tools({}, in_web(tmp_path, (s) =>
      Effect.gen(function*() {
        expect((yield* limits.read("chatgpt"))!.can_install).toBe(true)
        expect((yield* bench_post(s, "limits-install", null, { service: "chatgpt" })).status).toBe(400)
        expect(existsSync(log)).toBe(false)
        const odd = yield* bench_post(s, "limits-install", null, { service: "chatgpt; rm -rf ~", confirm: true })
        expect(odd.data.ok).toBe(false)
        expect(existsSync(log)).toBe(false)
        const done = yield* bench_post(s, "limits-install", null, { service: "chatgpt", confirm: true })
        expect(done.data.ok).toBe(true)
        expect(readFileSync(log, "utf8")).toBe("install -g @openai/codex")
        expect(yield* limits.tools.find_codex).toBe(join(bin, "codex"))
        expect(limits._cache.has("chatgpt")).toBe(false)
      }), { PATH: bin, HOME: tmp_path }))
  }))

it.live("test_the_sidebar_names_the_service_in_use", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      expect(yield* ui.service_text({ provider: "anthropic" })).toBe("Anthropic API")
      for (
        const cfg of [
          { provider: "anthropic", api_base: "http://127.0.0.1:4000" },
          { provider: "openai-responses", api_base: "http://127.0.0.1:4000/v1" },
          { provider: "openai-chat", api_base: "http://127.0.0.1:4000/v1" }
        ]
      ) {
        expect(yield* ui.service_text(cfg)).toBe("127.0.0.1:4000")
      }
      expect(yield* ui.service_text({ provider: "copilot" })).toBe("GitHub Copilot")
      expect(yield* ui.service_text({ provider: "openai-responses", auth: "api_key" })).toBe("OpenAI API")
      expect(yield* ui.service_text({ provider: "openai-responses", auth: "auto" }, "chatgpt")).toBe("ChatGPT plan")
      expect(yield* ui.service_text({ provider: "openai-chat", api_base: "https://llm.example/v1" }))
        .toBe("llm.example")
      expect(yield* ui.service_text({ provider: "openai-chat" })).toBe("No service set")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_usage_rows_say_which_service_and_whether_a_plan_paid", () =>
  in_tmp((tmp_path) =>
    in_web(tmp_path, (s) =>
      Effect.gen(function*() {
        const sid = yield* create(s, true)
        const c = yield* s.hub.controller(sid)
        writeFileSync(join(c.dir, "messages.json"), JSON.stringify([{ text: "A task", time: 1 }]))
        yield* session.set_title(c.dir, "A task")
        const row = () =>
          Effect.map(get(s, "usage"), (got) => (got.data.items as Array<Dict>).find((r) => r.id === sid)!)
        const config = JSON.parse(readFileSync(join(c.dir, "config.json"), "utf8")) as Dict
        const first = yield* row()
        expect(first.service).toBe(yield* ui.service_text(config))
        expect(first.plan).toBe((ui.PLAN_SERVICES as ReadonlyArray<unknown>).includes(first.service))
        c.agent.meta.auth = "chatgpt"
        yield* c.agent.save_meta()
        writeFileSync(
          join(c.dir, "config.json"),
          JSON.stringify({ ...config, provider: "openai-responses", api_base: "https://api.openai.com/v1" })
        )
        const after = yield* row()
        expect([after.service, after.plan]).toEqual(["ChatGPT plan", true])
      }))
  ))
