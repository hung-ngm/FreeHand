import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

const executables = [
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
  "darwin-arm64",
  "darwin-x64"
]
const runtimes = executables.filter((target) => target.startsWith("linux-"))
const out = process.argv[2] ?? "dist"

const run = (args: Array<string>) => {
  const result = Bun.spawnSync(["bun", ...args], { stdout: "inherit", stderr: "inherit" })
  if (result.exitCode !== 0) process.exit(result.exitCode ?? 1)
}

run(["scripts/build.ts", ...executables])
run(["scripts/build-runtimes.ts", ...runtimes])

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const files = [
  ...executables.map((target) => [`build/freehand-${target}`, `freehand-${target}`]),
  ...runtimes.map((target) => [`build/runtime/freehand-runtime-${target}`, `freehand-runtime-${target}`]),
  ["build/runtime/freehand-runtime-config.json", "freehand-runtime-config.json"]
]
const sums: Array<string> = []
for (const [from, name] of files) {
  copyFileSync(from!, `${out}/${name}`)
  sums.push(`${new Bun.CryptoHasher("sha256").update(readFileSync(from!)).digest("hex")}  ${name}`)
}
writeFileSync(`${out}/SHA256SUMS`, sums.join("\n") + "\n")
console.log(`${out}: ${files.length} files and SHA256SUMS`)
