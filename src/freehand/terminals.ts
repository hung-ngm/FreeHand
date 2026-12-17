import { signal_number } from "./runtime/pycompat.ts"

export class TerminalError extends Error {}

const OUTPUT_MAX = 1_000_000

export class Terminal {
  readonly id: string
  readonly owner: string
  readonly cwd: string
  name = ""
  output = ""
  offset = 0
  readonly started = Date.now() / 1000
  readonly process: Bun.Subprocess
  readonly terminal: Bun.Terminal
  readonly decoder = new TextDecoder("utf-8")

  constructor(cwd: string, owner: string, env: Record<string, string | undefined> = globalThis.process.env) {
    if (globalThis.process.platform === "win32") {
      throw new TerminalError("Integrated terminals currently require macOS or Linux.")
    }
    this.id = crypto.randomUUID().replaceAll("-", "")
    this.owner = owner
    this.cwd = cwd
    const shell = env.SHELL || "/bin/bash"
    this.process = Bun.spawn([shell, "-i"], {
      cwd,
      env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: { rows: 30, cols: 100, data: (_, data) => this.received(data) }
    })
    this.terminal = this.process.terminal!
    void this.process.exited.then(() => {
      this.received(new Uint8Array(), true)
    })
  }

  received(data: Uint8Array, end = false): void {
    this.output += this.decoder.decode(data, { stream: !end })
    const cut = Math.max(0, this.output.length - OUTPUT_MAX)
    this.output = this.output.slice(cut)
    this.offset += cut
  }

  poll(): number | null {
    if (this.process.exitCode !== null) return this.process.exitCode
    const signal = this.process.signalCode
    if (signal === null) return null
    return typeof signal === "number" ? -signal : -signal_number(signal)
  }

  read(after = 0): Record<string, unknown> {
    return {
      id: this.id,
      cwd: this.cwd,
      owner: this.owner,
      started: this.started,
      name: this.name,
      output: this.output.slice(Math.max(0, after - this.offset)),
      reset: after < this.offset,
      cursor: this.offset + this.output.length,
      exit: this.poll()
    }
  }

  write(text: string): void {
    if (this.poll() !== null) throw new TerminalError("This terminal has exited. Start a new terminal.")
    const data = Buffer.from(text, "utf8")
    if (data.length > 65536) throw new TerminalError("Terminal input is limited to 64 KB.")
    if (this.terminal.closed) throw new TerminalError("This terminal has closed.")
    let written = 0
    try {
      written = this.terminal.write(data)
    } catch {
      throw new TerminalError("This terminal has closed.")
    }
    if (written < data.length) {
      throw new TerminalError("Terminal input is blocked; only part of the paste may have been accepted.")
    }
  }

  resize(rows: number, cols: number): void {
    if (this.poll() !== null) return
    this.terminal.resize(Math.max(10, Math.min(cols, 500)), Math.max(2, Math.min(rows, 200)))
    try {
      globalThis.process.kill(-this.process.pid, "SIGWINCH")
    } catch {
      return
    }
  }

  async close(): Promise<void> {
    if (this.poll() !== null) {
      this.terminal.close()
      return
    }
    try {
      globalThis.process.kill(-this.process.pid, "SIGHUP")
    } catch {
      return
    }
    const ended = await Promise.race([this.process.exited.then(() => true), Bun.sleep(2000).then(() => false)])
    if (!ended) {
      try {
        globalThis.process.kill(-this.process.pid, "SIGKILL")
      } catch {
        return
      }
      await Promise.race([this.process.exited, Bun.sleep(2000)])
    }
    this.terminal.close()
  }
}
