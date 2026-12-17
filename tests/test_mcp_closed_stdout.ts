import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as mcp from "../src/freehand/mcp.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { failure, PYTHON } from "./mcp_fakes.ts"

const CLOSES = { command: PYTHON, args: ["-c", "import os,time; os.close(1); time.sleep(15)"] }

it.live("test_a_server_that_closes_stdout_without_exiting_reports_an_mcp_error", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const transport = yield* mcp.Stdio.open(CLOSES)
      expect(yield* failure(transport.receive(1))).toMatch(/closed.*output/)
      expect(yield* transport.proc.isRunning).toBe(true)
      yield* Effect.ignore(transport.proc.kill())
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))

it.live("test_a_server_that_closes_stdout_fails_subsequent_receives_immediately", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const transport = yield* mcp.Stdio.open(CLOSES)
      expect(yield* failure(transport.receive(5))).toMatch(/closed.*output/)
      const started = Date.now()
      expect(yield* failure(transport.receive(5))).toMatch(/closed.*output/)
      expect(Date.now() - started).toBeLessThan(1000)
      yield* Effect.ignore(transport.proc.kill())
      yield* Effect.ignore(transport.proc.exitStatus)
      expect(yield* failure(transport.receive(1))).toMatch(/stopped/)
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
