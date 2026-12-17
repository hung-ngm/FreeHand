"""The full screen as a person sees it: the first message, a reply in Markdown, a run of commands, stopping a turn,
a message typed while the model works, shell commands, the first-start sign-in, the model picker, the question
whether to trust a folder, resuming a session, following the terminal's background, and scrolling back, search,
ctrl+o, a resize and copying a drag on the full screen.
With --terminal-binary these run the compiled executable instead of `python -m freehand`."""
from __future__ import annotations

import base64
import json
import os
import re
import time

import pytest

from fakes import FakeResponses, call, say
from freehand import session
from freehand.runtime import auth
import pty_driver
from pty_driver import Pty, environment

LIGHT_DIM, DARK_DIM = "38;2;102;102;107", "38;2;156;156;161"


class Answering(Pty):
    def __init__(self, *args, background="dark", **kwargs):
        self.background = background
        super().__init__(*args, **kwargs)

    def _read(self):
        query = re.compile(rb"\x1b\[6n|\x1b\]11;\?(?:\x07|\x1b\\)|\x1b\[\?2031\$p|\x1b\[\?996n")
        pending = b""
        while True:
            try:
                chunk = os.read(self.master, 65536)
            except OSError:
                return
            if not chunk:
                return
            with self._lock:
                self._buf += chunk
                self.screen.feed(self._decoder.decode(chunk))
            pending += chunk
            end = 0
            for match in query.finditer(pending):
                end = match.end()
                asked = match.group()
                rgb = "ffff/ffff/ffff" if self.background == "light" else "0000/0000/0000"
                answer = {b"\x1b[6n": "\x1b[1;1R", b"\x1b[?2031$p": "\x1b[?2031;2$y",
                          b"\x1b[?996n": f"\x1b[?997;{2 if self.background == 'light' else 1}n"}.get(
                    asked, f"\x1b]11;rgb:{rgb}\x1b\\")
                os.write(self.master, answer.encode())
            pending = pending[end:][-64:]


@pytest.fixture
def terminal(tmp_path, isolated_home):
    opened = []

    def start(script, cols=100, rows=30, models=None, trusted=True, key="sk-test", local=True, args=(),
              theme="dark", background=None, extra=None):
        work = tmp_path / "work"
        work.mkdir(exist_ok=True)
        (work / "a.txt").write_text("alpha\n")
        srv = FakeResponses(script, models=models)
        if local:
            session.save_setting("api_base", srv.url)
        session.save_setting("session_titles", "off")
        session.save_setting("theme", theme)
        if trusted:
            session.set_trust(work, True)
        keys = {"OPENAI_API_KEY": key} if key else {}
        keys.update(extra or {})
        if background:
            keys.update(COLORTERM="truecolor", PROMPT_TOOLKIT_COLOR_DEPTH="DEPTH_24_BIT")
        env = environment(tmp_path, isolated_home, **keys)
        term = (Answering(list(args), work, env, cols=cols, rows=rows, background=background) if background
                else Pty(list(args), work, env, cols=cols, rows=rows))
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


def wait_raw(term, words, start, timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        if words in term.raw[start:]:
            return
        time.sleep(0.05)
    raise AssertionError(f"{words!r} was not drawn; the screen shows:\n{term.shown}")


def test_the_palette_follows_the_terminals_background(terminal):
    term, srv = terminal([], theme="auto", background="light")
    term.wait_shown("? for shortcuts")
    wait_raw(term, LIGHT_DIM, 0)
    assert DARK_DIM not in term.raw
    term.background = "dark"
    start = len(term.raw)
    term.send("/theme auto\r")
    term.wait_shown("Theme: auto")
    wait_raw(term, DARK_DIM, start)
    term.background = "light"
    start = len(term.raw)
    term.send("\x1b[?997;2n")
    wait_raw(term, LIGHT_DIM, start)
    term.send("draft stays")
    term.wait_shown("› draft stays")
    term.send("\x15")
    quit_cleanly(term)
    assert term.mode(2031) is not True
    assert all(fragment not in term.text for fragment in ("997;", "2031;", "11;rgb:"))
    assert srv.requests == []


def test_an_explicit_theme_keeps_its_palette_whatever_the_terminal_says(terminal):
    term, _ = terminal([], theme="dark", background="light")
    term.wait_shown("? for shortcuts")
    wait_raw(term, DARK_DIM, 0)
    start = len(term.raw)
    term.send("\x1b[?997;2n\x1b]11;rgb:ffff/ffff/ffff\x1b\\draft")
    term.wait_shown("› draft")
    assert LIGHT_DIM not in term.raw[start:]
    term.send("\x15")
    quit_cleanly(term)
    assert "997;" not in term.text


def rows_reply(count, marked):
    body = "\n".join(f"row {i}" + (" needle" if i == marked else "") for i in range(count))
    return f"```\n{body}\n```"


def test_the_full_screen_scrolls_back_searches_and_keeps_its_place_through_a_resize(terminal):
    term, _ = terminal([[say(rows_reply(80, 7))]], rows=20)
    term.wait_shown("Ask anything")
    term.send("show rows\r")
    term.wait_shown("Worked for")
    term.wait_shown("? for shortcuts")
    assert "row 79" in term.shown and "row 7 needle" not in term.shown
    term.send("\x1b[5~")
    term.wait_shown("newer lines")
    assert "row 79" not in term.shown
    term.send("\x1b[F")
    wait_gone(term, "newer lines")
    term.wait_shown("row 79")
    term.send("\x06")
    term.wait_shown("type to search")
    term.send("needle")
    term.wait_shown("1 of 1")
    term.wait_shown("row 7 needle")
    term.send("\x1b")
    wait_gone(term, "1 of 1")
    assert "row 7 needle" in term.shown and "newer lines" in term.shown
    term.resize(70, 20)
    term.wait_shown("─" * 70)
    wait_gone(term, "─" * 71)
    assert "row 7 needle" in term.shown and "newer lines" in term.shown
    term.send("\x1b[F")
    term.wait_shown("row 79")
    quit_cleanly(term)


def test_ctrl_o_opens_every_command_and_folds_them_again(terminal):
    term, _ = terminal([[call("bash", 1, command="cat a.txt")], [say("Read it.")]])
    term.wait_shown("Ask anything")
    term.send("read it\r")
    term.wait_shown("Worked for")
    term.wait_shown("? for shortcuts")
    assert "Read 1 file" in term.shown and "alpha" not in term.shown
    term.send("\x0f")
    term.wait_shown("Showing every command and its output")
    term.wait_shown("alpha")
    assert "$ cat a.txt" in term.shown
    term.send("\x0f")
    term.wait_shown("Commands folded")
    wait_gone(term, "alpha")
    quit_cleanly(term)


def wait_copied(term, text, timeout=20.0):
    wanted = "\x1b]52;c;" + base64.b64encode(text.encode()).decode()
    end = time.time() + timeout
    while time.time() < end:
        if wanted in term.raw:
            return
        time.sleep(0.05)
    raise AssertionError(f"{text!r} was not copied; the screen shows:\n{term.shown}")


def test_a_drag_copies_what_it_covers_and_mouse_hands_the_mouse_back(terminal):
    term, _ = terminal([[say("Copy this phrase please.")]], extra={"SSH_CONNECTION": "1"})
    term.wait_shown("Ask anything")
    term.send("say it\r")
    term.wait_shown("Worked for")
    term.wait_shown("? for shortcuts")
    y = next(i for i, line in enumerate(term.screen.lines) if "Copy this phrase" in line)
    x = term.screen.lines[y].index("phrase")
    term.send(f"\x1b[<0;{x + 1};{y + 1}M\x1b[<32;{x + 6};{y + 1}M\x1b[<0;{x + 6};{y + 1}m")
    wait_copied(term, "phrase")
    term.wait_shown("Copied 6 characters")
    term.send("/mouse\r")
    term.wait_shown("Mouse off")
    term.send("/mouse\r")
    term.wait_shown("Mouse on")
    quit_cleanly(term)


def settled(term, words, quiet=0.4, timeout=20.0):
    term.wait_shown(words)
    end = time.time() + timeout
    last, since = term.shown, time.time()
    while time.time() < end:
        time.sleep(0.05)
        if term.shown != last:
            last, since = term.shown, time.time()
        elif time.time() - since >= quiet and words in last:
            return re.sub(r"Freehand  v[0-9.]+", "Freehand  v-", last)
    raise AssertionError(f"the screen did not settle; it shows:\n{term.shown}")


def scripted_screens(tmp_path, home, command, name):
    root = tmp_path / name
    work = root / "work"
    work.mkdir(parents=True)
    (work / "a.txt").write_text("alpha\n")
    srv = FakeResponses([[call("bash", 1, command="cat a.txt")],
                         [say("# Plan\nSome **bold** text.\n\n- one\n- two\n\n" + rows_reply(30, 4))]])
    session.save_setting("api_base", srv.url)
    session.save_setting("session_titles", "off")
    session.save_setting("theme", "dark")
    session.set_trust(work, True)
    term = Pty([], work, environment(root, home, OPENAI_API_KEY="sk-test"), cols=90, rows=24, command=command)
    shots = []
    try:
        shots.append(settled(term, "Give the model a freehand!"))
        term.send("read it\r")
        shots.append(settled(term, "? for shortcuts"))
        term.send("\x0f")
        shots.append(settled(term, "Showing every command"))
        term.send("\x1b[5~")
        shots.append(settled(term, "newer lines"))
        term.send("\x06needle")
        shots.append(settled(term, "1 of 1"))
        term.send("\x1b")
        shots.append(settled(term, "? for shortcuts"))
    finally:
        term.close()
        srv.close()
    return shots


def test_both_implementations_draw_the_same_screens(tmp_path, isolated_home):
    if pty_driver.EXECUTABLE is None:
        pytest.skip("compares against the executable given with --terminal-binary")
    python = scripted_screens(tmp_path, isolated_home, pty_driver.PYTHON, "python")
    binary = scripted_screens(tmp_path, isolated_home, pty_driver.EXECUTABLE, "binary")
    for step, (want, got) in enumerate(zip(python, binary)):
        assert got.splitlines() == want.splitlines(), f"screen {step} differs"
