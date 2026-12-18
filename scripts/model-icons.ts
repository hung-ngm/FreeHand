import { statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as modelicons from "../src/freehand/modelicons.ts"
import { type Dict, dumps } from "../src/freehand/runtime/pycompat.ts"
import * as session from "../src/freehand/session.ts"

const PACKAGE = "@lobehub/icons-static-svg"
const RESOLVE_URL = `https://data.jsdelivr.com/v1/packages/npm/${PACKAGE}/resolved`
const listing_url = (version: string) =>
  `https://data.jsdelivr.com/v1/packages/npm/${PACKAGE}@${version}?structure=flat`
const icon_url = (version: string, slug: string) =>
  `https://cdn.jsdelivr.net/npm/${PACKAGE}@${version}/icons/${slug}.svg`
const CATALOG_URL = "https://models.dev/api.json"
const SERVICE_WORDS = ["openai", "claude", "moonshot", "ollama", "lmstudio"]

const fetch_text = async (url: string): Promise<string> => {
  const response = await fetch(url, { headers: { "User-Agent": "freehand", Accept: "*/*" } })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.text()
}

const version = String((JSON.parse(await fetch_text(RESOLVE_URL)) as Dict).version)
const listing = JSON.parse(await fetch_text(listing_url(version))) as { files?: Array<{ name?: string }> }
const icons = (listing.files ?? []).map((f) => String(f.name ?? ""))
  .filter((name) => name.startsWith("/icons/") && name.endsWith(".svg"))
  .map((name) => name.slice("/icons/".length, -".svg".length))
  .filter((icon) => modelicons.SLUG.test(icon) && !/-(text|brand)/.test(icon))
const catalog = JSON.parse(await fetch_text(CATALOG_URL)) as Dict
const full = modelicons.build(catalog, icons, version)
const names = new Set<string>()
for (const [pid, prov] of Object.entries(catalog)) {
  if (prov === null || typeof prov !== "object" || Array.isArray(prov)) continue
  for (const key of Object.keys(((prov as Dict).models ?? {}) as Dict)) names.add(`${pid}/${key}`)
}
for (const name of Array.from(names)) names.add(name.split("/").slice(1).join("/"))
for (const word of SERVICE_WORDS) names.add(word)
for (const key of Object.keys(session.SERVICES)) names.add(key.endsWith("-cn") ? key.slice(0, -3) : key)
const sorted = [...names].sort()
const wanted = new Map(sorted.map((n) => [n, modelicons.icon_for(n, full)]))
const kept = [...new Set(wanted.values())].filter((icon) => icon !== "").sort()
const index: Dict = { ...full, icons: kept, catalog: `models.dev, ${new Date().toISOString().slice(0, 10)}` }
for (const [name, icon] of wanted) {
  if (modelicons.icon_for(name, index) !== icon) throw new Error(`${name} loses its icon ${icon}`)
}
const svgs: Record<string, string> = {}
for (const slug of kept) {
  const body = await fetch_text(icon_url(version, slug))
  if (!body.trimStart().startsWith("<svg") || body.length >= 200_000) throw new Error(slug)
  svgs[slug] = body.trim().replace(/>\s+</g, "><")
}
const out = join(import.meta.dirname, "..", "src", "freehand", "model-icons.json")
writeFileSync(out, dumps({ ...index, svg: svgs }, { separators: [",", ":"], sort_keys: true }) + "\n")
console.log(`src/freehand/model-icons.json: ${kept.length} icons from ${PACKAGE}@${version}, ` +
  `${Math.floor(statSync(out).size / 1024)} KB`)
