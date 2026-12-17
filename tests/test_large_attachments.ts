import { expect, it } from "@effect/vitest"
import { createJimp } from "@jimp/core"
import jpeg from "@jimp/js-jpeg"
import { openSync, closeSync, ftruncateSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as attachments from "../src/freehand/attachments.ts"
import * as inputs from "../src/freehand/inputs.ts"
import { image_mime } from "../src/freehand/runtime/agent.ts"
import { cli_layer, in_tmp } from "./headless.ts"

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
