from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest


DEFAULTS = {"model": "gpt-6-astra", "api_base": "https://api.openai.com/v1", "reasoning_effort": "high", "stream": True,
            "prompt_cache_key": True, "auth": "auto", "pricing_per_token": None, "_doc": {"model": "the model"}}


class Context:
    n_input_tokens = n_cache_tokens = n_output_tokens = 0
    cost_usd = 0.0
    metadata: dict = {}


class Result:
    def __init__(self, done: subprocess.CompletedProcess):
        self.return_code, self.stdout, self.stderr = done.returncode, done.stdout, done.stderr


class LocalContainer:
    def __init__(self, machine: str, libc: str):
        self.machine, self.libc = machine, libc
        self.uploaded: list[str] = []

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        if command.startswith("uname -m;"):
            return Result(subprocess.CompletedProcess(command, 0, f"{self.machine}\n{self.libc}\n", ""))
        done = subprocess.run(["sh", "-c", command], cwd=cwd, env={"PATH": os.environ["PATH"], **(env or {})},
                              capture_output=True, text=True, timeout=60)
        return Result(done)

    async def upload_dir(self, source_dir, target_dir):
        shutil.copytree(source_dir, target_dir, dirs_exist_ok=True)
        self.uploaded += sorted(f"{target_dir}/{p.relative_to(source_dir)}" for p in Path(source_dir).rglob("*"))

    async def upload_file(self, source_path, target_path):
        shutil.copyfile(source_path, target_path)
        self.uploaded.append(target_path)

    async def download_dir(self, source_dir, target_dir):
        shutil.copytree(source_dir, target_dir, dirs_exist_ok=True)


@pytest.fixture
def adapter(monkeypatch):
    try:
        importlib.import_module("harbor.agents.base")
    except ImportError:
        class BaseAgent:
            def __init__(self, logs_dir, model_name=None, logger=None, *args, **kwargs):
                self.logs_dir, self.model_name, self.logger = logs_dir, model_name, logger or logging.getLogger()

        stubs = {"harbor": [], "harbor.agents": [], "harbor.agents.base": [("BaseAgent", BaseAgent)],
                 "harbor.environments": [], "harbor.environments.base": [("BaseEnvironment", object)],
                 "harbor.models": [], "harbor.models.agent": [], "harbor.models.agent.context": [("AgentContext", Context)]}
        for name, attrs in stubs.items():
            module = types.ModuleType(name)
            for attr, value in attrs:
                setattr(module, attr, value)
            monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.delitem(sys.modules, "freehand.integrations.harbor", raising=False)
    return importlib.import_module("freehand.integrations.harbor")


def runtimes(directory: Path) -> Path:
    directory.mkdir()
    for arch in ("x64", "arm64"):
        for libc in ("", "-musl"):
            name = f"freehand-runtime-linux-{arch}{libc}"
            meta = json.dumps({"input_tokens": 1200, "cached_tokens": 900, "output_tokens": 30, "cost_usd": 0.01,
                               "status": "done"})
            (directory / name).write_text(f"#!/bin/sh\nprintf {name} > ran\nprintf '%s' '{meta}' > .state/meta.json\n")
            (directory / name).chmod(0o644)
    (directory / "freehand-runtime-config.json").write_text(json.dumps(DEFAULTS))
    return directory


def run_task(adapter, tmp_path: Path, container: LocalContainer):
    agent = adapter.FreehandAgent(tmp_path / "logs", model_name="openai/fake", session_root=str(tmp_path / "s"),
                                  runtime_dir=str(tmp_path / "bin"), api_base="http://127.0.0.1:9/v1")
    context = Context()

    async def trial():
        await agent.setup(container)
        await agent.run("Create hello.txt containing hello.", container, context)

    asyncio.run(trial())
    return context


@pytest.mark.parametrize(("machine", "libc", "binary"), [
    ("x86_64", "glibc", "freehand-runtime-linux-x64"),
    ("aarch64", "glibc", "freehand-runtime-linux-arm64"),
    ("x86_64", "musl", "freehand-runtime-linux-x64-musl"),
    ("aarch64", "musl", "freehand-runtime-linux-arm64-musl"),
])
def test_the_runtime_for_the_containers_architecture_and_libc_is_uploaded_and_started(adapter, tmp_path, machine,
                                                                                      libc, binary):
    runtimes(tmp_path / "bin")
    container = LocalContainer(machine, libc)
    context = run_task(adapter, tmp_path, container)
    session = tmp_path / "s"
    assert (session / "ran").read_text() == binary
    assert sorted(p.name for p in (session / "src").iterdir()) == ["freehand-runtime", "run.sh"]
    assert (session / "src" / "freehand-runtime").read_bytes() == (tmp_path / "bin" / binary).read_bytes()
    assert not [path for path in container.uploaded if path.endswith(".py")]
    config = json.loads((session / "config.json").read_text())
    assert config == {**DEFAULTS, "model": "fake", "api_base": "http://127.0.0.1:9/v1", "stream": False,
                      "prompt_cache_key": False, "auth": "api_key",
                      "pricing_per_token": {"input": 1e-5, "cached_input": 1e-6, "output": 5e-5}}
    assert (session / "task.md").read_text().endswith("Create hello.txt containing hello.\n")
    assert (context.n_input_tokens, context.n_cache_tokens, context.n_output_tokens) == (1200, 900, 30)
    assert (tmp_path / "logs" / "harness" / "ran").read_text() == binary


def test_an_unknown_architecture_or_a_missing_binary_stops_setup_with_the_reason(adapter, tmp_path):
    runtimes(tmp_path / "bin")
    with pytest.raises(RuntimeError, match="architecture riscv64"):
        run_task(adapter, tmp_path, LocalContainer("riscv64", "glibc"))
    (tmp_path / "bin" / "freehand-runtime-linux-arm64-musl").unlink()
    with pytest.raises(RuntimeError, match="freehand-runtime-linux-arm64-musl is missing; build it with"):
        run_task(adapter, tmp_path, LocalContainer("aarch64", "musl"))


class Release:
    def __init__(self, files: dict[str, bytes], sums: dict[str, str] | None = None):
        table = sums or {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
        listing = "".join(f"{sha}  {name}\n" for name, sha in table.items()).encode()
        self.requested: list[str] = []
        release = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                release.requested.append(self.path)
                name = self.path.rsplit("/", 1)[-1]
                data = listing if name == "SHA256SUMS" else files.get(name)
                self.send_response(404 if data is None else 200)
                self.end_headers()
                self.wfile.write(data or b"")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def test_without_a_local_build_the_runtime_of_this_version_is_downloaded_once_and_checked(adapter, tmp_path,
                                                                                         monkeypatch):
    server = Release({path.name: path.read_bytes() for path in runtimes(tmp_path / "built").iterdir()})
    monkeypatch.setattr(adapter, "BINARIES", tmp_path / "nothing-built")
    monkeypatch.setattr(adapter, "RELEASES", server.url)
    monkeypatch.setattr(adapter, "CACHE", tmp_path / "cache")
    monkeypatch.setattr(adapter, "VERSION", "9.9.9")
    try:
        agent = adapter.FreehandAgent(tmp_path / "logs", model_name="openai/fake", session_root=str(tmp_path / "s"),
                                      api_base="http://127.0.0.1:9/v1")
        container = LocalContainer("x86_64", "musl")
        asyncio.run(agent.setup(container))
        asyncio.run(agent.setup(container))
        asyncio.run(agent.run("Say hi.", container, Context()))
    finally:
        server.close()
    assert (tmp_path / "s" / "ran").read_text() == "freehand-runtime-linux-x64-musl"
    assert sorted(p.name for p in (tmp_path / "cache" / "9.9.9").iterdir()) == [
        "freehand-runtime-config.json", "freehand-runtime-linux-x64-musl"]
    assert server.requested.count("/v9.9.9/freehand-runtime-linux-x64-musl") == 1
    assert server.requested.count("/v9.9.9/SHA256SUMS") == 1
    assert agent.version() == "9.9.9"


def test_a_download_that_does_not_match_its_checksum_stops_setup(adapter, tmp_path, monkeypatch):
    files = {path.name: path.read_bytes() for path in runtimes(tmp_path / "built").iterdir()}
    server = Release(files, {name: "0" * 64 for name in files})
    monkeypatch.setattr(adapter, "BINARIES", tmp_path / "nothing-built")
    monkeypatch.setattr(adapter, "RELEASES", server.url)
    monkeypatch.setattr(adapter, "CACHE", tmp_path / "cache")
    agent = adapter.FreehandAgent(tmp_path / "logs", model_name="openai/fake", session_root=str(tmp_path / "s"))
    try:
        with pytest.raises(RuntimeError, match="does not match its checksum"):
            asyncio.run(agent.setup(LocalContainer("aarch64", "glibc")))
    finally:
        server.close()
    assert not list((tmp_path / "cache").rglob("freehand-runtime-*"))


def test_the_adapter_reads_nothing_from_the_python_harness(adapter):
    source = Path(adapter.__file__).read_text()
    assert "import freehand" not in source and "agent.py" not in source
    assert adapter.VERSION == json.loads((adapter.PKG.parents[1] / "package.json").read_text())["version"]


def test_harbor_adapter_points_at_the_packaged_runtime(adapter):
    assert (adapter.RUNTIME / "run.sh").is_file() and adapter.PROMPT.is_file()
    assert adapter.FreehandAgent.name() == "freehand"
