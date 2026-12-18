"""Run `freehand` as a person does: its own process in a pseudo-terminal, so it takes the full screen. repl_driver
hands the UI a console and so never reaches that mode; what a terminal is left in afterwards only shows here."""
from __future__ import annotations

import codecs
import fcntl
import os
import re
import signal
import struct
import subprocess
import sys
import termios
import threading
import time
import unicodedata
from pathlib import Path

EXECUTABLE: list[str] | None = None
PYTHON = [sys.executable, "-m", "freehand"]


def _width(ch: str) -> int:
    if unicodedata.combining(ch) or ch in "\u200b\u200d\ufe0f":
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


class Screen:
    """Rows of cells, as a terminal would show them after replaying what the program wrote: a full-screen program
    draws by moving the cursor, so its words are seldom contiguous in the stream."""

    def __init__(self, cols: int, rows: int) -> None:
        self.cols, self.rows = cols, rows
        self.main = self._blank()
        self.alt = self._blank()
        self.grid = self.main
        self.x = self.y = 0
        self.saved = (0, 0)
        self.top, self.bottom = 0, rows - 1
        self._pending = ""

    def _blank(self) -> list[list[str]]:
        return [[" "] * self.cols for _ in range(self.rows)]

    def resize(self, cols: int, rows: int) -> None:
        for grid in (self.main, self.alt):
            del grid[rows:]
            grid.extend([" "] * cols for _ in range(rows - len(grid)))
            for i, row in enumerate(grid):
                grid[i] = (row + [" "] * cols)[:cols]
        self.cols, self.rows = cols, rows
        self.top, self.bottom = 0, rows - 1
        self.x, self.y = min(self.x, cols - 1), min(self.y, rows - 1)

    def _scroll(self, n: int = 1) -> None:
        for _ in range(n):
            del self.grid[self.top]
            self.grid.insert(self.bottom, [" "] * self.cols)

    def _scroll_down(self, n: int = 1) -> None:
        for _ in range(n):
            del self.grid[self.bottom]
            self.grid.insert(self.top, [" "] * self.cols)

    def _newline(self) -> None:
        if self.y == self.bottom:
            self._scroll()
        else:
            self.y = min(self.y + 1, self.rows - 1)

    def _put(self, ch: str) -> None:
        w = _width(ch)
        if w == 0:
            return
        if self.x + w > self.cols:
            self.x = 0
            self._newline()
        row = self.grid[self.y]
        row[self.x] = ch
        if w == 2 and self.x + 1 < self.cols:
            row[self.x + 1] = ""
        self.x += w

    def _csi(self, private: str, params: str, final: str) -> None:
        nums = [int(n) if n.isdigit() else 0 for n in params.split(";")] if params else []

        def arg(i: int, d: int = 1) -> int:
            return nums[i] if len(nums) > i and nums[i] else d
        if private == "?":
            if final in "hl" and "1049" in params.split(";"):
                self.grid = self.alt if final == "h" else self.main
                if final == "h":
                    self.alt[:] = self._blank()
            return
        if private:
            return
        if final in "Hf":
            self.y, self.x = min(arg(0) - 1, self.rows - 1), min(arg(1) - 1, self.cols - 1)
        elif final == "A":
            self.y = max(self.y - arg(0), 0)
        elif final in "Be":
            self.y = min(self.y + arg(0), self.rows - 1)
        elif final in "Ca":
            self.x = min(self.x + arg(0), self.cols - 1)
        elif final == "D":
            self.x = max(self.x - arg(0), 0)
        elif final == "E":
            self.y, self.x = min(self.y + arg(0), self.rows - 1), 0
        elif final == "F":
            self.y, self.x = max(self.y - arg(0), 0), 0
        elif final in "G`":
            self.x = min(arg(0) - 1, self.cols - 1)
        elif final == "d":
            self.y = min(arg(0) - 1, self.rows - 1)
        elif final == "J":
            mode = arg(0, 0)
            if mode == 0:
                self.grid[self.y][self.x:] = [" "] * (self.cols - self.x)
                for r in range(self.y + 1, self.rows):
                    self.grid[r] = [" "] * self.cols
            elif mode == 1:
                for r in range(self.y):
                    self.grid[r] = [" "] * self.cols
                self.grid[self.y][:self.x + 1] = [" "] * (self.x + 1)
            else:
                for r in range(self.rows):
                    self.grid[r] = [" "] * self.cols
        elif final == "K":
            mode, row = arg(0, 0), self.grid[self.y]
            if mode == 0:
                row[self.x:] = [" "] * (self.cols - self.x)
            elif mode == 1:
                row[:self.x + 1] = [" "] * (self.x + 1)
            else:
                row[:] = [" "] * self.cols
        elif final == "X":
            n = min(arg(0), self.cols - self.x)
            self.grid[self.y][self.x:self.x + n] = [" "] * n
        elif final == "P":
            row = self.grid[self.y]
            n = min(arg(0), self.cols - self.x)
            del row[self.x:self.x + n]
            row.extend([" "] * n)
        elif final == "@":
            row = self.grid[self.y]
            n = min(arg(0), self.cols - self.x)
            row[self.x:self.x] = [" "] * n
            del row[self.cols:]
        elif final in "LM" and self.top <= self.y <= self.bottom:
            top = self.top
            self.top = self.y
            (self._scroll_down if final == "L" else self._scroll)(arg(0))
            self.top = top
        elif final == "S":
            self._scroll(arg(0))
        elif final == "T":
            self._scroll_down(arg(0))
        elif final == "r":
            self.top, self.bottom = arg(0) - 1, min(arg(1, self.rows), self.rows) - 1
            self.x = self.y = 0
        elif final == "s":
            self.saved = (self.x, self.y)
        elif final == "u":
            self.x, self.y = self.saved

    def feed(self, data: str) -> None:
        data, self._pending = self._pending + data, ""
        i, n = 0, len(data)
        while i < n:
            ch = data[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    self._pending = data[i:]
                    return
                nxt = data[i + 1]
                if nxt == "[":
                    m = re.match(r"\x1b\[([?<>=]?)([0-9;:]*)[ -/]*([@-~])", data[i:])
                    if not m:
                        if re.fullmatch(r"\x1b\[[?<>=]?[0-9;:]*[ -/]*", data[i:]):
                            self._pending = data[i:]
                            return
                        i += 2
                        continue
                    self._csi(m.group(1), m.group(2).replace(":", ";"), m.group(3))
                    i += m.end()
                elif nxt in "]P_^X":
                    end = re.compile(r"\x07|\x1b\\").search(data, i + 2)
                    if not end:
                        self._pending = data[i:]
                        return
                    i = end.end()
                elif nxt in "()*+#":
                    i += 3
                elif nxt == "7":
                    self.saved = (self.x, self.y)
                    i += 2
                elif nxt == "8":
                    self.x, self.y = self.saved
                    i += 2
                elif nxt == "D":
                    self._newline()
                    i += 2
                elif nxt == "E":
                    self.x = 0
                    self._newline()
                    i += 2
                elif nxt == "M":
                    if self.y == self.top:
                        self._scroll_down()
                    else:
                        self.y = max(self.y - 1, 0)
                    i += 2
                elif nxt == "c":
                    self.grid[:] = self._blank()
                    self.x = self.y = 0
                    i += 2
                else:
                    i += 2
                continue
            if ch == "\r":
                self.x = 0
            elif ch == "\n":
                self._newline()
            elif ch == "\b":
                self.x = max(self.x - 1, 0)
            elif ch == "\t":
                self.x = min(self.x - self.x % 8 + 8, self.cols - 1)
            elif ch >= " " and ch != "\x7f":
                self._put(ch)
            i += 1

    @property
    def lines(self) -> list[str]:
        return ["".join(row).rstrip() for row in self.grid]


class Pty:
    def __init__(self, args: list[str], cwd: Path, env: dict[str, str], cols: int = 100, rows: int = 30,
                 command: list[str] | None = None) -> None:
        master, slave = os.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.master = master
        self.screen = Screen(cols, rows)
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        command = command or EXECUTABLE or PYTHON
        self.proc = subprocess.Popen([*command, *args], cwd=cwd, env=env, stdin=slave,
                                     stdout=slave, stderr=slave, start_new_session=True, close_fds=True)
        os.close(slave)
        self._buf = bytearray()
        self._lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        while True:
            try:
                chunk = os.read(self.master, 65536)
            except OSError:
                return
            if not chunk:
                return
            with self._lock:
                self._buf += chunk
                self.screen.feed(self._decoder.decode(chunk))
            if b"\x1b[6n" in chunk:              # answer prompt_toolkit's cursor position query as a terminal would
                os.write(self.master, b"\x1b[1;1R")

    @property
    def raw(self) -> str:
        with self._lock:
            return self._buf.decode("utf-8", "replace")

    @property
    def text(self) -> str:
        """The output without escape sequences, for looking for words in it."""
        return re.sub(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]",
                      "", self.raw)

    @property
    def shown(self) -> str:
        """What the screen shows now, row by row."""
        with self._lock:
            return "\n".join(self.screen.lines)

    def wait_shown(self, words: str, timeout: float = 20.0) -> None:
        end = time.time() + timeout
        while time.time() < end:
            if words in self.shown:
                return
            if self.proc.poll() is not None:
                break
            time.sleep(0.05)
        raise AssertionError(f"{words!r} is not on the screen; it shows:\n{self.shown}")

    def send(self, keys: str) -> None:
        os.write(self.master, keys.encode())

    def resize(self, cols: int, rows: int) -> None:
        with self._lock:
            fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
            self.screen.resize(cols, rows)
        os.killpg(self.proc.pid, signal.SIGWINCH)

    def wait_for(self, words: str, timeout: float = 20.0) -> None:
        end = time.time() + timeout
        while time.time() < end:
            if words in self.text:
                return
            if self.proc.poll() is not None:
                break
            time.sleep(0.05)
        raise AssertionError(f"{words!r} did not appear; the screen had:\n{self.text[-3000:]}")

    def wait_exit(self, timeout: float = 20.0) -> int:
        try:
            return self.proc.wait(timeout)
        finally:
            time.sleep(0.2)                     # the reader drains what was written last

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()
        try:
            os.close(self.master)
        except OSError:
            pass

    def mode(self, number: int) -> bool | None:
        """Whether the program left DEC private mode *number* set (h) or reset (l), by the last time it said."""
        found = re.findall(r"\x1b\[\?([0-9;]+)([hl])", self.raw)
        last = None
        for nums, act in found:
            if str(number) in nums.split(";"):
                last = act == "h"
        return last


def environment(home: Path, freehand_home: Path, **extra: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.endswith("_API_KEY")}
    env.update(HOME=str(home), FREEHAND_HOME=str(freehand_home), TERM="xterm-256color", LANG="en_US.UTF-8",
               PYTHONPATH=str(Path(__file__).resolve().parents[1] / "src"), **extra)
    env.pop("NO_COLOR", None)
    return env
