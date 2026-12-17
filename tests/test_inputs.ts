import { describe, expect, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import * as Effect from "effect/Effect"
import * as inputs from "../src/freehand/inputs.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { started, wait_until } from "./repl_driver.ts"

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 32 }, () => 0)])

type Converter = (raw: string) => inputs.Captured | null | "unexpected"

const native = (platform: string, convert: Converter, calls: Array<string> = []) =>
  Effect.provideService(inputs.Native, {
    platform,
    wslpath: (raw) =>
      Effect.sync(() => {
        calls.push(raw)
        const got = convert(raw)
        if (got === "unexpected") throw new Error("this path must not run a converter")
        return got
      })
  })

const said = (text: string, code = 0): inputs.Captured => ({ code, stdout: new Uint8Array(Buffer.from(text)) })

const tmp = <A, E>(body: (tmp_path: string) => Effect.Effect<A, E, any>) =>
  in_tmp((tmp_path) => body(tmp_path).pipe(Effect.provide(cli_layer(tmp_path))))

const paths = (found: readonly [ReadonlyArray<readonly [string, Uint8Array]>, ReadonlyArray<string>]) =>
  [found[0].map(([p]) => p), found[1]]

it.live("test_file_index_in_a_repository_lists_tracked_and_untracked_but_not_ignored", () =>
  tmp((tmp_path) =>
    Effect.gen(function*() {
      execFileSync("git", ["init", "-q", tmp_path])
      writeFileSync(join(tmp_path, ".gitignore"), "out/\n")
      mkdirSync(join(tmp_path, "src"))
      writeFileSync(join(tmp_path, "src", "main.py"), "")
      writeFileSync(join(tmp_path, "src", "domain.py"), "")
      mkdirSync(join(tmp_path, "out"))
      writeFileSync(join(tmp_path, "out", "main.bin"), "")
      const idx = new inputs.FileIndex(tmp_path)
      expect(yield* idx.list()).toContain("src/main.py")
      expect(yield* idx.list()).not.toContain("out/main.bin")
      expect((yield* idx.matches("main"))[0]).toBe("src/main.py")
      expect((yield* idx.matches("srcmn"))[0]).toBe("src/main.py")
    })))

it.live("test_file_index_outside_git_skips_hidden_and_dependency_dirs", () =>
  tmp((tmp_path) =>
    Effect.gen(function*() {
      mkdirSync(join(tmp_path, "node_modules", "x"), { recursive: true })
      writeFileSync(join(tmp_path, "node_modules", "x", "index.js"), "")
      mkdirSync(join(tmp_path, ".cache"))
      writeFileSync(join(tmp_path, ".cache", "c.txt"), "")
      writeFileSync(join(tmp_path, "notes.md"), "")
      expect(yield* new inputs.FileIndex(tmp_path).list()).toEqual(["notes.md"])
    })))

it.live("test_images_named_in_a_message_are_found_however_they_are_written", () =>
  tmp((tmp_path) =>
    Effect.gen(function*() {
      writeFileSync(join(tmp_path, "Screen Shot.png"), PNG)
      mkdirSync(join(tmp_path, "pics"))
      writeFileSync(join(tmp_path, "pics", "a.jpg"), new Uint8Array([0xff, 0xd8, 0xff, ...Array.from({ length: 16 }, () => 0)]))
      writeFileSync(join(tmp_path, "fake.png"), "<html>not an image</html>")
      const text = `compare ${tmp_path}/Screen\\ Shot.png with 'pics/a.jpg', and "${tmp_path}/Screen Shot.png" ` +
        "again; also fake.png and missing.png."
      const [images, problems] = yield* inputs.find_images(text, tmp_path)
      expect(images.map(([p]) => basename(p))).toEqual(["Screen Shot.png", "a.jpg"])
      expect(Buffer.from(images[0]![1])).toEqual(Buffer.from(PNG))
      expect(problems.length).toBe(1)
      expect(problems[0]).toContain("fake.png was not attached (not a valid image)")
    })))

it.live("test_a_macos_screenshot_name_with_its_narrow_no_break_space_is_found", () =>
  tmp((tmp_path) =>
    Effect.gen(function*() {
      writeFileSync(join(tmp_path, "Screenshot 2026-11-03 at 11.27.37\u202fAM.png"), PNG)
      writeFileSync(join(tmp_path, "Screenshot 2026-11-03 at 11.27.50\u202fAM.png"), PNG)
      const text = `${tmp_path}/Screenshot\\ 2026-11-03\\ at\\ 11.27.37\u202fAM.png ` +
        `${tmp_path}/Screenshot\\ 2026-11-03\\ at\\ 11.27.50\\ AM.png \n对齐一下`
      const [images, problems] = yield* inputs.find_images(text, tmp_path)
      expect(images.map(([p]) => Array.from(basename(p)).slice(-9).join("")))
        .toEqual(["37\u202fAM.png", "50\u202fAM.png"])
      expect(problems).toEqual([])
      const one = `${tmp_path}/Screenshot\\ 2026-11-03\\ at\\ 11.27.37\u202fAM.png`
      expect(yield* inputs.image_path(one, tmp_path)).not.toBe(null)
    })))

const wsl_image = (tmp_path: string) => {
  const path = join(tmp_path, "mounted drive", "shot.png")
  mkdirSync(join(tmp_path, "mounted drive"))
  writeFileSync(path, PNG)
  const calls: Array<string> = []
  return { path, calls, linux: native("linux", () => said(path + "\n"), calls) }
}

describe("test_windows_image_paths_are_converted_without_losing_separators", () => {
  const raws = [String.raw`C:\Users\me\Pictures\shot.png`, "C:/Users/me/Pictures/shot.png",
    String.raw`d:\Pictures\shot.PNG`, String.raw`Z:\Pictures\shot.png`, String.raw`\\wsl$\Ubuntu\home\me\shot.png`,
    String.raw`\\wsl.localhost\Ubuntu\home\me\shot.png`, String.raw`\\server\share\shot.png`,
    "//server/share/shot.png", String.raw`C:\Pictures\$draft\(old)\shot.png`]
  for (const quote of ["", "'", '"']) {
    for (const raw of raws) {
      it.live(`quote=${quote}-raw=${raw}`, () =>
        tmp((tmp_path) => {
          const { path, calls, linux } = wsl_image(tmp_path)
          return Effect.gen(function*() {
            const spelling = quote + raw + quote
            const [images, problems] = yield* inputs.find_images(`what is in ${spelling}?`, tmp_path)
            expect(images.map(([p]) => p)).toEqual([path])
            expect(problems).toEqual([])
            expect(Buffer.from(images[0]![1])).toEqual(Buffer.from(PNG))
            expect(yield* inputs.image_path("  " + spelling + " \n", tmp_path)).toBe(path)
            expect(calls).toEqual([raw, raw])
          }).pipe(linux)
        }))
    }
  }
})

describe("test_windows_image_paths_with_spaces_are_converted", () => {
  const raws = [String.raw`C:\Users\me\Pictures\Screen Shot.png`, "D:/Pictures/屏幕 截图.png",
    String.raw`\\wsl$\Ubuntu\home\me\Screen Shot.png`]
  for (const quote of ["'", '"']) {
    for (const raw of raws) {
      it.live(`quote=${quote}-raw=${raw}`, () =>
        tmp((tmp_path) => {
          const { path, calls, linux } = wsl_image(tmp_path)
          return Effect.gen(function*() {
            const spelling = quote + raw + quote
            expect(paths(yield* inputs.find_images(`look at ${spelling} now`, tmp_path))).toEqual([[path], []])
            expect(yield* inputs.image_path(spelling, tmp_path)).toBe(path)
            expect(yield* inputs.image_path(raw, tmp_path)).toBe(path)
            expect(calls).toEqual([raw, raw, raw])
          }).pipe(linux)
        }))
    }
  }
})

it.live("test_windows_and_posix_spellings_attach_the_same_image_only_once", () =>
  tmp((tmp_path) => {
    const { path, linux } = wsl_image(tmp_path)
    return Effect.gen(function*() {
      expect(paths(yield* inputs.find_images(`C:\\Pictures\\shot.png and "${path}"`, tmp_path))).toEqual([[path], []])
    }).pipe(linux)
  }))

describe("test_unavailable_windows_images_do_not_crash_or_use_a_corrupted_path", () => {
  const raw = String.raw`C:\Pictures\shot.png`
  for (const failure of ["absent", "timeout", "exit", "empty", "relative", "missing", "directory"]) {
    it.live(failure, () =>
      tmp((tmp_path) => {
        writeFileSync(join(tmp_path, "C:Picturesshot.png"), PNG)
        const calls: Array<string> = []
        const outputs: Record<string, string> = {
          exit: join(tmp_path, "C:Picturesshot.png"),
          empty: "",
          relative: "C:Picturesshot.png",
          missing: join(tmp_path, "missing.png"),
          directory: tmp_path
        }
        const convert: Converter = (given) => {
          expect(given).toBe(raw)
          if (failure === "absent" || failure === "timeout") return null
          return said(outputs[failure]! + "\n", failure === "exit" ? 1 : 0)
        }
        return Effect.gen(function*() {
          expect(yield* inputs.find_images(`look at ${raw}?`, tmp_path)).toEqual([[], []])
          expect(yield* inputs.image_path(raw, tmp_path)).toBe(null)
          expect(calls.length).toBe(2)
        }).pipe(native("linux", convert, calls))
      }))
  }
})

describe("test_non_windows_rooted_paths_do_not_run_wslpath", () => {
  const raws = ["missing.png", "/missing/shot.png", "~/missing.png", "C:shot.png", String.raw`relative\shot.png`]
  for (const raw of raws) {
    it.live(raw, () =>
      tmp((tmp_path) =>
        Effect.gen(function*() {
          expect(yield* inputs.find_images(raw, tmp_path)).toEqual([[], []])
          expect(yield* inputs.image_path(raw, tmp_path)).toBe(null)
        }).pipe(native("linux", () => "unexpected"))))
  }
})

it.live("test_windows_paths_are_not_converted_outside_linux", () =>
  tmp((tmp_path) =>
    Effect.gen(function*() {
      expect(yield* inputs.find_images(String.raw`C:\Pictures\shot.png`, tmp_path)).toEqual([[], []])
      expect(yield* inputs.image_path(String.raw`C:\Pictures\shot.png`, tmp_path)).toBe(null)
    }).pipe(native("darwin", () => "unexpected"))))

describe("test_literal_image_paths_take_priority_over_shell_unescaping", () => {
  for (const quote of ["", "'", '"']) {
    for (const raw of [String.raw`literal\name.png`, String.raw`Screen\ Shot.png`, String.raw`C:\Pictures\shot.png`]) {
      it.live(`quote=${quote}-raw=${raw}`, () =>
        tmp((tmp_path) => {
          const path = join(tmp_path, raw)
          writeFileSync(path, PNG)
          writeFileSync(join(tmp_path, raw.replace(/\\(.)/g, "$1")), PNG)
          return Effect.gen(function*() {
            const spelling = quote + raw + quote
            expect(paths(yield* inputs.find_images(`look at ${spelling}?`, tmp_path))).toEqual([[path], []])
            expect(yield* inputs.image_path(spelling, tmp_path)).toBe(path)
          }).pipe(native("linux", () => "unexpected"))
        }))
    }
  }
})

describe("test_posix_image_paths_still_resolve_in_both_entry_points", () => {
  const spellings = ["Screen\\ Shot.png", "'Screen Shot.png'", '"Screen Shot.png"', "./Screen\\ Shot.png",
    "~/Screen\\ Shot.png"]
  for (const spelling of spellings) {
    it.live(spelling, () =>
      in_tmp((tmp_path) => {
        const path = join(tmp_path, "Screen Shot.png")
        writeFileSync(path, PNG)
        return Effect.gen(function*() {
          expect(paths(yield* inputs.find_images(`look at ${spelling}?`, tmp_path))).toEqual([[path], []])
          expect(yield* inputs.image_path(spelling, tmp_path)).toBe(path)
        }).pipe(Effect.provide(cli_layer(tmp_path, undefined, { HOME: tmp_path })))
      }))
  }
})

describe("test_converted_windows_images_still_get_attachment_validation", () => {
  const cases = [["not an image", new Uint8Array(Buffer.from("not an image")), 100, "not a valid image"],
    ["png", PNG, 1, "too large"]] as const
  for (const [name, data, limit, reason] of cases) {
    it.live(name, () =>
      tmp((tmp_path) => {
        const { path, linux } = wsl_image(tmp_path)
        writeFileSync(path, data)
        return Effect.gen(function*() {
          const found = yield* inputs.find_images(String.raw`C:\Pictures\shot.png`, tmp_path, limit)
          expect(found).toEqual([[], [`${path} was not attached (${reason})`]])
        }).pipe(linux)
      }))
  }
})

const user_texts = (request: Dict): Array<string> =>
  (request.input as Array<Dict>).filter((i) => i.role === "user")
    .flatMap((i) => (i.content as Array<Dict>).map((c) => String(c.text ?? "")))

it.live("test_bang_shares_output_and_double_bang_does_not", () =>
  in_tmp((tmp_path) => {
    const srv = new FakeResponses([[say("Seen.")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      drv.send("!echo visible-output\r")
      yield* wait_until(() => drv.out.includes("The model will see this output"), "the shared command")
      drv.send("!!echo private-output\r")
      yield* wait_until(() => drv.out.includes("private-output"), "the private command")
      yield* drv.turn("what did my command print?")
      expect(yield* drv.quit()).toBe(0)
      const texts = user_texts(srv.requests[0]!)
      expect(texts.some((t) => t.includes("$ echo visible-output\nvisible-output\n[exit 0]"))).toBe(true)
      expect(texts.some((t) => t.includes("private-output"))).toBe(false)
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

it.live("test_an_image_path_in_a_message_is_attached", () =>
  in_tmp((tmp_path) => {
    writeFileSync(join(tmp_path, "shot.png"), PNG)
    const srv = new FakeResponses([[say("A screenshot.")]])
    return Effect.scoped(Effect.gen(function*() {
      const drv = yield* started(tmp_path, srv.url)
      yield* drv.turn("what is in shot.png?")
      expect(yield* drv.quit()).toBe(0)
      const parts = ((srv.requests[0]!.input as Array<Dict>).at(-1)!.content) as Array<Dict>
      expect(String(parts[0]!.text).endsWith("what is in shot.png?")).toBe(true)
      expect(parts[1]!.type).toBe("input_image")
      expect(drv.out.replace(/\s/g, "")).toContain("shot.png·40bytes")
    })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
  }))

describe("test_a_windows_image_path_reaches_the_model_as_an_image", () => {
  for (const pasted of [false, true]) {
    it.live(`pasted=${pasted}`, () =>
      in_tmp((tmp_path) => {
        const { linux, path } = wsl_image(tmp_path)
        const srv = new FakeResponses([[say("A screenshot.")]])
        const raw = String.raw`C:\Users\me\Pictures\shot.png`
        const text = `what is in ${raw}?`
        return Effect.scoped(Effect.gen(function*() {
          const drv = yield* started(tmp_path, srv.url)
          yield* drv.turn(pasted ? `what is in \x1b[200~${raw}\x1b[201~?` : text)
          expect(yield* drv.quit()).toBe(0)
          const parts = ((srv.requests[0]!.input as Array<Dict>).at(-1)!.content) as Array<Dict>
          expect(parts[1]!.type).toBe("input_image")
          if (pasted) {
            expect(String(parts[0]!.text)).toContain("[Image #1]")
            expect(drv.app.image_paths.get(1)).toBe(path)
          } else {
            expect(String(parts[0]!.text).endsWith(text)).toBe(true)
          }
          expect(drv.out.replace(/\s/g, "")).toContain("shot.png·40bytes")
        })).pipe(linux, Effect.provide(cli_layer(tmp_path, srv.client)))
      }))
  }
})
