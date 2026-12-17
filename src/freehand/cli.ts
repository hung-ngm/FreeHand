import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Result from "effect/Result"
import type * as Scope from "effect/Scope"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as acp from "./acp.ts"
import * as acp_mcp from "./acp_mcp.ts"
import * as connections from "./connections.ts"
import * as copilot_bridge from "./copilot_bridge.ts"
import * as daemon from "./daemon.ts"
import * as export_ from "./export.ts"
import * as google from "./google.ts"
import * as mcp from "./mcp.ts"
import * as agent from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import * as calltrace from "./runtime/calltrace.ts"
import * as copilot from "./runtime/copilot.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dumps,
  exception_str,
  exception_text,
  field,
  format_fixed,
  format_g,
  getenv,
  group_thousands,
  isDict,
  json_error,
  loads,
  path_join,
  py_eq,
  py_float,
  py_int,
  py_or,
  py_repr,
  py_str,
  py_strip,
  rstrip,
  truthy,
  utf8_decode,
  which
} from "./runtime/pycompat.ts"
import * as server from "./server.ts"
import * as screen from "./screen.ts"
import * as session from "./session.ts"
import * as stats from "./stats.ts"
import * as style from "./style.ts"
import * as ui from "./ui.ts"
import * as usercommands from "./usercommands.ts"

const HELP_LINES = [
  "usage: freehand [-h] [--version] [-p TASK] [--json] [-c] [--resume [SESSION]]",
  "                [--fork] [--model SESSION_MODEL]",
  "                [--effort {none,low,medium,high,xhigh,max}]",
  "                [--provider {openai-responses,openai-chat,anthropic,copilot}]",
  "                [--api-base API_BASE] [--api-key-env API_KEY_ENV]",
  "                {login,logout,status,models,sessions,trace,skills,mcp,acp,web,stats,doctor,gc,update,check} ...",
  "",
  "An agent harness that leaves the decisions to the model. Run without a command",
  "for an interactive session in the current directory.",
  "",
  "positional arguments:",
  "  {login,logout,status,models,sessions,trace,skills,mcp,acp,web,stats,doctor,gc,update,check}",
  "    login               Continue with ChatGPT (your ChatGPT plan), or save an",
  "                        API key: `login openai`, `login anthropic`, or sign in",
  "                        with `login copilot`",
  "    logout              revoke and remove the ChatGPT sign-in, or remove a",
  "                        saved API key",
  "    status              show the sign-in and which API keys are there",
  "    models              list the models you can use, or sync pricing/context",
  "                        windows",
  "    sessions            list, export or delete sessions",
  "    trace               what each model call of a session was sent and got",
  "                        back",
  "    skills              list the skills a session here is told about",
  "    mcp                 MCP servers: list, add, remove; `tools` and `call`",
  "                        reach one from a command",
  "    acp                 ACP v1 agent over stdio for editors and other clients",
  "    web                 the interface in a browser window, served to this",
  "                        machine only",
  "    stats               token use: Freehand, and Codex and Claude Code from",
  "                        their local logs",
  "    doctor              offline environment and security self-check (no API",
  "                        calls)",
  "    gc                  reclaim disk space under ~/.freehand (old trash,",
  "                        orphan traces, snapshots)",
  "    update              upgrade Freehand with the tool that installed it (uv,",
  "                        pipx or pip)",
  "    check               live check of a provider or sign-in with a tiny agent",
  "                        run",
  "",
  "options:",
  "  -h, --help            show this help message and exit",
  "  --version             show program's version number and exit",
  "  -p, --print TASK      run TASK without the interactive UI; activity goes to",
  "                        stderr, the final summary to stdout. `-p -` reads TASK",
  "                        from standard input",
  "  --json                with -p: print one JSON event per line on stdout",
  "                        (text, tool_start, tool_end, context_edit, ..., then",
  "                        result)",
  "  -c, --continue        continue the most recent session in this directory",
  "                        (with -p: TASK is its next message)",
  "  --resume [SESSION]    resume a session by ID (prefix), or pick one from this",
  "                        directory",
  "  --fork, --fork-session",
  "                        with --resume or -c: go on in a copy of the session,",
  "                        leaving it as it was",
  "  --model SESSION_MODEL",
  "                        model for this session",
  "  --effort {none,low,medium,high,xhigh,max}",
  "                        reasoning effort for this session, among those the",
  "                        model takes (none: thinking off)",
  "  --provider {openai-responses,openai-chat,anthropic,copilot}",
  "                        the model API: OpenAI Responses (default; ChatGPT",
  "                        sign-in or OPENAI_API_KEY), Anthropic",
  "                        (ANTHROPIC_API_KEY), Copilot (official SDK), or",
  "                        OpenAI-compatible Chat Completions (--api-base)",
  "  --api-base API_BASE   API base URL, e.g. https://openrouter.ai/api/v1 for",
  "                        --provider openai-chat",
  "  --api-key-env API_KEY_ENV",
  "                        environment variable that holds the API key",
]

export const UNTRUSTED_HEADLESS = "This folder is not trusted, so its AGENTS.md and project skills are left out. To " +
  "load them, run `freehand` here once and trust the folder."
export const VALUE_OPTIONS = new Set([
  "-p",
  "--print",
  "--model",
  "--effort",
  "--provider",
  "--api-base",
  "--api-key-env"
])
export const EFFORT_CHOICES = ["none", "low", "medium", "high", "xhigh", "max"]
export const COMMANDS: Record<string, number | null> = {
  login: null,
  logout: null,
  status: null,
  models: null,
  sessions: null,
  trace: null,
  skills: null,
  mcp: null,
  acp: null,
  web: null,
  stats: null,
  doctor: null,
  gc: null,
  update: null,
  check: null
}
const USAGE = HELP_LINES.slice(0, 6).join("\n") + "\n"
const HELP = HELP_LINES.join("\n") + "\n"

export interface Output {
  readonly out: ui.Writer
  readonly err: ui.Writer
}

export const Output = (out: ui.Writer, err: ui.Writer): Output => ({ out, err })

export class ArgumentError {
  readonly message: string
  constructor(message: string) {
    this.message = message
  }
}

export interface Args {
  task: string | null
  json: boolean
  cont: boolean
  resume: string | null
  fork: boolean
  session_model: string | null
  session_effort: string | null
  provider: string | null
  api_base: string | null
  api_key_env: string | null
  command: string | null
  rest: Array<string>
  first: string | null
  help: boolean
  version: boolean
}

const LONG: Record<string, string> = {
  "--help": "help",
  "--version": "version",
  "--print": "task",
  "--json": "json",
  "--continue": "cont",
  "--resume": "resume",
  "--fork": "fork",
  "--fork-session": "fork",
  "--model": "session_model",
  "--effort": "session_effort",
  "--provider": "provider",
  "--api-base": "api_base",
  "--api-key-env": "api_key_env"
}
const SHORT: Record<string, string> = { "-h": "help", "-p": "task", "-c": "cont" }
const FLAGS = new Set(["help", "version", "json", "cont", "fork"])
const NAMES: Record<string, string> = {
  help: "-h/--help",
  version: "--version",
  task: "-p/--print",
  json: "--json",
  cont: "-c/--continue",
  resume: "--resume",
  fork: "--fork/--fork-session",
  session_model: "--model",
  session_effort: "--effort",
  provider: "--provider",
  api_base: "--api-base",
  api_key_env: "--api-key-env"
}
const CHOICES: Record<string, ReadonlyArray<string>> = {
  session_effort: EFFORT_CHOICES,
  provider: Object.keys(providers.PROVIDERS)
}

const choose = (choices: ReadonlyArray<string>) => choices.map(py_repr).join(", ")

const is_value = (arg: string | undefined): arg is string => arg !== undefined && (arg === "-" || !arg.startsWith("-"))

export const first_message = (
  argv: ReadonlyArray<string>,
  commands: ReadonlySet<string>
): readonly [Array<string>, string | null] => {
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]!
    if (arg === "--") return [[...argv], null]
    if (arg.startsWith("-")) {
      i += VALUE_OPTIONS.has(arg) ? 2 : 1
      if (arg === "--resume" && i < argv.length && !argv[i]!.startsWith("-") && !commands.has(argv[i]!)) i += 1
      continue
    }
    if (commands.has(arg)) return [[...argv], null]
    return [[...argv.slice(0, i), ...argv.slice(i + 1)], arg]
  }
  return [[...argv], null]
}

export const parse = (argv: ReadonlyArray<string>): Args => {
  const args: Args = {
    task: null,
    json: false,
    cont: false,
    resume: null,
    fork: false,
    session_model: null,
    session_effort: null,
    provider: null,
    api_base: null,
    api_key_env: null,
    command: null,
    rest: [],
    first: null,
    help: false,
    version: false
  }
  const unrecognized: Array<string> = []
  const set = (dest: string, value: string) => {
    const choices = CHOICES[dest]
    if (choices && !choices.includes(value)) {
      throw new ArgumentError(
        `argument ${NAMES[dest]}: invalid choice: ${py_repr(value)} (choose from ${choose(choices)})`
      )
    }
    ;(args as unknown as Record<string, unknown>)[dest] = value
  }
  const flag = (dest: string) => {
    ;(args as unknown as Record<string, unknown>)[dest] = true
    if (dest === "help") args.help = true
  }
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]!
    if (arg === "--") {
      const extra = argv.slice(i + 1)
      if (extra.length && args.command === null) {
        if (!Object.hasOwn(COMMANDS, extra[0]!)) {
          throw new ArgumentError(
            `argument command: invalid choice: ${py_repr(extra[0])} (choose from ${choose(Object.keys(COMMANDS))})`
          )
        }
        args.command = extra[0]!
        args.rest = extra.slice(1)
      }
      break
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eq = arg.indexOf("=")
      const name = eq < 0 ? arg : arg.slice(0, eq)
      const explicit = eq < 0 ? null : arg.slice(eq + 1)
      let option = Object.hasOwn(LONG, name) ? name : null
      if (option === null) {
        const matches = Object.keys(LONG).filter((key) => key.startsWith(name))
        if (matches.length > 1) {
          throw new ArgumentError(`ambiguous option: ${name} could match ${matches.join(", ")}`)
        }
        option = matches[0] ?? null
      }
      if (option === null) {
        unrecognized.push(arg)
        i += 1
        continue
      }
      const dest = LONG[option]!
      if (FLAGS.has(dest)) {
        if (explicit !== null) {
          throw new ArgumentError(`argument ${NAMES[dest]}: ignored explicit argument ${py_repr(explicit)}`)
        }
        flag(dest)
        i += 1
      } else if (dest === "resume") {
        if (explicit !== null) {
          args.resume = explicit
          i += 1
        } else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("-")) {
          args.resume = argv[i + 1]!
          i += 2
        } else {
          args.resume = ""
          i += 1
        }
      } else if (explicit !== null) {
        set(dest, explicit)
        i += 1
      } else if (is_value(argv[i + 1])) {
        set(dest, argv[i + 1]!)
        i += 2
      } else {
        throw new ArgumentError(`argument ${NAMES[dest]}: expected one argument`)
      }
      if (args.help) return args
      continue
    }
    if (arg.startsWith("-") && arg !== "-") {
      let cluster = arg
      let consumed = 1
      while (cluster.length > 1) {
        const option = cluster.slice(0, 2)
        if (!Object.hasOwn(SHORT, option)) {
          unrecognized.push(cluster === arg ? arg : cluster)
          break
        }
        const dest = SHORT[option]!
        if (FLAGS.has(dest)) {
          flag(dest)
          if (args.help) return args
          cluster = cluster.length > 2 ? "-" + cluster.slice(2) : ""
          continue
        }
        const attached = cluster.slice(2)
        if (attached) set(dest, attached)
        else if (is_value(argv[i + 1])) {
          set(dest, argv[i + 1]!)
          consumed = 2
        } else throw new ArgumentError(`argument ${NAMES[dest]}: expected one argument`)
        break
      }
      i += consumed
      continue
    }
    if (args.command === null) {
      if (!Object.hasOwn(COMMANDS, arg)) {
        throw new ArgumentError(
          `argument command: invalid choice: ${py_repr(arg)} (choose from ${choose(Object.keys(COMMANDS))})`
        )
      }
      args.command = arg
      args.rest = argv.slice(i + 1)
      break
    }
    unrecognized.push(arg)
    i += 1
  }
  if (args.command === "skills" && args.rest.length && !args.rest.every((a) => a === "-h" || a === "--help")) {
    unrecognized.push(...args.rest.filter((a) => a !== "-h" && a !== "--help"))
  }
  if (unrecognized.length) throw new ArgumentError(`unrecognized arguments: ${unrecognized.join(" ")}`)
  return args
}

export type Services = ui.HeadlessServices | Stdio.Stdio

const read_stdin: Effect.Effect<string, never, Stdio.Stdio> = Effect.gen(function*() {
  const stdio = yield* Stdio.Stdio
  const chunks = yield* Stream.runCollect(stdio.stdin).pipe(Effect.orElseSucceed(() => [] as Array<Uint8Array>))
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return utf8_decode(bytes, "replace").replace(/\r\n?/g, "\n")
})

const same_skills = (a: ReadonlyArray<Dict>, b: ReadonlyArray<Dict>): boolean => dumps(a) === dumps(b)

export const run_print = (
  output: Output,
  task_given: string,
  cwd: string,
  overrides: Dict,
  as_json = false,
  options: { readonly cont?: boolean; readonly resume?: string | null } = {}
): Effect.Effect<number, agent.SessionBusy, Services> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const resume = options.resume ?? null
    let task = task_given
    if (py_strip(task) === "-") task = yield* read_stdin
    if (!py_strip(task)) {
      output.err("No task: give it after -p, or use `-p -` and write it to standard input.\n")
      return 2
    }
    let d: string | null = null
    if (resume) {
      d = yield* session.find(resume)
      if (d === null) {
        output.err(`No single session matches ${py_repr(resume)} (see \`freehand sessions --all\`).\n`)
        return 2
      }
    } else if (options.cont || resume !== null) {
      const found = yield* session.for_cwd(cwd, false)
      if (found.length) d = String(found[0]!.path)
      else output.err("No earlier session in this directory; starting a new one.\n")
    }
    const json_out = as_json ? output.out : null
    let rc: number
    let summary: string
    if (d !== null) {
      const bound = ["provider", "api_base", "api_key_env"].filter((k) => Object.hasOwn(overrides, k))
      if (bound.length) {
        output.err(`Ignored for a resumed session: ${bound.map((k) => "--" + k.replaceAll("_", "-")).join(", ")}.\n`)
      }
      ;[rc, summary] = yield* ui.run_headless(d, {
        console: output.err,
        json_out,
        message: py_strip(task),
        overrides: Object.fromEntries(Object.entries(overrides).filter(([k]) => !bound.includes(k)))
      })
    } else {
      const trusted = (yield* session.trust(cwd)) === true
      if (!trusted) {
        const files = yield* session.project_files(cwd)
        if (files.length || !same_skills(yield* session.skills(cwd), yield* session.skills(cwd, false))) {
          output.err(UNTRUSTED_HEADLESS + "\n")
        }
      }
      d = yield* session.create(cwd, { interactive: false, overrides })
      const created = yield* agent.Agent.make(d)
      yield* created.load_config()
      const problem = yield* session.credentials_problem(created.cfg)
      if (problem) {
        yield* Effect.ignore(fs.remove(d, { recursive: true }))
        yield* Effect.ignore(fs.remove(calltrace.trace_dir(d), { recursive: true }))
        output.err(problem + "\n")
        if (as_json) output.out(dumps({ type: "result", status: "error", summary: problem }) + "\n")
        return 2
      }
      const message = (yield* usercommands.expand(cwd, py_strip(task), trusted, Object.keys(ui.COMMANDS))) ??
        py_strip(task)
      const block = yield* session.context_block(cwd, { project: trusted })
      yield* fs.writeFileString(`${d}/task.md`, block + message + "\n").pipe(Effect.orDie)
      ;[rc, summary] = yield* ui.run_headless(d, { console: output.err, json_out })
    }
    if (summary) (rc === 0 ? output.out : output.err)(summary + "\n")
    return rc
  })

const WEB_USAGE = "usage: freehand web [-h] [--port PORT] [--no-open] [--background] [--json]\n"

export const cmd_web = (output: Output, rest: ReadonlyArray<string>): Effect.Effect<number, never, Services> =>
  Effect.scoped(Effect.gen(function*() {
    let port = 0
    let no_open = false
    let as_json = false
    let background = false
    let as_daemon = false
    const unrecognized: Array<string> = []
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      const value = arg === "--port" ? rest[++i] : arg.startsWith("--port=") ? arg.slice("--port=".length) : null
      if (arg === "--port" || value !== null) {
        if (value === undefined || value === null || !/^[+-]?\d+$/.test(value.trim())) {
          output.err(WEB_USAGE + `freehand web: error: argument --port: ${value === undefined
            ? "expected one argument"
            : `invalid int value: ${py_repr(value)}`}\n`)
          return 2
        }
        port = Number(value)
      } else if (arg === "--no-open") no_open = true
      else if (arg === "--json") as_json = true
      else if (arg === "--background") background = true
      else if (arg === "--daemon") as_daemon = true
      else unrecognized.push(arg)
    }
    if (unrecognized.length) {
      output.err(USAGE + `freehand: error: unrecognized arguments: ${unrecognized.join(" ")}\n`)
      return 2
    }
    const cwd = yield* session.Cwd
    if (as_daemon) return yield* daemon.serve(cwd).pipe(Effect.orDie)
    if (background) {
      return yield* daemon.ensure(cwd).pipe(
        Effect.map((found) => {
          output.out(dumps(found) + "\n")
          return 0
        }),
        Effect.catchTag("StartFailed", (error) =>
          Effect.sync(() => {
            output.err(error.message + "\n")
            return 1
          })),
        Effect.orDie
      )
    }
    const started = yield* Effect.exit(server.make_server(cwd, port))
    if (Exit.isFailure(started)) {
      output.err(`Could not listen on 127.0.0.1:${port} (${exception_text(Cause.squash(started.cause))}).\n`)
      return 1
    }
    const { hub, port: bound } = started.value
    const url = server.address(bound, hub)
    if (as_json) {
      output.out(dumps({ url, version: agent.VERSION }) + "\n")
    } else {
      output.out(`Freehand ${agent.VERSION} is at ${url}\n` +
        "It answers this machine only, and only someone with this address. Ctrl-C stops it.\n")
      if (!no_open) yield* Effect.forkScoped(open_browser(url))
    }
    yield* yield* ui.Sigint
    return 0
  }))

const open_browser = (url: string): Effect.Effect<void, never, session.Services> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open"
    const handle = yield* spawner.spawn(ChildProcess.make(opener, [url], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore"
    }))
    yield* handle.exitCode
  })).pipe(Effect.ignore)

export const cmd_skills = (output: Output): Effect.Effect<number, never, session.Services> =>
  Effect.gen(function*() {
    const cwd = yield* session.Cwd
    const trusted = (yield* session.trust(cwd)) === true
    const found = yield* session.skills(cwd, trusted)
    for (const s of found) {
      output.out(`${String(s.name)}  ${String(s.description).slice(0, 100)}\n    ${String(s.path)}\n`)
    }
    if (!found.length) {
      output.out("No skills. A skill is a directory with a SKILL.md that opens with `name:` and `description:`, in:\n")
      for (const d of yield* session.skill_dirs(cwd, trusted)) output.out(`  ${d}\n`)
    }
    if (!trusted) output.out("This folder is not trusted, so its own skills are left out.\n")
    return 0
  })

const SUB_HELP: Record<string, ReadonlyArray<string>> = {
  login: [
    "usage: freehand login [-h] [--key-env NAME] [--default] [--region REGION]",
    "                      [--resource RESOURCE] [--deployment DEPLOYMENT]",
    "                      [--project PROJECT] [--new-account] [--port PORT]",
    "                      [--no-browser] [--allow-plaintext]",
    "                      [{chatgpt,copilot,openai,anthropic,openrouter,gemini,deepseek,kimi,k" +
      "imi-cn,qwen,qwen-cn,zai,zhipu,minimax,minimax-cn,xai,groq,mistral,bedrock,bedrock-openai,a" +
      "zure,azure-claude,vertex,vertex-claude}]",
    "",
    "positional arguments:",
    "  {chatgpt,copilot,openai,anthropic,openrouter,gemini,deepseek,kimi,kimi-cn,qwen,qwen-cn,z" +
      "ai,zhipu,minimax,minimax-cn,xai,groq,mistral,bedrock,bedrock-openai,azure,azure-claude,ver" +
      "tex,vertex-claude}",
    "                        chatgpt (the default) signs in through the browser;",
    "                        openai and anthropic ask for an API key; vertex and",
    "                        vertex-claude use the Google Cloud sign-in",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --key-env NAME        save a key under this variable's name instead, for a",
    "                        gateway or another service that config.json names with",
    "                        \"api_key_env\"",
    "  --default             make this the provider of new sessions",
    "  --region REGION       the region of a regional service (bedrock: default",
    "                        AWS_REGION or us-east-1)",
    "  --resource RESOURCE   the resource name in an Azure service's address",
    "                        (azure, azure-claude)",
    "  --deployment DEPLOYMENT",
    "                        the deployment name an Azure service calls the model",
    "                        by",
    "  --project PROJECT     the Google Cloud project of a Vertex AI service",
    "                        (default GOOGLE_CLOUD_PROJECT)",
    "  --new-account         register another ChatGPT account",
    "  --port PORT           local callback port (default 1455)",
    "  --no-browser          print the sign-in link instead of opening a browser",
    "  --allow-plaintext     copilot: agree, without being asked, that the GitHub",
    "                        sign-in is kept in a file under Freehand's home",
    "                        instead of the system keychain"
  ],
  logout: [
    "usage: freehand logout [-h] [--key-env NAME]",
    "                       [{chatgpt,copilot,openai,anthropic,openrouter,gemini,deepseek,kimi," +
      "kimi-cn,qwen,qwen-cn,zai,zhipu,minimax,minimax-cn,xai,groq,mistral,bedrock,bedrock-openai," +
      "azure,azure-claude}]",
    "",
    "positional arguments:",
    "  {chatgpt,copilot,openai,anthropic,openrouter,gemini,deepseek,kimi,kimi-cn,qwen,qwen-cn,z" +
      "ai,zhipu,minimax,minimax-cn,xai,groq,mistral,bedrock,bedrock-openai,azure,azure-claude}",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --key-env NAME        remove the key saved under this variable's name"
  ],
  status: [
    "usage: freehand status [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  models: [
    "usage: freehand models [-h]",
    "                       [--provider {openai-responses,openai-chat,anthropic,copilot}]",
    "                       [--sync] [--catalog-url CATALOG_URL]",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --provider {openai-responses,openai-chat,anthropic,copilot}",
    "                        default: the provider of new sessions",
    "  --sync                refresh models.json context windows and pricing from",
    "                        the model catalog (models.dev)",
    "  --catalog-url CATALOG_URL",
    "                        override the catalog JSON URL for --sync"
  ],
  sessions: [
    "usage: freehand sessions [-h] [--all] [--limit LIMIT] [-o OUTPUT] [--html]",
    "                         [-y]",
    "                         [{list,export,rm}] [id]",
    "",
    "positional arguments:",
    "  {list,export,rm}",
    "  id                   session ID (a unique prefix is enough)",
    "",
    "options:",
    "  -h, --help           show this help message and exit",
    "  --all                list sessions from every directory",
    "  --limit LIMIT",
    "  -o, --output OUTPUT  export: write to this file instead of stdout (.html for",
    "                       a web page)",
    "  --html               export: a self-contained web page instead of Markdown",
    "  -y, --yes            rm: do not ask"
  ],
  trace: [
    "usage: freehand trace [-h] [--request REQUEST] [--verify] [-o OUTPUT] [id]",
    "",
    "positional arguments:",
    "  id                   session ID (a unique prefix; default: the latest",
    "                       session here)",
    "",
    "options:",
    "  -h, --help           show this help message and exit",
    "  --request REQUEST    print request N exactly as it was sent (JSON)",
    "  --verify             rebuild every request and check it against its hash",
    "  -o, --output OUTPUT  --request: write to this file instead of stdout"
  ],
  skills: [
    "usage: freehand skills [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  mcp: [
    "usage: freehand mcp [-h] {list,add,remove,_daemon,tools,call} ...",
    "",
    "positional arguments:",
    "  {list,add,remove,_daemon,tools,call}",
    "    list                the servers in config.json",
    "    add                 add a server: `add NAME -- COMMAND [ARGS...]` or `add",
    "                        NAME --url URL`",
    "    remove              remove a server",
    "    _daemon             ==SUPPRESS==",
    "    tools               a server's tools; with a tool's name, its description",
    "                        and input schema",
    "    call                call a tool: `call NAME TOOL '{\"key\": \"value\"}'` (`-`",
    "                        reads the JSON from stdin)",
    "",
    "options:",
    "  -h, --help            show this help message and exit"
  ],
  "mcp list": [
    "usage: freehand mcp list [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  "mcp add": [
    "usage: freehand mcp add [-h] [--url URL] [--header NAME=VALUE]",
    "                        [--env NAME=VALUE] [--persistent]",
    "                        NAME [COMMAND ...]",
    "",
    "positional arguments:",
    "  NAME",
    "  COMMAND              after `--`: the command that starts the server",
    "",
    "options:",
    "  -h, --help           show this help message and exit",
    "  --url URL            a server reached over HTTP",
    "  --header NAME=VALUE  a header for --url; ${VAR} is taken from the",
    "                       environment at each call",
    "  --env NAME=VALUE     a variable for the server's process; ${VAR} is taken",
    "                       from the environment at each call",
    "  --persistent         keep a stdio server running in the background across",
    "                       calls (idle timeout 5 min)"
  ],
  "mcp remove": [
    "usage: freehand mcp remove [-h] NAME",
    "",
    "positional arguments:",
    "  NAME",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  "mcp _daemon": [
    "usage: freehand mcp _daemon [-h] NAME",
    "",
    "positional arguments:",
    "  NAME",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  "mcp tools": [
    "usage: freehand mcp tools [-h] [--json] [--timeout TIMEOUT] NAME [tool]",
    "",
    "positional arguments:",
    "  NAME",
    "  tool",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --json             every tool with its schema, as JSON",
    "  --timeout TIMEOUT  seconds to wait for the server (default 120)"
  ],
  "mcp call": [
    "usage: freehand mcp call [-h] [--timeout TIMEOUT] NAME tool [arguments]",
    "",
    "positional arguments:",
    "  NAME",
    "  tool",
    "  arguments",
    "",
    "options:",
    "  -h, --help         show this help message and exit",
    "  --timeout TIMEOUT  seconds to wait for the server (default 120)"
  ],
  web: [
    "usage: freehand web [-h] [--port PORT] [--no-open] [--background] [--json]",
    "",
    "options:",
    "  -h, --help    show this help message and exit",
    "  --port PORT   port on 127.0.0.1 (default: any free one)",
    "  --no-open     print the address instead of opening a browser",
    "  --background  for the desktop app: use the server running in the background,",
    "                or start one that outlives the app, and print its address as",
    "                one JSON line",
    "  --json        print the address as one JSON line and open nothing (what the",
    "                desktop app uses)"
  ],
  stats: [
    "usage: freehand stats [-h] [--days DAYS] [--by-model]",
    "",
    "options:",
    "  -h, --help   show this help message and exit",
    "  --days DAYS  period in days (default 7)",
    "  --by-model   one row per tool and model"
  ],
  doctor: [
    "usage: freehand doctor [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  gc: [
    "usage: freehand gc [-h] [--days DAYS] [--dry-run]",
    "",
    "options:",
    "  -h, --help   show this help message and exit",
    "  --days DAYS  clean trash and outputs older than this many days (default 30)",
    "  --dry-run    show what would be removed without deleting anything"
  ],
  acp: [
    "usage: freehand acp [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  update: [
    "usage: freehand update [-h]",
    "",
    "options:",
    "  -h, --help  show this help message and exit"
  ],
  check: [
    "usage: freehand check [-h]",
    "                      [--provider {openai-responses,openai-chat,anthropic,copilot}]",
    "                      [--api-base API_BASE] [--api-key-env API_KEY_ENV]",
    "                      [--model MODEL] [--effort {low,medium,high}]",
    "                      [{openai,anthropic,openrouter,gemini,deepseek,kimi,kimi-cn,qwen,qwen" +
      "-cn,zai,zhipu,minimax,minimax-cn,xai,groq,mistral,bedrock,bedrock-openai,azure,azure-claud" +
      "e}]",
    "",
    "positional arguments:",
    "  {openai,anthropic,openrouter,gemini,deepseek,kimi,kimi-cn,qwen,qwen-cn,zai,zhipu,minimax" +
      ",minimax-cn,xai,groq,mistral,bedrock,bedrock-openai,azure,azure-claude}",
    "                        service preset (e.g. gemini, deepseek)",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --provider {openai-responses,openai-chat,anthropic,copilot}",
    "  --api-base API_BASE   API base URL",
    "  --api-key-env API_KEY_ENV",
    "                        environment variable holding the API key",
    "  --model MODEL         model slug (default: preset model, or gpt-6.1-sol on",
    "                        ChatGPT)",
    "  --effort {low,medium,high}",
    "                        reasoning effort (default low)"
  ]
}

export const DIST = "freehand-ai"
export const SOURCE = "git+https://github.com/microsoft/FreeHand"
export const CHECK_MODEL = "gpt-6.1-sol"
export const KEY_SERVICES: Record<string, readonly [string, string, string]> = {
  openai: ["OpenAI", providers.RESPONSES, "OPENAI_API_KEY"],
  anthropic: ["Anthropic", providers.ANTHROPIC, "ANTHROPIC_API_KEY"],
  openrouter: ["OpenRouter", providers.CHAT, "OPENROUTER_API_KEY"],
  gemini: ["Google Gemini", providers.CHAT, "GEMINI_API_KEY"],
  deepseek: ["DeepSeek", providers.CHAT, "DEEPSEEK_API_KEY"],
  kimi: ["Moonshot Kimi", providers.CHAT, "MOONSHOT_API_KEY"],
  "kimi-cn": ["Moonshot Kimi (CN)", providers.CHAT, "MOONSHOT_API_KEY"],
  qwen: ["Alibaba Qwen", providers.CHAT, "DASHSCOPE_API_KEY"],
  "qwen-cn": ["Alibaba Qwen (CN)", providers.CHAT, "DASHSCOPE_API_KEY"],
  zai: ["Z.ai GLM", providers.CHAT, "ZAI_API_KEY"],
  zhipu: ["Zhipu GLM (CN)", providers.CHAT, "ZHIPU_API_KEY"],
  minimax: ["MiniMax", providers.CHAT, "MINIMAX_API_KEY"],
  "minimax-cn": ["MiniMax (CN)", providers.CHAT, "MINIMAX_API_KEY"],
  xai: ["xAI", providers.CHAT, "XAI_API_KEY"],
  groq: ["Groq", providers.CHAT, "GROQ_API_KEY"],
  mistral: ["Mistral", providers.CHAT, "MISTRAL_API_KEY"],
  bedrock: ["Amazon Bedrock", providers.ANTHROPIC, "AWS_BEARER_TOKEN_BEDROCK"],
  "bedrock-openai": ["Bedrock (OpenAI API)", providers.CHAT, "AWS_BEARER_TOKEN_BEDROCK"],
  azure: ["Azure OpenAI", providers.RESPONSES, "AZURE_OPENAI_API_KEY"],
  "azure-claude": ["Azure Foundry Claude", providers.ANTHROPIC, "ANTHROPIC_FOUNDRY_API_KEY"]
}
export const GOOGLE_SERVICES: Record<string, readonly [string, string]> = {
  vertex: ["Google Vertex AI", providers.CHAT],
  "vertex-claude": ["Vertex AI Claude", providers.ANTHROPIC]
}
export const CHECK_TASK = "This is a connectivity check of the Freehand harness. Call the bash tool with command " +
  "'echo freehand-check && cat check_token.txt' right now, then reply with its output."

interface OptSpec {
  readonly flags: ReadonlyArray<string>
  readonly dest: string
  readonly value?: "str" | "int" | "float"
  readonly append?: boolean
  readonly choices?: ReadonlyArray<string>
  readonly default?: unknown
  readonly suppress?: boolean
}

interface PosSpec {
  readonly dest: string
  readonly choices?: ReadonlyArray<string>
  readonly default: unknown
  readonly required?: string
  readonly rest?: boolean
}

interface SubSpec {
  readonly options: ReadonlyArray<OptSpec>
  readonly positionals: ReadonlyArray<PosSpec>
}

const PROVIDER_NAMES = Object.keys(providers.PROVIDERS)

const SUBCOMMANDS: Record<string, SubSpec> = {
  login: {
    options: [
      { flags: ["--key-env"], dest: "key_env", value: "str" },
      { flags: ["--default"], dest: "default" },
      { flags: ["--region"], dest: "region", value: "str" },
      { flags: ["--resource"], dest: "resource", value: "str" },
      { flags: ["--deployment"], dest: "deployment", value: "str" },
      { flags: ["--project"], dest: "project", value: "str" },
      { flags: ["--new-account"], dest: "new_account" },
      { flags: ["--port"], dest: "port", value: "int", default: auth.DEFAULT_PORT },
      { flags: ["--no-browser"], dest: "no_browser" },
      { flags: ["--allow-plaintext"], dest: "allow_plaintext" }
    ],
    positionals: [{
      dest: "service",
      default: "chatgpt",
      choices: ["chatgpt", "copilot", ...Object.keys(KEY_SERVICES), ...Object.keys(GOOGLE_SERVICES)]
    }]
  },
  logout: {
    options: [{ flags: ["--key-env"], dest: "key_env", value: "str" }],
    positionals: [{
      dest: "service",
      default: "chatgpt",
      choices: ["chatgpt", "copilot", ...Object.keys(KEY_SERVICES)]
    }]
  },
  status: { options: [], positionals: [] },
  models: {
    options: [
      { flags: ["--provider"], dest: "provider", value: "str", choices: PROVIDER_NAMES },
      { flags: ["--sync"], dest: "sync" },
      { flags: ["--catalog-url"], dest: "catalog_url", value: "str" }
    ],
    positionals: []
  },
  sessions: {
    options: [
      { flags: ["--all"], dest: "all" },
      { flags: ["--limit"], dest: "limit", value: "int", default: 30 },
      { flags: ["-o", "--output"], dest: "output", value: "str" },
      { flags: ["--html"], dest: "html" },
      { flags: ["-y", "--yes"], dest: "yes" }
    ],
    positionals: [{ dest: "action", default: "list", choices: ["list", "export", "rm"] }, { dest: "id", default: null }]
  },
  trace: {
    options: [
      { flags: ["--request"], dest: "request", value: "int" },
      { flags: ["--verify"], dest: "verify" },
      { flags: ["-o", "--output"], dest: "output", value: "str" }
    ],
    positionals: [{ dest: "id", default: null }]
  },
  stats: {
    options: [
      { flags: ["--days"], dest: "days", value: "float", default: 7 },
      { flags: ["--by-model"], dest: "by_model" }
    ],
    positionals: []
  },
  doctor: { options: [], positionals: [] },
  gc: {
    options: [
      { flags: ["--days"], dest: "days", value: "float", default: 30 },
      { flags: ["--dry-run"], dest: "dry_run" }
    ],
    positionals: []
  },
  acp: { options: [], positionals: [] },
  update: { options: [], positionals: [] },
  "mcp list": { options: [], positionals: [] },
  "mcp add": {
    options: [
      { flags: ["--url"], dest: "url", value: "str" },
      { flags: ["--header"], dest: "header", value: "str", append: true },
      { flags: ["--env"], dest: "env", value: "str", append: true },
      { flags: ["--persistent"], dest: "persistent" }
    ],
    positionals: [{ dest: "server", default: null, required: "NAME" }, { dest: "argv", default: [], rest: true }]
  },
  "mcp remove": { options: [], positionals: [{ dest: "server", default: null, required: "NAME" }] },
  "mcp _daemon": { options: [], positionals: [{ dest: "server", default: null, required: "NAME" }] },
  "mcp tools": {
    options: [
      { flags: ["--json"], dest: "json" },
      { flags: ["--timeout"], dest: "timeout", value: "float", default: 120.0 }
    ],
    positionals: [{ dest: "server", default: null, required: "NAME" }, { dest: "tool", default: null }]
  },
  "mcp call": {
    options: [{ flags: ["--timeout"], dest: "timeout", value: "float", default: 120.0 }],
    positionals: [
      { dest: "server", default: null, required: "NAME" },
      { dest: "tool", default: null, required: "tool" },
      { dest: "arguments", default: "{}" }
    ]
  },
  check: {
    options: [
      { flags: ["--provider"], dest: "provider", value: "str", choices: PROVIDER_NAMES, suppress: true },
      { flags: ["--api-base"], dest: "api_base", value: "str", suppress: true },
      { flags: ["--api-key-env"], dest: "api_key_env", value: "str", suppress: true },
      { flags: ["--model"], dest: "model", value: "str" },
      { flags: ["--effort"], dest: "effort", value: "str", default: "low", choices: ["low", "medium", "high"] }
    ],
    positionals: [{ dest: "service", default: null, choices: Object.keys(KEY_SERVICES) }]
  }
}

class SubError {
  readonly command: string
  readonly message: string
  constructor(command: string, message: string) {
    this.command = command
    this.message = message
  }
}

type Namespace = Record<string, unknown>

const NUMBER_LIKE = /^-\d+$|^-\d*\.\d+$/

const parse_sub = (command: string, argv: ReadonlyArray<string>, top: Args): Namespace | "help" => {
  const spec = SUBCOMMANDS[command]!
  const ns: Namespace = {
    task: top.task,
    json: top.json,
    cont: top.cont,
    resume: top.resume,
    fork: top.fork,
    session_model: top.session_model,
    session_effort: top.session_effort,
    provider: top.provider,
    api_base: top.api_base,
    api_key_env: top.api_key_env,
    command
  }
  for (const opt of spec.options) {
    if (!opt.suppress) ns[opt.dest] = opt.append ? [] : opt.value ? opt.default ?? null : false
  }
  for (const pos of spec.positionals) ns[pos.dest] = pos.default
  const longs = new Map<string, OptSpec | "help">([["--help", "help"]])
  const shorts = new Map<string, OptSpec | "help">([["-h", "help"]])
  for (const opt of spec.options) {
    for (const flag of opt.flags) (flag.startsWith("--") ? longs : shorts).set(flag, opt)
  }
  const label = (opt: OptSpec) => opt.flags.join("/")
  const convert = (opt: OptSpec, text: string): unknown => {
    let value: unknown = text
    if (opt.value === "int" || opt.value === "float") {
      try {
        value = opt.value === "int" ? py_int(text) : py_float(text)
      } catch {
        throw new SubError(command, `argument ${label(opt)}: invalid ${opt.value} value: ${py_repr(text)}`)
      }
    }
    if (opt.choices && !opt.choices.includes(value as string)) {
      throw new SubError(command,
        `argument ${label(opt)}: invalid choice: ${py_repr(value)} (choose from ${choose(opt.choices)})`)
    }
    return value
  }
  const put = (opt: OptSpec, value: unknown) => {
    if (opt.append) (ns[opt.dest] as Array<unknown>).push(value)
    else ns[opt.dest] = value
  }
  const is_arg = (text: string | undefined): boolean =>
    text !== undefined && (!text.startsWith("-") || text === "-" || NUMBER_LIKE.test(text))
  const positional: Array<string> = []
  const extras: Array<string> = []
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]!
    if (arg === "--") {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (is_arg(arg)) {
      positional.push(arg)
      i += 1
      continue
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      const name = eq < 0 ? arg : arg.slice(0, eq)
      const explicit = eq < 0 ? null : arg.slice(eq + 1)
      let opt = longs.get(name)
      if (opt === undefined) {
        const matches = [...longs.keys()].filter((key) => key.startsWith(name))
        if (matches.length > 1) {
          throw new SubError(command, `ambiguous option: ${name} could match ${matches.join(", ")}`)
        }
        opt = matches.length ? longs.get(matches[0]!) : undefined
      }
      if (opt === undefined) {
        extras.push(arg)
        i += 1
        continue
      }
      if (opt === "help") return "help"
      if (!opt.value) {
        if (explicit !== null) {
          throw new SubError(command, `argument ${label(opt)}: ignored explicit argument ${py_repr(explicit)}`)
        }
        ns[opt.dest] = true
        i += 1
      } else if (explicit !== null) {
        put(opt, convert(opt, explicit))
        i += 1
      } else if (is_arg(argv[i + 1])) {
        put(opt, convert(opt, argv[i + 1]!))
        i += 2
      } else {
        throw new SubError(command, `argument ${label(opt)}: expected one argument`)
      }
      continue
    }
    let cluster = arg
    let consumed = 1
    while (cluster.length > 1) {
      const opt = shorts.get(cluster.slice(0, 2))
      if (opt === undefined) {
        extras.push(cluster === arg ? arg : cluster)
        break
      }
      if (opt === "help") return "help"
      if (!opt.value) {
        ns[opt.dest] = true
        cluster = cluster.length > 2 ? "-" + cluster.slice(2) : ""
        continue
      }
      const attached = cluster.slice(2)
      if (attached) put(opt, convert(opt, attached))
      else if (is_arg(argv[i + 1])) {
        put(opt, convert(opt, argv[i + 1]!))
        consumed = 2
      } else throw new SubError(command, `argument ${label(opt)}: expected one argument`)
      break
    }
    i += consumed
  }
  for (const [n, value] of positional.entries()) {
    const pos = spec.positionals[n]
    if (pos === undefined) {
      extras.push(value)
      continue
    }
    if (pos.rest) {
      ns[pos.dest] = positional.slice(n)
      break
    }
    if (pos.choices && !pos.choices.includes(value)) {
      throw new SubError(command,
        `argument ${pos.dest}: invalid choice: ${py_repr(value)} (choose from ${choose(pos.choices)})`)
    }
    ns[pos.dest] = value
  }
  const missing = spec.positionals.slice(positional.length).filter((pos) => pos.required).map((pos) => pos.required)
  if (missing.length) throw new SubError(command, `the following arguments are required: ${missing.join(", ")}`)
  if (extras.length) throw new ArgumentError(`unrecognized arguments: ${extras.join(" ")}`)
  return ns
}

const MCP_ACTIONS = ["list", "add", "remove", "_daemon", "tools", "call"]

const parse_mcp = (argv: ReadonlyArray<string>, top: Args): readonly [string, Namespace | "help"] => {
  const at = argv.findIndex((arg) => !arg.startsWith("-") || arg === "-")
  const before = at < 0 ? argv : argv.slice(0, at)
  if (before.some((arg) => arg === "-h" || arg === "--help")) return ["mcp", "help"]
  if (at < 0) {
    if (before.length) throw new ArgumentError(`unrecognized arguments: ${before.join(" ")}`)
    return ["mcp", { ...parse_sub("mcp list", [], top) as Namespace, action: null }]
  }
  const action = argv[at]!
  if (!MCP_ACTIONS.includes(action)) {
    const choices = choose(MCP_ACTIONS)
    throw new SubError("mcp", `argument action: invalid choice: ${py_repr(action)} (choose from ${choices})`)
  }
  const rest = argv.slice(at + 1)
  const cut = rest.indexOf("--")
  const command = `mcp ${action}`
  if (action === "add" && cut >= 0) {
    const parsed = parse_sub(command, rest.slice(0, cut), top)
    return [command, parsed === "help" ? parsed : { ...parsed, argv: rest.slice(cut + 1), action }]
  }
  const parsed = parse_sub(command, rest, top)
  if (before.length) throw new ArgumentError(`unrecognized arguments: ${before.join(" ")}`)
  return [command, parsed === "help" ? parsed : { ...parsed, action }]
}

const sub_usage = (command: string): string => {
  const lines = SUB_HELP[command]!
  const blank = lines.indexOf("")
  return (blank < 0 ? lines : lines.slice(0, blank)).join("\n") + "\n"
}

interface StdinState {
  buffer: string
  readonly chunks: Queue.Queue<Uint8Array, Cause.Done>
  readonly decoder: TextDecoder
}

const readers = new WeakMap<object, StdinState>()

const stdin_state: Effect.Effect<StdinState, never, Stdio.Stdio> = Effect.gen(function*() {
  const stdio = yield* Stdio.Stdio
  const known = readers.get(stdio)
  if (known) return known
  const chunks = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const state: StdinState = { buffer: "", chunks, decoder: new TextDecoder() }
  readers.set(stdio, state)
  yield* Effect.forkDetach(Stream.runForEach(stdio.stdin, (chunk) => Queue.offer(chunks, chunk)).pipe(
    Effect.ignore,
    Effect.ensuring(Queue.end(chunks))
  ))
  return state
})

const next_text = (state: StdinState): Effect.Effect<string | null> =>
  Effect.gen(function*() {
    if (state.buffer) {
      const text = state.buffer
      state.buffer = ""
      return text
    }
    const chunk = yield* Queue.take(state.chunks).pipe(Effect.option)
    return chunk._tag === "None" ? null : state.decoder.decode(chunk.value, { stream: true })
  })

const stdin_line: Effect.Effect<string | null, never, Stdio.Stdio> = Effect.gen(function*() {
  const state = yield* stdin_state
  let line = ""
  for (;;) {
    const text = yield* next_text(state)
    if (text === null) return line || null
    const at = text.indexOf("\n")
    if (at >= 0) {
      state.buffer = text.slice(at + 1)
      return line + text.slice(0, at + 1)
    }
    line += text
  }
})

const interrupted = <A>(
  effect: Effect.Effect<A, never, Stdio.Stdio>
): Effect.Effect<A | "interrupt", never, Stdio.Stdio> =>
  Effect.gen(function*() {
    const sigint = yield* ui.Sigint
    return yield* Effect.raceFirst(effect, Effect.as(sigint, "interrupt" as const))
  })

const read_secret = (output: Output, prompt: string): Effect.Effect<string | "eof" | "interrupt", never, Stdio.Stdio> =>
  Effect.gen(function*() {
    const stdio = yield* Stdio.Stdio
    if (!(yield* stdio.stdinIsTerminal)) {
      const line = yield* stdin_line
      return line === null ? "" : py_strip(line)
    }
    output.err(prompt)
    const state = yield* stdin_state
    const tty = process.stdin as { setRawMode?: (on: boolean) => void }
    tty.setRawMode?.(true)
    let typed = ""
    const result = yield* Effect.gen(function*() {
      for (;;) {
        const text = yield* next_text(state)
        if (text === null) return "eof" as const
        for (const [i, ch] of [...text].entries()) {
          if (ch === "\r" || ch === "\n") {
            state.buffer = [...text].slice(i + 1).join("")
            return py_strip(typed)
          }
          if (ch === "\u0003") return "interrupt" as const
          if (ch === "\u0004") return typed ? py_strip(typed) : "eof" as const
          if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1)
          else typed += ch
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => tty.setRawMode?.(false))))
    output.err("\n")
    return result
  })

const read_line = (
  output: Output,
  prompt: string,
  offered = ""
): Effect.Effect<string | "interrupt", never, Stdio.Stdio> =>
  Effect.gen(function*() {
    const stdio = yield* Stdio.Stdio
    if (!(yield* stdio.stdinIsTerminal)) return offered
    output.out(offered ? `${prompt} [${offered}]: ` : `${prompt}: `)
    const line = yield* interrupted(stdin_line)
    if (line === "interrupt") return line
    return py_strip(line ?? "") || offered
  })

export const plan_line = (): string => `Using ChatGPT plan · Manage usage: ${auth.USAGE_URL}`

type Cmd = Effect.Effect<number, never, Services>

const key_target = (args: Namespace): readonly [string, string | null, string] | null => {
  if (truthy(args.key_env)) return [py_str(args.key_env), null, py_str(args.key_env)]
  const service = py_str(args.service)
  return Object.hasOwn(KEY_SERVICES, service) ? KEY_SERVICES[service]! : null
}

const orDieAll = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> => Effect.orDie(effect)

export const save_key = (
  label: string,
  provider: string | null,
  name: string,
  key: string,
  options: {
    readonly default?: boolean
    readonly service?: string | null
    readonly places?: Record<string, string> | null
    readonly model?: string | null
  } = {}
): Effect.Effect<readonly [Array<string>, boolean], never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const store = yield* auth.Store.make()
    let others = (yield* orDieAll(store.has_login())) || (yield* copilot.ready)
    if (!others) {
      for (const [, , env] of Object.values(KEY_SERVICES)) {
        if (yield* providers.api_key(env)) {
          others = true
          break
        }
      }
    }
    yield* orDieAll(store.set_api_key(name, key))
    const said = [`Saved in ${store.path} (only your account can read it). It is used when ` +
      `${name} is not set in the environment.`]
    if (provider === null) return [[...said, `Name it in the settings that use it: "api_key_env": "${name}".`], false]
    const extra = yield* orDieAll(session.service_settings(options.service ?? "", options.places ?? null,
      options.model ?? null))
    const settings = yield* session.load_settings
    const current = py_or(field(settings, "provider"), providers.RESPONSES)
    const same_service = current === provider &&
      Object.entries(extra).every(([k, v]) => k === "model" || py_eq(field(settings, k), v))
    if (options.default || (!same_service && !others)) {
      const dropped = yield* orDieAll(session.set_default_provider(provider, extra))
      said.push(`New sessions use ${label}` + (dropped.length
        ? ` (removed the previous provider's ${dropped.join(", ")} from ${yield* session.settings_path}).`
        : "."))
      return [said, false]
    }
    return [said, !same_service]
  })

const ask_places = (
  output: Output,
  args: Namespace,
  label: string
): Effect.Effect<Record<string, string> | null | "interrupt", never, Stdio.Stdio> =>
  Effect.gen(function*() {
    const places: Record<string, string> = {}
    const wanted = truthy(args.key_env) ? {} : yield* session.service_places(py_str(args.service))
    for (const [place, offered] of Object.entries(wanted)) {
      const given = args[place]
      const typed = truthy(given) ? py_str(given) : yield* read_line(output, `${label} ${place}`, offered)
      if (typed === "interrupt") return typed
      places[place] = py_strip(typed)
      const problem = session.place_problem(place, places[place]!)
      if (problem) {
        output.err(problem + (!places[place] ? ` Pass --${place}.` : "") + "\n")
        return null
      }
    }
    return places
  })

const login_google = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const [label, provider] = GOOGLE_SERVICES[py_str(args.service)]!
    const problem = yield* auth.google_problem
    if (problem === auth.GOOGLE_INSTALL) {
      output.err(problem + "\n")
      return 1
    }
    const places = yield* ask_places(output, args, label)
    if (places === "interrupt") {
      output.out("\n")
      return 1
    }
    if (places === null) return 1
    const extra = yield* orDieAll(session.service_settings(py_str(args.service), places))
    const dropped = yield* orDieAll(session.set_default_provider(provider, extra))
    output.out(`New sessions use ${label} in the project ${places.project}` + (dropped.length
      ? ` (removed the previous provider's ${dropped.join(", ")} from ${yield* session.settings_path}).`
      : ".") + "\n")
    if (problem) output.err(problem + "\n")
    return 0
  })

const login_key = (output: Output, args: Namespace, label: string, provider: string | null, name: string): Cmd =>
  Effect.gen(function*() {
    const service = py_str(args.service)
    const preset = truthy(args.key_env) ? {} : (Object.hasOwn(session.SERVICES, service)
      ? session.SERVICES[service]!
      : {})
    let model: string | null = null
    const places = yield* ask_places(output, args, label)
    if (places === "interrupt") {
      output.out("\n")
      return 1
    }
    if (places === null) return 1
    if (truthy(field(preset, "deployment"))) {
      const typed = truthy(args.deployment)
        ? py_str(args.deployment)
        : yield* read_line(output, `${label} deployment name`, py_str(py_or(field(preset, "model"), "")))
      if (typed === "interrupt") {
        output.out("\n")
        return 1
      }
      model = py_strip(typed)
    }
    const key = yield* read_secret(output, `${label} API key (not shown): `)
    if (key === "eof" || key === "interrupt") {
      output.out("\n")
      return 1
    }
    if (!key) {
      output.err("No key given; nothing was saved.\n")
      return 1
    }
    const [said, other_default] = yield* save_key(label, provider, name, key, {
      default: truthy(args.default),
      service: truthy(args.service) ? service : null,
      places,
      model
    })
    output.out(said.join("\n") + "\n")
    if (other_default) {
      const extra = yield* orDieAll(session.service_settings(service, places, model))
      const flags = `--provider ${provider}` +
        (truthy(extra.api_base) ? ` --api-base ${py_str(extra.api_base)} --api-key-env ${name}` : "") +
        (truthy(field(preset, "deployment")) ? ` --model ${py_str(extra.model)}` : "")
      output.out(`Use it with \`freehand ${flags}\`, or make it the default: ` +
        `\`freehand login ${service} --default\`.\n`)
    }
    return 0
  })

export const remote_sign_in = (
  port: number = auth.DEFAULT_PORT
): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if ((yield* getenv("SSH_CONNECTION")) || (yield* getenv("SSH_TTY"))) {
      return `This is a remote machine: the sign-in ends at 127.0.0.1:${port} here. Forward that port from ` +
        `your own computer first (ssh -L ${port}:127.0.0.1:${port} <this host>), then open the link there.`
    }
    const fs = yield* FileSystem.FileSystem
    const there = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false))
    if ((yield* there("/.dockerenv")) || (yield* there("/run/.containerenv"))) {
      return `This is a container: the sign-in ends at 127.0.0.1:${port} inside it, which your browser cannot ` +
        "reach. Sign in on your own machine instead (see docs/container.md), or publish the port."
    }
    return null
  })

export const login_copilot = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    if (!truthy(args.allow_plaintext)) {
      output.out((yield* copilot.storage_notice) + "\n")
      const stdio = yield* Stdio.Stdio
      if (!(yield* stdio.stdinIsTerminal)) {
        output.err("Copilot sign-in needs your agreement to that: pass --allow-plaintext, or use a supported " +
          "environment token; see docs/copilot.md.\n")
        return 1
      }
      output.out("Keep the sign-in in that file? [y/N] ")
      const line = yield* stdin_line
      if (line === null || !["y", "yes"].includes(py_strip(line).toLowerCase())) {
        output.out("Nothing was saved.\n")
        return 1
      }
    }
    const context = yield* Effect.context<session.Services>()
    const notify = (message: Dict): Effect.Effect<void> => {
      const data = field(message, "login")
      if (!truthy(data) || !isDict(data)) return Effect.void
      output.out(`Open ${py_str(data.url)} and enter code ${py_str(data.code)}.\n`)
      return truthy(args.no_browser) ? Effect.void : Effect.provide(open_browser(py_str(data.url)), context)
    }
    output.out("Starting the official Copilot runtime (first use may download it).\n")
    const signing = copilot.invoke("login", { notify, timeout: 600, data: { allow_plaintext: true } })
    const signed = yield* Effect.result(signing)
    if (signed._tag === "Failure") {
      output.err(`Copilot sign-in failed: ${signed.failure.message}\n`)
      return 1
    }
    const result = isDict(signed.success) ? signed.success : {}
    if (!truthy(result.authenticated)) {
      output.err("GitHub Copilot sign-in was not completed.\n")
      return 1
    }
    output.out(`Signed in with GitHub Copilot as ${py_str(py_or(result.login, "your GitHub account"))}.\n`)
    output.out("Requests use your Copilot subscription and are subject to its usage limits and billing.\n")
    if (truthy(args.default)) yield* orDieAll(session.set_default_provider(providers.COPILOT))
    else output.out("Use `freehand --provider copilot`, or sign in with --default for new sessions.\n")
    return 0
  })

const cmd_login = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const service = py_str(args.service)
    if (service === "copilot" && !truthy(args.key_env)) return yield* login_copilot(output, args)
    if (Object.hasOwn(GOOGLE_SERVICES, service) && !truthy(args.key_env)) return yield* login_google(output, args)
    const target = key_target(args)
    if (target) return yield* login_key(output, args, ...target)
    const store = yield* auth.Store.make()
    const port = args.port as number
    const hint = yield* remote_sign_in(port)
    if (hint) output.err(hint + "\n")
    const quiet = truthy(args.no_browser) || hint !== null
    const context = yield* Effect.context<session.Services>()
    const signed = yield* Effect.result(auth.login(store, {
      new_account: truthy(args.new_account),
      port,
      open_browser: (url) => quiet ? Effect.void : Effect.provide(open_browser(url), context),
      notify: (text) => output.out(text + "\n")
    }))
    if (signed._tag === "Failure") {
      output.err(`Sign-in failed: ${signed.failure.message}\n`)
      return 1
    }
    const [acct, first] = signed.success
    output.out(`Signed in with ChatGPT as ${py_str(py_or(field(acct, "email"), acct.subject))}.\n`)
    if (!truthy(field(acct, "plan_usage"))) {
      output.out("Plan usage was not granted, so Freehand cannot use your ChatGPT plan with this sign-in. Run " +
        "`freehand login` again and allow it, or use your own API key (`freehand login openai`).\n")
      return 1
    }
    if (first) {
      output.out("\nYou're using your ChatGPT plan\n" +
        "Freehand's requests count toward your ChatGPT plan usage. You can cap Freehand's weekly share or check " +
        `your usage at ${auth.USAGE_URL}\n\n`)
    }
    output.out(plan_line() + "\n")
    if (truthy(args.default)) yield* orDieAll(session.set_default_provider(providers.RESPONSES))
    return 0
  })

const cmd_logout = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    if (py_str(args.service) === "copilot" && !truthy(args.key_env)) {
      const done = yield* Effect.result(copilot.invoke("logout"))
      if (done._tag === "Failure") {
        output.err(`Copilot sign-out failed: ${done.failure.message}\n`)
        return 1
      }
      output.out("Removed the active Copilot-managed sign-in. Credentials are managed by the official SDK runtime.\n")
      if (truthy(field(isDict(done.success) ? done.success : {}, "authenticated"))) {
        output.out("Another credential source remains active; check COPILOT_GITHUB_TOKEN, GH_TOKEN and gh auth.\n")
      }
      output.out("To revoke authorization, use GitHub Settings > Applications > Authorized OAuth Apps.\n")
      return 0
    }
    const store = yield* auth.Store.make()
    const target = key_target(args)
    if (target) {
      output.out(((yield* orDieAll(store.set_api_key(target[2], null)))
        ? `Removed the saved ${target[0]} API key.`
        : `No ${target[0]} API key is saved.`) + "\n")
      return 0
    }
    const active = yield* orDieAll(store.active())
    if (!active || !truthy(field(active, "refresh_token"))) {
      output.out("Not signed in.\n")
      return 0
    }
    if (yield* auth.logout(store)) output.out("Signed out; the refresh token was revoked.\n")
    else {
      output.out("Signed out locally, but revocation could not be confirmed. To be sure, disconnect Freehand in " +
        "ChatGPT Settings > Security and login > Sign in with ChatGPT.\n")
    }
    return 0
  })

const cmd_status = (output: Output): Cmd =>
  Effect.gen(function*() {
    const store = yield* auth.Store.make()
    const acct = yield* orDieAll(store.active())
    const signed_in = Boolean(acct && truthy(field(acct, "refresh_token")))
    if (signed_in && acct) {
      output.out(`Signed in with ChatGPT as ${py_str(py_or(field(acct, "email"), acct.subject))}\n`)
      if (truthy(field(acct, "plan_usage"))) output.out(plan_line() + "\n")
      else output.out("Plan usage is not enabled for this sign-in; run `freehand login` again and allow it.\n")
      const left = py_float(py_or(field(acct, "expires_at"), 0)) - (yield* Clock.currentTimeMillis) / 1000
      output.out(`Access token: ${left > 0 ? `valid for ${Math.floor(left / 60)} min` : "expired"} ` +
        "(refreshed automatically)\n")
    } else output.out("Not signed in with ChatGPT (`freehand login`).\n")
    const saved = yield* store.api_keys()
    const names = [...new Set([...Object.values(KEY_SERVICES).map((v) => v[2]), ...Object.keys(saved)])].sort()
    const found: Array<readonly [string, string]> = []
    for (const n of names) {
      const env = yield* getenv(n)
      if (env || Object.hasOwn(saved, n)) found.push([n, env ? "environment" : "saved"])
    }
    for (const [name, where] of found) output.out(`API key ${name}: ${where}\n`)
    if (!found.length) {
      output.out("No API keys (`freehand login openai`, `freehand login anthropic`, or the environment).\n")
    }
    const copilot_ready = yield* copilot.ready
    if (copilot_ready) output.out("GitHub Copilot: configured (official runtime verifies credentials when used).\n")
    const settings = yield* session.load_settings
    output.out(`Provider of new sessions: ${py_str(py_or(field(settings, "provider"), providers.RESPONSES))}` +
      ((yield* session.gateway) ? " (through the gateway in config.json)" : "") + "\n")
    output.out(`Credentials: ${store.path}\n`)
    return signed_in || found.length || copilot_ready ? 0 : 1
  })

const cmd_models = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    if (truthy(args.sync)) {
      const url = truthy(args.catalog_url) ? py_str(args.catalog_url) : null
      const synced = yield* Effect.result(session.sync_catalog(url))
      if (synced._tag === "Failure") {
        output.err(`Could not sync model catalog: ${exception_str(synced.failure)}\n`)
        return 1
      }
      if (synced.success) {
        output.out(`Synced ${synced.success} model entries into ${path_join(yield* auth.home, "models.json")}.\n`)
      } else output.out("Catalog sync is disabled (`model_catalog_url` is empty/null) or returned no entries.\n")
      return 0
    }
    const settings = yield* session.load_settings
    const gw = truthy(args.provider) ? null : yield* session.gateway
    const name = py_str(py_or(args.provider, py_or(field(settings, "provider"), providers.RESPONSES)))
    if (name === providers.COPILOT) {
      const listed = yield* Effect.result(ui.copilot_models)
      if (listed._tag === "Failure") {
        output.err(`Could not list Copilot models: ${listed.failure.message}\n`)
        return 1
      }
      for (const model of listed.success) output.out(py_str(model.slug) + "\n")
      return 0
    }
    const prov = providers.get(name)
    const mine = py_or(field(settings, "provider"), providers.RESPONSES) === name
    const base = py_str(py_or(py_or(gw ? field(gw, "api_base") : null, mine ? field(settings, "api_base") : false),
      prov.api_base))
    const env = py_str(py_or(providers.key_env({
      api_base: base,
      api_key_env: py_or(gw ? field(gw, "api_key_env") : null, mine ? field(settings, "api_key_env") : false)
    }, prov), ""))
    if (!base) {
      output.err("This provider has no address of its own: set \"api_base\" in config.json.\n")
      return 1
    }
    const store = yield* auth.Store.make()
    const listed = yield* Effect.result(Effect.gen(function*() {
      if (name === providers.RESPONSES && !gw && (yield* orDieAll(store.has_login()))) {
        const token = yield* store.access_token()
        const models = yield* auth.list_models(token, base)
        yield* session.refresh_models(token, base, providers.RESPONSES, 5)
        return models
      }
      const key = yield* providers.api_key(env)
      if (!key && rstrip(base, "/") === rstrip(prov.api_base, "/")) return null
      if (name === providers.ANTHROPIC) {
        return (yield* session.refresh_models(key ?? "", base, name, 5)).map((m) => ({
          slug: m.slug,
          name: py_or(field(m, "display_name"), m.slug)
        }))
      }
      return yield* auth.list_models(key ?? "", base)
    }))
    if (listed._tag === "Failure") {
      output.err(connections.discovery_error(listed.failure)[1] + "\n")
      return 1
    }
    if (listed.success === null) {
      output.err((py_or(yield* session.credentials_problem({ provider: name }), `Set ${env}.`) as string) + "\n")
      return 1
    }
    for (const m of listed.success) {
      output.out((py_eq(m.name, m.slug) ? py_str(m.slug) : `${py_str(m.slug)}  (${py_str(m.name)})`) + "\n")
    }
    return 0
  })

const _tool_outputs = (items: ReadonlyArray<Dict>, prov_name: string): Array<string> => {
  if (prov_name === providers.RESPONSES) {
    return items.filter((i) => i.type === "function_call_output").map((i) => py_str(py_or(field(i, "output"), "")))
  }
  if (prov_name === providers.ANTHROPIC) {
    return items.flatMap((i) =>
      i.role === "user" && Array.isArray(i.content)
        ? (i.content as Array<unknown>).filter((b) => isDict(b) && b.type === "tool_result")
          .map((b) => py_str(py_or(field(b as Dict, "content"), "")))
        : []
    )
  }
  return items.filter((i) => i.role === "tool").map((i) => py_str(py_or(field(i, "content"), "")))
}

export const reasoning_round_trip = (
  token: string,
  model: string,
  api_base: string
): Effect.Effect<readonly [boolean, string], unknown, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const call = (items: Array<Dict>) =>
      Effect.gen(function*() {
        const body = {
          model,
          instructions: "You are a careful assistant.",
          store: false,
          stream: true,
          reasoning: { effort: "high" },
          include: ["reasoning.encrypted_content"],
          input: items
        }
        const response = yield* client.execute(
          HttpClientRequest.post(`${rstrip(api_base, "/")}/responses`).pipe(
            HttpClientRequest.setHeaders({
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
              "User-Agent": `freehand/${agent.VERSION}`
            }),
            HttpClientRequest.bodyText(dumps(body), "application/json")
          )
        ).pipe(Effect.timeout(Duration.seconds(300)))
        if (response.status < 200 || response.status >= 300) {
          return yield* new auth.HTTPError({ code: response.status, body: yield* response.text })
        }
        return yield* providers.read_stream(response.stream)
      })
    const user = (text: string): Dict => ({ type: "message", role: "user", content: [{ type: "input_text", text }] })
    const items = [user("A train leaves at 09:47 and arrives at 14:12; a second leg takes 2h55m after a 38-minute " +
      "wait. At what time does the trip end? Answer with the time only.")]
    const first = yield* call(items)
    const output = Array.isArray(first.output) ? first.output as Array<Dict> : []
    const kept = output.filter((it) => it.type === "reasoning" && truthy(it.encrypted_content))
      .map((it) => Object.fromEntries(
        ["type", "id", "summary", "encrypted_content"].filter((k) => Object.hasOwn(it, k)).map((k) => [k, it[k]])
      ))
    if (!kept.length) return [false, "no encrypted reasoning item was returned"] as const
    const answer = output.filter((it) => it.type === "message")
      .map((it) => ({ type: "message", role: "assistant", content: py_or(field(it, "content"), []) }))
    const second = yield* call([...items, ...kept, ...answer, user("Add 1 hour 5 minutes to that. Time only.")])
    return [second.status === "completed", `${kept.length} item(s) returned and accepted on the next request`] as const
  })

const cmd_check = (output: Output, args: Namespace): Cmd =>
  Effect.scoped(Effect.gen(function*() {
    let ok = true
    const report = (passed: boolean, text: string) => {
      ok = ok && passed
      output.out(`  ${passed ? "✓" : "✗"} ${text}\n`)
    }
    const service = py_str(py_or(args.service, ""))
    const known = Object.hasOwn(session.SERVICES, service) ? session.SERVICES[service]! : {}
    const settings_of = yield* Effect.result(session.service_settings(service))
    let preset: Dict
    if (settings_of._tag === "Failure") {
      if (!truthy(args.api_base)) {
        output.err(`${settings_of.failure.message} Pass --api-base with the service's address.\n`)
        return 2
      }
      preset = Object.fromEntries(Object.entries(known).filter(([k]) => k !== "api_base"))
    } else preset = { ...known, ...settings_of.success }
    const model_arg = py_or(args.model, args.session_model)
    const overrides: Dict = {}
    for (const [k, v] of [
      ["provider", py_or(args.provider, field(preset, "provider"))],
      ["api_base", py_or(args.api_base, field(preset, "api_base"))],
      ["api_key_env", py_or(args.api_key_env, field(preset, "api_key_env"))],
      ["model", py_or(model_arg, field(preset, "model"))]
    ] as const) if (truthy(v)) overrides[k] = v
    const cwd = yield* session.Cwd
    const cfg = yield* session.new_config(cwd, { interactive: false, overrides })
    const prov_name = py_str(py_or(field(cfg, "provider"), providers.RESPONSES))
    const store = yield* auth.Store.make()
    const acct = yield* orDieAll(store.active())
    const default_base = py_str(agent.DEFAULT_CONFIG.api_base)
    const use_chatgpt = prov_name === providers.RESPONSES &&
      rstrip(py_str(py_or(field(cfg, "api_base"), "")), "/") === rstrip(default_base, "/") &&
      Boolean(acct && truthy(field(acct, "refresh_token"))) && !truthy(field(overrides, "api_key_env"))
    let model: string
    let run_cfg: Dict
    if (use_chatgpt && acct) {
      output.out(`Freehand ${agent.VERSION} check: Sign in with ChatGPT as ` +
        `${py_str(py_or(field(acct, "email"), acct.subject))}\n`)
      output.out(`  ${plan_line()}\n`)
      output.out("  This sends a few small requests on your ChatGPT plan.\n")
      const listed = yield* Effect.result(Effect.flatMap(store.access_token(), (token) =>
        auth.list_models(token, default_base)))
      if (listed._tag === "Failure") {
        report(false, `listing models failed: ${exception_str(listed.failure)}`)
        return 1
      }
      const slugs = listed.success.map((m) => py_str(m.slug))
      report(slugs.length > 0, `${slugs.length} models available: ${slugs.slice(0, 12).join(", ") || "none"}`)
      const picked = truthy(model_arg)
        ? py_str(model_arg)
        : slugs.includes(CHECK_MODEL) ? CHECK_MODEL : slugs[0] ?? null
      if (!picked) return 1
      model = picked
      run_cfg = { model, reasoning_effort: args.effort, auth: "chatgpt", max_turns: 6 }
    } else {
      const problem = yield* session.credentials_problem(cfg)
      if (problem) {
        output.err(problem + "\n")
        return 1
      }
      const base = py_str(py_or(field(cfg, "api_base"), ""))
      const env = py_str(py_or(field(cfg, "api_key_env"), ""))
      const key = yield* providers.api_key(env)
      output.out(`Freehand ${agent.VERSION} check: ${prov_name} at ${base}\n`)
      let slugs: Array<string> = []
      const listing: Effect.Effect<Array<Dict>, unknown, Services> = prov_name === providers.COPILOT
        ? ui.copilot_models
        : session.refresh_models(key ?? "", base, prov_name)
      const listed = yield* Effect.result(listing)
      if (listed._tag === "Success") {
        slugs = listed.success.filter((m) => truthy(field(m, "slug"))).map((m) => py_str(m.slug))
        report(slugs.length > 0, `${slugs.length} models listed (sample: ${slugs.slice(0, 6).join(", ") || "none"})`)
      } else output.out(`  · model list skipped (${exception_str(listed.failure)})\n`)
      model = py_str(py_or(field(cfg, "model"), slugs[0] ?? ""))
      if (!model) {
        output.err("Pass --model MODEL (none configured and model list returned none).\n")
        return 1
      }
      run_cfg = { ...cfg, model, reasoning_effort: args.effort, max_turns: 6 }
    }
    output.out(`  model for the run: ${model} (reasoning effort ${py_str(args.effort)})\n`)
    const events = new Map<string, number>()
    const fs = yield* FileSystem.FileSystem
    const td = yield* fs.makeTempDirectoryScoped({ prefix: "freehand-check-" }).pipe(Effect.orDie)
    const sdir = path_join(td, "session")
    const work = path_join(td, "work")
    yield* fs.makeDirectory(sdir).pipe(Effect.orDie)
    yield* fs.makeDirectory(work).pipe(Effect.orDie)
    yield* fs.writeFileString(path_join(work, "check_token.txt"), "ok\n").pipe(Effect.orDie)
    yield* fs.writeFileString(path_join(sdir, "prompt.md"), session.PROMPT).pipe(Effect.orDie)
    yield* fs.writeFileString(path_join(sdir, "task.md"),
      (yield* session.context_block(work, { project: false })) + CHECK_TASK + "\n").pipe(Effect.orDie)
    yield* fs.writeFileString(path_join(sdir, "config.json"), dumps({ ...run_cfg, workdir: work })).pipe(Effect.orDie)
    const runner = yield* agent.Agent.make(sdir)
    runner.log_to_stderr = false
    runner.stream_listener = (kind) => {
      events.set(kind, (events.get(kind) ?? 0) + 1)
    }
    const rc = yield* runner.run().pipe(Effect.orDie)
    const meta_text = yield* fs.readFileString(path_join(path_join(sdir, ".state"), "meta.json")).pipe(Effect.orDie)
    const meta = loads(meta_text) as Dict
    const items = (loads(yield* fs.readFileString(path_join(sdir, "transcript.json")).pipe(Effect.orDie)) as Dict)
      .items as Array<Dict>
    const done = meta.status === "done"
    report(done, `agent run: status ${py_str(meta.status)} after ${py_str(meta.model_calls)} model calls` +
      (done ? "" : ` — ${py_str(field(meta, "finish_summary")).slice(0, 600)}`))
    const total = [...events.values()].reduce((a, b) => a + b, 0)
    const completed = events.get("response.completed") ?? 0
    report(completed >= 1 && (events.get("response.output_item.done") ?? 0) >= 1,
      `streaming: ${completed} completed responses, ${total} events`)
    const outputs = _tool_outputs(items, prov_name)
    report(outputs.some((o) => o.includes("freehand-check")), "function tool call (bash) accepted and executed")
    const calls = py_int(meta.model_calls)
    if (use_chatgpt) {
      const trip = yield* Effect.result(Effect.flatMap(store.access_token(), (token) =>
        reasoning_round_trip(token, model, default_base)))
      const [passed, detail] = trip._tag === "Success"
        ? trip.success
        : [false, `failed: ${exception_str(trip.failure)}`] as const
      report(passed, `encrypted reasoning round trip: ${detail}`)
      const developer = items.filter((i) => i.role === "developer")
      report(developer.length > 0 && done && calls >= 2,
        `developer-role status messages accepted (${developer.length} in the transcript)`)
    } else {
      report(done && calls >= 2, `multi-turn tool + status round trip accepted (${calls} model calls)`)
    }
    output.out(`  tokens: input ${group_thousands(py_int(meta.input_tokens))} (cached ` +
      `${group_thousands(py_int(meta.cached_tokens))}), output ${group_thousands(py_int(meta.output_tokens))}\n`)
    output.out(ok && rc === 0 ? "All checks passed.\n" : "Some checks failed.\n")
    return ok && rc === 0 ? 0 : 1
  }))

const cmd_sessions = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const action = py_str(args.action)
    if (action === "rm" || action === "export") {
      const d = truthy(args.id) ? yield* session.find(py_str(args.id)) : null
      if (d === null) {
        output.err(`No single session matches ${py_repr(args.id)} (see \`freehand sessions\`).\n`)
        return 1
      }
      if (action === "export") {
        const target = truthy(args.output) ? py_str(args.output) : null
        const lower = target?.toLowerCase() ?? ""
        const html = truthy(args.html) || Boolean(target && (lower.endsWith(".html") || lower.endsWith(".htm")))
        const text = html ? yield* export_.export_html(d) : yield* session.export_markdown(d)
        if (target) {
          yield* fs.writeFileString(target, text).pipe(Effect.orDie)
          output.out(`Exported to ${target}\n`)
        } else output.out(text + "\n")
        return 0
      }
      const name = d.slice(d.lastIndexOf("/") + 1)
      if (!truthy(args.yes)) {
        const title = py_str(py_or(field(yield* session.info(d), "title"), "untitled"))
        output.out(`Delete session ${name} (${title})? [y/N] `)
        const line = yield* stdin_line
        if (line === null) return yield* Effect.die(new Error("EOFError: EOF when reading a line"))
        if (line.replace(/\n$/, "").toLowerCase() !== "y") return 1
      }
      yield* fs.remove(d, { recursive: true }).pipe(Effect.orDie)
      yield* Effect.ignore(fs.remove(calltrace.trace_dir(d), { recursive: true }))
      output.out(`Deleted ${name}\n`)
      return 0
    }
    let rows = yield* session.all_sessions
    const cwd = yield* session.Cwd
    if (!truthy(args.all)) rows = rows.filter((r) => field(r, "cwd") === cwd)
    const limit = args.limit as number
    for (const r of limit >= 0 ? rows.slice(0, limit) : rows.slice(0, Math.max(0, rows.length + limit))) {
      const m = isDict(r.meta) && truthy(r.meta) ? r.meta : {}
      const when = session.strftime("%Y-%m-%d %H:%M", py_float(r.updated) * 1000)
      const where = truthy(args.all) ? `  ${py_str(field(r, "cwd"))}` : ""
      const calls = py_str(field(m, "model_calls", 0))
      const input = format_fixed(py_float(field(m, "input_tokens", 0)) / 1e6, 2)
      const title = [...py_str(py_or(field(r, "title"), "(untitled)"))].slice(0, 60).join("")
      output.out(`${py_str(r.id)}  ${when}  ${calls.padStart(4)} calls  ${input.padStart(6)}M in  ${title}${where}\n`)
    }
    if (!rows.length) output.out(!truthy(args.all) ? "No sessions here yet.\n" : "No sessions yet.\n")
    return 0
  })

const cmd_trace = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    let d: string | null
    if (truthy(args.id)) d = yield* session.find(py_str(args.id))
    else {
      const here = yield* session.for_cwd(yield* session.Cwd, false)
      d = here.length ? py_str(here[0]!.path) : null
    }
    if (d === null) {
      output.err((truthy(args.id)
        ? `No single session matches ${py_repr(args.id)} (see \`freehand sessions\`).`
        : "No session here yet (pass a session ID).") + "\n")
      return 1
    }
    const name = d.slice(d.lastIndexOf("/") + 1)
    const directory = calltrace.trace_dir(d)
    const r = yield* calltrace.Reader.open(directory)
    if (!r.requests.size) {
      output.err(`${name} has no call trace: sessions record one from this version of Freehand on.\n`)
      return 1
    }
    if (args.request !== null && args.request !== undefined) {
      const n = args.request as number
      if (!r.requests.has(n)) {
        output.err(`No request ${n}; this session has 1 to ${Math.max(...r.requests.keys())}.\n`)
        return 1
      }
      const text = dumps(r.body(n), { indent: 1, ensure_ascii: false }) + "\n"
      if (truthy(args.output)) {
        yield* fs.writeFileString(py_str(args.output), text).pipe(Effect.orDie)
        output.out(`Request ${n} written to ${py_str(args.output)}` +
          ((yield* r.check(n)) ? "" : " (it does NOT match the recorded hash)") + "\n")
      } else output.out(text)
      return 0
    }
    if (truthy(args.verify)) {
      const bad: Array<number> = []
      for (const n of r.requests.keys()) if (!(yield* r.check(n))) bad.push(n)
      output.out(`${r.requests.size - bad.length} of ${r.requests.size} requests rebuild exactly as sent` +
        (bad.length ? `; these do not: ${bad.join(", ")}` : "") + "\n")
      return bad.length ? 1 : 0
    }
    const edits = new Map<number, Array<Dict>>()
    for (const ev of r.edits) {
      const turn = py_int(ev.turn)
      edits.set(turn, [...(edits.get(turn) ?? []), ev])
    }
    let bytes = 0
    for (const entry of yield* fs.readDirectory(directory).pipe(Effect.orDie)) {
      const info = yield* Effect.option(fs.stat(path_join(directory, entry)))
      if (info._tag === "Some") bytes += Number(info.value.size)
    }
    const failed = [...r.responses.values()].flat().filter((x) => !truthy(field(x, "ok"))).length
    const edit_count = [...edits.values()].reduce((n, list) => n + list.length, 0)
    output.out(`${name} · ${r.requests.size} requests (${failed} failed) · ${edit_count} context edits · ` +
      `trace ${format_fixed(bytes / 1e6, 1)} MB\n`)
    output.out(`${"#".padStart(4)}  ${"turn".padStart(4)}  ${"items".padStart(5)}  ${"new".padStart(4)}  outcome\n`)
    for (const [n, rec] of r.requests) {
      const turn = py_int(rec.turn)
      for (const ev of edits.get(turn - 1) ?? []) {
        output.out(`      edit (${py_str(ev.when)}): ${(ev.removed as Array<unknown>).length} items removed, ` +
          `${(ev.added as Array<unknown>).length} written, ${(ev.after as Array<unknown>).length} in the transcript ` +
          "after it\n")
      }
      edits.delete(turn - 1)
      const outs = r.responses.get(n) ?? [{}]
      const o = outs.at(-1)!
      const u = isDict(o.usage) ? o.usage : {}
      const what = truthy(field(o, "ok"))
        ? `ok · ${group_thousands(py_int(field(u, "input_tokens", 0)))} in, ` +
          `${group_thousands(py_int(field(u, "output_tokens", 0)))} out`
        : Object.keys(o).length
        ? `failed: ${py_str(py_or(py_or(field(o, "status"), field(o, "error_type")), "no answer"))}`
        : "no outcome (cut short)"
      output.out(`${String(n).padStart(4)}  ${String(turn).padStart(4)}  ${py_str(rec.items).padStart(5)}  ` +
        `${String((rec.add as Array<unknown>).length).padStart(4)}  ${what}\n`)
    }
    output.out("freehand trace ID --request N prints a request exactly as sent; --verify checks them all.\n")
    return 0
  })

export const _dir_bytes = (path: string): Effect.Effect<number, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* Effect.option(fs.stat(path))
    if (info._tag === "None") return 0
    if (info.value.type !== "Directory") return Number(info.value.size)
    let total = 0
    const walk = (dir: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
      Effect.gen(function*() {
        for (const name of yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as Array<string>))) {
          const child = path_join(dir, name)
          const link = yield* Effect.option(fs.readLink(child))
          const stat = yield* Effect.option(fs.stat(child))
          if (stat._tag === "None") continue
          if (stat.value.type === "Directory") {
            if (link._tag === "None") yield* walk(child)
          } else total += Number(stat.value.size)
        }
      })
    yield* walk(path)
    return total
  })

export const _fmt_bytes = (n: number): string => {
  let value = n
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (value < 1024 || unit === "GB") return unit !== "B" ? `${format_fixed(value, 1)} ${unit}` : `${value} B`
    value /= 1024
  }
  return `${value} B`
}

export const _proxy_display = (value: string): string => {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(value)
  const start = scheme ? scheme[0].length : 0
  const at = value.lastIndexOf("@")
  return at >= start ? `${value.slice(0, start)}***${value.slice(at)}` : value
}

const cmd_doctor = (output: Output): Cmd =>
  Effect.gen(function*() {
    let ok = true
    const row = (passed: boolean | null, label: string, detail: string) => {
      if (passed === false) ok = false
      const mark = passed === true ? "✓" : passed === null ? "!" : "✗"
      output.out(`  ${mark} ${label.padEnd(16)} ${detail}\n`)
    }
    output.out(`Freehand ${agent.VERSION} doctor (${process.platform}, Bun ${Bun.version})\n`)
    const git_bin = yield* which("git")
    if (git_bin) {
      const version = yield* Effect.tryPromise(async () => {
        const proc = Bun.spawn([git_bin, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
        return (await new Response(proc.stdout).text()).trim()
      }).pipe(Effect.orElseSucceed(() => ""))
      row(true, "git", version)
    } else row(null, "git", "not found (/undo snapshots disabled)")
    const shell_bin = (yield* which("bash")) ?? (yield* which("sh"))
    row(Boolean(shell_bin), "shell", shell_bin ?? "neither bash nor sh found on PATH")
    const cfg = yield* session.new_config(yield* session.Cwd, { interactive: true })
    const prob = yield* session.credentials_problem(cfg)
    row(prob === null, "credentials",
      prob === null ? "configured" : "not configured — run `freehand login` or set an API key")
    const home = yield* auth.home
    const fs = yield* FileSystem.FileSystem
    for (const fname of ["auth.json", "web.json"]) {
      const fp = path_join(home, fname)
      const info = yield* Effect.option(fs.stat(fp))
      if (info._tag === "Some") {
        const mode = info.value.mode & 0o7777
        const safe = (mode & 0o077) === 0
        row(safe, fname, `mode 0o${mode.toString(8)}` + (safe ? "" : ` (too open; run \`chmod 600 ${fp}\`)`))
      }
    }
    const proxies: Array<string> = []
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]) {
      const v = yield* getenv(k)
      if (v) proxies.push(`${k}=${_proxy_display(v)}`)
    }
    row(true, "proxy", proxies.length ? proxies.join(", ") : "none")
    const editor = (yield* getenv("VISUAL")) || (yield* getenv("EDITOR")) || "unset"
    const clip = process.platform === "darwin"
      ? "osascript"
      : (yield* which("wl-paste")) ?? (yield* which("xclip")) ?? "none"
    row(true, "tools", `editor=${editor}, clipboard=${clip}, node=${(yield* which("node")) ? "yes" : "no"}`)
    const sizes: Array<readonly [string, number]> = []
    for (const name of ["sessions", "trace", "snapshots", "trash", "web.log"]) {
      sizes.push([name, yield* _dir_bytes(path_join(home, name))])
    }
    const total = sizes.reduce((n, [, v]) => n + v, 0)
    const parts = sizes.filter(([, v]) => v).map(([k, v]) => `${k} ${_fmt_bytes(v)}`).join(", ")
    const detail = parts ? `${_fmt_bytes(total)} (${parts})` : "0 B (empty)"
    row(total > 1_000_000_000 ? null : true, "disk", detail + (total > 1e9 ? " — run `freehand gc`" : ""))
    return ok ? 0 : 1
  })

const cmd_gc = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* auth.home
    const days = args.days as number
    const cutoff = (yield* Clock.currentTimeMillis) / 1000 - Math.max(0.0, days) * 86400.0
    const dry = truthy(args.dry_run)
    let freed = 0
    const actions: Array<string> = []
    const stat = (path: string) => Effect.option(fs.stat(path))
    const mtime = (info: FileSystem.File.Info) => (Option.getOrUndefined(info.mtime)?.getTime() ?? 0) / 1000
    const list = (path: string) =>
      fs.readDirectory(path).pipe(Effect.map((names) => names.sort()), Effect.orElseSucceed(() => [] as Array<string>))
    const is_dir = (path: string) => Effect.map(stat(path), (i) => i._tag === "Some" && i.value.type === "Directory")
    const is_link = (path: string) => Effect.map(Effect.option(fs.readLink(path)), (l) => l._tag === "Some")
    const remove = (path: string, label: string) =>
      Effect.gen(function*() {
        const size = yield* _dir_bytes(path)
        freed += size
        actions.push(`  ${dry ? "would remove" : "removed"} ${label} (${_fmt_bytes(size)})`)
        if (!dry) {
          const tree = (yield* is_dir(path)) && !(yield* is_link(path))
          yield* Effect.ignore(tree ? fs.remove(path, { recursive: true }) : fs.remove(path))
        }
      })
    const trash = path_join(home, "trash")
    const trashed_ids = new Set<string>()
    if (yield* is_dir(trash)) {
      for (const name of yield* list(trash)) {
        const entry = path_join(trash, name)
        const marked = yield* stat(path_join(entry, session.TRASHED_AT))
        const own = marked._tag === "Some" ? marked : yield* stat(entry)
        if (own._tag === "None") continue
        if (mtime(own.value) < cutoff) yield* remove(entry, `trash/${name}`)
        else {
          trashed_ids.add(name)
          const dash = name.lastIndexOf("-")
          const head = dash < 0 ? "" : name.slice(0, dash)
          const tail = dash < 0 ? name : name.slice(dash + 1)
          if (head && /^[0-9]{10}$/.test(tail)) trashed_ids.add(head)
        }
      }
    }
    const sess_dir = yield* session.sessions_dir
    const known_ids = new Set<string>()
    if (yield* is_dir(sess_dir)) {
      for (const name of yield* list(sess_dir)) if (yield* is_dir(path_join(sess_dir, name))) known_ids.add(name)
    }
    for (const id of trashed_ids) known_ids.add(id)
    const trace_root = path_join(home, "trace")
    if (yield* is_dir(trace_root)) {
      for (const name of yield* list(trace_root)) {
        const entry = path_join(trace_root, name)
        if ((yield* is_dir(entry)) && !known_ids.has(name)) yield* remove(entry, `trace/${name} (orphaned)`)
      }
    }
    if (yield* is_dir(sess_dir)) {
      for (const name of yield* list(sess_dir)) {
        const entry = path_join(sess_dir, name)
        const out_dir = path_join(path_join(entry, "log"), "outputs")
        if (!(yield* is_dir(out_dir))) continue
        const meta = yield* stat(path_join(path_join(entry, ".state"), "meta.json"))
        const own = meta._tag === "Some" ? meta : yield* stat(entry)
        if (own._tag === "None") continue
        if (mtime(own.value) < cutoff && (yield* list(out_dir)).length) {
          yield* remove(out_dir, `sessions/${name}/log/outputs`)
        }
      }
    }
    const snaps = path_join(home, "snapshots")
    if (yield* is_dir(snaps)) {
      const git_bin = yield* which("git")
      for (const name of yield* list(snaps)) {
        const repo = path_join(snaps, name)
        if (!(yield* is_dir(repo))) continue
        const wf = path_join(repo, "workdir")
        const wf_info = yield* stat(wf)
        if (wf_info._tag === "Some" && wf_info.value.type === "File") {
          const target = py_strip(utf8_decode(yield* fs.readFile(wf).pipe(Effect.orDie), "replace"))
          const there = yield* fs.exists(target || ".").pipe(Effect.orElseSucceed(() => true))
          const repo_info = yield* stat(repo)
          if (!there && repo_info._tag === "Some" && mtime(repo_info.value) < cutoff) {
            yield* remove(repo, `snapshots/${name} (missing workdir)`)
            continue
          }
        }
        if (!dry && git_bin && (yield* fs.exists(path_join(repo, "HEAD")).pipe(Effect.orElseSucceed(() => false)))) {
          yield* Effect.tryPromise(async () => {
            const proc = Bun.spawn(["git", `--git-dir=${repo}`, "gc", "--auto", "--quiet"], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore"
            })
            const timer = setTimeout(() => proc.kill(), 60_000)
            await proc.exited
            clearTimeout(timer)
          }).pipe(Effect.ignore)
        }
      }
    }
    for (const name of yield* list(home)) {
      if (name.startsWith("web.log.")) yield* remove(path_join(home, name), name)
    }
    if (actions.length) {
      output.out(actions.join("\n") + "\n")
      output.out(`${dry ? "Would free" : "Freed"} ${_fmt_bytes(freed)}.\n`)
    } else output.out(`Nothing to clean (threshold: ${format_g(days)} days).\n`)
    return 0
  })

const cmd_stats = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const days = args.days as number
    const by = yield* stats.collect(days)
    output.out(`Token use in the last ${format_g(days)} days (Freehand sessions; Codex and Claude Code from their ` +
      "local logs)\n")
    for (const line of stats.report(by, truthy(args.by_model))) output.out(line + "\n")
    if (!by.size) output.out("Nothing recorded in this period.\n")
    return 0
  })

export const update_command = (
  prefix: string,
  package_file: string,
  executable = process.execPath
): Effect.Effect<Array<string> | null, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const real = yield* fs.realPath(package_file).pipe(Effect.orElseSucceed(() => package_file))
    if (!real.split("/").includes("site-packages")) return null
    const there = (name: string) => fs.exists(path_join(prefix, name)).pipe(Effect.orElseSucceed(() => false))
    if (yield* there("uv-receipt.toml")) return ["uv", "tool", "upgrade", DIST]
    if (yield* there("pipx_metadata.json")) return ["pipx", "upgrade", DIST]
    return [executable, "-m", "pip", "install", "--upgrade", "--force-reinstall", SOURCE]
  })

const SOURCE_FILE = import.meta.path

const cmd_update = (output: Output): Cmd =>
  Effect.sync(() => {
    if (!SOURCE_FILE.startsWith("/$bunfs/") && !SOURCE_FILE.startsWith("B:/~BUN/")) {
      const root = SOURCE_FILE.split("/").slice(0, -3).join("/")
      output.out(`Freehand ${agent.VERSION} runs from a source checkout at ${root}; update it with git pull.\n`)
      return 0
    }
    output.out(`Freehand ${agent.VERSION} is the executable at ${process.execPath}. Install the new release over it ` +
      "with the install script: curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh " +
      "| sh\n")
    return 0
  })

const LINE_BREAKS = new Set(["\n", "\r", "\x0b", "\x0c", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"])

const first_line = (text: string): string => {
  let end = 0
  while (end < text.length && !LINE_BREAKS.has(text[end]!)) end++
  return text.slice(0, end)
}

const cmd_mcp = (output: Output, args: Namespace): Cmd =>
  Effect.gen(function*() {
    const settings = yield* session.read_settings.pipe(Effect.orElseSucceed((): Dict => ({})))
    const raw: Dict = isDict(settings.mcp_servers) ? settings.mcp_servers : {}
    let known = mcp.servers(settings)
    const action = py_str(args.action ?? "list")
    const server_name = py_str(args.server ?? null)
    const within = yield* getenv("FREEHAND_SESSION")
    if (["list", "tools", "call"].includes(action) && within) {
      const found = yield* Effect.result(acp_mcp.servers(settings, within))
      if (Result.isFailure(found)) {
        output.err(found.failure.message + "\n")
        return 1
      }
      known = found.success
    }
    if (action === "list") {
      for (const [name, spec] of Object.entries(known)) {
        const label = "_acp_socket" in spec ? "ACP session server" : mcp.describe(spec)
        output.out(`${name}  ${label}${truthy(spec.persistent) ? " (persistent)" : ""}\n`)
      }
      if (!Object.keys(known).length) {
        output.out("No MCP servers. Add one with `freehand mcp add NAME -- COMMAND [ARGS...]` or " +
          "`freehand mcp add NAME --url URL`.\n")
      }
      return 0
    }
    if (action === "add") {
      const found: Record<string, Record<string, string>> = {}
      for (const [kind, items] of [["env", args.env], ["headers", args.header]] as const) {
        const list = items as Array<string>
        const bad = list.filter((i) => !i.includes("="))
        if (bad.length) {
          output.err(`${py_repr(bad[0])} is not NAME=VALUE.\n`)
          return 2
        }
        found[kind] = Object.fromEntries(list.map((i) => [i.slice(0, i.indexOf("=")), i.slice(i.indexOf("=") + 1)]))
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(server_name)) {
        output.err("A server's name is letters, digits, `_`, `.` and `-`.\n")
        return 2
      }
      const argv = args.argv as Array<string>
      const url = py_str(args.url ?? "")
      if (truthy(url) === truthy(argv.length)) {
        output.err("Give either --url URL or, after `--`, the command that starts the server.\n")
        return 2
      }
      const has = (pairs: Record<string, string>) => Object.keys(pairs).length > 0
      const spec: Dict = url
        ? { url, ...(has(found.headers!) ? { headers: found.headers } : {}) }
        : {
          command: argv[0],
          args: argv.slice(1),
          ...(has(found.env!) ? { env: found.env } : {}),
          ...(truthy(args.persistent) ? { persistent: true } : {})
        }
      yield* session.save_setting("mcp_servers", { ...raw, [server_name]: spec }).pipe(Effect.orDie)
      output.out(`Added ${server_name}: ${mcp.describe(spec)}\nNew sessions are told about it; ` +
        `\`freehand mcp tools ${server_name}\` checks that it answers.\n`)
      return 0
    }
    if (action === "remove") {
      if (!Object.hasOwn(raw, server_name)) {
        output.err(`No MCP server is called ${py_repr(server_name)}.\n`)
        return 1
      }
      yield* session.save_setting("mcp_servers", Object.fromEntries(Object.entries(raw).filter(([k]) =>
        k !== server_name
      ))).pipe(Effect.orDie)
      output.out(`Removed ${server_name}.\n`)
      return 0
    }
    const spec = Object.hasOwn(known, server_name) ? known[server_name]! : null
    if (spec === null) {
      const names = Object.keys(known)
      output.err(`No MCP server is called ${py_repr(server_name)}` + (names.length
        ? `; there are: ${names.join(", ")}.`
        : "; none is set up (`freehand mcp add`).") + "\n")
      return 2
    }
    if (action === "_daemon") {
      return yield* mcp.serve_daemon(server_name, spec).pipe(Effect.catchTag("McpError", () => Effect.succeed(1)))
    }
    let call_args: Dict = {}
    if (action === "call") {
      const text = args.arguments === "-" ? yield* read_stdin : py_str(args.arguments)
      let parsed: unknown
      try {
        parsed = loads(text || "{}")
      } catch {
        output.err(`The arguments are not valid JSON (${json_error(text || "{}")}).\n`)
        return 2
      }
      if (!isDict(parsed)) {
        output.err("The arguments must be a JSON object, e.g. '{\"path\": \"README.md\"}'.\n")
        return 2
      }
      call_args = parsed
    }
    const tool_name = args.tool === null || args.tool === undefined ? null : py_str(args.tool)
    return yield* Effect.scoped(Effect.gen(function*() {
      const client = yield* mcp.open_client(server_name, spec, args.timeout as number)
      if (action === "call") {
        const result = yield* client.call(tool_name ?? "", call_args)
        output.out((yield* mcp.result_text(result)) + "\n")
        return truthy(result.isError) ? 1 : 0
      }
      const tools = yield* client.tools()
      if (truthy(args.json)) {
        output.out(dumps(tools, { ensure_ascii: false, indent: 1 }) + "\n")
      } else if (tool_name !== null) {
        const tool = tools.find((t) => py_eq(t.name, tool_name))
        if (tool === undefined) {
          output.err(`${server_name} has no tool ${py_repr(tool_name)}; it has: ` +
            `${tools.map((t) => py_str(t.name)).join(", ")}.\n`)
          return 1
        }
        output.out(`${py_str(tool.name)}\n${py_strip(py_str(py_or(tool.description, "")))}\n\nInput schema:\n` +
          dumps(py_or(tool.inputSchema, {}), { ensure_ascii: false, indent: 1 }) + "\n")
      } else {
        for (const t of tools) {
          const stripped = py_strip(py_str(py_or(t.description, "")))
          const first = first_line(stripped)
          output.out(`${py_str(t.name)}  ${Array.from(first).slice(0, 160).join("")}\n`)
        }
        if (!tools.length) output.out(`${server_name} offers no tools.\n`)
      }
      return 0
    })).pipe(Effect.catchTag("McpError", (error) =>
      Effect.sync(() => {
        output.err(`${server_name}: ${error.message}\n`)
        return 1
      })
    ))
  })

const cmd_acp = (args: Namespace): Cmd =>
  acp.run(Object.fromEntries(
    ([
      ["model", args.session_model],
      ["reasoning_effort", args.session_effort],
      ["provider", args.provider],
      ["api_base", args.api_base],
      ["api_key_env", args.api_key_env]
    ] as const).filter(([, v]) => truthy(v))
  ))

const run_command = (output: Output, command: string, args: Namespace): Cmd => {
  switch (command) {
    case "login":
      return cmd_login(output, args)
    case "logout":
      return cmd_logout(output, args)
    case "status":
      return cmd_status(output)
    case "models":
      return cmd_models(output, args)
    case "sessions":
      return cmd_sessions(output, args)
    case "trace":
      return cmd_trace(output, args)
    case "stats":
      return cmd_stats(output, args)
    case "doctor":
      return cmd_doctor(output)
    case "gc":
      return cmd_gc(output, args)
    case "update":
      return cmd_update(output)
    case "mcp":
      return cmd_mcp(output, args)
    case "acp":
      return cmd_acp(args)
    default:
      return cmd_check(output, args)
  }
}

export const main = (
  output: Output,
  argv: ReadonlyArray<string>
): Effect.Effect<number, agent.SessionBusy, Services> =>
  Effect.gen(function*() {
    const [rest, first] = first_message(argv, new Set(Object.keys(COMMANDS)))
    let args: Args
    try {
      args = parse(rest)
      args.first = first
      if (args.help) {
        output.out(HELP)
        return 0
      }
      if (args.version) {
        output.out(`freehand ${agent.VERSION}\n`)
        return 0
      }
      if (first !== null && args.task !== null) {
        throw new ArgumentError(`give the task once: after -p, or as ${py_repr(first)} without -p`)
      }
    } catch (error) {
      if (!(error instanceof ArgumentError)) throw error
      output.err(USAGE + `freehand: error: ${error.message}\n`)
      return 2
    }
    let sub_args: Namespace | null = null
    if (args.command === "mcp") {
      try {
        const [command, parsed] = parse_mcp(args.rest, args)
        if (parsed === "help") {
          output.out(SUB_HELP[command]!.join("\n") + "\n")
          return 0
        }
        sub_args = parsed
      } catch (error) {
        if (error instanceof SubError) {
          output.err(sub_usage(error.command) + `freehand ${error.command}: error: ${error.message}\n`)
          return 2
        }
        if (!(error instanceof ArgumentError)) throw error
        output.err(USAGE + `freehand: error: ${error.message}\n`)
        return 2
      }
    } else if (args.command !== null && Object.hasOwn(SUB_HELP, args.command) &&
      args.rest.some((a) => a === "-h" || a === "--help") && !Object.hasOwn(SUBCOMMANDS, args.command)) {
      output.out(SUB_HELP[args.command]!.join("\n") + "\n")
      return 0
    }
    if (args.command !== null && Object.hasOwn(SUBCOMMANDS, args.command)) {
      try {
        const parsed = parse_sub(args.command, args.rest, args)
        if (parsed === "help") {
          output.out(SUB_HELP[args.command]!.join("\n") + "\n")
          return 0
        }
        sub_args = parsed
      } catch (error) {
        if (error instanceof SubError) {
          output.err(sub_usage(error.command) + `freehand ${error.command}: error: ${error.message}\n`)
          return 2
        }
        if (!(error instanceof ArgumentError)) throw error
        output.err(USAGE + `freehand: error: ${error.message}\n`)
        return 2
      }
    }
    if (args.command !== "web") {
      const problem = yield* Effect.flip(session.read_settings).pipe(Effect.option)
      if (problem._tag === "Some") {
        output.err(problem.value.message + "\n")
        return 2
      }
    }
    if (args.command === "web" && !args.rest.some((a) => a === "-h" || a === "--help")) {
      return yield* cmd_web(output, args.rest)
    }
    if (sub_args !== null && args.command !== null) return yield* run_command(output, args.command, sub_args)
    if (args.command !== null) {
      if (args.rest.some((a) => a === "-h" || a === "--help") || COMMANDS[args.command] !== null) {
        return unported_command(args.command)
      }
      return yield* cmd_skills(output)
    }
    const cwd = yield* session.Cwd
    const overrides: Dict = Object.fromEntries(
      ([
        ["model", args.session_model],
        ["reasoning_effort", args.session_effort],
        ["provider", args.provider],
        ["api_base", args.api_base],
        ["api_key_env", args.api_key_env]
      ] as const).filter(([, v]) => v)
    )
    if (args.provider === "openai-chat" && !(args.api_base && args.session_model)) {
      output.err("--provider openai-chat needs --api-base and --model (for example --api-base " +
        "https://openrouter.ai/api/v1 --model <model id> --api-key-env OPENROUTER_API_KEY).\n")
      return 2
    }
    if (args.session_effort && !(args.cont || args.resume !== null)) {
      const probe = yield* session.new_config(cwd, {
        interactive: false,
        overrides: Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "reasoning_effort"))
      })
      const offered = yield* session.model_efforts(probe)
      if (!offered.includes(args.session_effort)) {
        output.err(offered.length
          ? `${String(probe.model)} takes the reasoning effort ${offered.join(", ")}.\n`
          : `The reasoning effort of ${String(probe.model)} cannot be set.\n`)
        return 2
      }
    }
    if (args.task !== null) {
      return yield* run_print(output, args.task, cwd, overrides, args.json, { cont: args.cont, resume: args.resume })
    }
    const stdio = yield* Stdio.Stdio
    if (!(yield* stdio.stdinIsTerminal)) {
      output.err("The interactive session needs a terminal; use `freehand -p \"<task>\"` for scripts.\n")
      return 2
    }
    return yield* run_interactive(output, cwd, args, overrides)
  })

const pick_session = (
  output: Output,
  cwd: string,
  wanted: string | null,
  latest: boolean
): Effect.Effect<string | null, never, Services> =>
  Effect.gen(function*() {
    if (wanted) {
      const fs = yield* FileSystem.FileSystem
      const root = yield* session.sessions_dir
      const names = (yield* fs.readDirectory(root).pipe(Effect.orElseSucceed((): Array<string> => [])))
        .filter((name) => name.startsWith(wanted)).sort()
      const matches: Array<string> = []
      for (const name of names) {
        const info = yield* fs.stat(path_join(root, name)).pipe(Effect.option)
        if (Option.isSome(info) && info.value.type === "Directory") matches.push(path_join(root, name))
      }
      if (matches.length !== 1) {
        output.err(matches.length
          ? `${py_repr(wanted)} is ambiguous.\n`
          : `No single session matches ${py_repr(wanted)}.\n`)
        return null
      }
      return matches[0]!
    }
    const found = yield* session.for_cwd(cwd)
    if (!found.length) {
      output.err("No earlier session in this directory; starting a new one.\n")
      return null
    }
    if (latest) return py_str(found[0]!.path)
    const palette = style.PALETTES[yield* style.detect(field(yield* session.load_settings, "theme"))]!
    const home = (yield* getenv("HOME")) ?? ""
    const pick = yield* screen.select(palette, "Resume a session", ui.session_rows(found, home), {
      subtitle: "Esc starts a new session"
    })
    return typeof pick === "number" ? py_str(found[pick]!.path) : null
  })

const run_interactive = (
  output: Output,
  cwd: string,
  args: Args,
  overrides: Dict
): Effect.Effect<number, never, Services> =>
  Effect.gen(function*() {
    const resuming = args.cont || args.resume !== null
    let d = resuming ? yield* pick_session(output, cwd, args.resume || null, args.cont) : null
    const resumed = d !== null
    if (d !== null && args.fork) {
      const before = d.slice(d.lastIndexOf("/") + 1)
      d = yield* session.fork(d)
      output.err(`Forked ${before} into ${d.slice(d.lastIndexOf("/") + 1)}.\n`)
    }
    if (d === null) {
      if ((yield* session.trust(cwd)) === null && (yield* ask_trust(cwd)) === null) return 0
      d = yield* session.create(cwd, { interactive: true, overrides })
    }
    let bound: Array<string> = []
    if (resumed) {
      bound = ["provider", "api_base", "api_key_env"].filter((k) => Object.hasOwn(overrides, k))
      if (bound.length) {
        output.err(`Ignored for a resumed session: ${bound.map((k) => "--" + k.replaceAll("_", "-")).join(", ")}.\n`)
      }
    }
    const applied = resumed ? Object.fromEntries(Object.entries(overrides).filter(([k]) => !bound.includes(k))) : {}
    return yield* screen.run(d, cwd, { first: args.first, overrides, sign_in, applied })
  })

export const ask_trust = (
  cwd: string,
  pick: typeof screen.select = screen.select
): Effect.Effect<boolean | null, never, Services> =>
  Effect.gen(function*() {
    const palette = style.PALETTES[yield* style.detect(field(yield* session.load_settings, "theme"))]!
    const rows = [["Yes, I trust this folder", "its AGENTS.md and project skills are loaded"],
      ["No", "its AGENTS.md and project skills are left out"]] as const
    const answer = yield* pick(palette, "Do you trust the files in this folder?", rows, {
      filterable: false,
      subtitle: `${yield* session.project_key(cwd)}\n Either way, commands run with your permissions: Freehand has ` +
        "no sandbox. Use a container for code you do not trust."
    })
    if (typeof answer !== "number") return null
    yield* session.set_trust(cwd, answer === 0).pipe(Effect.orDie)
    return answer === 0
  })

export const sign_in: ui.SignIn = {
  key_services: KEY_SERVICES,
  google_services: GOOGLE_SERVICES,
  save_key: (label, provider, name, key, options) => save_key(label, provider, name, key, options),
  remote_sign_in: () => remote_sign_in(),
  open_browser: (url) => open_browser(url),
  login_copilot: (output, args) => login_copilot(output, args),
  chatgpt: (store, options) => auth.login(store, options)
}

const unported_command = (name: string): never => {
  const ticket = COMMANDS[name]
  throw new Error(`not ported yet (ticket ${ticket ?? 32}): ${name}`)
}

const writer = (
  sink: Stdio.Stdio["stdout"]
): Effect.Effect<ui.Writer, never, Scope.Scope> =>
  Effect.gen(function*() {
    const queue = yield* Queue.unbounded<string, Cause.Done>()
    const drain = yield* Effect.forkChild(Stream.run(Stream.fromQueue(queue), sink()).pipe(Effect.ignore))
    yield* Effect.addFinalizer(() => Effect.andThen(Queue.end(queue), Fiber.join(drain)))
    return (text: string) => {
      Queue.offerUnsafe(queue, text)
    }
  })

export const program = (argv: ReadonlyArray<string>): Effect.Effect<number, never, Services> =>
  Effect.scoped(Effect.gen(function*() {
    const stdio = yield* Stdio.Stdio
    const output = Output(yield* writer(stdio.stdout), yield* writer(stdio.stderr))
    return yield* main(output, argv).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause)
          output.err(`Traceback (most recent call last):\n${exception_text(error)}\n`)
          return 1
        })
      )
    )
  }))

const sigint: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const handler = () => resume(Effect.void)
  process.once("SIGINT", handler)
  return Effect.sync(() => {
    process.off("SIGINT", handler)
  })
})

export const COPILOT_ADAPTER = "_copilot-adapter"

const adapter = Effect.as(copilot_bridge.main, 0)

if (import.meta.main) {
  const keep_alive = setInterval(() => {}, 2_147_483_647)
  const argv = process.argv.slice(2)
  const fiber = Effect.runFork(
    (argv[0] === COPILOT_ADAPTER ? adapter : program(argv)).pipe(
      Effect.provideService(copilot.Adapter, [...session.own_argv(), COPILOT_ADAPTER]),
      Effect.provideService(ui.Sigint, sigint),
      Effect.provideService(auth.GoogleCredentials, google.make()),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(agent.layer)
    )
  )
  fiber.addObserver((exit) => {
    clearInterval(keep_alive)
    process.exit(Exit.isSuccess(exit) ? exit.value : Exit.hasInterrupts(exit) ? 130 : 1)
  })
}
