"""A real Chrome driven over the DevTools Protocol, and `freehand web` started from the compiled executable."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any

EXECUTABLE = Path(__file__).resolve().parents[1] / "build" / "freehand"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def wait_until(cond, timeout=20.0, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {what}")


def executable(config) -> Path:
    return (config.getoption("--web-binary") or EXECUTABLE).resolve()


def offline() -> dict[str, str]:
    nowhere, local = "http://127.0.0.1:9", "127.0.0.1,localhost,::1"
    return {**os.environ, "HTTPS_PROXY": nowhere, "https_proxy": nowhere, "HTTP_PROXY": nowhere,
            "http_proxy": nowhere, "NO_PROXY": local, "no_proxy": local}


class Web:
    """`freehand web` from *binary*, started in *cwd*, and its HTTP API."""

    def __init__(self, cwd: Path, binary: Path | None = None) -> None:
        cwd.mkdir(parents=True, exist_ok=True)
        self.process = subprocess.Popen([str(binary or EXECUTABLE), "web", "--json", "--port", "0"], cwd=cwd,
                                        stdout=subprocess.PIPE, text=True, env=offline())
        self.url = json.loads(self.process.stdout.readline())["url"]
        self.base = self.url.split("/?", 1)[0]
        self.hub = SimpleNamespace(token=self.url.split("token=", 1)[1], cwd=cwd.resolve())

    def address(self) -> str:
        return self.url

    def request(self, path, body=None, headers=None, token=True):
        send = {"Authorization": f"Bearer {self.hub.token}"} if token else {}
        if body is not None:
            send["Content-Type"] = "application/json"
        send.update(headers or {})
        req = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(),
                                     headers=send, method="GET" if body is None else "POST")
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            return exc.code, json.loads(raw) if raw.startswith(b"{") else {"text": raw.decode()}

    def raw(self, path):
        req = urllib.request.Request(self.base + path, headers={"Authorization": f"Bearer {self.hub.token}"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.headers, resp.read()

    def events(self, sid, seen):
        req = urllib.request.Request(f"{self.base}/api/sessions/{sid}/events",
                                     headers={"Authorization": f"Bearer {self.hub.token}"})

        def read():
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    for line in resp:
                        if line.startswith(b"data: "):
                            seen.append(json.loads(line[6:]))
            except OSError:
                pass
        threading.Thread(target=read, daemon=True).start()
        wait_until(lambda: seen and seen[0]["type"] == "hello", what="the event stream")

    def close(self) -> None:
        self.process.send_signal(signal.SIGINT)
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()

    shutdown = close

    def server_close(self) -> None:
        pass


class Closed(Exception):
    pass


class DevToolsSocket:
    def __init__(self, url: str, timeout: float) -> None:
        u = urllib.parse.urlparse(url)
        self.sock = socket.create_connection((u.hostname, u.port or 80), timeout=timeout)
        self.buf = b""
        key = base64.b64encode(os.urandom(16)).decode()
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        lines = [f"GET {path} HTTP/1.1", f"Host: {u.netloc}", "Upgrade: websocket", "Connection: Upgrade",
                 f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        while b"\r\n\r\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise Closed("the connection closed during the handshake")
            self.buf += chunk
        head, _, self.buf = self.buf.partition(b"\r\n\r\n")
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        if f"sec-websocket-accept: {accept}".lower() not in head.decode("latin-1").lower():
            self.sock.close()
            raise Closed(f"no WebSocket at {url}: {head[:200]!r}")

    def send_json(self, obj: Any) -> None:
        data, mask = json.dumps(obj).encode(), os.urandom(4)
        n = len(data)
        if n < 126:
            head = struct.pack("!BB", 0x81, 0x80 | n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x81, 0x80 | 126, n)
        else:
            head = struct.pack("!BBQ", 0x81, 0x80 | 127, n)
        self.sock.sendall(head + mask + _mask(data, mask))

    def _read(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise Closed("the connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv_json(self) -> Any:
        message = b""
        while True:
            b1, b2 = self._read(2)
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            mask = self._read(4) if b2 & 0x80 else b""
            payload = self._read(n)
            if mask:
                payload = _mask(payload, mask)
            op = b1 & 0x0F
            if op == 0x8:
                raise Closed("closed by Chrome")
            if op in (0x9, 0xA):
                continue
            message += payload
            if b1 & 0x80:
                return json.loads(message.decode("utf-8"))

    def close(self) -> None:
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.sock.close()


def _mask(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    if not n:
        return b""
    key = int.from_bytes((mask * n)[:n], "big")
    return (int.from_bytes(data, "big") ^ key).to_bytes(n, "big")


def find_chrome() -> str | None:
    candidates = [
        os.environ.get("FREEHAND_CHROME") or "",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        shutil.which("google-chrome") or "",
        shutil.which("google-chrome-stable") or "",
        shutil.which("chromium") or "",
        shutil.which("chromium-browser") or "",
    ]
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


class CDPPage:
    """A headless Chrome page, driven over the DevTools Protocol."""

    live = set()

    def __init__(self, chrome: str) -> None:
        self.user_dir = tempfile.mkdtemp(prefix="freehand-cdp-")
        args = [chrome, "--headless=new", "--remote-debugging-port=0", "--remote-allow-origins=*",
                f"--user-data-dir={self.user_dir}", "--no-first-run", "--no-default-browser-check",
                "--disable-gpu", "--disable-extensions", "--window-size=1280,860",
                "--blink-settings=primaryHoverType=2,availableHoverTypes=2,"
                "primaryPointerType=4,availablePointerTypes=4"]
        if sys.platform.startswith("linux") and (os.environ.get("CI") or os.environ.get("FREEHAND_CHROME_NO_SANDBOX")):
            args.extend(["--no-sandbox", "--disable-dev-shm-usage"])
        args.append("about:blank")
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            self.ws = DevToolsSocket(self._wait_ws_url(), timeout=45.0)
            self.seq = 0
            self.listeners = []
            self.actions = []
            self.exceptions: list[str] = []
            self.console_errors: list[str] = []
            self.call("Runtime.enable")
            self.call("Page.enable")
            self.call("Log.enable")
            self.call("Emulation.setEmulatedMedia", {
                "features": [{"name": "prefers-reduced-motion", "value": "no-preference"}],
            })
            self.live.add(self)
        except Exception:
            self.close()
            raise

    def _wait_ws_url(self) -> str:
        port_file = Path(self.user_dir) / "DevToolsActivePort"
        deadline = time.time() + 30.0
        port = 0
        while time.time() < deadline:
            if port_file.is_file():
                lines = port_file.read_text(encoding="utf-8", errors="replace").splitlines()
                if lines and lines[0].strip().isdigit():
                    port = int(lines[0].strip())
                    break
            if self.proc.poll() is not None:
                err = self.proc.stderr.read().decode("utf-8", "replace") if self.proc.stderr else ""
                raise RuntimeError(f"Chrome exited early: {err[:500]}")
            time.sleep(0.05)
        if not port:
            raise RuntimeError("Chrome did not write DevToolsActivePort")
        deadline = time.time() + 10.0
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as r:
                    targets = json.loads(r.read())
                for t in targets:
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        return str(t["webSocketDebuggerUrl"])
            except Exception:
                pass
            time.sleep(0.05)
        raise RuntimeError("Chrome page target did not appear")

    def _handle_event(self, msg: dict[str, Any]) -> None:
        m = msg.get("method")
        p = msg.get("params") or {}
        for listener in self.listeners:
            listener(m, p)
        if m == "Runtime.exceptionThrown":
            details = p.get("exceptionDetails") or {}
            exc = details.get("exception") or {}
            self.exceptions.append(str(exc.get("description") or details.get("text") or details))
        elif m == "Runtime.consoleAPICalled" and p.get("type") == "error":
            args = [str(a.get("value") or a.get("description") or "") for a in p.get("args") or []]
            self.console_errors.append(" ".join(args))

    def send(self, method: str, params: dict[str, Any] | None = None) -> None:
        self.seq += 1
        self.ws.send_json({"id": self.seq, "method": method, "params": params or {}})

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self.seq += 1
        wanted = self.seq
        self.ws.send_json({"id": wanted, "method": method, "params": params or {}})
        while True:
            msg = self.ws.recv_json()
            if not isinstance(msg, dict):
                continue
            if "id" not in msg:
                self._handle_event(msg)
                continue
            if msg.get("id") == wanted:
                if msg.get("error"):
                    raise RuntimeError(f"CDP {method} failed: {msg['error']}")
                return dict(msg.get("result") or {})

    def navigate(self, url: str) -> None:
        self.call("Page.navigate", {"url": url})
        self.wait_for("document.readyState === 'complete' && Boolean(document.getElementById('app'))")

    def set_viewport(self, width: int, height: int) -> None:
        self.call("Emulation.setDeviceMetricsOverride", {
            "width": width, "height": height, "deviceScaleFactor": 1, "mobile": width < 600,
        })
        self.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")

    def eval(self, expr: str) -> Any:
        res = self.call("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True})
        if res.get("exceptionDetails"):
            raise AssertionError(f"JS eval error: {res['exceptionDetails']}")
        return (res.get("result") or {}).get("value")

    def wait_for(self, expr: str, timeout: float = 15.0) -> Any:
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                val = self.eval(expr)
            except RuntimeError as exc:
                msg = str(exc)
                if any(s in msg for s in ("Inspected target navigated", "Execution context was destroyed",
                                          "Cannot find context")):
                    time.sleep(0.08)
                    continue
                raise
            if val:
                return val
            time.sleep(0.08)
        page = self.eval("[document.getElementById('notice')?.textContent || '', document.activeElement?.id || '']")
        raise AssertionError(f"timed out waiting for: {expr} (notice, focus: {page}; JS errors: {self.exceptions})")

    def capture_failure(self, directory: str, name: str) -> None:
        folder = Path(directory)
        folder.mkdir(parents=True, exist_ok=True)
        stem = re.sub(r"[^\w.-]", "_", name)[-180:]
        shot = self.call("Page.captureScreenshot", {"format": "png"})
        (folder / f"{stem}.png").write_bytes(base64.b64decode(shot["data"]))
        state = self.eval("""(() => {
          const box = n => {const r = n.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]};
          const active = document.activeElement;
          return {viewport: [innerWidth, innerHeight], focus: [active?.tagName, active?.id],
            menus: [...document.querySelectorAll('.pop')].map(box),
            dialogs: [...document.querySelectorAll('dialog[open]')].map(box)};
        })()""")
        state["actions"] = self.actions
        state["exception_count"] = len(self.exceptions)
        (folder / f"{stem}.json").write_text(json.dumps(state, indent=2), encoding="utf-8")

    def close(self) -> None:
        self.live.discard(self)
        try:
            self.ws.close()
        except Exception:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()
        shutil.rmtree(self.user_dir, ignore_errors=True)


def press(page, key, code):
    for kind in ("keyDown", "keyUp"):
        page.call("Input.dispatchKeyEvent", {"type": kind, "key": key, "code": key, "windowsVirtualKeyCode": code})


def type_text(page, text):
    page.eval("document.getElementById('input').focus()")
    page.call("Input.insertText", {"text": text})


def api(page, path, body=None):
    args = json.dumps(path) + ("" if body is None else ", " + json.dumps(body))
    return page.eval(f"api({args})")
