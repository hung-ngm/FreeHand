import { describe, expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { FileIndex } from "../src/freehand/inputs.ts"
import { Hub } from "../src/freehand/server.ts"
import { cli_layer, in_tmp } from "./headless.ts"

const repository = (tmp_path: string, names: ReadonlyArray<string>, tracked: boolean) => {
  execFileSync("git", ["init", "-q", tmp_path])
  for (const name of names) writeFileSync(join(tmp_path, name), "content")
  if (tracked) execFileSync("git", ["add", "--", ...names], { cwd: tmp_path })
}

const cases = (names: ReadonlyArray<string>, test: (name: string, tracked: boolean) => () => Effect.Effect<void>) => {
  for (const tracked of [false, true]) {
    for (const name of names) {
      it.live(`tracked=${tracked ? "True" : "False"}-name=${JSON.stringify(name)}`, test(name, tracked))
    }
  }
}

describe("test_git_file_completion_preserves_the_actual_filename", () => {
  cases(['quoted"name.py', "back\\slash.py", "tab\tname.py", "line\nname.py", "中文.py"], (name, tracked) => () =>
    in_tmp((tmp_path) =>
      Effect.gen(function*() {
        repository(tmp_path, [name], tracked)
        const index = new FileIndex(tmp_path)
        expect(yield* index.list()).toEqual([name])
        expect(yield* index.matches(".py")).toEqual([name])
      }).pipe(Effect.provide(cli_layer(tmp_path)))))
})

describe("test_the_browser_lists_and_finds_files_by_their_actual_names", () => {
  cases(['quoted"name.py', "back\\slash.py", "tab\tname.py", "中文.py", "résumé.py"], (name, tracked) => () =>
    in_tmp((tmp_path) =>
      Effect.gen(function*() {
        repository(tmp_path, [name, "plain.py"], tracked)
        const hub = new Hub(tmp_path)
        expect((yield* hub.files(tmp_path, ".py")).sort()).toEqual([name, "plain.py"].sort())
        expect(yield* hub.files(tmp_path, Array.from(name).slice(0, 4).join(""))).toEqual([name])
      }).pipe(Effect.provide(cli_layer(tmp_path)))))
})
