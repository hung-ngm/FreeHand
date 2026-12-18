import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Glob } from "bun"

const root = process.argv[2] ?? "."
const exemptionsFile = "scripts/check-tests-exemptions.json"

const namesIn = (file: string, pattern: RegExp) =>
  new Set(Array.from(readFileSync(join(root, file), "utf8").matchAll(pattern), (match) => match[1]))

const readExemptions = () => {
  const parsed: unknown = JSON.parse(readFileSync(join(root, exemptionsFile), "utf8"))
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(`${exemptionsFile} must hold one object mapping a Python test file or test id to its reason`)
    process.exit(1)
  }
  const exemptions = new Map<string, string>()
  for (const [id, reason] of Object.entries(parsed)) {
    if (typeof reason !== "string" || reason.trim() === "") {
      console.error(`${exemptionsFile}: ${id} needs a reason`)
      process.exit(1)
    }
    exemptions.set(id, reason)
  }
  return exemptions
}

const exemptions = readExemptions()
const exempt: Array<string> = []
const missing: Array<string> = []
const used = new Set<string>()
let inScope = 0
let matched = 0

for (const python of [...new Glob("tests/**/test_*.py").scanSync({ cwd: root })].sort()) {
  if (exemptions.has(python)) {
    used.add(python)
    exempt.push(`${python} (${exemptions.get(python)})`)
    continue
  }
  const twin = python.replace(/\.py$/, ".ts")
  if (!existsSync(join(root, twin))) {
    missing.push(`${python} has no ${twin} and no exemption`)
    continue
  }
  inScope += 1
  const ported = namesIn(twin, /\(\s*["'`](test_\w+)["'`]\s*,/g)
  for (const name of namesIn(python, /^(?:async[ \t]+)?def[ \t]+(test_\w+)/gm)) {
    const id = `${python}::${name}`
    if (ported.has(name)) matched += 1
    else if (exemptions.has(id)) {
      used.add(id)
      exempt.push(`${id} (${exemptions.get(id)})`)
    } else missing.push(`${id} has no it("${name}", ...) in ${twin}`)
  }
}

for (const id of exemptions.keys()) {
  if (!used.has(id)) missing.push(`${exemptionsFile}: ${id} exempts nothing; remove it`)
}
for (const test of exempt) console.log(`Exempt: ${test}`)
for (const test of missing) console.error(`Missing: ${test}`)
console.log(
  `Files with a twin: ${inScope}, tests matched: ${matched}, exempt: ${exempt.length}, missing: ${missing.length}`
)
process.exit(missing.length === 0 ? 0 : 1)
