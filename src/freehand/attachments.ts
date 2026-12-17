import { createJimp } from "@jimp/core"
import gif from "@jimp/js-gif"
import jpeg from "@jimp/js-jpeg"
import png from "@jimp/js-png"
import * as resize from "@jimp/plugin-resize"
import decode_webp, { init as init_webp } from "@jsquash/webp/decode.js"
import webp_wasm from "@jsquash/webp/codec/dec/webp_dec.wasm" with { type: "file" }
import { readFileSync } from "node:fs"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { image_mime } from "./runtime/agent.ts"
import { type Dict, field, round_ } from "./runtime/pycompat.ts"

export const INPUT_MAX = 20_000_000
export const IMAGES_MAX = 8
export const OUTPUT_MAX = 4_000_000
export const OUTPUT_MIN = 1024

export class AttachmentError extends Data.TaggedError("AttachmentError")<{ readonly message: string }> {}

export const budget = (cfg: Dict): number => {
  const limit = field(cfg, "image_max_bytes")
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, OUTPUT_MAX) : OUTPUT_MAX
}

export const read = (path: string): Effect.Effect<Uint8Array, AttachmentError, FileSystem.FileSystem> =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = yield* fs.open(path, { flag: "r" })
    const chunks: Array<Uint8Array> = []
    let total = 0
    while (total <= INPUT_MAX) {
      const got = yield* file.readAlloc(Math.min(1 << 20, INPUT_MAX + 1 - total))
      if (got._tag === "None" || got.value.length === 0) break
      chunks.push(got.value)
      total += got.value.length
    }
    return Buffer.concat(chunks)
  })).pipe(Effect.mapError((error) => new AttachmentError({ message: error.message })))

interface Picture {
  readonly width: number
  readonly height: number
  resize(options: { readonly w: number; readonly h: number; readonly mode: resize.ResizeStrategy }): unknown
  getBuffer(mime: string, options?: object): Promise<Uint8Array>
}

interface Pictures {
  fromBuffer(data: Buffer): Promise<Picture>
  new(bitmap: { readonly width: number; readonly height: number; readonly data: Buffer }): Picture
}

const Jimp = createJimp({ formats: [png, jpeg, gif], plugins: [resize.methods] } as never) as unknown as Pictures

const PNG_OPTIONS = { colorType: 6, deflateLevel: 6, deflateStrategy: 0 } as const

let webp_ready: Promise<void> | null = null

const decode = async (data: Uint8Array, mime: string): Promise<Picture> => {
  if (mime !== "image/webp") return await Jimp.fromBuffer(Buffer.from(data))
  webp_ready ??= init_webp(new WebAssembly.Module(readFileSync(webp_wasm)))
  await webp_ready
  const copy = data.slice().buffer
  const decoded = await decode_webp(copy)
  return new Jimp({ width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data.buffer) })
}

const u16 = (d: Uint8Array, at: number, big: boolean): number => big ? d[at]! << 8 | d[at + 1]! : d[at]! | d[at + 1]! << 8
const u24 = (d: Uint8Array, at: number): number => d[at]! | d[at + 1]! << 8 | d[at + 2]! << 16
const u32 = (d: Uint8Array, at: number): number => (d[at]! << 24 >>> 0) + (d[at + 1]! << 16 | d[at + 2]! << 8 | d[at + 3]!)

const dimensions = (d: Uint8Array, mime: string): readonly [number, number] | null => {
  if (mime === "image/png") {
    return d.length >= 24 && String.fromCharCode(...d.subarray(12, 16)) === "IHDR" ? [u32(d, 16), u32(d, 20)] : null
  }
  if (mime === "image/gif") return d.length >= 10 ? [u16(d, 6, false), u16(d, 8, false)] : null
  if (mime === "image/webp") {
    const kind = String.fromCharCode(...d.subarray(12, 16))
    if (kind === "VP8 " && d.length >= 30) return [u16(d, 26, false) & 0x3fff, u16(d, 28, false) & 0x3fff]
    if (kind === "VP8L" && d.length >= 25) {
      const bits = d[21]! | d[22]! << 8 | d[23]! << 16 | d[24]! << 24
      return [(bits & 0x3fff) + 1, (bits >>> 14 & 0x3fff) + 1]
    }
    if (kind === "VP8X" && d.length >= 30) return [u24(d, 24) + 1, u24(d, 27) + 1]
    return null
  }
  let i = 2
  while (i + 9 < d.length && d[i] === 0xff) {
    const marker = d[i + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [u16(d, i + 7, true), u16(d, i + 5, true)]
    }
    i += 2 + u16(d, i + 2, true)
  }
  return null
}

export const thumbnail_size = (width: number, height: number, box: number): readonly [number, number] => {
  if (box >= width && box >= height) return [width, height]
  const aspect = width / height
  const nearest = (n: number, key: (k: number) => number) => {
    const low = Math.floor(n)
    const high = Math.ceil(n)
    return Math.max(key(high) < key(low) ? high : low, 1)
  }
  if (box / box >= aspect) return [nearest(box * aspect, (n) => Math.abs(aspect - n / box)), box]
  return [box, nearest(box / aspect, (n) => n === 0 ? 0 : Math.abs(aspect - box / n))]
}

const unreadable = () => new AttachmentError({ message: "could not read this image" })

export const prepare = (data: Uint8Array, limit: number): Effect.Effect<Uint8Array, AttachmentError> =>
  Effect.gen(function*() {
    if (data.length > INPUT_MAX) return yield* Effect.fail(new AttachmentError({ message: "too large · limit 20 MB" }))
    const mime = image_mime(data)
    if (!mime) return yield* Effect.fail(new AttachmentError({ message: "not a valid image" }))
    if (data.length <= limit) return data
    if (limit < OUTPUT_MIN) return yield* Effect.fail(new AttachmentError({ message: "too large" }))
    const size = dimensions(data, mime)
    if (size === null) return yield* Effect.fail(unreadable())
    if (size[0] * size[1] > 40_000_000) {
      return yield* Effect.fail(new AttachmentError({ message: "too many pixels · limit 40 MP" }))
    }
    const image = yield* Effect.tryPromise({ try: () => decode(data, mime), catch: unreadable })
    const jpeg_out = mime === "image/jpeg"
    let [w, h] = thumbnail_size(size[0], size[1], 4096)
    if (image.width !== size[0]) [w, h] = [h, w]
    if (w !== image.width || h !== image.height) image.resize({ w, h, mode: resize.ResizeStrategy.LANCZOS })
    for (let attempt = 0; attempt < 8; attempt++) {
      const out = new Uint8Array(yield* Effect.tryPromise({
        try: () => jpeg_out ? image.getBuffer("image/jpeg", { quality: 90 }) : image.getBuffer("image/png", PNG_OPTIONS),
        catch: unreadable
      }))
      if (out.length <= limit) return out
      const scale = Math.min(0.9, (limit / out.length) ** 0.5 * 0.96)
      image.resize({
        w: Math.max(1, round_(image.width * scale, 0)),
        h: Math.max(1, round_(image.height * scale, 0)),
        mode: resize.ResizeStrategy.LANCZOS
      })
    }
    return yield* Effect.fail(new AttachmentError({ message: "too large after resizing" }))
  })
