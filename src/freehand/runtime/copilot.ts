import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as auth from "./auth.ts"
import {
  type Dict,
  dumps,
  environ,
  getenv,
  isDict,
  loads,
  path_join,
  py_int,
  py_or,
  py_str,
  truthy,
  utf8_encode
} from "./pycompat.ts"

export const IDLE_SECONDS = 60
export const INSTALL = "Copilot runs through the freehand command, which includes the official Copilot SDK; " +
  "this program cannot start it. Run `freehand` instead."

export class CopilotError extends Data.TaggedError("CopilotError")<{
  readonly message: string
  readonly status: number
}> {}

export const copilot_error = (message: string, status = 400): CopilotError => new CopilotError({ message, status })

export const Adapter = Context.Reference<ReadonlyArray<string> | null>("freehand/copilot/Adapter", {
  defaultValue: () => null
})

export const Idle = Context.Reference<number>("freehand/copilot/Idle", { defaultValue: () => IDLE_SECONDS })

const adapter: Effect.Effect<ReadonlyArray<string> | null> = Effect.gen(function*() {
  const program = yield* getenv("FREEHAND_COPILOT_ADAPTER")
  return program ? [program] : yield* Adapter
})

export const available: Effect.Effect<boolean> = Effect.map(adapter, (argv) => argv !== null)

const status_path = Effect.map(auth.home, (home) => path_join(home, "copilot-status.json"))

export const cached_status: Effect.Effect<Dict, never, FileSystem.FileSystem> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* Effect.option(fs.readFileString(yield* status_path))
  if (Option.isNone(text)) return {}
  try {
    const data = loads(text.value)
    return isDict(data) ? data : {}
  } catch {
    return {}
  }
})

let temp_count = 0

export const remember = (status: Dict): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const data = { authenticated: truthy(status.authenticated), login: py_str(py_or(status.login, "")) }
    const path = yield* status_path
    const temp = path.replace(/\.json$/, `.${process.pid}.${temp_count++}.tmp`)
    yield* fs.writeFileString(temp, dumps(data)).pipe(
      Effect.andThen(fs.rename(temp, path)),
      Effect.ensuring(Effect.ignore(fs.remove(temp))),
      Effect.orDie
    )
  })

export const storage: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  auth.home,
  (home) => path_join(home, "copilot-sdk")
)

export const storage_notice: Effect.Effect<string, never, FileSystem.FileSystem> = Effect.map(
  storage,
  (where) =>
    "Freehand runs the official Copilot runtime with its system keychain turned off, so your GitHub sign-in " +
    `is kept in a file under ${where} instead of the keychain.`
)

export const ready: Effect.Effect<boolean, never, FileSystem.FileSystem> = Effect.gen(function*() {
  if (!(yield* available)) return false
  if (truthy((yield* cached_status).authenticated)) return true
  for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) if (yield* getenv(name)) return true
  return false
})

export type Notify = (message: Dict) => Effect.Effect<void>

export type BridgeServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

interface Running {
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  readonly scope: Scope.Closeable
  readonly events: Queue.Queue<unknown>
  readonly outbox: Queue.Queue<Uint8Array>
  readonly reap: () => void
}

const STOPPED = { error: "The Copilot adapter stopped. Check its installation. " + INSTALL }

const kill_group = (handle: ChildProcessSpawner.ChildProcessHandle): void => {
  try {
    if (process.platform === "win32") process.kill(handle.pid, "SIGKILL")
    else process.kill(-handle.pid, "SIGKILL")
  } catch {
    return
  }
}

const identity_of = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fs.stat(yield* status_path))
  if (Option.isNone(info)) return null
  const mtime = Option.getOrUndefined(info.value.mtime)?.getTime()
  return `${Option.getOrElse(info.value.ino, () => 0)}:${mtime}`
})

export class Bridge {
  process: Running | null = null
  identity: string | null = null
  idle: Fiber.Fiber<void> | null = null
  readonly lock = Semaphore.makeUnsafe(1)

  start(): Effect.Effect<void, CopilotError, BridgeServices> {
    return Effect.gen({ self: this }, function*() {
      const identity = yield* identity_of
      if (this.process !== null) {
        const running = yield* Effect.orElseSucceed(this.process.handle.isRunning, () => false)
        if (running && this.identity === identity) return
        yield* this.close
      }
      this.identity = identity
      const argv = yield* adapter
      if (argv === null) return yield* copilot_error(INSTALL)
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(yield* environ)) {
        if (key.startsWith("COPILOT_PROVIDER") || key === "GITHUB_COPILOT_API_TOKEN" || key === "COPILOT_API_URL") {
          continue
        }
        env[key] = value
      }
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const scope = yield* Scope.make()
      const handle = yield* spawner.spawn(ChildProcess.make(argv[0]!, argv.slice(1), {
        env,
        extendEnv: false,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore"
      })).pipe(
        Scope.provide(scope),
        Effect.catch(() =>
          Effect.andThen(
            Scope.close(scope, Exit.void),
            copilot_error("Could not start the Copilot SDK adapter. " + INSTALL)
          )
        )
      )
      const events = yield* Queue.unbounded<unknown>()
      const outbox = yield* Queue.unbounded<Uint8Array>()
      const reap = () => kill_group(handle)
      process.once("exit", reap)
      this.process = { handle, scope, events, outbox, reap }
      yield* Effect.forkIn(
        Stream.fromQueue(outbox).pipe(
          Stream.run(handle.stdin),
          Effect.catchCause(() =>
            Queue.offer(events, { error: "Could not send the request to the Copilot adapter." })
          )
        ),
        scope
      )
      yield* Effect.forkIn(
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => {
            let message: unknown
            try {
              message = loads(line)
            } catch {
              return Effect.andThen(
                Queue.offer(events, { error: "The Copilot adapter sent an invalid response." }),
                Effect.fail("invalid" as const)
              )
            }
            return Queue.offer(events, message)
          }),
          Effect.ignore,
          Effect.andThen(Queue.offer(events, STOPPED))
        ),
        scope
      )
    })
  }

  request(
    operation: string,
    data: Dict | null = null,
    options: { readonly timeout?: number; readonly notify?: Notify } = {}
  ): Effect.Effect<unknown, CopilotError, BridgeServices> {
    const timeout = options.timeout ?? 300
    return this.lock.withPermit(
      Effect.gen({ self: this }, function*() {
        if (this.idle !== null) {
          const idle = this.idle
          this.idle = null
          yield* Fiber.interrupt(idle)
        }
        yield* this.start()
        const running = this.process!
        Queue.offerUnsafe(running.outbox, utf8_encode(dumps({ operation, ...data }) + "\n"))
        let deadline = (yield* Clock.currentTimeMillis) + timeout * 1000
        while (true) {
          const remaining = deadline - (yield* Clock.currentTimeMillis)
          if (remaining <= 0) return yield* copilot_error("Copilot timed out; retry or check your connection.", 408)
          const got = yield* Queue.take(running.events).pipe(Effect.timeoutOption(Duration.millis(remaining)))
          if (Option.isNone(got)) continue
          const message = got.value
          if (!isDict(message)) return yield* copilot_error("The Copilot adapter sent an invalid response.")
          if (Object.hasOwn(message, "error")) {
            return yield* copilot_error(py_str(message.error), py_int(py_or(message.status, 400)))
          }
          if (Object.hasOwn(message, "result")) {
            const wait = yield* Idle
            this.idle = yield* Effect.forkDetach(Effect.andThen(Effect.sleep(Duration.seconds(wait)), this._idle_close))
            return message.result
          }
          if (operation === "call") deadline = (yield* Clock.currentTimeMillis) + timeout * 1000
          if (options.notify) yield* options.notify(message)
        }
      }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? this.close : Effect.void))
    )
  }

  get _idle_close(): Effect.Effect<void> {
    return Effect.asVoid(Semaphore.withPermitsIfAvailable(this.lock, 1)(Effect.suspend(() => {
      this.idle = null
      return this.close
    })))
  }

  get close(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function*() {
      if (this.idle !== null) {
        const idle = this.idle
        this.idle = null
        yield* Fiber.interrupt(idle)
      }
      const running = this.process
      this.process = null
      if (running === null) return
      process.off("exit", running.reap)
      running.reap()
      yield* Effect.ignore(running.handle.exitCode.pipe(Effect.timeoutOption(Duration.seconds(5))))
      yield* Scope.close(running.scope, Exit.void)
    })
  }
}

export const invoke = (
  operation: string,
  options: { readonly notify?: Notify; readonly timeout?: number; readonly data?: Dict | null } = {}
): Effect.Effect<unknown, CopilotError, BridgeServices> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Bridge()),
    (bridge) =>
      Effect.gen(function*() {
        const result = yield* bridge.request(operation, options.data ?? null, {
          timeout: options.timeout ?? 300,
          ...(options.notify ? { notify: options.notify } : {})
        })
        if (operation === "login" || operation === "status" || operation === "logout") {
          yield* remember(isDict(result) ? result : {})
        }
        return result
      }),
    (bridge) => bridge.close
  )
