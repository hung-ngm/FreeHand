import json
import os
import re
import shutil
import signal
import subprocess
import time
import urllib.request
import uuid

import pytest

import home_files
from fake_ws import FakeResponsesWS
from fakes import say

from . import harness

FROZEN = harness.ROOT / "tests" / "conformance" / "steering"
SESSION = "20261218-002612-06b6ea"


def first_frame(home, work, srv):
    env = {"PATH": os.environ["PATH"], "HOME": str(home.parent), "FREEHAND_HOME": str(home), "LOGNAME": harness.USER,
           "USER": harness.USER, "TZ": "UTC", "SHELL": "/bin/bash", "OPENAI_API_KEY": "sk-conformance"}
    process = subprocess.Popen([str(harness.EXECUTABLE), "web", "--json", "--port", "0"], cwd=work, env=env,
                               stdout=subprocess.PIPE, text=True)
    try:
        url = json.loads(process.stdout.readline())["url"]
        base, token = url.split("/?", 1)[0], url.split("token=", 1)[1]
        req = urllib.request.Request(f"{base}/api/sessions/{SESSION}/message",
                                     data=json.dumps({"text": "hello"}).encode(),
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            assert json.loads(resp.read()) == {"result": "started"}
        deadline = time.time() + 20
        while not srv.raw_creates and time.time() < deadline:
            time.sleep(0.05)
        assert srv.raw_creates, "the executable sent no response.create"
        return srv.raw_creates[0]
    finally:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def test_with_steering_on_the_first_websocket_frame_is_the_same_bytes(tmp_path, isolated_home):
    if not harness.EXECUTABLE.is_file():
        pytest.skip(f"no compiled command line at {harness.EXECUTABLE}: build it with `bun run build`")
    srv = FakeResponsesWS([[say("ok")]])
    try:
        work = tmp_path / "work"
        work.mkdir()
        home_files.save_setting("api_base", srv.url)
        home_files.save_setting("api_key_env", "OPENAI_API_KEY")
        home_files.save_setting("session_titles", "off")
        home_files.set_trust(work, True)
        session = home_files.sessions_dir() / SESSION
        shutil.copytree(FROZEN / "session", session)
        for path in session.rglob("*.json"):
            path.write_text(path.read_text().replace("{work}", str(work)).replace("{api_base}", srv.url))
        frame = first_frame(isolated_home, work, srv)
    finally:
        srv.close()
    assert len(srv.creates) == 1 and not srv.http
    frame = frame.decode() if isinstance(frame, bytes) else frame
    sid = json.loads((session / ".state" / "meta.json").read_text())["session_id"]
    for value, label in ((str(isolated_home), "<home>"), (str(work), "<work>"), (sid, "<session_id>"),
                         (str(uuid.UUID(sid)), "<session_id>")):
        frame = frame.replace(value, label)
    frame = harness.CONTEXT_DATE.sub(r"\1<date>", re.sub(r"(os: )[^\"\n\\]+", r"\1<os>", frame))
    assert frame == (FROZEN / "first_frame.json").read_text()
