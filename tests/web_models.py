"""A scripted model-list service for the browser tests on the executable, and the connections they save."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

import home_files
import web_sessions as wb
from web_sessions import create, session_dir

PRIVATE = "fixture-private-response"
METADATA = Path(__file__).resolve().parents[1] / "src" / "freehand" / "model-metadata.json"


class Lists:
    def __init__(self) -> None:
        self.answers: dict[str, object] = {}
        self.asked: list[str] = []
        self.gates: dict[str, threading.Event] = {}
        self.release = threading.Event()
        lists = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                name = self.path.split("/")[1]
                lists.asked.append(name)
                if name in lists.gates:
                    lists.gates[name].wait(30)
                answer = lists.answers.get(name, [])
                if answer == "silent":
                    lists.release.wait(15)
                    return
                if isinstance(answer, str):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(answer.encode())
                    return
                if isinstance(answer, int):
                    status, body = answer, {"type": "error", "error": {"type": "authentication_error",
                                                                       "message": PRIVATE}}
                else:
                    status, body = 200, {"object": "list", "data": [{"id": m, "object": "model"} for m in answer]}
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def base(self, name: str) -> str:
        return f"{self.url}/{name}/v1"

    def gate(self, name: str) -> threading.Event:
        self.gates[name] = threading.Event()
        return self.gates[name]

    def count(self, name: str) -> int:
        return self.asked.count(name)

    def close(self) -> None:
        self.release.set()
        for gate in self.gates.values():
            gate.set()
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture()
def lists():
    service = Lists()
    yield service
    service.close()


def post(client, **data):
    return wb.post(client, "connection", **data)


def state(client):
    status, data = wb.get(client, "connections")
    assert status == 200, data
    return data


def add(client, name="Work", config=None, **extra):
    config = config or {"provider": "openai-chat", "api_base": "https://work.example/v1", "model": "custom"}
    status, data = post(client, name=name, config=config, **extra)
    assert status == 200, data
    return data["id"]


def config(sid) -> dict:
    return json.loads((session_dir(sid) / "config.json").read_text(encoding="utf-8"))


def configure(client, sid, key, value):
    status, data = client.request(f"/api/sessions/{sid}/config", {"key": key, "value": value})
    assert status == 200, data
    return data["state"]


def new_config(client) -> dict:
    return config(create(client))


def catalog(models: dict) -> None:
    home_files.write_json(home_files.home() / "models.json", {"models": models})


def bundled(model: str) -> dict:
    return json.loads(METADATA.read_text(encoding="utf-8"))["models"][model]
