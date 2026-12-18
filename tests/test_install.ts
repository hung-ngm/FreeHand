import { describe, expect, it } from "@effect/vitest"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dirname, "..", "install.sh")

const ASSETS = [
  "freehand-linux-x64",
  "freehand-linux-arm64",
  "freehand-linux-x64-musl",
  "freehand-linux-arm64-musl",
  "freehand-darwin-arm64",
  "freehand-darwin-x64"
]

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

const executable = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

type Machine = {
  readonly system: string
  readonly machine: string
  readonly ldd?: string
  readonly translated?: string
}

type Install = {
  readonly env?: Record<string, string>
  readonly assets?: Record<string, string>
  readonly sums?: string
  readonly curl?: boolean
}

const install = (machine: Machine, options: Install = {}) => {
  const root = mkdtempSync(join(tmpdir(), "install-"))
  try {
    const fake = join(root, "fake-bin")
    const release = join(root, "release")
    const home = join(root, "home")
    const target = join(root, "target")
    mkdirSync(fake)
    mkdirSync(release)
    mkdirSync(home)
    executable(join(fake, "uname"), `case "$1" in -s) echo ${machine.system} ;; -m) echo ${machine.machine} ;; esac`)
    executable(join(fake, "ldd"), `echo '${machine.ldd ?? "ldd (GNU libc) 2.36"}'`)
    executable(join(fake, "sysctl"), `echo ${machine.translated ?? 0}`)
    const assets = options.assets ??
      Object.fromEntries(ASSETS.map((name) => [name, `echo "freehand 9.9.9 ${name}"`]))
    const sums: Array<string> = []
    for (const [name, body] of Object.entries(assets)) {
      const text = `#!/bin/sh\n${body}\n`
      writeFileSync(join(release, name), text)
      sums.push(`${sha256(text)}  ${name}`)
    }
    writeFileSync(join(release, "SHA256SUMS"), options.sums ?? sums.join("\n") + "\n")
    if (options.curl) {
      executable(
        join(fake, "curl"),
        `for last; do :; done\necho "$last" >> "${join(root, "urls")}"\n` +
          `while [ "$1" != -o ]; do shift; done\ncp "${release}/\${last##*/}" "$2"`
      )
    }
    const run = Bun.spawnSync(["sh", SCRIPT], {
      env: {
        PATH: `${fake}:${process.env.PATH}`,
        HOME: home,
        ...(options.curl ? {} : { FREEHAND_DOWNLOAD_BASE: release }),
        FREEHAND_INSTALL_DIR: target,
        ...options.env
      }
    })
    const installed = join(target, "freehand")
    return {
      code: run.exitCode,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
      shown: existsSync(installed) ? Bun.spawnSync([installed]).stdout.toString().trim() : null,
      left: existsSync(target) ? readdirSync(target).sort() : [],
      urls: existsSync(join(root, "urls")) ? readFileSync(join(root, "urls"), "utf8").trim().split("\n") : []
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("test_each_machine_gets_its_executable", () => {
  const cases: Array<[string, Machine]> = [
    ["freehand-linux-x64", { system: "Linux", machine: "x86_64" }],
    ["freehand-linux-x64", { system: "Linux", machine: "amd64" }],
    ["freehand-linux-arm64", { system: "Linux", machine: "aarch64" }],
    ["freehand-linux-x64-musl", { system: "Linux", machine: "x86_64", ldd: "musl libc (x86_64)" }],
    ["freehand-linux-arm64-musl", { system: "Linux", machine: "aarch64", ldd: "musl libc (aarch64)" }],
    ["freehand-darwin-arm64", { system: "Darwin", machine: "arm64" }],
    ["freehand-darwin-x64", { system: "Darwin", machine: "x86_64" }],
    ["freehand-darwin-arm64", { system: "Darwin", machine: "x86_64", translated: "1" }]
  ]
  for (const [asset, machine] of cases) {
    it(`${asset} on ${machine.system} ${machine.machine}${machine.translated === "1" ? " under Rosetta" : ""}`, () => {
      const result = install(machine)
      expect(result.stderr).toBe("")
      expect(result.code).toBe(0)
      expect(result.shown).toBe(`freehand 9.9.9 ${asset}`)
      expect(result.left).toEqual(["freehand"])
      expect(result.stdout).toContain(`Installed freehand 9.9.9 ${asset}`)
      expect(result.stdout).toContain("freehand login")
    })
  }
})

describe("test_the_release_is_the_latest_or_the_version_asked_for", () => {
  it("latest", () => {
    const result = install({ system: "Linux", machine: "x86_64" }, { curl: true })
    expect(result.code).toBe(0)
    expect(result.urls).toEqual([
      "https://github.com/microsoft/FreeHand/releases/latest/download/freehand-linux-x64",
      "https://github.com/microsoft/FreeHand/releases/latest/download/SHA256SUMS"
    ])
  })

  it("a version", () => {
    const result = install({ system: "Darwin", machine: "arm64" }, { curl: true, env: { FREEHAND_VERSION: "0.2.0" } })
    expect(result.code).toBe(0)
    expect(result.urls).toEqual([
      "https://github.com/microsoft/FreeHand/releases/download/v0.2.0/freehand-darwin-arm64",
      "https://github.com/microsoft/FreeHand/releases/download/v0.2.0/SHA256SUMS"
    ])
  })
})

describe("test_a_failed_install_stops_and_leaves_nothing_behind", () => {
  const linux = { system: "Linux", machine: "x86_64" }

  it("a checksum that does not match", () => {
    const sums = ASSETS.map((name) => `${sha256("something else")}  ${name}`).join("\n") + "\n"
    const result = install(linux, { sums })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("freehand-linux-x64 does not match its checksum in SHA256SUMS")
    expect(result.left).toEqual([])
  })

  it("an asset missing from the checksums", () => {
    const result = install(linux, { sums: `${sha256("x")}  freehand-darwin-arm64\n` })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("SHA256SUMS lists no freehand-linux-x64")
    expect(result.left).toEqual([])
  })

  it("an asset that is not published", () => {
    const result = install(linux, { assets: { "freehand-darwin-arm64": "echo freehand" } })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("could not download")
    expect(result.left).toEqual([])
  })

  it("an executable that does not start, on musl", () => {
    const result = install({ ...linux, ldd: "musl libc (x86_64)" }, {
      assets: { "freehand-linux-x64-musl": "echo 'Error loading shared library libstdc++.so.6' >&2; exit 127" }
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Error loading shared library libstdc++.so.6")
    expect(result.stderr).toContain("apk add libstdc++ libgcc")
    expect(result.left).toEqual([])
  })

  it("an operating system without an executable", () => {
    const result = install({ system: "FreeBSD", machine: "amd64" })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Freehand runs on Linux and macOS (on Windows, inside WSL2); this machine is FreeBSD")
    expect(result.left).toEqual([])
  })

  it("a processor without an executable", () => {
    const result = install({ system: "Linux", machine: "i686" })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Freehand runs on x64 and arm64 processors; this machine is i686")
    expect(result.left).toEqual([])
  })
})

describe("test_installing_again_replaces_the_executable", () => {
  it("installs over an older executable", () => {
    const root = mkdtempSync(join(tmpdir(), "install-again-"))
    try {
      const target = join(root, "bin")
      mkdirSync(target)
      executable(join(target, "freehand"), "echo freehand 0.0.1")
      const result = install({ system: "Linux", machine: "x86_64" }, { env: { FREEHAND_INSTALL_DIR: target } })
      expect(result.code).toBe(0)
      expect(Bun.spawnSync([join(target, "freehand")]).stdout.toString().trim())
        .toBe("freehand 9.9.9 freehand-linux-x64")
      expect(readdirSync(target)).toEqual(["freehand"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
