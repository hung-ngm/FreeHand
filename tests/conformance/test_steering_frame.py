import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.request

import pytest

from fake_ws import FakeResponsesWS
from fakes import say
from freehand import session
from freehand.runtime.agent import Agent

from . import harness


def first_frame(impl, home, work, sid, srv):
    env = {"PATH": os.environ["PATH"], "HOME": str(home.parent), "FREEHAND_HOME": str(home), "LOGNAME": harness.USER,
           "USER": harness.USER, "TZ": "UTC", "SHELL": "/bin/bash", "OPENAI_API_KEY": "sk-conformance"}
    command = [sys.executable, "-m", "freehand"] if impl == "python" else [str(harness.EXECUTABLE)]
    before = len(srv.raw_creates)
    process = subprocess.Popen(command + ["web", "--json", "--port", "0"], cwd=work, env=env,
                               stdout=subprocess.PIPE, text=True)
    try:
        url = json.loads(process.stdout.readline())["url"]
        base, token = url.split("/?", 1)[0], url.split("token=", 1)[1]
        req = urllib.request.Request(f"{base}/api/sessions/{sid}/message", data=json.dumps({"text": "hello"}).encode(),
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            assert json.loads(resp.read()) == {"result": "started"}
        deadline = time.time() + 20
        while len(srv.raw_creates) == before and time.time() < deadline:
            time.sleep(0.05)
        assert len(srv.raw_creates) > before, f"{impl} sent no response.create"
        return srv.raw_creates[before]
    finally:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def test_with_steering_on_the_first_websocket_frame_is_the_same_bytes(request, tmp_path, isolated_home):
    if request.config.getoption("--impl") != "compare":
        pytest.skip("compares the two implementations: run with --impl=compare")
    if not harness.EXECUTABLE.is_file():
        pytest.skip(f"no compiled command line at {harness.EXECUTABLE}: build it with `bun run build`")
    srv = FakeResponsesWS([[say("ok")], [say("ok")]])
    try:
        work = tmp_path / "work"
        work.mkdir()
        session.save_setting("api_base", srv.url)
        session.save_setting("api_key_env", "OPENAI_API_KEY")
        session.save_setting("session_titles", "off")
        session.set_trust(work, True)
        d = session.create(work, interactive=True, web=True)
        config = json.loads((d / "config.json").read_text())
        (d / "config.json").write_text(json.dumps({**config, "mid_turn_steering": "on"}, indent=1) + "\n")
        agent = Agent(d)
        agent.start()
        agent.save_meta()
        frames = {}
        home = tmp_path / "run" / ".freehand"
        for impl in ("python", "binary"):
            shutil.rmtree(home, ignore_errors=True)
            shutil.copytree(isolated_home, home)
            frames[impl] = first_frame(impl, home, work, d.name, srv)
    finally:
        srv.close()
    assert len(srv.creates) == 2 and not srv.http
    assert json.loads(frames["python"])["type"] == "response.create"
    assert frames["binary"] == frames["python"]
