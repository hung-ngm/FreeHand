"""The real browser asks where the sign-in may be kept, then shows a Copilot device code; no API key is asked for."""
from __future__ import annotations

import json
import sys
import threading

import pytest

from freehand import session
from freehand.runtime import copilot
import test_web_e2e as e2e
import test_workbench as wb
from test_server import BinaryClient, Client
from test_web_workbench import start

chrome_page = e2e.chrome_page

ADAPTER = """#!{python}
import json, os, sys, time
for line in sys.stdin:
    request = json.loads(line)
    status = {{"authenticated": True, "login": "octocat"}}
    if request["operation"] == "login":
        with open({started!r}, "a") as f:
            f.write(json.dumps({{k: v for k, v in request.items() if k != "operation"}}) + "\\n")
        print(json.dumps({{"login": {{"url": "https://github.com/login/device", "code": "TEST-CODE"}}}}), flush=True)
        while not os.path.exists({finish!r}):
            time.sleep(0.02)
        print(json.dumps({{"result": status}}), flush=True)
    else:
        print(json.dumps({{"result": {{"status": status, "models": [{{"slug": "test-model", "name": "Test"}}]}}}}),
              flush=True)
"""


@pytest.fixture()
def adapter(tmp_path, monkeypatch):
    started, finish, script = tmp_path / "started.jsonl", tmp_path / "finish", tmp_path / "copilot-adapter"
    script.write_text(ADAPTER.format(python=sys.executable, started=str(started), finish=str(finish)))
    script.chmod(0o755)
    monkeypatch.setenv("FREEHAND_COPILOT_ADAPTER", str(script))
    return started, finish


@pytest.fixture()
def client(adapter, tmp_path, request):
    binary = request.config.getoption("--web-binary")
    (tmp_path / "project").mkdir(exist_ok=True)
    session.set_trust(tmp_path / "project", True)
    c = BinaryClient(tmp_path / "project", binary.resolve()) if binary else Client(tmp_path / "project")
    yield c
    c.close()


def test_copilot_device_login_adds_connection_in_browser(client, adapter, chrome_page, monkeypatch):
    if isinstance(client, BinaryClient):
        started_file, finish_file = adapter
        started = lambda: [json.loads(line) for line in started_file.read_text().splitlines()] \
            if started_file.exists() else []
        finish = finish_file.touch
    else:
        done = threading.Event()
        calls = []
        started, finish = lambda: calls, done.set
        monkeypatch.setattr(copilot, "available", lambda: True)

        def invoke(operation, *, notify=None, timeout=300, data=None):
            status = {"authenticated": True, "login": "octocat"}
            if operation == "login":
                calls.append(data)
                notify({"login": {"url": "https://github.com/login/device", "code": "TEST-CODE"}})
                assert done.wait(15)
                copilot.remember(status)
                return status
            return {"status": status, "models": [{"slug": "test-model", "name": "Test"}]}
        monkeypatch.setattr(copilot, "invoke", invoke)
    page = chrome_page
    start(page, client, wb.create(client))
    page.eval("window.open = () => null; void openSettings('account', 'copilot')")
    page.wait_for("Boolean(document.querySelector('.models-simple'))")
    page.wait_for("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Sign in with GitHub'))")
    assert not page.eval("Boolean(document.querySelector('.models-simple input[type=password]'))")
    sign_in = "[...document.querySelectorAll('button')].find(b => b.textContent.includes('Sign in with GitHub'))"
    page.eval(sign_in + ".click()")
    # Issue #344: the storage question comes first; cancelling it starts no sign-in and leaves no device code.
    consent = "document.querySelector('.models-simple .signin-consent')"
    page.wait_for(f"{consent}?.textContent.includes('copilot-sdk')")
    assert "keychain turned off" in page.eval(consent + ".textContent")
    page.eval(f"[...{consent}.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click()")
    page.wait_for(f"!{consent}")
    assert not started() and not page.eval("Boolean(document.querySelector('.models-simple [role=status]'))")
    page.eval(sign_in + ".click()")
    page.wait_for(f"Boolean({consent})")
    page.eval(f"[...{consent}.querySelectorAll('button')].find(b => b.textContent === 'Continue').click()")
    try:
        page.wait_for("document.querySelector('.models-simple [role=status]')?.textContent.includes('TEST-CODE')")
        href = page.eval("document.querySelector('.models-simple [role=status] a').href")
        assert href == "https://github.com/login/device"
        assert started() == [{"allow_plaintext": True}] and not page.eval(f"Boolean({consent})")
    finally:
        finish()
    page.wait_for("[...document.querySelectorAll('.model-conn')].some(e => e.textContent.includes('GitHub Copilot'))")
    assert session.read_settings()["provider"] == "copilot"
    page.eval("[...document.querySelectorAll('button')].find(b => b.textContent === 'Add connection').click()")
    page.wait_for("Boolean(document.querySelector('.service-tile[data-service=chatgpt]'))")
    page.eval("document.querySelector('.service-tile[data-service=chatgpt]').click()")
    page.wait_for("[...document.querySelectorAll('button')].some(b => b.textContent === 'Sign in with ChatGPT')")
    assert not page.exceptions
