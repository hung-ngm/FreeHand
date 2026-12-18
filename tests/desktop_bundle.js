"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const desktop = path.join(__dirname, "..", "desktop");
const { stage, version } = require("../desktop/scripts/bundle-cli");
const config = require("../desktop/package.json");
const BUNDLED = path.join(desktop, "runtime", "freehand", "freehand");

function tree(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const name = prefix + entry.name;
    return entry.isDirectory() ? [name + "/", ...tree(path.join(dir, entry.name), name + "/")] : [name];
  });
}

function stagesOnlyTheExecutable() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-bundle-test-"));
  const home = path.join(scratch, "home");
  fs.mkdirSync(path.join(home, ".freehand"), { recursive: true });
  fs.writeFileSync(path.join(home, ".freehand", "auth.json"), JSON.stringify({ openai: { key: "test-only-secret" } }));
  fs.writeFileSync(path.join(home, ".freehand", "config.json"), "{}");
  fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n");
  const executable = path.join(scratch, "build", "freehand");
  fs.mkdirSync(path.dirname(executable));
  fs.writeFileSync(executable, '#!/bin/sh\n[ -z "$(ls -A "$HOME")" ] || { echo "home is not empty" >&2; exit 3; }\n' +
    'echo "freehand 9.9.9"\n', { mode: 0o755 });
  const runtime = path.join(scratch, "desktop", "runtime");
  fs.mkdirSync(path.join(runtime, "stale"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "stale", "auth.json"), "left from an earlier build");
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const bundled = stage(executable, runtime);
    assert.equal(bundled, path.join(runtime, "freehand", "freehand"));
    assert.deepEqual(tree(runtime), ["freehand/", "freehand/freehand"]);
    assert.deepEqual(fs.readFileSync(bundled), fs.readFileSync(executable));
    assert.equal(fs.statSync(bundled).mode & 0o777, 0o755);
    assert.equal(version(bundled), "freehand 9.9.9", "the version is checked with an empty home");
  } finally {
    process.env.HOME = saved;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  assert.deepEqual(config.build.extraResources, [{ from: "runtime/freehand/freehand", to: "freehand/freehand" }]);
  for (const pattern of config.build.files) assert.doesNotMatch(pattern, /\*|runtime|freehand\/|^\.|home/i);
}

function packagedApp(home, userData) {
  const loads = [];
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.getURL = () => this.url;
      this.webContents.send = () => {};
      this.webContents.executeJavaScript = async () => {};
    }
    async loadURL(url) {
      loads.push(url);
      this.url = url;
    }
    show() {}
    isDestroyed() { return false; }
  }
  const failures = [];
  const context = vm.createContext({
    __dirname: desktop, URL, AbortSignal, fetch, console,
    process: { env: {}, platform: process.platform, arch: process.arch, resourcesPath: path.join(desktop, "runtime") },
    setTimeout: (fn, ms) => (ms === 15000 ? 0 : setTimeout(fn, ms)), clearTimeout, setInterval() {},
    require(name) {
      if (name === "electron") return {
        app: { isPackaged: true, getPath: () => userData, requestSingleInstanceLock: () => false, quit() {},
               getVersion: () => config.version },
        BrowserWindow: FakeWindow, ipcMain: { on() {}, handle() {} },
        dialog: { async showMessageBox(options) { failures.push(options.detail); return { response: 4 }; } },
      };
      if (name === "node:os") return { homedir: () => home, tmpdir: os.tmpdir };
      if (name === "./notice") return { createNotices: () => ({ close() {} }) };
      if (["node:child_process", "node:fs", "node:path", "./package.json", "./recovery"].includes(name)) {
        return require(name.startsWith("./") ? path.join(desktop, name) : name);
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(desktop, "main.js"), "utf8"), context, { timeout: 1000 });
  return {
    loads, failures,
    launch: () => context.launchWithRecovery(),
    restart: (stop) => context.restartService(stop),
    call: (route, body) => context.callService(route, body),
    state: () => vm.runInContext("({address, serviceBin})", context),
  };
}

async function stop(app) {
  if (!app.state().address) return;
  await app.call("/api/shutdown", {}).catch(() => {});
  for (let tries = 0; tries < 50; tries++) {
    try { await app.call("/api/ping"); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function startsUpdatesAndRecoversWithTheBundledExecutable() {
  assert.ok(fs.existsSync(BUNDLED), "run `npm run bundle:cli` first");
  const expected = `freehand ${config.version}`;
  assert.equal(version(BUNDLED), expected);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-desktop-bundle-"));
  const home = path.join(scratch, "home");
  const userData = path.join(scratch, "user-data");
  fs.mkdirSync(home);
  const saved = Object.fromEntries(["HOME", "FREEHAND_HOME", "FREEHAND_BIN"].map((name) => [name, process.env[name]]));
  process.env.HOME = home;
  delete process.env.FREEHAND_HOME;
  delete process.env.FREEHAND_BIN;
  const app = packagedApp(home, userData);
  try {
    await app.launch();
    assert.deepEqual(app.failures, []);
    assert.equal(app.state().serviceBin, BUNDLED);
    const first = app.state().address;
    assert.equal(app.loads[0], first);
    assert.equal((await app.call("/api/ping")).version, config.version);
    assert.ok(fs.existsSync(path.join(home, ".freehand", "web.json")), "the service keeps its state in the empty home");

    await app.restart(true);
    const second = app.state().address;
    assert.notEqual(second, first, "recovery starts a new service");
    assert.equal(app.loads.at(-1), second);
    assert.equal((await app.call("/api/ping")).busy, false);

    await app.call("/api/shutdown", {});
    await app.restart(false);
    const third = app.state().address;
    assert.notEqual(third, second, "after an update stops the service, it is started again");
    assert.equal((await app.call("/api/ping")).version, config.version);
  } finally {
    await stop(app);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

(async () => {
  stagesOnlyTheExecutable();
  await startsUpdatesAndRecoversWithTheBundledExecutable();
  console.log("Desktop bundle contracts passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
