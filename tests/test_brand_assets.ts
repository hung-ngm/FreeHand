import { expect, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as server from "../src/freehand/server.ts"

const ROOT = join(import.meta.dirname, "..")
const PALETTE = ["#FFC42E", "#FF8A2A", "#22C3F3", "#3A78FF", "#FF8A2A", "#FF4A4A", "#FF4D8D", "#7A4DFF", "#3A78FF"]

interface Element {
  readonly tag: string
  readonly attrs: Record<string, string>
  readonly depth: number
}

const svg = (name: string): Array<Element> => {
  const out: Array<Element> = []
  let depth = 0
  for (const [, closing, tag, body, empty] of readFileSync(join(ROOT, name), "utf8")
    .matchAll(/<(\/?)([A-Za-z][\w:-]*)([^>]*?)(\/?)>/g)) {
    if (closing) {
      depth -= 1
      continue
    }
    const attrs = Object.fromEntries([...body!.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k!, v!]))
    out.push({ tag: tag!, attrs, depth })
    if (!empty) depth += 1
  }
  return out
}

const colors = (root: Array<Element>): Array<string> =>
  root.flatMap((e, i) =>
    e.tag === "radialGradient" ? [root.slice(i + 1).find((s) => s.tag === "stop")!.attrs["stop-color"]!] : []
  )

const paths = (root: Array<Element>) => root.filter((e) => e.tag === "path")

it("test_signature_and_original_spectrum_match_in_both_themes_and_readme", () => {
  const seen: Array<ReadonlyArray<string | undefined>> = []
  for (const theme of ["light", "dark"]) {
    const logo = svg(`src/freehand/web/logo-on-${theme}.svg`)
    const header = svg(`docs/assets/readme-header-${theme}.svg`)
    expect(colors(logo)).toEqual(PALETTE)
    expect(colors(header)).toEqual(PALETTE)
    const logo_paths = paths(logo)
    const header_paths = paths(header)
    const mark = logo_paths[0]!.attrs.d
    expect([...logo_paths.slice(0, 10), ...header_paths.slice(0, 10)].every((p) => p.attrs.d === mark)).toBe(true)
    expect([logo_paths.length, header_paths.length]).toEqual([11, 12])
    expect(logo_paths[10]!.attrs.d).toBe(header_paths[10]!.attrs.d)
    for (const wordmark of [logo_paths[10]!, header_paths[10]!]) {
      expect(wordmark.attrs.stroke).toBe(wordmark.attrs.fill)
      expect([wordmark.attrs["stroke-width"], wordmark.attrs["stroke-linejoin"]]).toEqual(["4", "round"])
    }
    seen.push([mark, logo_paths[10]!.attrs.d, logo[0]!.attrs.viewBox])
  }
  expect(seen[0]).toEqual(seen[1])
  const icon = svg("src/freehand/web/favicon.svg")
  expect(colors(icon)).toEqual(PALETTE)
  expect(icon.find((e) => e.tag === "path" && e.depth === 1)!.attrs.fill).toBe("#FFFFFF")
  expect(icon.filter((e) => e.tag === "rect" && e.depth === 1).every((r) => r.attrs.rx === "115.2")).toBe(true)
})

it("test_desktop_rasters_are_current_and_have_the_expected_canvas", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "desktop/build/icons.json"), "utf8"))
  const outputs = ["desktop/build/icon.png", "desktop/build/icon-mac.png"]
  expect(Object.keys(manifest.sha256).sort()).toEqual([...outputs, "src/freehand/web/favicon.svg"].sort())
  expect([manifest.size, manifest.mac_tile]).toEqual([1024, 824])
  for (const [name, digest] of Object.entries(manifest.sha256 as Record<string, string>)) {
    const data = readFileSync(join(ROOT, name))
    expect(createHash("sha256").update(data).digest("hex"), `Regenerate desktop icons: ${name} has changed`)
      .toBe(digest)
    if (outputs.includes(name)) {
      expect([...data.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      expect(data.subarray(12, 16).toString("latin1")).toBe("IHDR")
      expect([data.readUInt32BE(16), data.readUInt32BE(20), data[24], data[25]]).toEqual([1024, 1024, 8, 6])
    }
  }
})

it("test_desktop_packages_use_the_current_icons", () => {
  const build = JSON.parse(readFileSync(join(ROOT, "desktop/package.json"), "utf8")).build
  expect([build.mac.icon, build.linux.icon]).toEqual(["build/icon-mac.png", "build/icon.png"])
  expect(build.files).toEqual(expect.arrayContaining(["build/icon.png", "build/icon-mac.png"]))
})

it("test_web_serves_the_same_brand_assets_that_ship_on_disk", () => {
  for (const name of ["favicon.svg", "logo-on-light.svg", "logo-on-dark.svg"]) {
    const [data, content_type] = server.STATIC["/" + name]!
    expect(content_type).toBe("image/svg+xml")
    expect(Buffer.from(data).equals(readFileSync(join(ROOT, "src/freehand/web", name)))).toBe(true)
  }
})

it("test_readme_references_both_updated_headers_with_a_shared_cache_version", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const urls = [...readme.matchAll(/(?:srcset|src)="(docs\/assets\/readme-header-(?:light|dark)\.svg\?v=[^"]+)"/g)]
    .map((m) => m[1]!)
  expect(urls.length).toBe(2)
  expect(new Set(urls.map((u) => u.split("?")[0]))).toEqual(
    new Set(["docs/assets/readme-header-light.svg", "docs/assets/readme-header-dark.svg"])
  )
  expect(new Set(urls.map((u) => u.split("?v=")[1])).size).toBe(1)
  expect(urls.every((u) => existsSync(join(ROOT, u.split("?")[0]!)))).toBe(true)
})

it("test_readme_shows_the_benchmark_chart_after_the_title", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  const chart = "docs/assets/readme-header-benchmarks.png"
  expect(readme.indexOf("\n# Freehand\n")).toBeLessThan(readme.indexOf(chart))
  expect(readme.indexOf(chart)).toBeLessThan(readme.indexOf("\n## The idea\n"))
  expect(existsSync(join(ROOT, chart))).toBe(true)
})
