import { readFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"

const [name, tool, args] = process.argv.slice(2)
const marker = JSON.parse(readFileSync(join(process.env.FREEHAND_SESSION!, ".state/acp-mcp.json"), "utf8"))
const payload = { name, method: "call", timeout: 10, tool, arguments: JSON.parse(args ?? "{}") }
const chunks: Array<Buffer> = []
const conn = createConnection({ path: marker.socket })
conn.on("connect", () => conn.end(JSON.stringify(payload) + "\n"))
conn.on("data", (chunk: Buffer) => chunks.push(chunk))
conn.on("close", () => {
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  process.stdout.write(JSON.stringify(data.result) + "\n")
})
