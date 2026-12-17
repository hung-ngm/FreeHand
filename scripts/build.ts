import { existsSync } from "node:fs"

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

const host_libc = process.env.OPENTUI_LIBC || (existsSync("/etc/alpine-release") ? "musl" : "glibc")
const builds = wanted.length > 0
  ? wanted.map((target) => ({
    outfile: `build/freehand-${target}`,
    target: `bun-${target}` as Bun.Build.CompileTarget,
    libc: target.endsWith("-musl") ? "musl" : "glibc"
  }))
  : [{ outfile: "build/freehand", target: undefined, libc: host_libc }]

for (const build of builds) {
  const result = await Bun.build({
    entrypoints: ["src/freehand/cli.ts"],
    compile: build.target ? { target: build.target, outfile: build.outfile } : { outfile: build.outfile },
    define: { "process.env.OPENTUI_LIBC": JSON.stringify(build.libc) }
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }
  console.log(build.outfile)
}
