import { mkdirSync, writeFileSync } from "node:fs"
import { DEFAULT_CONFIG } from "../src/freehand/runtime/agent.ts"
import { dumps } from "../src/freehand/runtime/pycompat.ts"

const targets = [
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
  "darwin-arm64",
  "darwin-x64"
] as const

const wanted = process.argv.slice(2)
const unknown = wanted.filter((target) => !(targets as ReadonlyArray<string>).includes(target))
if (unknown.length > 0) {
  console.error(`unknown target ${unknown.join(", ")}; known: ${targets.join(", ")}`)
  process.exit(2)
}

for (const target of wanted.length > 0 ? wanted : targets) {
  const outfile = `build/runtime/freehand-runtime-${target}`
  const result = await Bun.build({
    entrypoints: ["src/freehand/runtime/agent.ts"],
    compile: { target: `bun-${target}` as Bun.Build.CompileTarget, outfile }
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }
  console.log(outfile)
}

mkdirSync("build/runtime", { recursive: true })
const defaults = "build/runtime/freehand-runtime-config.json"
writeFileSync(defaults, dumps(DEFAULT_CONFIG, { indent: 1, ensure_ascii: false }) + "\n")
console.log(defaults)
