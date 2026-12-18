"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const RUNTIME = path.join(ROOT, "desktop", "runtime");

function build(root = ROOT) {
  const result = spawnSync("bun", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`bun run build failed: ${result.error || `status ${result.status}`}`);
  return path.join(root, "build", "freehand");
}

function stage(executable, runtime = RUNTIME) {
  fs.rmSync(runtime, { recursive: true, force: true });
  const bundled = path.join(runtime, "freehand", "freehand");
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.copyFileSync(executable, bundled);
  fs.chmodSync(bundled, 0o755);
  return bundled;
}

function version(executable) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-empty-home-"));
  try {
    const result = spawnSync(executable, ["--version"], { cwd: home, encoding: "utf8",
      env: { PATH: process.env.PATH || "", HOME: home } });
    if (result.status !== 0) {
      const reason = (result.stderr || "").trim() || result.error || `status ${result.status}`;
      throw new Error(`${executable} --version failed: ${reason}`);
    }
    return result.stdout.trim();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const bundled = stage(build());
  const shown = version(bundled);
  const expected = `freehand ${require("../package.json").version}`;
  if (shown !== expected) {
    console.error(`The bundled executable reports ${JSON.stringify(shown)}, the desktop app is ${expected}`);
    process.exit(1);
  }
  console.log(`${path.relative(ROOT, bundled)}: ${shown}`);
}

module.exports = { build, stage, version };
