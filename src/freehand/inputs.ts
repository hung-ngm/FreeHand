import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { exit_code, truncate_middle } from "./runtime/agent.ts"
import { utf8_decode } from "./runtime/pycompat.ts"

export interface ShellRun {
  readonly rc: number
  readonly output: string
  readonly stopped: boolean
}

const STOP = { killSignal: "SIGTERM", forceKillAfter: "2 seconds" } as const

export const run_shell = (
  command: string,
  cwd: string,
  max_chars: number,
  stop: Deferred.Deferred<void>
): Effect.Effect<ShellRun, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make("bash", ["-lc", command], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...STOP })
    ).pipe(Effect.orDie)
    yield* Effect.forkScoped(Effect.andThen(Deferred.await(stop), Effect.ignore(handle.kill(STOP))))
    const chunks: Array<Uint8Array> = []
    yield* Stream.runForEach(handle.all, (chunk) => Effect.sync(() => chunks.push(chunk))).pipe(Effect.ignore)
    const status = yield* handle.exitStatus.pipe(Effect.orDie)
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
    let at = 0
    for (const chunk of chunks) {
      joined.set(chunk, at)
      at += chunk.length
    }
    const rc = exit_code(status)
    return { rc, output: truncate_middle(utf8_decode(joined, "replace"), max_chars, null), stopped: rc < 0 }
  }))
