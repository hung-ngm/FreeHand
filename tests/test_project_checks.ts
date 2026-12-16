import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import desktopLock from "../desktop/package-lock.json"
import desktopManifest from "../desktop/package.json"
import { version } from "../package.json"

const checkDependencies = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "check-deps-"))
  try {
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), source)
    }
    const run = Bun.spawnSync([process.execPath, "scripts/check-deps.ts", join(root, "runtime")])
    return { exitCode: run.exitCode, stderr: run.stderr.toString() }
  } finally {
    rmSync(root, { recursive: true })
  }
}

describe("check:deps", () => {
  it("passes when the runtime imports only effect and its Bun platform package", () => {
    expect(checkDependencies({
      "runtime/agent.ts": [
        "import { Effect } from \"effect\"",
        "import * as Schema from \"effect/Schema\"",
        "import { BunRuntime } from \"@effect/platform-bun\"",
        "import * as BunFileSystem from \"@effect/platform-bun/BunFileSystem\"",
        "import type { Unbundled } from \"type-only-package\"",
        "import { meta } from \"../meta.json\"",
        "import { helper } from \"./nested/helper.ts\"",
        "export const all = [Effect, Schema, BunRuntime, BunFileSystem, meta, helper]"
      ].join("\n"),
      "runtime/nested/helper.ts": "export { Effect as helper } from \"effect\"\n",
      "meta.json": "{\"meta\": 1}\n"
    })).toEqual({ exitCode: 0, stderr: "" })
  })

  it("fails and names every other package a runtime module imports", () => {
    const result = checkDependencies({
      "runtime/agent.ts": "import { readFileSync } from \"node:fs\"\nexport const read = readFileSync\n",
      "runtime/nested/providers.ts": "export const load = () => import(\"@effect/platform-node\")\n"
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("agent.ts imports \"node:fs\"")
    expect(result.stderr).toContain("providers.ts imports \"@effect/platform-node\"")
  })

  it("fails for a package reached through a relative import outside the runtime", () => {
    const result = checkDependencies({
      "runtime/agent.ts": "export { session } from \"../session.ts\"\n",
      "session.ts": "import { Console } from \"rich\"\nexport const session = Console\n"
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("session.ts imports \"rich\"")
  })
})

it("desktop manifest and lock file carry the root manifest's version", () => {
  expect([desktopManifest.version, desktopLock.version, desktopLock.packages[""].version])
    .toEqual([version, version, version])
})
