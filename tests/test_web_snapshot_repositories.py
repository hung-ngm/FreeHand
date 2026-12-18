"""Real browser protection messages, with no model requests or mocked restore responses."""
import json

import pytest

from browser_ui import click, review_screenshots
from fakes import call
import web_sessions as wb
from web_sessions import ask, contents, git, start

project, model = wb.client, wb.model

ADVANCE = """printf '<h1>Updated homepage</h1>\\n' > homepage.html
cd tools/helper
printf 'local commit\\n' > tracked.txt
git add tracked.txt
git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -qm 'local-only commit'
printf 'uncommitted edit\\n' > tracked.txt
printf 'untracked draft\\n' > draft.txt"""


def nested_turn(client, model):
    sid, cwd = wb.create(client), client.hub.cwd
    (cwd / "homepage.html").write_text("<h1>Original homepage</h1>\n")
    helper = cwd / "tools" / "helper"
    helper.mkdir(parents=True)
    git(helper, "init", "-q")
    (helper / "tracked.txt").write_text("original\n")
    git(helper, "add", "tracked.txt")
    git(helper, "commit", "-qm", "initial")
    ask(client, model, sid, "Update the homepage and commit changes in tools/helper",
        [call("bash", 1, command=ADVANCE)], "Done.")
    assert (helper / "draft.txt").exists() and wb.messages(sid) and wb.snapshots(sid)
    return sid, cwd, len(model.requests)


def open_changes(page):
    page.eval("void showChanges()")
    page.wait_for("Boolean(document.querySelector('.undo-these'))")


def set_language(page, language):
    page.eval(f"freehandLanguage({json.dumps(language)})")


@pytest.mark.parametrize("language", ["en", "zh"])
def test_undo_explains_the_block_and_individual_files_can_still_be_restored(project, model, chrome_page, language):
    (sid, cwd, asked), page = nested_turn(project, model), chrome_page
    before, entries = contents(cwd), wb.snapshots(sid)
    start(page, project, sid)
    page.wait_for("view.stream?.readyState === EventSource.OPEN && sessionReady === null")
    set_language(page, language)
    open_changes(page)
    click(page, ".undo-these")
    page.wait_for("dialog.open && Boolean(dialog.querySelector('.row button:last-child'))")
    click(page, "#dialog .row button:last-child")
    words = "checkpoints were kept" if language == "en" else "检查点已保留"
    page.wait_for(f"!dialog.open && document.querySelector('#notice').textContent.includes({json.dumps(words)})")
    assert "tools/helper" in page.eval("document.querySelector('#notice').textContent")
    assert contents(cwd) == before and wb.snapshots(sid) == entries
    review_screenshots(page, f"nested-repo-undo-blocked-{language}")
    click(page, "#notice .close")
    click(page, '.d-file[data-path="homepage.html"] .d-tools .danger')
    page.wait_for("dialog.open && Boolean(dialog.querySelector('.row button:last-child'))")
    click(page, "#dialog .row button:last-child")
    page.wait_for("!dialog.open && diffData.data.files.length === 1 && "
                  "diffData.data.files[0].path === 'tools/helper'")
    assert (cwd / "homepage.html").read_text() == "<h1>Original homepage</h1>\n"
    assert contents(cwd / "tools") == {p.removeprefix("tools/"): v for p, v in before.items()
                                     if p.startswith("tools/")}
    assert wb.snapshots(sid) == entries and len(model.requests) == asked
    assert not page.exceptions
    review_screenshots(page, f"nested-repo-ordinary-file-restored-{language}")


@pytest.mark.parametrize("language", ["en", "zh"])
def test_rewind_preview_explains_why_only_the_conversation_can_go_back(project, model, chrome_page, language):
    (sid, cwd, asked), page = nested_turn(project, model), chrome_page
    before, entries = contents(cwd), wb.snapshots(sid)
    start(page, project, sid)
    page.wait_for("view.stream?.readyState === EventSource.OPEN && sessionReady === null && "
                  "Boolean(document.querySelector('.you .back'))")
    set_language(page, language)
    page.eval("document.querySelector('.you .back').focus()")
    click(page, ".you .back")
    words = "checkpoints were kept" if language == "en" else "检查点已保留"
    page.wait_for(f"dialog.querySelector('.rewind-status')?.textContent.includes({json.dumps(words)})")
    assert page.eval("dialog.querySelector('[name=revert-files]').disabled && "
                     "!dialog.querySelector('[name=revert-files]').checked && "
                     "!dialog.querySelector('.rewind-confirm').disabled")
    assert "tools/helper" in page.eval("dialog.textContent")
    assert contents(cwd) == before and wb.snapshots(sid) == entries
    review_screenshots(page, f"nested-repo-rewind-blocked-{language}")
    click(page, ".rewind-confirm")
    page.wait_for("!dialog.open && input.value.includes('Update the homepage')")
    assert contents(cwd) == before and wb.snapshots(sid) == entries
    assert not wb.messages(sid) and not page.exceptions and len(model.requests) == asked
