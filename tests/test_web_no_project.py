"""Exercise Conversations, actual cwd, and navigation in a real browser, using only fake models."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from fakes import FakeResponses, call, say
import home_files
from web_page import Web, executable, press, type_text
from web_sessions import record, session_dir

MAX_LISTED = 60


def made(web, folder=None):
    if folder is not None:
        home_files.set_trust(folder, True)
    status, data = web.request("/api/sessions", {"project": None} if folder is None else {"cwd": str(folder)})
    assert status == 200, data
    return session_dir(data["id"])


def flag(web, d, name):
    assert web.request(f"/api/sessions/{d.name}/flag", {"name": name, "on": True})[0] == 200


def test_no_project_browser_turn_navigation_and_restore(tmp_path, chrome_page, isolated_home, request):
    api = FakeResponses([[call("bash", 1, command="printf hello > hello.txt")], [say("Saved hello.txt.")],
                         [say("A second session.")]])
    home_files.save_setting("session_titles", "off")
    web = Web(tmp_path, executable(request.config))
    try:
        home_files.save_setting("api_base", api.url)
        chrome_page.navigate(web.address())
        chrome_page.wait_for("Boolean(view.overview)")
        assert chrome_page.eval("view.cwd") == str(tmp_path)
        assert chrome_page.eval("document.getElementById('conversations-heading').textContent") == "Conversations"
        assert chrome_page.eval("document.querySelectorAll('#conversations .proj').length") == 0
        chrome_page.eval("document.getElementById('new-conversation').click()")
        chrome_page.wait_for("view.cwd === null && "
                             "document.querySelector('.welcome .where')?.textContent === 'Conversation'")
        assert chrome_page.eval("view.session") is None
        assert not (isolated_home / "workspaces").exists()
        type_text(chrome_page, "Make hello.txt in this workspace")
        press(chrome_page, "Enter", 13)
        chrome_page.wait_for("view.session !== null && !view.state.busy && "
                             "log.textContent.includes('Saved hello.txt.')")
        sid = chrome_page.eval("view.session")
        workdir = Path(chrome_page.eval("view.state.cwd"))
        assert workdir != tmp_path and (workdir / "hello.txt").read_text() == "hello"
        assert not (tmp_path / "hello.txt").exists()
        assert chrome_page.eval("view.cwd") is None
        assert chrome_page.eval("document.getElementById('crumb').textContent") == "No project"
        assert chrome_page.eval("document.getElementById('crumb').title") == str(workdir)
        chrome_page.wait_for("Boolean(document.querySelector('#conversations .row.current'))")
        assert chrome_page.eval("document.querySelectorAll('#projects .row.current').length") == 0
        # File completion must use the active workspace, even though the selected project is null.
        type_text(chrome_page, "@hel")
        chrome_page.wait_for("document.getElementById('popup').textContent.includes('hello.txt')")
        chrome_page.eval("document.getElementById('input').value = ''; hidePopup();")
        chrome_page.eval("document.getElementById('more').click()")
        chrome_page.eval("[...document.querySelectorAll('.pop button')]"
                         ".find(b => b.textContent === 'More actions…').click()")
        assert "Copy working directory" in chrome_page.eval("document.querySelector('.pop').textContent")
        chrome_page.eval("document.querySelector('.pop')?.remove(); clearSession();")
        type_text(chrome_page, "Start another workspace")
        press(chrome_page, "Enter", 13)
        chrome_page.wait_for("view.session !== null && !view.state.busy && "
                             "log.textContent.includes('A second session.')")
        assert chrome_page.eval("view.state.cwd") != str(workdir)
        assert chrome_page.eval("view.state.project") is None
        # Open another project, then a No project history item: its cwd must not become a sidebar project.
        chrome_page.eval(f"void openFolder({json.dumps(str(tmp_path))})")
        chrome_page.wait_for(f"view.cwd === {json.dumps(str(tmp_path))} && view.session === null")
        chrome_page.eval(f"void openSession({json.dumps(sid)})")
        chrome_page.wait_for(f"view.session === {json.dumps(sid)} && view.cwd === null")
        chrome_page.eval("window.beforeReload = true")
        chrome_page.call("Page.reload")
        chrome_page.wait_for("!window.beforeReload && typeof view !== 'undefined' && "
                             f"view.session === {json.dumps(sid)} && view.state?.cwd === {json.dumps(str(workdir))}")
        assert chrome_page.eval("view.cwd") is None
        assert chrome_page.eval("view.overview.projects.some(p => p.path.includes('/workspaces/'))") is False
        assert not chrome_page.exceptions
    finally:
        web.close()
        api.close()


@pytest.mark.parametrize("saved", [None, "project"])
def test_desktop_restores_selection_or_starts_with_no_project(tmp_path, chrome_page, saved, request):
    web = Web(tmp_path, executable(request.config))
    try:
        folder = str(tmp_path) if saved else None
        chrome_page.call("Page.addScriptToEvaluateOnNewDocument", {
            "source": "window.freehandDesktop = {rememberFolder() {}, "
                      f"lastFolder: async () => {json.dumps(folder)}}};",
        })
        chrome_page.navigate(web.address())
        chrome_page.wait_for("Boolean(view.overview)")
        assert chrome_page.eval("view.cwd") == folder
        assert chrome_page.eval("document.getElementById('conversations-heading').textContent") == "Conversations"
        assert chrome_page.eval("document.querySelectorAll('#conversations .proj').length") == 0
        chrome_page.eval("document.getElementById('new-conversation').click()")
        chrome_page.wait_for("view.cwd === null")
        chrome_page.eval("window.beforeReload = true")
        chrome_page.call("Page.reload")
        chrome_page.wait_for("!window.beforeReload && typeof view !== 'undefined' && Boolean(view.overview)")
        assert chrome_page.eval("view.cwd") is None
        assert not chrome_page.exceptions
    finally:
        web.close()


def test_conversations_pagination_pins_archives_search_and_keyboard(tmp_path, chrome_page, request):
    folder = tmp_path / "Atlas"
    folder.mkdir()
    web = Web(folder, executable(request.config))
    request.addfinalizer(web.close)
    count = MAX_LISTED + 2
    loose = []
    for i in range(count):
        d = made(web)
        record(d, f"Shared conversation {i:02d}", i + 1)
        loose.append(d.name)
    project = made(web, folder)
    record(project, "Shared project session", 3000)
    archived = made(web, folder)
    record(archived, "Project archive only", 3001)
    flag(web, archived, "archived")
    page = chrome_page
    pick = "[...document.querySelectorAll('.pop button')].find(b => b.textContent === %r).click()"
    menu = f"document.querySelector('[data-menu=\"session:{loose[0]}\"]').click()"
    rows = "document.querySelectorAll('#conversations .row')"
    try:
        page.navigate(web.address())
        page.wait_for("Boolean(view.overview)")
        assert page.eval("[...document.querySelectorAll('#sessions > section:not([hidden]) > .side-head h2')]"
                         ".map(n => n.textContent)") == ["Conversations", "Projects"]
        assert page.eval("document.querySelectorAll('#conversations .proj, #projects #conversations').length") == 0
        assert page.eval("document.querySelectorAll('#projects .proj').length") == 1
        assert page.eval("document.querySelector('#projects .proj-head .name').textContent") == "Atlas"
        assert page.eval("document.querySelector('#projects .row .name').textContent") == "Shared project session"
        # a conversation's row keeps room for its dot on its left, as a project's rows do
        assert page.eval("getComputedStyle(document.querySelector('#conversations .row')).paddingLeft") == "24px"
        assert page.eval("getComputedStyle(document.querySelector('#projects .row')).paddingLeft") == "24px"
        # An old folded 'No project' preference must not hide the independent Conversations list.
        page.eval("view.folded.add(null); drawSessions()")
        assert page.eval(f"{rows}.length") == 6
        page.eval("document.querySelector('#conversations .all').click()")
        page.wait_for(f"{rows}.length === {count}")
        assert page.eval("view.overview.no_project.sessions.length") == count
        page.eval("document.querySelector('#conversations .all').click()")
        assert page.eval(f"{rows}.length") == 6
        page.eval("document.querySelector('#conversations .all').click()")
        page.wait_for(f"{rows}.length === {count}")
        page.eval(menu)
        page.eval(pick % "Pin to the top")
        page.wait_for("document.querySelector('#conversations .row.pinned .name')?.textContent === "
                      "'Shared conversation 00'")
        assert page.eval("document.querySelector('#conversations .row .name').textContent") == "Shared conversation 00"
        assert "project" not in page.eval("$('toasts').textContent")
        page.eval(menu)
        page.eval(pick % "Archive")
        page.wait_for(f"{rows}.length === {count - 1}")
        page.eval("$('quick').click()")
        page.eval("[...document.querySelectorAll('.palette-option')]"
                  ".find(b => b.querySelector('.name').textContent === 'Archived conversations').click()")
        page.wait_for("dialog.open && dialog.querySelector('h2')?.textContent === 'Archived conversations'")
        assert page.eval("dialog.querySelectorAll('.choices button').length") == 1
        assert "Shared conversation 00" in page.eval("dialog.textContent")
        assert "Project archive only" not in page.eval("dialog.textContent")
        page.eval("dialog.querySelector('.choices button').click()")
        page.wait_for(f"view.session === {loose[0]!r} && view.state?.archived && view.cwd === null")
        assert page.eval("view.cwd") is None
        page.eval("$('more').click()")
        page.eval(pick % "Unarchive")
        page.wait_for(f"{rows}.length === {count} && !view.state.archived")

        # Search and its keyboard navigation must not pick hidden rows from either normal list.
        page.eval("search(true)")
        page.call("Input.insertText", {"text": "Shared"})
        page.wait_for("view.found?.q === 'shared'")
        assert page.eval("$('conversations').hidden && $('projects').hidden && !$('session-search').hidden")
        assert page.eval("document.querySelectorAll('#sessions .row').length") == min(count + 1, 40)
        assert page.eval("document.querySelectorAll('#session-search .row .name')[1].textContent") \
            .startswith("Shared conversation")
        assert page.eval("document.querySelectorAll('#session-search .row.project').length") == 0
        press(page, "ArrowDown", 40)
        assert page.eval("document.activeElement.closest('#session-search') !== null")
        assert page.eval("document.activeElement.querySelector('.name').textContent") == "Shared project session"
        press(page, "Enter", 13)
        page.wait_for(f"view.session === {project.name!r}")
        page.eval("search(false)")
        assert page.eval("!$('conversations').hidden && !$('projects').hidden && $('session-search').hidden")
        assert page.eval("document.querySelectorAll('#projects .row.current').length") == 1
        page.eval("document.querySelector('#conversations .all').click()")
        assert page.eval(f"{rows}.length") == 6
        page.eval("document.querySelector('#conversations .row:last-of-type').focus()")
        press(page, "ArrowDown", 40)
        assert page.eval("document.activeElement.closest('#projects') !== null")
        press(page, "ArrowUp", 38)
        assert page.eval("document.activeElement.closest('#conversations') !== null")
        page.eval("search(true)")
        page.call("Input.insertText", {"text": "No project"})
        assert page.eval("document.querySelectorAll('#sessions .row.project').length") == 0
        page.wait_for("view.found?.q === 'no project'")
        assert page.eval("document.querySelectorAll('#sessions .row.project').length") == 0
        assert page.eval("document.querySelector('#sessions .row .name').textContent").startswith("Shared conversation")
        assert not page.exceptions
    finally:
        web.close()


def test_pinned_conversations_activity_and_sticky_section_headings(tmp_path, chrome_page, isolated_home, request):
    folders = [tmp_path / f"proj{i}" for i in range(8)]
    for folder in folders:
        folder.mkdir()
    web = Web(folders[0], executable(request.config))
    request.addfinalizer(web.close)
    talks = {}
    for i, folder in enumerate(folders):
        for j in range(3):
            d = made(web, folder)
            record(d, f"{folder.name} talk {j}", 10 * i + j + 1)
            talks[(i, j)] = d.name
    for i in range(6):
        record(made(web), f"Loose {i}", 500 + i)
    deep = talks[(0, 0)]
    flag(web, session_dir(deep), "pinned")
    page = chrome_page
    try:
        page.set_viewport(1200, 520)
        page.navigate(web.address())
        page.wait_for("Boolean(view.overview) && !$('pinned').hidden")
        # once above both lists, with the name of its project, and still first in its project
        assert page.eval("[...document.querySelectorAll('#sessions > section:not([hidden]) > .side-head h2')]"
                         ".map(n => n.textContent)") == ["Pinned", "Conversations", "Projects"]
        assert page.eval("[...document.querySelectorAll('#pinned .row')].map(r => r.querySelector('.name')"
                         ".textContent + '|' + r.querySelector('.meta').textContent)") == ["proj0 talk 0|proj0"]
        assert page.eval(f"document.querySelectorAll('[data-menu=\"session:{deep}\"]').length") == 2
        # the Projects heading, its list below the fold, waits at the bottom; clicked, it scrolls to its list
        page.wait_for("document.querySelector('#projects .side-head').classList.contains('stuck-bottom')")
        assert page.eval("(() => { const r = $('sessions').getBoundingClientRect(), "
                         "h = document.querySelector('#projects .side-head').getBoundingClientRect(); "
                         "return Math.abs(h.bottom - r.bottom) < 1; })()")
        page.eval("document.querySelector('#projects .side-head h2').click()")
        page.wait_for("$('sessions').scrollTop > 0 && "
                      "!document.querySelector('#projects .side-head').classList.contains('stuck-bottom')")
        assert not page.eval("$('projects').classList.contains('folded')")
        page.wait_for("document.querySelector('#pinned .side-head').classList.contains('stuck-top')")
        # in its place a heading folds its list, and the fold is remembered
        # once the smooth scroll has ended
        page.eval("new Promise(done => { $('sessions').addEventListener('scrollend', done, {once: true}); "
                  "setTimeout(done, 1500); })")
        page.eval("$('sessions').scrollTop = 0")
        page.wait_for("!document.querySelector('#pinned .side-head').classList.contains('stuck-top')")
        page.eval("document.querySelector('#pinned .side-head').click()")
        assert page.eval("$('pinned').classList.contains('folded') && !$('pinned-list').checkVisibility()")
        assert page.eval("document.querySelector('#pinned .side-head').getAttribute('aria-expanded')") == "false"
        assert page.eval("JSON.parse(localStorage.getItem('sectionsFolded'))") == ["pinned"]
        page.eval("document.querySelector('#pinned .side-head').click()")
        assert page.eval("$('pinned-list').checkVisibility()")
        # Activity is quiet with nothing to look at, and counts what is working or unread
        assert page.eval("$('inbox').querySelector('.badge').hidden")
        assert page.eval("$('inbox').textContent.trim()") == "Activity"
        page.eval("view.overview.projects[0].sessions[1].busy = true; "
                  f"seen[{talks[(1, 2)]!r}] = 0; drawSessions()")
        assert page.eval("$('inbox').querySelector('.badge').textContent") == "2"
        # one working, one unread: the whole trace takes the logo's colours, flowing along it, and a dot of them
        # breathes before the count; read at once, before the next refresh of the list replaces the flag set here
        look = ("(() => { const link = $('inbox'); return [link.classList.contains('live'), "
                "link.classList.contains('unread'), "
                "getComputedStyle(link.querySelector('.i path')).stroke.includes('activity-flow'), "
                "Boolean(link.querySelector('#activity-flow animateTransform')), "
                "getComputedStyle(link.querySelector('.badge'), '::before').animationName]; })()")
        assert page.eval("view.overview.projects[0].sessions[1].busy = true; drawSessions(); " + look) == \
            [True, False, True, True, "activity-breathe"]
        assert page.eval("view.overview.projects[0].sessions[1].busy = false; drawSessions(); " + look) == \
            [False, True, False, True, "none"]
        # only one finished and unread: a green dot before the count, still; its number and the trace as they were;
        # no pill behind the number either way
        colours = ("(() => { const link = $('inbox'), b = link.querySelector('.badge'); "
                   "return [getComputedStyle(link.querySelector('.i')).color, getComputedStyle(b).color, "
                   "getComputedStyle(b).backgroundColor, getComputedStyle(b, '::before').backgroundColor, "
                   "getComputedStyle(b, '::before').animationName]; })()")
        unread = page.eval(colours)
        plain = page.eval("$('inbox').classList.remove('unread'); " + colours)
        assert unread[:3] == plain[:3] and unread[2] == "rgba(0, 0, 0, 0)"
        assert unread[3] not in ("", "rgba(0, 0, 0, 0)") and unread[4] == "none" and plain[3] == "rgba(0, 0, 0, 0)"
        page.eval(f"seen[{talks[(1, 2)]!r}] = Date.now() / 1000 + 60; drawSessions()")
        assert not page.eval("$('inbox').classList.contains('unread') || $('inbox').classList.contains('live')")
        # unpinned, it leaves the section, which goes when it is empty
        page.eval(f"document.querySelector('#pinned [data-menu=\"session:{deep}\"]').click()")
        page.eval("[...document.querySelectorAll('.pop button')].find(b => b.textContent === 'Unpin').click()")
        page.wait_for("$('pinned').hidden")
        assert not page.exceptions
    finally:
        web.close()
