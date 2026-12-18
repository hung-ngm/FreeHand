import { createHash } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import * as modelmetadata from "../src/freehand/modelmetadata.ts"
import { type Dict, dumps, loads } from "../src/freehand/runtime/pycompat.ts"

const URL = "https://models.dev/api.json"

export const generate = (raw: Uint8Array): string | null => {
  const catalog = loads(new TextDecoder().decode(raw))
  if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) return null
  const models = modelmetadata.build(catalog as Dict)
  if (Object.keys(models).length === 0) return null
  const output = {
    source: URL,
    sha256: createHash("sha256").update(raw).digest("hex"),
    models,
    efforts: modelmetadata.build_efforts(catalog as Dict)
  }
  return dumps(output, { ensure_ascii: false, sort_keys: true, indent: 2 }) + "\n"
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      output: { type: "string", default: join(import.meta.dirname, "..", "src", "freehand", "model-metadata.json") }
    }
  })
  const raw = values.source !== undefined
    ? new Uint8Array(readFileSync(values.source))
    : new Uint8Array(await (await fetch(URL, { headers: { "User-Agent": "freehand-model-metadata" } })).arrayBuffer())
  const text = generate(raw)
  if (text === null) {
    console.error("No model metadata found; the bundled snapshot was not changed.")
    process.exit(1)
  }
  writeFileSync(values.output, text)
  console.log(`${values.output}: ${Object.keys((JSON.parse(text) as Dict).models as Dict).length} models, ` +
    `${statSync(values.output).size.toLocaleString("en-US")} bytes`)
}
