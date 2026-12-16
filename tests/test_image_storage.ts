import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import * as Effect from "effect/Effect"
import * as exporting from "../src/freehand/export.ts"

const PNG = Uint8Array.from([0x89, ...new TextEncoder().encode("PNG\r\n\x1a\n"), ...new Uint8Array(32)])

const bytes = (...parts: ReadonlyArray<Uint8Array | string>) =>
  Buffer.concat(parts.map((part) => typeof part === "string" ? new TextEncoder().encode(part) : part))

const temporary = <A, E, R>(use: (tmp_path: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "freehand-image-storage-"))),
    use,
    (tmp_path) => Effect.sync(() => rmSync(tmp_path, { recursive: true, force: true }))
  )

it.effect("test_saving_after_an_image_was_removed_keeps_every_remaining_attachment", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const first = yield* exporting.store_image(tmp_path, bytes(PNG, "first"))
      const second = yield* exporting.store_image(tmp_path, bytes(PNG, "second"))
      const third = yield* exporting.store_image(tmp_path, bytes(PNG, "third"))
      unlinkSync(second)
      const newest = yield* exporting.store_image(tmp_path, bytes(PNG, "newest"))
      expect(readFileSync(first)).toEqual(bytes(PNG, "first"))
      expect(readFileSync(third)).toEqual(bytes(PNG, "third"))
      expect(readFileSync(newest)).toEqual(bytes(PNG, "newest"))
      expect(basename(newest)).toBe("0004.png")
    })
  ).pipe(Effect.provide(BunFileSystem.layer)))

it.effect("test_numbering_continues_across_image_formats", () =>
  temporary((tmp_path) =>
    Effect.gen(function*() {
      const folder = join(tmp_path, "images")
      mkdirSync(folder)
      writeFileSync(join(folder, "0007.jpg"), "saved jpeg")
      writeFileSync(join(folder, "notes.txt"), "ignore me")
      const image = yield* exporting.store_image(tmp_path, PNG)
      expect(basename(image)).toBe("0008.png")
      expect(readFileSync(join(folder, "0007.jpg"), "utf8")).toBe("saved jpeg")
    })
  ).pipe(Effect.provide(BunFileSystem.layer)))
