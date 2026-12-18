"""A new desktop UI must work with a service that is still running the older API."""
from __future__ import annotations

import pytest

from browser_ui import click
from fakes import call
import web_sessions as wb
from web_sessions import ask, start

project, model = wb.client, wb.model


def writes(name, n):
    return [call('bash', n, command=f"printf '{name.split('.')[0]}\\n' > {name}")], 'Done.'


def old_service(page):
    # Only the new endpoint is absent. History, changes and rewind go through the real local test server.
    page.eval("window.compatFetch=fetch;window.previewRequests=[];fetch=(url,options)=>{"
              "previewRequests.push(String(url));return String(url).includes('/rewind-preview?') "
              "? Promise.resolve(new Response(JSON.stringify({error:'Not found.',code:'error'}),"
              "{status:404,headers:{'Content-Type':'application/json'}})) : compatFetch(url,options);}")


def open_rewind(page, n):
    page.wait_for(f"view.stream?.readyState === EventSource.OPEN && sessionReady === null "
                  f"&& document.querySelectorAll('.you .back').length > {n}")
    page.eval(f"(() => {{ const b = document.querySelectorAll('.you .back')[{n}]; "
              "b.dataset.compatRewind = 'selected'; b.scrollIntoView({block: 'center'}); b.focus(); })()")
    click(page, '[data-compat-rewind=selected]')
    page.wait_for("Boolean(dialog.querySelector('.rewind-confirm:not(:disabled)'))")


@pytest.mark.parametrize('selected', [0, 1])
def test_old_service_previews_the_selected_checkpoint_and_rewinds_real_files(project, model, chrome_page, selected):
    sid, cwd = wb.create(project), project.hub.cwd
    ask(project, model, sid, 'First message', *writes('first.txt', 1))
    ask(project, model, sid, 'Second message', *writes('second.txt', 2))
    asked = len(model.requests)
    (cwd / 'personal.txt').write_text('not owned by the conversation\n')
    start(chrome_page, project, sid)
    old_service(chrome_page)
    open_rewind(chrome_page, selected)
    paths = chrome_page.eval("[...dialog.querySelectorAll('.rewind-file .file-name')].map(n=>n.textContent)")
    assert set(paths) == ({'first.txt', 'second.txt'} if selected == 0 else {'second.txt'})
    assert chrome_page.eval("dialog.querySelector('[name=revert-files]').checked && "
                            "!dialog.querySelector('[name=revert-files]').disabled")
    assert chrome_page.eval("previewRequests.some(path=>path.includes('/changes?commit='))")
    click(chrome_page, '.rewind-confirm')
    chrome_page.wait_for("!dialog.open && input.value.includes('message')")
    assert not (cwd / 'second.txt').exists()
    assert (cwd / 'first.txt').exists() == (selected == 1)
    assert (cwd / 'personal.txt').read_text() == 'not owned by the conversation\n'
    assert len(model.requests) == asked and not chrome_page.exceptions


def test_old_service_does_not_substitute_the_latest_checkpoint_for_an_unrecorded_earlier_one(
        project, model, chrome_page):
    sid, cwd = wb.create(project), project.hub.cwd
    ask(project, model, sid, 'First, no file changes', 'Nothing to change.')
    ask(project, model, sid, 'Second, changed files', *writes('second.txt', 1))
    start(chrome_page, project, sid)
    old_service(chrome_page)
    open_rewind(chrome_page, 0)
    assert chrome_page.eval("dialog.querySelector('[name=revert-files]').checked && "
                            "!dialog.querySelector('[name=revert-files]').disabled")
    assert chrome_page.eval("dialog.textContent.includes('cannot preview this message')")
    # The overview can refresh /changes in the background; only a chosen checkpoint belongs to this preview.
    assert chrome_page.eval("!dialog.querySelector('.rewind-file') && "
                            "!previewRequests.some(path=>path.includes('/changes?commit='))")
    click(chrome_page, '.rewind-confirm')
    chrome_page.wait_for("!dialog.open && input.value.includes('First')")
    assert not (cwd / 'second.txt').exists()
    assert not chrome_page.exceptions


def test_old_service_no_changes_is_not_reported_as_a_preview_failure(project, model, chrome_page):
    sid = wb.create(project)
    ask(project, model, sid, 'No changes', 'Nothing to change.')
    start(chrome_page, project, sid)
    old_service(chrome_page)
    open_rewind(chrome_page, 0)
    assert chrome_page.eval("dialog.textContent.includes('No file changes to revert.')")
    assert chrome_page.eval("dialog.querySelector('[name=revert-files]').disabled")
    click(chrome_page, '.rewind-confirm')
    chrome_page.wait_for("!dialog.open && input.value === 'No changes'")
    assert not chrome_page.exceptions
