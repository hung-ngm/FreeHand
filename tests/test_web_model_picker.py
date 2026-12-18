"""The composer offers models from its own connection, not another service's history or late discovery."""
from __future__ import annotations

import json

import pytest

import web_models as connections
import web_sessions as wb
from web_models import PRIVATE, config, configure
from web_sessions import start

client, lists = wb.client, connections.lists
CLAUDE = "anthropic/claude-opus-5.5"
DEEPSEEK = ["deepseek-flash", "deepseek-v4-pro"]


def services(client, lists, provider="anthropic"):
    lists.answers.update(a=[CLAUDE, "shared"], b=[*DEEPSEEK, "shared"])
    a = connections.add(client, "A", {"provider": provider, "api_base": lists.base("a"),
                                      "model": CLAUDE}, key="fixture-only", default=True)
    b = connections.add(client, "B", {"provider": "openai-chat", "api_base": lists.base("b"),
                                      "model": DEEPSEEK[0], "auth": "none"})
    return a, b


def activate(client, page, cid):
    assert connections.post(client, operation="activate", id=cid)[0] == 200
    page.eval("loadOverview()")


def picker(page):
    page.eval("closeMenus(); pickModelAndEffort()")
    page.wait_for("!view.modelsLoading")
    return page.eval("[...document.querySelectorAll('.model-list button')].map(b => b.title)")


def choose(page, model):
    page.eval(f"[...document.querySelectorAll('.model-list button')]"
              f".find(b => b.title === {json.dumps(model)}).click()")
    page.wait_for(f"modelNow() === {json.dumps(model)} && !document.querySelector('.pop.models')")


@pytest.mark.parametrize("existing", [False, True], ids=["new", "existing"])
@pytest.mark.parametrize("provider", ["anthropic", "openai-chat"])
def test_recent_and_favorites_follow_the_conversations_connection(client, chrome_page, lists, existing, provider):
    page = chrome_page
    a, b = services(client, lists, provider)
    sid_a = wb.create(client)
    start(page, client, sid_a)
    assert CLAUDE in picker(page)
    page.eval("document.querySelector('.model-list .star').click()")
    choose(page, CLAUDE)
    page.wait_for(f"modelList('recent').includes({json.dumps(CLAUDE)})")
    activate(client, page, b)
    if existing:
        sid_b = wb.create(client)
        page.eval(f"openSession({json.dumps(sid_b)})")
        activate(client, page, a)  # a default change must not change this session's list or endpoint
    else:
        page.eval("newConversation()")
    page.eval("keep('freehand.recentModels', [...recall('freehand.recentModels', []), 'shared'])")
    assert picker(page) == ["shared", *DEEPSEEK]
    choose(page, DEEPSEEK[1])
    page.eval("ensureSession()")
    cfg = config(page.eval("view.session"))
    assert cfg["connection_id"] == b and cfg["api_base"] == lists.base("b")
    assert cfg["provider"] == "openai-chat" and cfg["model"] == DEEPSEEK[1]
    assert page.eval("view.state.model_calls") == 0
    page.eval(f"openSession({json.dumps(sid_a)})")
    assert picker(page) == [CLAUDE, "shared"]
    assert page.eval("document.querySelector('.model-heading').textContent") == "Favorites"
    assert page.eval("modelList('favorites')") == [CLAUDE]


STAR = ("[...document.querySelectorAll('.model-list button')].find(b => b.title === {name})"
        ".querySelector('.star').click()")
HEADINGS = "[...document.querySelectorAll('.model-list .model-heading')].map(h => h.textContent)"


def test_recent_and_favorites_are_kept_per_connection(client, chrome_page, lists):
    # #46: A and B both list "shared"; picking and starring it on A must not make it recent or starred on B
    page = chrome_page
    a, b = services(client, lists)
    sid_a = wb.create(client)
    start(page, client, sid_a)
    assert page.eval("view.state.connection") == a
    picker(page)
    page.eval(STAR.format(name=json.dumps("shared")))
    choose(page, "shared")
    assert page.eval("modelList('recent')") == ["shared"] and page.eval("modelList('favorites')") == ["shared"]
    activate(client, page, b)
    sid_b = wb.create(client)
    page.eval(f"openSession({json.dumps(sid_b)})")
    assert page.eval("view.state.connection") == b
    assert picker(page) == [*DEEPSEEK, "shared"]
    assert page.eval(HEADINGS) == ["All models"]
    assert page.eval("document.querySelectorAll('.model-list .star.on').length") == 0
    page.eval(STAR.format(name=json.dumps(DEEPSEEK[1])))
    choose(page, DEEPSEEK[1])
    # each connection keeps its own: A's star and pick are still there, B's are B's
    page.eval(f"openSession({json.dumps(sid_a)})")
    assert picker(page) == ["shared", CLAUDE]
    assert page.eval(HEADINGS) == ["Favorites", "All models"]
    assert page.eval(f"modelList('favorites', {json.dumps(b)})") == [DEEPSEEK[1]]
    # the new-session page uses the default connection's (B's) lists
    page.eval("newConversation()")
    page.wait_for("!view.session && Boolean(view.overview)")
    assert page.eval("view.overview.connection") == b
    assert picker(page) == [DEEPSEEK[1], DEEPSEEK[0], "shared"]
    # with A's group below, B's list is named for B instead of Favorites/All models headings
    page.wait_for(f"{HEADINGS}.join() === 'B · Default'")


def test_lists_kept_before_show_on_each_connection_until_it_has_its_own(client, chrome_page, lists):
    # one list for every connection, as kept before: nothing starred disappears, and unstarring on one
    # connection leaves the others as they were
    page = chrome_page
    a, b = services(client, lists)
    sid_a = wb.create(client)
    start(page, client, sid_a)
    page.eval("keep('freehand.favoriteModels', ['shared']); keep('freehand.recentModels', ['shared'])")
    assert picker(page) == ["shared", CLAUDE]
    assert page.eval(HEADINGS) == ["Favorites", "All models"]
    activate(client, page, b)
    sid_b = wb.create(client)
    page.eval(f"openSession({json.dumps(sid_b)})")
    assert picker(page) == ["shared", *DEEPSEEK]
    page.eval(STAR.format(name=json.dumps("shared")))           # unstarred on B only
    assert page.eval("modelList('favorites')") == []
    assert page.eval(HEADINGS) == ["Recent", "All models"]
    page.eval(f"openSession({json.dumps(sid_a)})")
    assert picker(page) == ["shared", CLAUDE]
    assert page.eval(HEADINGS) == ["Favorites", "All models"]
    assert page.eval("recall('freehand.favoriteModels', [])") == ["shared"]     # the old list is left as it was


def test_pending_new_model_does_not_follow_a_default_connection_change(client, chrome_page, lists):
    page = chrome_page
    a, b = services(client, lists)
    start(page, client, wb.create(client))
    page.eval("newConversation()")
    picker(page)
    choose(page, CLAUDE)
    page.eval("chooseNext('reasoning_effort', 'high')")
    activate(client, page, b)
    assert page.eval("modelNow()") == DEEPSEEK[0]
    assert page.eval("effortNow()") == "high"
    page.eval("ensureSession()")
    cfg = config(page.eval("view.session"))
    assert cfg["connection_id"] == b and cfg["model"] == DEEPSEEK[0]


@pytest.mark.parametrize("failure", [False, True], ids=["late-list", "late-error"])
def test_old_discovery_cannot_fill_or_finish_a_new_request_even_after_switching_back(
        client, chrome_page, lists, failure):
    page = chrome_page
    a, b = services(client, lists)
    sid_a = wb.create(client)
    start(page, client, sid_a)
    picker(page)
    page.eval(f"keep('freehand.recentModels', [{json.dumps(CLAUDE)}]); "
              f"keep('freehand.favoriteModels', [{json.dumps(CLAUDE)}]); "
              "closeMenus(); window.realApi = api; window.modelRequests = []; "
              "api = (url, body) => /\\/models(?:\\?|$)/.test(url) "
              "? new Promise((resolve, reject) => modelRequests.push({url, resolve, reject})) : realApi(url, body); "
              "view.models = null; void prefetchModels(); pickModelAndEffort()")
    assert page.eval("document.querySelectorAll('.model-list button').length") == 0
    activate(client, page, b)
    page.eval("newConversation(); void 0")
    page.wait_for("modelRequests.length === 2")
    assert not page.eval("document.querySelector('.pop.models')")
    page.eval("pickModelAndEffort()")
    assert page.eval("document.querySelectorAll('.model-list button').length") == 0
    page.eval(f"openSession({json.dumps(sid_a)})")
    page.wait_for("modelRequests.length === 3")
    page.eval("pickModelAndEffort()")
    if failure:
        page.eval("modelRequests[0].reject(new Error('old service failed'))")
    else:
        page.eval("modelRequests[0].resolve({models: ['stale-model']})")
    assert page.eval("Boolean(view.modelsLoading)")
    assert page.eval("view.models") is None and page.eval("view.modelsError") is None
    page.eval("modelRequests[1].resolve({models: ['other-service-model']})")
    assert page.eval("Boolean(view.modelsLoading)")
    assert page.eval("document.querySelectorAll('.model-list button').length") == 0
    page.eval(f"modelRequests[2].resolve({{models: [{json.dumps(CLAUDE)}], models_scope: view.state.models_scope}})")
    page.wait_for("!view.modelsLoading")
    assert page.eval("[...document.querySelectorAll('.model-list button')].map(b => b.title)") == [CLAUDE]
    page.eval("api = realApi")


@pytest.mark.parametrize("discovery", ["listed", "empty", "error"])
def test_unavailable_discovery_keeps_manual_input_without_advertising_global_history(
        client, chrome_page, lists, discovery):
    page = chrome_page
    a, b = services(client, lists)
    assert connections.post(client, operation="activate", id=b)[0] == 200
    lists.answers["b"] = {"error": 500, "empty": [], "listed": DEEPSEEK}[discovery]
    sid = wb.create(client)
    start(page, client, sid)
    page.eval(f"keep('freehand.recentModels', [{json.dumps(CLAUDE)}]); "
              f"keep('freehand.favoriteModels', [{json.dumps(CLAUDE)}])")
    expected = {"error": [], "empty": [DEEPSEEK[0]], "listed": DEEPSEEK}
    assert picker(page) == expected[discovery]
    page.eval(f"document.querySelector('.models input').value = {json.dumps(CLAUDE)}; "
              "document.querySelector('.models input').dispatchEvent(new Event('input'))")
    assert page.eval("document.querySelector('.model-list button').textContent") == f"Use “{CLAUDE}”"
    assert page.eval("document.querySelector('.model-heading').textContent") == "All models"
    assert page.eval("document.querySelectorAll('.model-list .star').length") == 0
    page.eval("document.querySelector('.models input').value = 'private-model'; "
              "document.querySelector('.models input').dispatchEvent(new Event('input'))")
    choose(page, "private-model")
    cfg = config(sid)
    assert cfg["connection_id"] == b and cfg["api_base"] == lists.base("b")
    assert cfg["model"] == "private-model" and page.eval("view.state.model_calls") == 0


def test_saved_new_model_is_restored_only_for_the_same_connection(client, chrome_page, lists):
    page = chrome_page
    a, b = services(client, lists)
    start(page, client, wb.create(client))
    page.eval("newConversation()")
    picker(page)
    choose(page, "shared")
    page.navigate(page.eval("location.href"))
    page.wait_for("Boolean(view.overview) && !view.session")
    assert page.eval("modelNow()") == "shared"
    assert connections.post(client, operation="activate", id=b)[0] == 200
    page.navigate(page.eval("location.href"))
    page.wait_for("Boolean(view.overview) && !view.session")
    assert page.eval("modelNow()") == DEEPSEEK[0]
    # Old versions saved no connection identity; those drafts cannot establish that their model is compatible.
    page.eval(f"view.next = {{model: {json.dumps(CLAUDE)}, reasoning_effort: 'high'}}; keep('next', view.next)")
    page.navigate(page.eval("location.href"))
    page.wait_for("Boolean(view.overview) && !view.session")
    assert page.eval("modelNow()") == DEEPSEEK[0] and page.eval("effortNow()") == "high"


def test_default_change_before_creation_cannot_apply_a_pick_from_the_old_connection(client, chrome_page, lists):
    page = chrome_page
    a, b = services(client, lists)
    start(page, client, wb.create(client))
    page.eval("newConversation()")
    picker(page)
    choose(page, CLAUDE)
    assert connections.post(client, operation="activate", id=b)[0] == 200
    page.eval("ensureSession()")  # another window changed the default; this page has not refreshed its overview
    cfg = config(page.eval("view.session"))
    assert cfg["connection_id"] == b and cfg["model"] == DEEPSEEK[0]


def test_editing_a_connection_invalidates_its_cache_but_preserves_the_old_session(client, chrome_page, lists):
    page = chrome_page
    a, b = services(client, lists)
    assert connections.post(client, operation="activate", id=b)[0] == 200
    sid = wb.create(client)
    before = config(sid)
    start(page, client, sid)
    page.eval("newConversation()")
    assert picker(page) == [*DEEPSEEK, "shared"]
    choose(page, DEEPSEEK[1])
    scope = page.eval("view.overview.models_scope")
    assert connections.post(client, id=b, name="Edited B", config={"provider": "openai-chat", "auth": "none",
                            "api_base": lists.base("edited"), "model": "new-model"})[0] == 200
    lists.answers["edited"] = ["new-model"]
    page.eval("loadOverview()")
    assert page.eval("view.overview.models_scope") != scope
    assert page.eval("modelNow()") == "new-model" and picker(page) == ["new-model"]
    page.eval(f"openSession({json.dumps(sid)})")
    assert set(picker(page)) == {*DEEPSEEK, "shared"}
    assert config(sid) == before


def test_model_scope_is_shared_by_state_and_discovery_and_ignores_model_and_effort(client, lists):
    a, b = services(client, lists)
    sid = wb.create(client)
    scope = client.request("/api/state")[1]["models_scope"]
    assert scope == client.request("/api/models")[1]["models_scope"]
    assert scope == client.request(f"/api/sessions/{sid}")[1]["state"]["models_scope"]
    assert scope == client.request(f"/api/sessions/{sid}/models")[1]["models_scope"]
    configure(client, sid, "model", "shared")
    assert configure(client, sid, "reasoning_effort", "high")["models_scope"] == scope
    assert connections.post(client, operation="activate", id=b)[0] == 200
    assert client.request("/api/state")[1]["models_scope"] != scope
    assert client.request(f"/api/sessions/{sid}/models")[1]["models_scope"] == scope


def test_discovery_from_a_new_default_cannot_be_shown_under_the_old_scope(client, chrome_page, lists):
    page = chrome_page
    a, b = services(client, lists)
    start(page, client, wb.create(client))
    page.eval("newConversation()")
    assert picker(page) == [CLAUDE, "shared"]
    page.eval("closeMenus()")
    assert connections.post(client, operation="activate", id=b)[0] == 200
    page.eval("pickModelAndEffort()")
    page.wait_for(f"view.overview.model === {json.dumps(DEEPSEEK[0])} && !view.modelsLoading")
    assert not page.eval("document.querySelector('.pop.models')")
    assert picker(page) == [*DEEPSEEK, "shared"]


@pytest.mark.parametrize("existing", [False, True], ids=["new", "existing"])
@pytest.mark.parametrize("failure,detail", [(401, "Authentication failed (HTTP 401)"),
                                          (404, "a model ID can still be entered manually"),
                                          ("timeout", "Connection check timed out")])
def test_safe_discovery_errors_keep_manual_model_entry(
        client, chrome_page, lists, existing, failure, detail):
    page = chrome_page
    connections.add(client, "Discovery fixture", config={
        "provider": "anthropic", "api_base": f"{lists.url}/d", "auth": "api_key", "model": "fixture-model",
    }, key="fixture-only", default=True)
    lists.answers["d"] = "silent" if failure == "timeout" else failure
    start(page, client, wb.create(client))
    if not existing:
        page.eval("newConversation()")
    assert picker(page) == []
    assert detail in page.eval("document.querySelector('.model-list .empty').textContent")
    assert PRIVATE not in page.eval("document.body.textContent")
    page.eval("document.querySelector('.models input').value = 'private-model'; "
              "document.querySelector('.models input').dispatchEvent(new Event('input'))")
    choose(page, "private-model")
    page.eval("ensureSession()")
    assert config(page.eval("view.session"))["model"] == "private-model"
    assert page.eval("view.state.model_calls") == 0
    assert not page.exceptions
