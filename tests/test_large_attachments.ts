import { describe, expect, it } from "@effect/vitest"
import { createJimp } from "@jimp/core"
import jpeg from "@jimp/js-jpeg"
import { openSync, closeSync, ftruncateSync, readFileSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import * as Effect from "effect/Effect"
import * as attachments from "../src/freehand/attachments.ts"
import * as inputs from "../src/freehand/inputs.ts"
import { image_mime } from "../src/freehand/runtime/agent.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeResponses, say } from "./fakes.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { started } from "./repl_driver.ts"

interface Bitmap {
  readonly width: number
  readonly height: number
  getBuffer(mime: string, options?: object): Promise<Uint8Array>
}

const Jimp = createJimp({ formats: [jpeg] } as never) as unknown as {
  new(bitmap: { readonly width: number; readonly height: number; readonly data: Buffer }): Bitmap
  fromBuffer(data: Buffer): Promise<Bitmap>
}

const PNG = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"))

const noise = (n: number, seed: number): Buffer => {
  const out = Buffer.alloc(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}

it.live("test_fitting_bytes_are_untouched_and_smaller_gateway_budgets_keep_jpeg", () =>
  Effect.gen(function*() {
    const rgba = noise(640 * 320 * 4, 23)
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255
    const image = new Jimp({ width: 640, height: 320, data: rgba })
    const original = new Uint8Array(yield* Effect.promise(() => image.getBuffer("image/jpeg", { quality: 98 })))
    expect(yield* attachments.prepare(original, original.length)).toBe(original)
    const copy = yield* attachments.prepare(original, 50_000)
    expect(copy.length).toBeLessThanOrEqual(50_000)
    expect(image_mime(copy)).toBe("image/jpeg")
    const small = yield* Effect.promise(() => Jimp.fromBuffer(Buffer.from(copy)))
    expect(Math.abs(small.width - 2 * small.height)).toBeLessThanOrEqual(1)
  }))

it.live("test_large_corrupt_and_oversize_terminal_images_are_not_attached", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const path = join(tmp_path, "bad.png")
      const fd = openSync(path, "w")
      writeSync(fd, Buffer.from("\x89PNG\r\n\x1a\n", "latin1"))
      ftruncateSync(fd, 20_000_001)
      closeSync(fd)
      let [found, notes] = yield* inputs.find_images("bad.png", tmp_path)
      expect(found).toEqual([])
      expect(notes[0]).toContain("20 MB")
      const again = openSync(path, "r+")
      ftruncateSync(again, 20_000_000)
      closeSync(again)
      ;[found, notes] = yield* inputs.find_images("bad.png", tmp_path)
      expect(found).toEqual([])
      expect(notes[0]).toContain("could not read")
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

it.live("test_multiple_named_images_respect_the_space_left_by_pastes", () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      for (let number = 0; number < 3; number++) writeFileSync(join(tmp_path, `${number}.png`), PNG)
      const [found, notes] = yield* inputs.find_images("0.png 1.png 2.png", tmp_path, attachments.OUTPUT_MAX, 2)
      expect(found.map(([, data]) => Buffer.from(data))).toEqual([Buffer.from(PNG), Buffer.from(PNG)])
      expect(notes.length).toBe(1)
      expect(notes[0]).toContain("8 images")
    }).pipe(Effect.provide(cli_layer(tmp_path)))))

const incompressible = (n: number, seed: number): Buffer => {
  const out = Buffer.alloc(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    out[i] = x & 255
  }
  return out
}

const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([head, body, crc])
}

const uncompressed_png = (width: number, height: number, rgb: Buffer): Buffer => {
  const row = width * 3 + 1
  const raw = Buffer.alloc(row * height)
  for (let y = 0; y < height; y++) rgb.copy(raw, y * row + 1, y * width * 3, (y + 1) * width * 3)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0))
  ])
}

let SCREENSHOT: Buffer | null = null

const screenshot = (tmp_path: string): string => {
  SCREENSHOT ??= uncompressed_png(1800, 900, incompressible(1800 * 900 * 3, 42))
  expect(SCREENSHOT.length).toBeGreaterThan(4_000_000)
  expect(SCREENSHOT.length).toBeLessThan(20_000_000)
  const path = join(tmp_path, "shot.png")
  writeFileSync(path, SCREENSHOT)
  return path
}

const sent_image = (srv: FakeResponses) => {
  const part = ((srv.requests[0]!.input as Array<Dict>).at(-1)!.content as Array<Dict>).at(-1)!
  expect(part.type).toBe("input_image")
  const url = String(part.image_url)
  expect(url.startsWith("data:image/png;base64,")).toBe(true)
  const data = Buffer.from(url.split(",")[1]!, "base64")
  expect(data.length).toBeGreaterThan(0)
  expect(data.length).toBeLessThanOrEqual(4_000_000)
  expect(data.subarray(12, 16).toString("latin1")).toBe("IHDR")
  const [width, height] = [data.readUInt32BE(16), data.readUInt32BE(20)]
  expect(width).toBeGreaterThan(0)
  expect(width).toBeLessThan(1800)
  expect(Math.abs(width - 2 * height)).toBeLessThanOrEqual(1)
}

const clipboard = (data: Uint8Array) =>
  Effect.provideService(inputs.Native, {
    platform: "darwin",
    wslpath: () => Effect.succeed(null),
    capture: (argv) =>
      Effect.sync(() => {
        const target = /POSIX file "([^"]+)"/.exec(argv.join(" "))
        if (argv[0] === "osascript" && target && target[1]!.endsWith(".png")) writeFileSync(target[1]!, data)
        return { code: 0, stdout: new Uint8Array() }
      })
  })

describe("test_terminal_large_image", () => {
  for (const kind of ["named", "clipboard", "drop"]) {
    it.live(kind, () =>
      in_tmp((tmp_path) => {
        const srv = new FakeResponses([[say("A screenshot.")]])
        return Effect.scoped(Effect.gen(function*() {
          const path = screenshot(tmp_path)
          const original = readFileSync(path)
          const drv = yield* started(tmp_path, srv.url)
          let token = "shot.png"
          if (kind === "clipboard") {
            token = (yield* drv.app.paste_image().pipe(clipboard(new Uint8Array(original)))) ?? ""
            expect(token).toBeTruthy()
          } else if (kind === "drop") {
            token = yield* drv.app.on_paste(path)
            expect(token.trim()).toBe("[Image #1]")
          }
          yield* drv.turn("Review " + token)
          expect(yield* drv.quit()).toBe(0)
          sent_image(srv)
          expect(readFileSync(path).equals(original)).toBe(true)
        })).pipe(Effect.provide(cli_layer(tmp_path, srv.client)))
      }))
  }
})
