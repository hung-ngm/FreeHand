import { expect, it } from "@effect/vitest"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import * as server from "../src/freehand/server.ts"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { call, post, raw, type Served, start } from "./web.ts"

interface Launches {
  platform: string
  readonly launched: Array<ReadonlyArray<string>>
  readonly editors: Array<ReadonlyArray<string>>
  readonly opened: Array<string>
}

const opener = (launches: Launches): server.Opener => ({
  get platform() {
    return launches.platform
  },
  run: (args) =>
    Effect.sync(() => {
      if (["/usr/bin/open", "xdg-open", "explorer.exe"].includes(args[0]!)) launches.launched.push(args)
      else launches.editors.push(args)
      return 0
    }),
  startfile: (target) => Effect.sync(() => launches.opened.push(target) > 0)
})

interface Document {
  readonly s: Served
  readonly sid: string
  readonly folder: string
  readonly data: Dict
  readonly launches: Launches
  readonly scope: Scope.Closeable
}

const document = (body: (d: Document) => Effect.Effect<void, unknown, any>) => () =>
  in_tmp((tmp_path) =>
    Effect.gen(function*() {
      const cwd = join(tmp_path, "project")
      mkdirSync(cwd)
      yield* session.set_trust(cwd, true)
      const launches: Launches = { platform: "darwin", launched: [], editors: [], opened: [] }
      const scope = yield* Scope.make()
      const s = yield* start(cwd).pipe(Scope.provide(scope), Effect.provideService(server.Opener, opener(launches)))
      try {
        const sid = String((yield* post(s, "/api/sessions")).data.id)
        const folder = join(s.hub.cwd, "site")
        mkdirSync(folder)
        const name = "页面 #1 & draft.HTML"
        writeFileSync(join(folder, name),
          "<!doctype html><h1>Document</h1><script>window.localOnly = true</script>")
        const data = (yield* call(s, `/api/sessions/${sid}/file-preview?path=` + encodeURIComponent("site/" + name)))
          .data
        yield* body({ s, sid, folder, data, launches, scope })
      } finally {
        yield* Scope.close(scope, Exit.void)
      }
    }).pipe(Effect.provide(cli_layer(tmp_path))))

const fetched = (url: string, init: RequestInit = {}) =>
  Effect.promise(async () => {
    const resp = await fetch(url, init)
    return { status: resp.status, headers: resp.headers, body: new Uint8Array(await resp.arrayBuffer()) }
  })

const status_of = (url: string, headers: Record<string, string> = {}) =>
  Effect.promise(() =>
    new Promise<number>((resolve, reject) => {
      const { hostname, port, pathname } = new URL(url)
      const socket = Bun.connect({
        hostname,
        port: Number(port),
        socket: {
          open: (sock) => {
            const lines = Object.entries({ Host: `${hostname}:${port}`, ...headers }).map(([k, v]) => `${k}: ${v}`)
            sock.write(`GET ${url.slice(url.indexOf(pathname))} HTTP/1.1\r\n${lines.join("\r\n")}\r\n` +
              "Connection: close\r\n\r\n")
          },
          data: (sock, chunk) => {
            resolve(Number(Buffer.from(chunk).toString().split(" ")[1]))
            sock.end()
          },
          error: (_sock, error) => reject(error)
        }
      })
      void socket.catch(reject)
    }))

it.live("test_html_gets_an_isolated_origin_but_source_and_download_stay_data", document(({ s, sid, folder, data }) =>
  Effect.gen(function*() {
    expect([data.kind, data.can_browse, data.can_edit, data.can_open]).toEqual(["html", true, true, false])
    const url = String(data.preview_url)
    expect(new URL(url).host).not.toBe(new URL(s.base).host)
    const got = yield* fetched(url)
    expect(got.status).toBe(200)
    expect(Buffer.from(got.body)).toEqual(readFileSync(join(folder, String(data.name))))
    expect(got.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const policy = got.headers.get("content-security-policy")!
    expect(policy).toContain("sandbox allow-scripts; default-src 'none'")
    expect(policy).not.toContain("allow-same-origin")
    expect(policy).toContain("base-uri 'none'")
    expect(policy).toContain("form-action 'none'")
    expect(got.headers.get("access-control-allow-origin")).toBe("*")
    expect(got.headers.get("set-cookie")).toBe(null)
    expect(got.headers.get("referrer-policy")).toBe("no-referrer")
    expect(got.headers.get("cache-control")).toBe("no-store")
    expect(got.headers.get("x-content-type-options")).toBe("nosniff")
    const at = `/api/sessions/${sid}`
    const path = encodeURIComponent("site/" + String(data.name))
    expect((yield* call(s, at + "/file-preview?path=" + path, { token: false })).status).toBe(403)
    const download = yield* fetched(`${s.base}${at}/download?path=${path}`, {
      headers: { Authorization: `Bearer ${s.hub.token}` }
    })
    expect(Buffer.from(download.body)).toEqual(Buffer.from(got.body))
    expect(download.headers.get("content-type")).toBe("application/octet-stream")
    expect((yield* call(s, "/api/state", { headers: { Origin: "null" } })).status).toBe(403)
    expect((yield* call(s, "/api/state", { headers: { Origin: new URL(url).origin } })).status).toBe(403)
    expect((yield* fetched(url, { method: "POST", body: "{}" })).status).toBe(501)
    expect(yield* status_of(url, { Host: "foreign.example" })).toBe(403)
  })))

it.live("test_assets_are_relative_bounded_and_do_not_serve_other_files", document(({ s, folder, data }) =>
  Effect.gen(function*() {
    const url = String(data.preview_url)
    const base = url.slice(0, url.lastIndexOf("/") + 1)
    mkdirSync(join(folder, "assets"))
    for (const name of ["style.css", "main.js", "module.mjs", "data.json", "picture.png", "font.woff2", "other.htm"]) {
      writeFileSync(join(folder, "assets", name), "local resource")
      const got = yield* fetched(base + "assets/" + name + "?v=2")
      expect([got.status, Buffer.from(got.body).toString()]).toEqual([200, "local resource"])
    }
    for (const name of ["private.txt", ".env", "auth.json", "outside.css"]) {
      writeFileSync(join(s.hub.cwd, name), "must not be served")
    }
    symlinkSync(join(s.hub.cwd, "outside.css"), join(folder, "secret.css"))
    symlinkSync(s.hub.cwd, join(folder, "assets", "nested"))
    writeFileSync(join(folder, "private.txt"), "must not be served")
    writeFileSync(join(folder, ".hidden.json"), "{}")
    mkdirSync(join(folder, ".hidden-dir"))
    writeFileSync(join(folder, ".hidden-dir", "data.json"), "{}")
    for (const path of ["../outside.css", "%2e%2e/outside.css", "%2fetc/hosts", "secret.css", "private.txt",
      "assets/nested/outside.css", "assets/%2e%2e/%2e%2e/auth.json", "%00.css", "..%5coutside.css", "", "assets/",
      "/etc/hosts", "missing.css", ".hidden.json", ".hidden-dir/data.json"]) {
      expect(yield* status_of(base + path)).toBe(404)
    }
    const root = url.split("/").slice(0, 3).join("/")
    expect((yield* fetched(root + "/unknown/index.html")).status).toBe(404)
    expect((yield* fetched(root + "/api/state")).status).toBe(404)
    s.hub.html_previews.asset_max = 2
    expect((yield* fetched(base + "assets/main.js")).status).toBe(413)
  })))

it.live("test_native_browser_and_editor_actions_are_explicit_and_type_checked",
  document(({ s, sid, folder, data, launches }) =>
    Effect.gen(function*() {
      const at = `/api/sessions/${sid}/file-action`
      const path = "site/" + String(data.name)
      const target = join(folder, String(data.name))
      const body = { path, action: "browser" }
      expect(launches.launched).toEqual([])
      expect((yield* call(s, at, { body, token: false })).status).toBe(403)
      expect((yield* call(s, at, { body, headers: { Origin: "null" } })).status).toBe(403)
      expect((yield* post(s, at, body)).status).toBe(200)
      expect(launches.launched.at(-1)).toEqual(["/usr/bin/open", data.preview_url])
      launches.platform = "linux"
      expect((yield* post(s, at, body)).status).toBe(200)
      expect(launches.launched.at(-1)).toEqual(["xdg-open", data.preview_url])
      launches.platform = "win32"
      expect((yield* post(s, at, body)).status).toBe(200)
      expect(launches.opened).toEqual([data.preview_url])
      launches.platform = "darwin"
      const apps = [["code", "Visual Studio Code"], ["cursor", "Cursor"], ["windsurf", "Windsurf"], ["zed", "Zed"]]
      for (const [editor, app] of apps) {
        expect((yield* post(s, at, { path, action: "editor", editor: editor! })).status).toBe(200)
        expect(launches.launched.at(-1)).toEqual(["/usr/bin/open", "-a", app, target])
      }
      launches.platform = "linux"
      for (const editor of ["code", "cursor", "windsurf", "zed"]) {
        expect((yield* post(s, at, { path, action: "editor", editor })).status).toBe(200)
        expect(launches.editors.at(-1)).toEqual([editor, target])
      }
      expect((yield* post(s, at, { path, action: "editor", editor: "sh" })).status).toBe(415)
      for (const name of ["file.py", "run.sh", "archive.zip", "binary.bin", "macro.docm", "report.pdf"]) {
        writeFileSync(join(folder, name), "test")
        expect((yield* post(s, at, { path: "site/" + name, action: "browser" })).status).toBe(415)
        expect((yield* post(s, at, { path: "site/" + name, action: "editor" })).status)
          .toBe(name === "file.py" || name === "run.sh" ? 200 : 415)
      }
      expect([launches.launched.length, launches.editors.length]).toEqual([6, 6])
    })))

it.live("test_preview_service_starts_lazily_and_closes_with_app", document(({ s, scope }) =>
  Effect.gen(function*() {
    expect(new server.Hub(s.hub.cwd).html_previews.httpd).toBe(null)
    const service = s.hub.html_previews
    const httpd = service.httpd
    expect(httpd).not.toBe(null)
    const port = httpd!.port
    expect((yield* raw(s, "/api/ping")).length).toBeGreaterThan(0)
    yield* Scope.close(scope, Exit.void)
    expect(service.httpd).toBe(null)
    expect(service.roots.size).toBe(0)
    const refused = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${port}/`).then(() => false, () => true)
    )
    expect(refused).toBe(true)
  })))
