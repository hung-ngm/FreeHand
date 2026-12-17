"""The full screen as a person sees it: the first message, a reply in Markdown, a run of commands, stopping a turn,
a message typed while the model works, and shell commands.
With --terminal-binary these run the compiled executable instead of `python -m freehand`."""
from __future__ import annotations

import json
import time

import pytest

from fakes import FakeResponses, call, say
from freehand import session
from pty_driver import Pty, environment


@pytest.fixture
def terminal(tmp_path, isolated_home):
    opened = []

    def start(script, cols=100, rows=30):
        work = tmp_path / "work"
        work.mkdir(exist_ok=True)
        (work / "a.txt").write_text("alpha\n")
        srv = FakeResponses(script)
        session.save_setting("api_base", srv.url)
        session.save_setting("session_titles", "off")
        session.save_setting("theme", "dark")
        session.set_trust(work, True)
        term = Pty([], work, environment(tmp_path, isolated_home, OPENAI_API_KEY="sk-test"), cols=cols, rows=rows)
        opened.append((term, srv))
        return term, srv

    yield start
    for term, srv in opened:
        term.close()
        srv.close()


def quit_cleanly(term):
    term.wait_shown("? for shortcuts")
    term.send("\x04")
    assert term.wait_exit() == 0
    assert term.mode(1049) is False and term.mode(7) is True
    assert "Session saved" in term.text and "--resume " in term.text


def test_a_first_message_shows_the_welcome_the_message_and_the_reply(terminal):
    term, srv = terminal([[say("Hello from the model.")]])
    term.wait_shown("Ask anything")
    term.wait_shown("Give the model a freehand!")
    assert "Freehand" in term.shown
    term.send("hello there\r")
    term.wait_shown("Worked for")
    term.wait_shown("? for shortcuts")
    shown = term.shown
    assert "› hello there" in shown and "├─ Hello from the model." in shown
    assert shown.index("hello there") < shown.index("Hello from the model.") < shown.index("Worked for")
    assert "gpt-" in shown
    quit_cleanly(term)
    first = srv.requests[0]["input"][0]["content"][0]["text"]
    assert first.startswith("<context>") and first.endswith("hello there")


def test_a_reply_in_markdown_streams_into_blocks(terminal):
    reply = ("# Plan\nSome **bold** text and `code`.\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n"
             "```python\nx = 1\n```\nafter")
    term, _ = terminal([[say(reply)]])
    term.wait_shown("Ask anything")
    term.send("plan it\r")
    term.wait_shown("Worked for")
    shown = term.shown
    assert "Some bold text and code." in shown and "**" not in shown and "# Plan" not in shown
    assert "│  - one" in shown and "│  - two" in shown
    assert "│ a │ b │" in shown and "├───┼───┤" in shown
    assert "x = 1" in shown and "```" not in shown and shown.index("x = 1") < shown.index("after")
    quit_cleanly(term)


def test_a_run_of_commands_folds_into_one_line(terminal):
    term, srv = terminal([[call("bash", 1, command="ls")], [call("bash", 2, command="cat a.txt")],
                          [call("bash", 3, command="false")], [say("Looked around.")]])
    term.wait_shown("Ask anything")
    term.send("look around\r")
    term.wait_shown("Worked for")
    shown = term.shown
    assert "├─ Read 1 file, listed 1 directory, ran 1 shell command · 1 failed" in shown
    assert "$ false" in shown and "exit 1" in shown
    assert "Looked around." in shown and shown.index("Read 1 file") < shown.index("Looked around.")
    quit_cleanly(term)
    assert len(srv.requests) == 4


def wait_gone(term, words, timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        if words not in term.shown:
            return
        time.sleep(0.05)
    raise AssertionError(f"{words!r} is still on the screen:\n{term.shown}")


@pytest.mark.parametrize("key", ["\x1b", "\x03"])
def test_esc_or_ctrl_c_stops_a_running_command_and_the_session_goes_on(terminal, key):
    term, srv = terminal([[call("bash", 1, command="sleep 30")], [say("Stopped, as asked.")]])
    term.wait_shown("Ask anything")
    term.send("run the long job\r")
    term.wait_shown("esc to interrupt")
    term.wait_shown("$ sleep 30")
    term.send(key)
    term.wait_shown("Interrupted")
    term.wait_shown("? for shortcuts")
    term.send("what happened?\r")
    term.wait_shown("Stopped, as asked.")
    quit_cleanly(term)
    outputs = [i["output"] for i in srv.requests[1]["input"] if i.get("type") == "function_call_output"]
    assert outputs == ["[interrupted by the user before this finished]"]


def test_a_message_typed_while_the_model_works_waits_and_up_takes_it_back(terminal):
    term, srv = terminal([[call("bash", 1, command="sleep 4")], [say("Done.")]])
    term.wait_shown("Ask anything")
    term.send("run the job\r")
    term.wait_shown("$ sleep 4")
    term.send("oops, not this\r")
    term.wait_shown("↳ oops, not this · at the next step · ↑ takes it back")
    term.send("\x1b[A")
    wait_gone(term, "↳ oops")
    term.wait_shown("› oops, not this")
    term.send("\x15")
    term.send("also check b\r")
    term.wait_shown("↳ also check b · at the next step")
    term.wait_shown("Worked for")
    quit_cleanly(term)
    second = json.dumps(srv.requests[1]["input"])
    assert "also check b" in second and "oops" not in second


def test_bang_runs_a_shell_command_shares_its_output_and_double_bang_keeps_it_private(terminal):
    term, srv = terminal([[say("Seen.")]])
    term.wait_shown("Ask anything")
    term.send("!echo visible-output\r")
    term.wait_shown("The model will see this output with your next message")
    assert "! echo visible-output" in term.shown and "  visible-output" in term.shown
    term.send("!!echo private-output\r")
    term.wait_shown("! echo private-output")
    term.send("what did my command print?\r")
    term.wait_shown("Seen.")
    quit_cleanly(term)
    sent = json.dumps(srv.requests[0]["input"])
    assert "$ echo visible-output\\nvisible-output\\n[exit 0]" in sent and "private-output" not in sent
