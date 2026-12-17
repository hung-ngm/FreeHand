import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as gitflow from "../src/freehand/gitflow.ts"
import { unquote, urlsplit } from "../src/freehand/runtime/pycompat.ts"
import { cli_layer, in_tmp } from "./headless.ts"

describe("test_browser_pr_links_encode_both_refs", () => {
  for (const branch of ["fix/#123", "feature/100%done", "feature/a&b", "feature/中文"]) {
    it.effect(branch, () =>
      in_tmp((tmp_path) =>
        Effect.gen(function*() {
          const base = "release/#stable"
          const result = yield* gitflow.create_pr(tmp_path, "", "", () =>
            Effect.succeed({
              branch,
              default: base,
              upstream: "origin/" + branch,
              ahead: 0,
              gh: false,
              web: "https://github.com/example/project"
            }))
          const url = String(result.url)
          const parsed = urlsplit(url)
          expect(result.created).toBe(false)
          expect(url.includes("#")).toBe(false)
          expect(parsed.query).toBe("expand=1")
          expect(unquote(parsed.path)).toBe(`/example/project/compare/${base}...${branch}`)
        }).pipe(Effect.provide(cli_layer(tmp_path)))
      ))
  }
})
