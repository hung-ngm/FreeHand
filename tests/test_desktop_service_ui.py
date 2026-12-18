"""Render the desktop's deferred-update notice in the real page, without a model or a running task."""
import json
from pathlib import Path

import pytest

from browser_ui import review_screenshots
import web_sessions as wb
from web_sessions import record, start

client = wb.client


@pytest.mark.parametrize("language", ["en", "zh"])
def test_pending_desktop_update_notice_in_the_real_page(client, chrome_page, language):
    sid = wb.create(client, True)
    record(wb.session_dir(sid), "后台服务更新演示" if language == "zh" else "Background service update demo")
    start(chrome_page, client, sid)
    chrome_page.wait_for("view.stream?.readyState === EventSource.OPEN && sessionReady === null")
    chrome_page.set_viewport(1280, 860)
    chrome_page.eval("setState({...view.state, busy: true})")
    chrome_page.eval(f"freehandLanguage({json.dumps(language)})")
    chrome_page.eval("show({type:'user',text:'请检查桌面应用更新后的后台服务。',n:0}); "
                     "show({type:'assistant',text:'正在检查后台服务。更新会等待当前任务完成，不会中断执行。'}); "
                     "setInput('任务完成后，请继续检查更新结果。'); keepDraft()")
    source = (Path(__file__).resolve().parents[1] / "desktop" / "main.js").read_text()
    notice = source.split("function showServiceUpdate() {", 1)[1].split("\n}", 1)[0]
    # Evaluate the launcher's exact renderer script: a mock translation helper could hide a missing page API.
    chrome_page.eval("(() => { const serviceStale = true; const win = {webContents: {"
                     "executeJavaScript: script => Promise.resolve((0, eval)(script))}}; " + notice + " })()")
    expected = ("应用已更新，本地服务将在当前任务结束后自动切换到新版。" if language == "zh" else
                "The app was updated. The local service will switch to the new version when running tasks finish.")
    assert chrome_page.eval("document.getElementById('notice').firstChild.textContent") == expected
    assert chrome_page.eval("!document.getElementById('notice').hidden && !document.body.inert && view.state.busy")
    assert chrome_page.eval("input.value") == "任务完成后，请继续检查更新结果。"
    review_screenshots(chrome_page, "desktop-pending-update-" + language)
    assert wb.model_calls(client, sid) == 0
    assert not chrome_page.exceptions
