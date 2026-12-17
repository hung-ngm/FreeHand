import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SUFFIXES = [".html", ".js", ".css", ".svg"]

export const web_files = (): Record<string, string> => {
  const dir = fileURLToPath(new URL("web", import.meta.url))
  return Object.fromEntries(
    readdirSync(dir).sort().filter((name) => SUFFIXES.some((suffix) => name.endsWith(suffix)))
      .map((name) => [name, readFileSync(join(dir, name), "utf8")])
  )
}
