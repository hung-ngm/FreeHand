"""The interactive session as a person runs it: its own process on a full screen in a pseudo-terminal.
They start build/freehand, or the executable --terminal-binary names."""
from __future__ import annotations

import re

import pytest

import home_files as session
from fakes import FakeResponses, say
from pty_driver import Pty, environment


@pytest.fixture
def started(tmp_path, isolated_home):
    work = tmp_path / "work"
    work.mkdir()
    srv = FakeResponses([[say("hello " * 60)]])
    session.save_setting("api_base", srv.url)
    session.set_trust(work, True)
    term = Pty([], work, environment(tmp_path, isolated_home, OPENAI_API_KEY="sk-test"))
    try:
        yield term
    finally:
        term.close()
        srv.close()


def test_quitting_gives_the_terminal_back_as_it_was(started):
    # Left as the full screen sets them, the shell afterwards cuts every long line at the edge (no wrapping) or
    # prints mouse movements as text.
    started.wait_shown("Ask anything")
    started.send("hi\r")
    started.wait_shown("Worked for")
    started.send("\x04")
    assert started.wait_exit() == 0
    assert started.mode(1049) is False                      # the alternate screen is left
    assert started.mode(7) is True                          # lines wrap again
    assert started.mode(25) is not False                    # the cursor shows
    for mouse in (1000, 1003, 1006):
        assert started.mode(mouse) is not True
    assert started.mode(2004) is not True                   # bracketed paste is off
    assert "Session saved" in started.text and "--resume " in started.text
    # what was said stays in the scrollback, written out once the alternate screen is gone
    after = re.sub(r"\x1b\[[0-9;?]*[@-~]", "", started.raw.split("\x1b[?1049l", 1)[-1])
    assert "› hi" in after and "hello hello" in after and after.index("hello") < after.index("Session saved")


def test_shortcuts_can_be_paged_in_a_small_terminal(tmp_path, isolated_home):
    session.set_trust(tmp_path, True)
    session.save_setting("auth", "none")
    session.save_setting("api_base", "http://127.0.0.1:1")
    session.save_setting("theme", "dark")
    term = Pty([], tmp_path, environment(tmp_path, isolated_home), cols=40, rows=12)
    try:
        term.wait_shown("Ask anything")
        term.send("?")
        term.wait_shown("1/3 · ↑↓ more · esc close")
        term.send("\x1b[6~")
        term.wait_shown("2/3")
        term.send("\x1b[B")
        term.wait_shown("3/3")
        term.wait_shown("ctrl+d")
        term.send("\x1b")
        term.send("\x04")
        assert term.wait_exit() == 0
        assert term.mode(1049) is False and term.mode(7) is True
    finally:
        term.close()


def test_small_terminal_setup_reaches_every_choice_and_shows_how_to_cancel(tmp_path, isolated_home):
    session.set_trust(tmp_path, True)
    session.save_setting("theme", "dark")
    term = Pty([], tmp_path, environment(tmp_path, isolated_home), cols=40, rows=12)
    try:
        term.wait_shown("Set up Freehand")
        term.wait_shown("esc cancel")
        term.send("\x1b[B" * 3)
        term.wait_shown("❯ Another service")
        term.send("\x1b")
        term.wait_shown("Ask anything")
        term.send("\x04")
        assert term.wait_exit() == 0 and "Traceback" not in term.text
    finally:
        term.close()


def test_a_task_after_freehand_is_the_first_message(tmp_path, isolated_home):
    # `freehand "fix the test"`, as `claude "..."` starts: the session opens and the message is sent at once.
    work = tmp_path / "work"
    work.mkdir()
    srv = FakeResponses([[say("on it")]])
    session.save_setting("api_base", srv.url)
    session.set_trust(work, True)
    term = Pty(["--effort", "low", "fix the failing test"], work,
               environment(tmp_path, isolated_home, OPENAI_API_KEY="sk-test"))
    try:
        term.wait_shown("on it")
        term.wait_shown("Worked for")
        term.wait_shown("Ask anything")
        term.send("\x04")
        assert term.wait_exit() == 0
    finally:
        term.close()
        srv.close()
    sent = srv.requests[0]["input"][0]["content"][0]["text"]
    assert sent.endswith("fix the failing test") and srv.requests[0]["reasoning"]["effort"] == "low"

