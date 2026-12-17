"""The full screen as a person sees it: the first message, a reply in Markdown, a run of commands, stopping a turn,
a message typed while the model works, shell commands, the first-start sign-in, the model picker, the question
whether to trust a folder and resuming a session.
With --terminal-binary these run the compiled executable instead of `python -m freehand`."""
from __future__ import annotations

import json
import time

import pytest

from fakes import FakeResponses, call, say
from freehand import session
from freehand.runtime import auth
from pty_driver import Pty, environment


@pytest.fixture
def terminal(tmp_path, isolated_home):
    opened = []

    def start(script, cols=100, rows=30, models=None, trusted=True, key="sk-test", local=True, args=()):
        work = tmp_path / "work"
        work.mkdir(exist_ok=True)
        (work / "a.txt").write_text("alpha\n")
        srv = FakeResponses(script, models=models)
        if local:
            session.save_setting("api_base", srv.url)
        session.save_setting("session_titles", "off")
        session.save_setting("theme", "dark")
        if trusted:
            session.set_trust(work, True)
        keys = {"OPENAI_API_KEY": key} if key else {}
        term = Pty(list(args), work, environment(tmp_path, isolated_home, **keys), cols=cols, rows=rows)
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


def test_a_first_start_without_credentials_asks_how_to_sign_in_and_takes_a_key_unseen(terminal, isolated_home):
    term, _ = terminal([], key=None, local=False)
    term.wait_shown("Set up Freehand")
    term.wait_shown("Continue with ChatGPT")
    term.send("\x1b[B\x1b[B\r")
    term.wait_shown("Anthropic API key")
    term.send("sk-ant-never-shown")
    term.wait_shown("18 characters")
    assert "sk-ant" not in term.shown
    term.send("\r")
    term.wait_shown("Anthropic API key saved in")
    term.wait_shown("This session now uses")
    assert "sk-ant-never-shown" not in term.text
    quit_cleanly(term)
    assert auth.Store().api_keys() == {"ANTHROPIC_API_KEY": "sk-ant-never-shown"}
    assert session.load_settings()["provider"] == "anthropic"


def test_the_model_picker_lists_the_models_filters_and_switches(terminal):
    session.save_setting("auth", "none")
    term, srv = terminal([[say("Switched.")]], models=["gpt-test-one", "gpt-test-two", "other-model"])
    term.wait_shown("? for shortcuts")
    term.send("/model\r")
    term.wait_shown("gpt-test-two")
    assert "Model" in term.shown and "type to filter" in term.shown
    term.send("two")
    term.wait_shown("filter: two")
    wait_gone(term, "other-model")
    term.send("\r")
    term.wait_shown("Model: gpt-test-two")
    term.send("hi\r")
    term.wait_shown("Switched.")
    quit_cleanly(term)
    assert srv.requests[0]["model"] == "gpt-test-two"
    assert session.load_settings()["model"] == "gpt-test-two"


def test_an_untrusted_folder_is_asked_about_first_and_the_answer_is_kept(terminal, tmp_path):
    term, srv = terminal([[say("Hi.")]], trusted=False)
    term.wait_shown("Do you trust the files in this folder?")
    term.wait_shown("no sandbox")
    assert "Yes, I trust this folder" in term.shown
    term.send("\x1b[B\r")
    quit_cleanly(term)
    assert session.trust(tmp_path / "work") is False


def test_esc_at_the_trust_question_leaves_without_a_session(terminal, tmp_path, isolated_home):
    term, srv = terminal([], trusted=False)
    term.wait_shown("Do you trust the files in this folder?")
    term.send("\x1b")
    assert term.wait_exit() == 0
    assert session.trust(tmp_path / "work") is None
    assert not list((isolated_home / "sessions").glob("*"))


def test_continue_replays_the_last_session_and_resume_switches_to_an_earlier_one(terminal):
    servers = {}
    for fruit, later in (("apples", "Back to apples."), ("pears", "unused")):
        term, servers[fruit] = terminal([[say(f"Reply about {fruit}.")], [say(later)]])
        term.wait_shown("Ask anything")
        term.send(f"tell me about {fruit}\r")
        term.wait_shown(f"Reply about {fruit}.")
        quit_cleanly(term)
    term, _ = terminal([], args=["-c"])
    term.wait_shown("Reply about pears.")
    term.wait_shown("Resumed ·")
    shown = term.shown
    assert "› tell me about pears" in shown and "apples" not in shown
    term.wait_shown("? for shortcuts")
    term.send("/resume\r")
    term.wait_shown("Resume a session")
    term.wait_shown("❯ tell me about apples  just now · 1 call")
    assert "pears  just now" not in term.shown
    term.send("\r")
    term.wait_shown("Reply about apples.")
    term.wait_shown("? for shortcuts")
    term.send("and now?\r")
    term.wait_shown("Back to apples.")
    quit_cleanly(term)
    sent = json.dumps(servers["apples"].requests[1]["input"])
    assert "tell me about apples" in sent and "and now?" in sent and "pears" not in sent
    assert len(servers["pears"].requests) == 1
