from __future__ import annotations

import json
import threading

import pytest

from fake_providers import FakeChat, _Server
from fakes import load_runtime, make_session
from repl_driver import wait_until

from . import harness

FIXTURES = harness.ROOT / "tests" / "fixtures" / "interrupt"
SAVED = {"transcript.json": "transcript.json", "journal.jsonl": "log/journal.jsonl"}
PARTIAL = {"choices": [{"index": 0, "delta": {"role": "assistant", "content": "partial"}}]}


def start(tmp_path, url):
    h = make_session(tmp_path, url, provider="openai-chat")
    mod = load_runtime(h)
    agent = mod.Agent(h)
    agent.start()
    agent.log_to_stderr = False
    return mod, agent


def before_headers(tmp_path):
    arrived, release = threading.Event(), threading.Event()
    srv = _Server(lambda handler, k, body: (arrived.set(), release.wait(30)))
    try:
        mod, agent = start(tmp_path, srv.url)
        threading.Thread(target=lambda: arrived.wait(5) and agent.cancel(), daemon=True).start()
        with pytest.raises(mod.Cancelled):
            agent.submit("think for a long time")
    finally:
        release.set()
        srv.close()


def mid_stream(tmp_path):
    release = threading.Event()

    def respond(handler, k, body):
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        handler.wfile.write(f"data: {json.dumps(PARTIAL)}\n\n".encode())
        handler.wfile.flush()
        release.wait(30)

    srv = _Server(respond)
    try:
        mod, agent = start(tmp_path, srv.url)
        agent.stream_listener = lambda kind, data: agent.cancel() if kind == "response.output_text.delta" else None
        with pytest.raises(mod.Cancelled):
            agent.submit("say something long")
    finally:
        release.set()
        srv.close()


def tool_start(tmp_path):
    srv = FakeChat([{"tool_calls": [("bash", {"command": "echo one"}), ("bash", {"command": "echo two"})]}])

    def stop_at_the_second_command(kind, data):
        if kind == "tool_start" and data["args"].get("command") == "echo two":
            raise KeyboardInterrupt

    try:
        mod, agent = start(tmp_path, srv.url)
        agent.observer = stop_at_the_second_command
        with pytest.raises(KeyboardInterrupt):
            agent.submit("run two commands")
    finally:
        srv.close()


def running_command(tmp_path):
    srv = FakeChat([{"tool_calls": [("bash", {"command": "echo $$ > pid; sleep 30"})]}])
    pid = tmp_path / "work" / "pid"

    def cancel_once_running():
        wait_until(lambda: pid.exists() and pid.read_text().endswith("\n"), what="the command")
        agent.cancel()

    try:
        mod, agent = start(tmp_path, srv.url)
        threading.Thread(target=cancel_once_running, daemon=True).start()
        with pytest.raises(mod.Cancelled):
            agent.submit("sleep")
    finally:
        srv.close()


@pytest.mark.parametrize("case", [before_headers, mid_stream, tool_start, running_command], ids=lambda c: c.__name__)
def test_the_python_runtime_saves_the_interrupt_fixtures(case, request, tmp_path):
    case(tmp_path)
    literals = {str(tmp_path): "<tmp>", str(tmp_path.resolve()): "<tmp>"}
    session = tmp_path / "session"
    observed = {name: harness.normalise(f"session/{path}", (session / path).read_text(encoding="utf-8"), literals)
                for name, path in SAVED.items()}
    folder = FIXTURES / case.__name__
    if request.config.getoption("--update-expected"):
        folder.mkdir(parents=True, exist_ok=True)
        for name, text in observed.items():
            (folder / name).write_text(text, encoding="utf-8")
    assert observed == {name: (folder / name).read_text(encoding="utf-8") for name in SAVED}
