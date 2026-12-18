import { expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as cli from "../src/freehand/cli.ts"
import { cli_layer, in_tmp, run_cli } from "./headless.ts"

it.effect("test_update_uses_the_installer", () =>
  in_tmp((tmp_path) =>
    Effect.sync(() => {
      const bin = join(tmp_path, "bin")
      const tools = join(tmp_path, "tools")
      mkdirSync(bin)
      mkdirSync(tools)
      writeFileSync(
        join(tools, "curl"),
        `#!/bin/sh\necho "$@" > "${tmp_path}/asked"\necho 'echo "$FREEHAND_INSTALL_DIR" > "${tmp_path}/into"'\n`
      )
      chmodSync(join(tools, "curl"), 0o755)
      const [command, ...args] = cli.update_command(join(bin, "freehand"))
      execFileSync(command!, args, { env: { PATH: `${tools}:/usr/bin:/bin` } })
      expect(readFileSync(join(tmp_path, "asked"), "utf8").trim()).toBe(`-LsSf ${cli.INSTALLER}`)
      expect(readFileSync(join(tmp_path, "into"), "utf8").trim()).toBe(bin)
    })
  ))

it.effect("test_update_from_a_source_checkout_says_to_pull", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const ran = yield* run_cli(["update"], tmp_path)
      expect(ran.rc).toBe(0)
      expect(ran.out).toContain("runs from a source checkout at")
      expect(ran.out).toContain("update it with git pull")
    }).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
