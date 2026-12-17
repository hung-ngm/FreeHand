import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as google from "./google.ts"
import * as agent from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import * as calltrace from "./runtime/calltrace.ts"
import * as providers from "./runtime/providers.ts"
import { type Dict, dumps, exception_text, py_repr, py_strip, utf8_decode } from "./runtime/pycompat.ts"
import * as server from "./server.ts"
import * as session from "./session.ts"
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
  login: 27,
  logout: 27,
  status: 27,
  models: 27,
  sessions: 27,
  trace: 27,
  skills: null,
  mcp: 29,
  acp: 30,
  web: null,
  stats: 27,
  doctor: 27,
  gc: 27,
  update: 27,
  check: 27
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
      else if (arg === "--background" || arg === "--daemon") return unported_command("web --background")
      else unrecognized.push(arg)
    }
    if (unrecognized.length) {
      output.err(USAGE + `freehand: error: unrecognized arguments: ${unrecognized.join(" ")}\n`)
      return 2
    }
    const cwd = yield* session.Cwd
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
    return unported_command("the interactive session")
  })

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

if (import.meta.main) {
  const keep_alive = setInterval(() => {}, 2_147_483_647)
  const fiber = Effect.runFork(
    program(process.argv.slice(2)).pipe(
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
