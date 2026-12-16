import { readFileSync } from "node:fs"
import { dirname, extname, relative } from "node:path"
import { Glob } from "bun"

const allowedPackages = new Set(["effect", "@effect/platform-bun"])
const loaderByExtension: Partial<Record<string, "ts" | "tsx" | "js" | "jsx">> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx"
}

const packageNameOf = (specifier: string) =>
  specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")

const runtimeDirectory = process.argv[2] ?? "src/freehand/runtime"
const pending = [...new Glob("**/*").scanSync({ cwd: runtimeDirectory, absolute: true })]
const visited = new Set<string>()
let forbiddenImportCount = 0

for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
  const loader = loaderByExtension[extname(file)]
  if (loader === undefined || visited.has(file)) continue
  visited.add(file)
  for (const { path: specifier } of new Bun.Transpiler({ loader }).scanImports(readFileSync(file, "utf8"))) {
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      pending.push(Bun.resolveSync(specifier, dirname(file)))
    } else if (!allowedPackages.has(packageNameOf(specifier))) {
      forbiddenImportCount += 1
      console.error(
        `${relative(process.cwd(), file)} imports "${specifier}"; ` +
          `code the runtime reaches may import only ${[...allowedPackages].join(" and ")}`
      )
    }
  }
}

process.exit(forbiddenImportCount === 0 ? 0 : 1)
