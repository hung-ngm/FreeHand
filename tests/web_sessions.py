"""The browser tests' workbench client on the executable, and the sessions and folders they make around it."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import pytest

import home_files
from fakes import FakeResponses, say
from web_page import Web, executable, wait_until


LAUNCHER = """#!{python}
import json, pathlib, sys
with open({log!r}, "a") as f:
    f.write(json.dumps([pathlib.Path(sys.argv[0]).name, *sys.argv[1:]]) + "\\n")
code = pathlib.Path({code!r})
sys.exit(int(code.read_text()) if code.exists() else 0)
"""


class Launches:
    """What the executable asked the system to open, each as the command it ran."""

    def __init__(self, folder: Path) -> None:
        self.log, self.code = folder / "launched.jsonl", folder / "exit-code"
        for name in ("xdg-open", "code", "cursor", "windsurf", "zed"):
            (folder / name).write_text(LAUNCHER.format(python=sys.executable, log=str(self.log), code=str(self.code)))
            (folder / name).chmod(0o755)

    def calls(self) -> list[list[str]]:
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def __len__(self) -> int:
        return len(self.calls())

    def __getitem__(self, index):
        return self.calls()[index]

    def exit_with(self, code: int) -> None:
        self.code.write_text(str(code))


@pytest.fixture()
def launches(tmp_path, monkeypatch):
    if not sys.platform.startswith("linux"):
        pytest.skip("the executable opens files with the system's own launcher here, which a test cannot stand in for")
    folder = tmp_path / "launcher"
    folder.mkdir()
    monkeypatch.setenv("PATH", f"{folder}{os.pathsep}{os.environ['PATH']}")
    return Launches(folder)


@pytest.fixture()
def client(tmp_path, request):
    if "launches" in request.fixturenames:
        request.getfixturevalue("launches")
    project = tmp_path / "project"
    project.mkdir(exist_ok=True)
    home_files.set_trust(project, True)
    home_files.save_setting("session_titles", "off")
    c = Web(project, executable(request.config))
    yield c
    c.close()


def create(client, no_project=False):
    status, data = client.request("/api/sessions", {"project": None} if no_project else {})
    assert status == 200, data
    return data["id"]


@pytest.fixture()
def model():
    """The scripted model of the conversations a test starts after it, answering in the order they ask."""
    fake = FakeResponses([])
    home_files.save_setting("api_base", fake.url)
    yield fake
    fake.close()


def ask(client, model, sid, text, *answers):
    model.script.extend([say(answer)] if isinstance(answer, str) else answer for answer in answers)
    expected = len(model.requests) + len(answers)
    sent = client.request(f"/api/sessions/{sid}/message", {"text": text, "mode": "steer"})
    assert sent[0] == 200, sent
    wait_until(lambda: len(model.requests) >= expected and not busy(client, sid), what="the reply")


def snapshots(sid) -> list:
    try:
        return json.loads((session_dir(sid) / "snapshots.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []


def messages(sid) -> list:
    try:
        return json.loads((session_dir(sid) / "messages.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []


def replied(client, ask, *answers, no_project=False):
    """A conversation that asked *ask* and had the scripted *answers*, each a reply's text or its output items."""
    model = FakeResponses([[say(answer)] if isinstance(answer, str) else answer for answer in answers])
    try:
        home_files.save_setting("api_base", model.url)
        sid = create(client, no_project)
        sent = client.request(f"/api/sessions/{sid}/message", {"text": ask, "mode": "steer"})
        assert sent[0] == 200, sent
        wait_until(lambda: len(model.requests) >= len(answers) and not busy(client, sid), what="the reply")
    finally:
        model.close()
    return sid


def busy(client, sid) -> bool:
    return client.request(f"/api/sessions/{sid}")[1]["state"]["busy"]


def session_dir(sid) -> Path:
    return home_files.sessions_dir() / sid


def session_cwd(sid) -> Path:
    return Path(json.loads((session_dir(sid) / "session.json").read_text(encoding="utf-8"))["cwd"])


def meta(sid) -> dict:
    try:
        return json.loads((session_dir(sid) / ".state" / "meta.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def model_calls(client, sid):
    return meta(sid).get("model_calls", 0)


def record(d, text, when=1):
    (d / "messages.json").write_text(json.dumps([{"text": text, "time": when}]))
    title(d, text)


def title(d, text):
    data = json.loads((d / "session.json").read_text(encoding="utf-8"))
    home_files.write_json(d / "session.json", {**data, "title": text})


def get(client, action, sid=None, **data):
    args = {**({"session": sid} if sid else {}), **data}
    query = "&".join(f"{key}={quote(str(value))}" for key, value in args.items())
    return client.request(f"/api/workbench/{action}?{query}")


def post(client, route, sid=None, **data):
    return client.request(f"/api/workbench/{route}", {"session": sid, **data})


def start(page, client, sid):
    page.navigate(client.address() + "#" + sid)
    page.wait_for(f"view.session === {json.dumps(sid)} && Boolean(view.state) && Boolean(window.freehandWorkbench)")


def git(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                           "-c", "commit.gpgsign=false", *args], cwd=cwd, capture_output=True,
                          text=True, check=True).stdout


def repo(cwd: Path, remote: Path | None = None) -> None:
    git(cwd, "init", "-b", "main")
    git(cwd, "config", "user.name", "Test")
    git(cwd, "config", "user.email", "test@example.invalid")
    git(cwd, "config", "commit.gpgsign", "false")
    (cwd / "a.txt").write_text("one\n")
    git(cwd, "add", ".")
    git(cwd, "commit", "-m", "initial")
    if remote:
        remote.mkdir()
        git(remote, "init", "--bare", "-b", "main")
        git(cwd, "remote", "add", "origin", str(remote))
        git(cwd, "push", "-u", "origin", "main")


def many_branches(cwd: Path, count: int = 205) -> list[str]:
    repo(cwd)
    head = git(cwd, "rev-parse", "HEAD").strip()
    branches = [f"feature/{i:03d}" for i in range(count)]
    subprocess.run(["git", "update-ref", "--stdin"], cwd=cwd,
                   input="".join(f"create refs/heads/{branch} {head}\n" for branch in branches),
                   text=True, capture_output=True, check=True)
    git(cwd, "switch", branches[0])
    return [*branches, "main"]


def contents(path: Path) -> dict[str, bytes]:
    return {str(p.relative_to(path)): p.read_bytes() for p in path.rglob("*") if p.is_file()}
