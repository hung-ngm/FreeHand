import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"

const scripts = mkdtempSync(join(tmpdir(), "freehand-copilot-"))
let made = 0

export interface FakeAdapter {
  readonly argv: ReadonlyArray<string>
  readonly path: string
  readonly records: string
  readonly gate: string
  readonly received: () => Array<Dict>
  readonly open: () => void
}

export const fake_adapter = (body: string): FakeAdapter => {
  made += 1
  const path = join(scripts, `adapter-${made}.ts`)
  const records = join(scripts, `adapter-${made}.jsonl`)
  const gate = join(scripts, `adapter-${made}.gate`)
  writeFileSync(path, [
    `import { appendFileSync, existsSync } from "node:fs"`,
    `const RECORDS = ${JSON.stringify(records)}`,
    `const GATE = ${JSON.stringify(gate)}`,
    `const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\\n")`,
    `const record = (message: unknown) => appendFileSync(RECORDS, JSON.stringify(message) + "\\n")`,
    `const opened = async () => { while (!existsSync(GATE)) await Bun.sleep(5) }`,
    `void send, record, opened`,
    body
  ].join("\n"))
  return {
    argv: [process.execPath, path],
    path,
    records,
    gate,
    received: () =>
      existsSync(records)
        ? readFileSync(records, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Dict)
        : [],
    open: () => appendFileSync(gate, "")
  }
}

export const answering = (reply: string): FakeAdapter =>
  fake_adapter(`for await (const line of console) {
  const request = JSON.parse(line)
  record(request)
  ${reply}
}`)

export const STATUS = `{ authenticated: request.operation !== "logout", login: "octocat" }`

export const signing_in = (): FakeAdapter =>
  answering(`if (request.operation === "login") {
    send({ login: { url: "https://github.com/login/device", code: "TEST-CODE" } })
  }
  const status = ${STATUS}
  send({ result: request.operation === "models"
    ? { status, models: [{ slug: "test-model", name: "Test" }] }
    : status })`)
