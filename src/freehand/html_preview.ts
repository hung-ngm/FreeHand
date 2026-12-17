import { openSync, readSync, closeSync, fstatSync, realpathSync, statSync } from "node:fs"
import { unquote } from "./runtime/pycompat.ts"

export const HTML_FILES = new Set([".html", ".htm"])
export const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav"
}
export const ASSET_MAX = 30_000_000

export const suffix_of = (name: string): string => {
  const base = name.slice(name.lastIndexOf("/") + 1)
  const dot = base.lastIndexOf(".")
  return dot > 0 && dot < base.length - 1 ? base.slice(dot) : ""
}

export const quote = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

const token_urlsafe = (n: number): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64url")

const read_most = (path: string, most: number): Uint8Array | "large" => {
  const fd = openSync(path, "r")
  try {
    if (fstatSync(fd).size > most) return "large"
    const out = Buffer.alloc(most + 1)
    let total = 0
    for (let got = 1; got > 0 && total <= most; total += got) got = readSync(fd, out, total, most + 1 - total, null)
    return total > most ? "large" : out.subarray(0, total)
  } finally {
    closeSync(fd)
  }
}

export class HTMLPreviews {
  readonly roots = new Map<string, string>()
  httpd: ReturnType<typeof Bun.serve> | null = null
  asset_max = ASSET_MAX

  url(path: string): string {
    if (this.httpd === null) {
      this.httpd = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.handle(request) })
    }
    const root = path.slice(0, path.lastIndexOf("/")) || "/"
    let grant = [...this.roots].find(([, value]) => value === root)?.[0]
    if (grant === undefined) {
      grant = token_urlsafe(24)
      if (this.roots.size >= 128) this.roots.delete(this.roots.keys().next().value!)
      this.roots.set(grant, root)
    }
    return `http://127.0.0.1:${this.httpd.port}/${grant}/${quote(path.slice(path.lastIndexOf("/") + 1))}`
  }

  close(): void {
    const httpd = this.httpd
    this.httpd = null
    this.roots.clear()
    if (httpd !== null) void httpd.stop(true)
  }

  respond(status: number, body: Uint8Array | string, kind = "text/plain; charset=utf-8", grant = ""): Response {
    const port = this.httpd?.port ?? 0
    const source = grant ? `http://127.0.0.1:${port}/${grant}/` : "'none'"
    return new Response(body, {
      status,
      headers: {
        "Content-Type": kind,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "*",
        "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; " +
          `script-src 'unsafe-inline' ${source}; style-src 'unsafe-inline' ${source}; ` +
          `img-src data: blob: ${source}; font-src data: ${source}; media-src ${source}; ` +
          `connect-src ${source}; base-uri 'none'; form-action 'none'; object-src 'none'`
      }
    })
  }

  handle(request: Request): Response {
    if (request.method !== "GET") return this.respond(501, `Unsupported method ('${request.method}')`)
    if (request.headers.get("host") !== `127.0.0.1:${this.httpd?.port ?? 0}`) {
      return this.respond(403, "Not a local preview address.")
    }
    const missing = () => this.respond(404, "Preview file not found.")
    try {
      const raw = request.url.replace(/^[a-z]+:\/\/[^/]*/i, "").split(/[?#]/, 1)[0]!
      const parts = unquote(raw).split("/")
      const grant = parts.length > 2 ? parts[1]! : ""
      const relative = parts.slice(2)
      const root = this.roots.get(grant)
      if (root === undefined || !relative.length || relative.some((p) =>
        !p || p.startsWith(".") || p.includes("\\") || [...p].some((c) => c.charCodeAt(0) < 32)
      )) return missing()
      const path = realpathSync(`${root}/${relative.join("/")}`)
      const suffix = suffix_of(path).toLowerCase()
      if (!path.startsWith(root.endsWith("/") ? root : root + "/") || !(suffix in TYPES) || !statSync(path).isFile()) {
        return missing()
      }
      const body = read_most(path, this.asset_max)
      if (body === "large") return this.respond(413, "This preview asset is too large.")
      return this.respond(200, body, TYPES[suffix], grant)
    } catch {
      return missing()
    }
  }
}
