import { describe, expect, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { parseAst } from "rolldown/parseAst"
import desktopLock from "../desktop/package-lock.json"
import desktopManifest from "../desktop/package.json"
import { version } from "../package.json"
import { PROMPT } from "../src/freehand/runtime/progress.ts"

const runOnFiles = (script: string, files: Record<string, string>, directory = "") => {
  const root = mkdtempSync(join(tmpdir(), "project-checks-"))
  try {
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), source)
    }
    const run = Bun.spawnSync([process.execPath, script, join(root, directory)])
    return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }
  } finally {
    rmSync(root, { recursive: true })
  }
}

const checkDependencies = (files: Record<string, string>) => runOnFiles("scripts/check-deps.ts", files, "runtime")

const checkTests = (files: Record<string, string>) =>
  runOnFiles("scripts/check-tests.ts", { "scripts/check-tests-exemptions.json": "{}\n", ...files })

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
    })).toEqual({ exitCode: 0, stdout: "", stderr: "" })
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

const partlyPorted = {
  "tests/test_alpha.py": [
    "import pytest",
    "",
    "def helper():",
    "    def test_nested():",
    "        pass",
    "",
    "def test_plain():",
    "    pass",
    "",
    "async def test_async():",
    "    pass",
    "",
    "@pytest.mark.parametrize(\"value\", [1, 2])",
    "def test_parametrized(value):",
    "    pass",
    "",
    "def test_missing():",
    "    pass",
    ""
  ].join("\n"),
  "tests/test_alpha.ts": [
    "import { describe, it } from \"@effect/vitest\"",
    "import { Effect } from \"effect\"",
    "",
    "describe(\"alpha\", () => {",
    "  it(\"test_plain\", () => {})",
    "  it.effect('test_async', () => Effect.void)",
    "  it.each([1, 2])(`test_parametrized`, () => {})",
    "  it.todo(\"test_missing\")",
    "})",
    ""
  ].join("\n")
}

describe("check:tests", () => {
  it("fails and names every Python test file with neither a TypeScript twin nor an exemption", () => {
    expect(checkTests({
      "tests/test_alpha.py": "def test_one():\n    pass\n",
      "tests/conformance/test_beta.py": "def test_one():\n    pass\n",
      "tests/test_gamma.ts": "it(\"test_one\", () => {})\n"
    })).toEqual({
      exitCode: 1,
      stdout: "Files with a twin: 0, tests matched: 0, exempt: 0, missing: 2\n",
      stderr: [
        "Missing: tests/conformance/test_beta.py has no tests/conformance/test_beta.ts and no exemption",
        "Missing: tests/test_alpha.py has no tests/test_alpha.ts and no exemption",
        ""
      ].join("\n")
    })
  })

  it("passes when a whole Python test file is exempt with its reason", () => {
    expect(checkTests({
      "tests/test_alpha.py": "def test_one():\n    pass\n",
      "scripts/check-tests-exemptions.json": JSON.stringify({ "tests/test_alpha.py": "drives the executable" })
    })).toEqual({
      exitCode: 0,
      stdout: [
        "Exempt: tests/test_alpha.py (drives the executable)",
        "Files with a twin: 0, tests matched: 0, exempt: 1, missing: 0",
        ""
      ].join("\n"),
      stderr: ""
    })
  })

  it("fails for an exemption that exempts nothing", () => {
    const result = checkTests({
      "tests/test_alpha.py": "def test_one():\n    pass\n",
      "scripts/check-tests-exemptions.json": JSON.stringify({
        "tests/test_alpha.py": "drives the executable",
        "tests/test_gone.py::test_one": "went with the Python harness"
      })
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("tests/test_gone.py::test_one exempts nothing; remove it")
  })

  it("fails and names the Python test its TypeScript twin lacks", () => {
    expect(checkTests(partlyPorted)).toEqual({
      exitCode: 1,
      stdout: "Files with a twin: 1, tests matched: 3, exempt: 0, missing: 1\n",
      stderr: "Missing: tests/test_alpha.py::test_missing has no it(\"test_missing\", ...) in tests/test_alpha.ts\n"
    })
  })

  it("passes and shows the missing test as exempt once the exemption list gives a reason", () => {
    expect(checkTests({
      ...partlyPorted,
      "scripts/check-tests-exemptions.json": JSON.stringify({
        "tests/test_alpha.py::test_missing": "It checks a Python-only detail"
      })
    })).toEqual({
      exitCode: 0,
      stdout: [
        "Exempt: tests/test_alpha.py::test_missing (It checks a Python-only detail)",
        "Files with a twin: 1, tests matched: 3, exempt: 1, missing: 0",
        ""
      ].join("\n"),
      stderr: ""
    })
  })

  it("fails when an exemption gives no reason", () => {
    const result = checkTests({
      ...partlyPorted,
      "scripts/check-tests-exemptions.json": JSON.stringify({ "tests/test_alpha.py::test_missing": " " })
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("tests/test_alpha.py::test_missing needs a reason")
  })
})

it("desktop manifest and lock file carry the root manifest's version", () => {
  expect([desktopManifest.version, desktopLock.version, desktopLock.packages[""].version])
    .toEqual([version, version, version])
})

const RUNTIME = join(import.meta.dirname, "..", "src", "freehand", "runtime")

type EsNode = { readonly type: string; readonly [key: string]: unknown }

const is_node = (value: unknown): value is EsNode =>
  typeof value === "object" && value !== null && typeof (value as EsNode).type === "string"

const skeleton = (node: EsNode): string | null => {
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (node.type === "TemplateLiteral") {
    return (node.quasis as ReadonlyArray<{ value: { cooked: string } }>).map((q) => q.value.cooked).join("{}")
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = skeleton(node.left as EsNode)
    const right = skeleton(node.right as EsNode)
    return left === null && right === null ? null : (left ?? "{}") + (right ?? "{}")
  }
  return null
}

const typescript_strings = (): Array<string> => {
  const found: Array<string> = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (!is_node(value)) return
    const text = skeleton(value)
    if (text !== null) return void found.push(text)
    for (const [key, inner] of Object.entries(value)) if (key !== "type") walk(inner)
  }
  for (const name of readdirSync(RUNTIME).filter((n) => n.endsWith(".ts")).sort()) {
    walk(parseAst(readFileSync(join(RUNTIME, name), "utf8"), { lang: "ts" }))
  }
  return found
}

const NOTE_PARTS = [
  "; the {} items of the current turn were appended after them",
  "HTTP {}",
  "stream validation",
  "expected {\"items\": [ {...}, ... ]}",
  "config.json must be a JSON object",
  "progress_updates must be true or false",
  "compaction must be a JSON object",
  "unknown compaction setting",
  "compaction.enabled must be true or false",
  "compaction.{} must be a {} safe integer",
  "compaction.model_overrides must be an object",
  "compaction.model_overrides uses provider/model keys and object values",
  "model compaction overrides only accept token budgets"
]

const FROZEN_NOTES = join(import.meta.dirname, "fixtures", "harness_notes.json")

describe("harness notes", () => {
  it("are the Python runtime's notes byte for byte", () => {
    const typescript = typescript_strings()
    const frozen = JSON.parse(readFileSync(FROZEN_NOTES, "utf8")) as Array<string>
    expect([...new Set(typescript.filter((s) => s.includes("[harness]")))].sort()).toEqual(frozen)
    expect([...NOTE_PARTS, PROMPT].filter((s) => !typescript.includes(s))).toEqual([])
  })
})
