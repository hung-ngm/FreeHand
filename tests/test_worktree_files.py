"""Reply files in registered Git worktrees, without granting access to neighbouring directories."""
from __future__ import annotations

import base64
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

import pytest

from browser_ui import click, review_screenshots
import home_files
import web_sessions as wb
from web_page import Web, executable, wait_until
from web_sessions import git, repo

launches = wb.launches

GIT = """#!{python}
import subprocess, sys
args = sys.argv[1:]
while args[:1] == ["-c"]:
    args = args[2:]
mode = {mode!r}
if mode == "unavailable":
    sys.exit(1)
run = subprocess.run([{git!r}, *sys.argv[1:]], capture_output=True)
out = run.stdout
if args == ["worktree", "list", "--porcelain", "-z"]:
    out = out[:-1] if mode == "truncated" else out.replace(b"\\0\\0", ("\\0" + mode + "\\0\\0").encode())
sys.stdout.buffer.write(out)
sys.stderr.buffer.write(run.stderr)
sys.exit(run.returncode)
"""


@pytest.fixture()
def root():
    """A folder outside /tmp, which the executable lets any session read."""
    folder = Path(tempfile.mkdtemp(prefix="freehand-worktrees-", dir="/var/tmp"))
    yield folder.resolve()
    shutil.rmtree(folder, ignore_errors=True)


class Served:
    """The project's `freehand web`, started again when a test changes what the executable reads at start."""

    def __init__(self, root, config, monkeypatch):
        self.root, self.config, self.monkeypatch, self.servers = root, config, monkeypatch, []

    def serve(self, **env):
        with self.monkeypatch.context() as patched:
            for key, value in env.items():
                patched.setenv(key, value)
            self.servers.append(Web(self.root / "project", executable(self.config)))
        return self.servers[-1]

    def moved(self, sid, workdir, **env):
        config = wb.session_dir(sid) / "config.json"
        home_files.write_json(config, {**json.loads(config.read_text()), "workdir": str(workdir)})
        self.servers[-1].close()
        return self.serve(**env)

    def with_git(self, mode):
        script = self.root / "git-bin" / "git"
        script.parent.mkdir(exist_ok=True)
        script.write_text(GIT.format(python=sys.executable, git=shutil.which("git"), mode=mode))
        script.chmod(0o755)
        self.servers[-1].close()
        return self.serve(PATH=f"{script.parent}{os.pathsep}{os.environ['PATH']}")


@pytest.fixture()
def served(root, monkeypatch, request):
    allowed_temp = root / "allowed-temp"
    allowed_temp.mkdir()
    monkeypatch.setenv("TMPDIR", str(allowed_temp))
    if "launches" in request.fixturenames:
        request.getfixturevalue("launches")
    home_files.save_setting("model", "demo-model")
    home_files.save_setting("session_titles", "off")
    (root / "project").mkdir()
    repo(root / "project")
    home_files.set_trust(root / "project", True)
    served = Served(root, request.config, monkeypatch)
    served.serve()
    try:
        yield served
    finally:
        for server in served.servers:
            server.close()


@pytest.fixture()
def project(served):
    return served.servers[0], wb.create(served.servers[0])


def add_worktree(client, target, branch="release-demo"):
    git(client.hub.cwd, "worktree", "add", "-b", branch, str(target))
    notes = target / "docs" / "release notes 中文.md"
    notes.parent.mkdir()
    notes.write_text("# Release notes\n\nPrepared in an isolated worktree.\n", encoding="utf-8")
    return notes


def endpoint(sid, route, path):
    return f"/api/sessions/{sid}/{route}?path=" + quote(str(path), safe="")


def test_worktree_file_links_preview_download_and_reload(project, root, launches):
    client, sid = project
    notes = add_worktree(client, root / "release worktree 中文")
    for raw in (str(notes), notes.as_uri(), "../release worktree 中文/docs/" + notes.name):
        status, data = client.request(endpoint(sid, "file-preview", raw))
        assert status == 200, data
        assert data["text"] == notes.read_text(encoding="utf-8")
        assert data["path"] == str(notes.resolve())
    assert client.request(endpoint(sid, "file-info", notes))[0] == 200
    assert client.raw(endpoint(sid, "download", notes))[1] == notes.read_bytes()
    assert not launches
    assert client.request(f"/api/sessions/{sid}/file-action",
                          {"path": str(notes), "action": "open"})[0] == 200
    assert launches[-1] == ["xdg-open", str(notes)]


def test_worktree_images_use_the_same_boundary(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    image = notes.with_suffix(".png")
    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
    image.write_bytes(png)
    headers, body = client.raw(endpoint(sid, "file", image))
    assert body == png and headers["Content-Type"] == "image/png"
    assert client.request(endpoint(sid, "file", notes))[0] == 404


def test_unrelated_repositories_parent_paths_and_symlink_escapes_stay_blocked(project, root, launches):
    client, sid = project
    notes = add_worktree(client, root / "release")
    other = root / "unrelated"
    other.mkdir()
    repo(other)
    secret = other / "private.md"
    secret.write_text("Private demo file", encoding="utf-8")
    (root / "private.md").write_text("Outside the worktree", encoding="utf-8")
    alias = notes.parent / "escape.md"
    alias.symlink_to(secret)
    prefix = root / "release-other"
    prefix.mkdir()
    (prefix / "private.md").write_text("Not the release worktree", encoding="utf-8")
    for path in (secret, alias, notes.parent / "../../private.md", prefix / "private.md"):
        for route in ("file-preview", "file-info", "download", "file", "pdf"):
            status, data = client.request(endpoint(sid, route, path))
            assert status == 404, data
        assert client.request(f"/api/sessions/{sid}/file-action", {"path": str(path), "action": "open"})[0] == 404
    assert not launches


def test_removed_worktree_is_not_kept_in_an_allowlist(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 200
    git(client.hub.cwd, "worktree", "remove", "--force", str(notes.parents[1]))
    notes.parent.mkdir(parents=True)
    notes.write_text("A different folder at the old location", encoding="utf-8")
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404


def test_stale_registration_does_not_authorize_replaced_directory(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    (notes.parents[1] / ".git").unlink()
    repo(notes.parents[1])
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404


def test_replaced_worktree_symlink_does_not_authorize_another_repository(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    target = root / "unrelated"
    notes.parents[1].rename(target)
    (target / ".git").unlink()
    repo(target)
    (root / "release").symlink_to(target, target_is_directory=True)
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404


def test_a_git_pointer_without_registration_is_not_a_worktree(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    fake = root / "fake-worktree"
    fake.mkdir()
    (fake / ".git").write_bytes((notes.parents[1] / ".git").read_bytes())
    secret = fake / "private.md"
    secret.write_text("Not registered in the project", encoding="utf-8")
    assert client.request(endpoint(sid, "file-preview", secret))[0] == 404


def test_pdf_and_html_previews_use_the_worktree_boundary(project, root):
    client, sid = project
    notes = add_worktree(client, root / "release")
    pdf = notes.with_suffix(".pdf")
    pdf.write_bytes(b"%PDF-1.4\n%%EOF")
    assert client.request(endpoint(sid, "file-preview", pdf))[1]["kind"] == "pdf"
    assert client.raw(endpoint(sid, "pdf", pdf))[1] == pdf.read_bytes()
    html = notes.with_suffix(".html")
    html.write_text("<h1>Worktree demo</h1>", encoding="utf-8")
    status, data = client.request(endpoint(sid, "file-preview", html))
    assert status == 200 and data["kind"] == "html" and data["preview_url"]


def test_new_worktrees_are_discovered_without_restarting_the_session(project, root):
    client, sid = project
    target = root / "new-worktree"
    assert client.request(endpoint(sid, "file-preview", target / "a.txt"))[0] == 404
    notes = add_worktree(client, target)
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 200


def test_current_workdir_not_server_launch_directory_owns_worktrees(project, root, served):
    client, sid = project
    notes = add_worktree(client, root / "release")
    other = root / "other-project"
    other.mkdir()
    repo(other)
    target = root / "other-worktree"
    git(other, "worktree", "add", "-b", "other", str(target))
    file = target / "a.txt"
    client = served.moved(sid, other)
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404
    assert client.request(endpoint(sid, "file-preview", file))[0] == 200


def test_worktree_session_can_preview_another_worktree(project, root, served):
    client, sid = project
    notes = add_worktree(client, root / "release")
    second = add_worktree(client, root / "review", "review-demo")
    client = served.moved(sid, second.parent)
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 200
    assert client.request(endpoint(sid, "file-preview", second.parents[1] / "a.txt"))[0] == 404


def test_git_failure_keeps_local_previews_and_refuses_external_files(project, root, served):
    client, sid = project
    notes = add_worktree(client, root / "release")
    client = served.with_git("unavailable")
    assert client.request(endpoint(sid, "file-preview", "a.txt"))[0] == 200
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404


@pytest.mark.parametrize("desktop", [False, True])
def test_worktree_markdown_preview_and_context_actions(project, root, chrome_page, launches, desktop):
    client, sid = project
    notes = add_worktree(client, root / "release")
    notes.write_text(
        "# Release notes\n\n"
        "Prepared in an isolated Git worktree.\n\n"
        "## Review summary\n\n"
        "| Document | Status |\n| --- | --- |\n"
        "| Markdown report | Ready for review |\n| Supporting data | Ready to download |\n\n"
        "## Next steps\n\n"
        "- Review this document beside the conversation.\n"
        "- Right-click the link to open it in an app or show it in its folder.\n\n"
        "> Demo content only — no personal sessions or project data.\n", encoding="utf-8")
    sid = wb.replied(client, "Show me the report prepared in the release worktree.",
                     f"The report is ready for review.\n\n[Release notes](<{notes}>)")
    wb.title(wb.session_dir(sid), "Review worktree documents")
    page = chrome_page
    if desktop:
        page.call("Page.addScriptToEvaluateOnNewDocument", {"source": """
            window.freehandDesktop = {platform: 'darwin', lastFolder: async () => null,
                rememberFolder: () => {}, onCommand: () => {}, attention: () => {}};
        """})
    page.call("Emulation.setDeviceMetricsOverride", {
        "width": 1440, "height": 960, "deviceScaleFactor": 2, "mobile": False,
    })
    page.navigate(client.address())
    page.eval(f"openSession({json.dumps(sid)})")
    page.wait_for("Boolean(log.querySelector('.file-open'))")
    click(page, ".file-open")
    page.wait_for("document.querySelector('.preview-markdown h1')?.textContent === 'Release notes'")
    assert not page.eval("Boolean(document.querySelector('.preview-unavailable'))")
    assert not launches
    variant = "desktop" if desktop else "web"
    review_screenshots(page, f"worktree-preview-{variant}")

    x, y = page.eval("""(() => {
        const box = document.querySelector('.file-open').getBoundingClientRect();
        return [box.x + box.width / 2, box.y + box.height / 2];
    })()""")
    for kind in ("mousePressed", "mouseReleased"):
        page.call("Input.dispatchMouseEvent", {"type": kind, "x": x, "y": y, "button": "right", "clickCount": 1})
    page.wait_for("Boolean(document.querySelector('.pop'))")
    menu = page.eval("[...document.querySelectorAll('.pop button')].map(b => b.textContent)")
    assert all(label in menu for label in ["Preview in sidebar", "Open with default app", "Show in folder",
                                           "Download", "Copy path"])
    assert not launches
    review_screenshots(page, f"worktree-context-menu-{variant}")
    click(page, f".pop button:nth-of-type({menu.index('Show in folder') + 1})")
    wait_until(lambda: len(launches) == 1, what="explicit reveal request")
    assert launches[-1] == ["xdg-open", str(notes.parent)]

    page.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    click(page, ".file-more")
    page.wait_for("Boolean(document.querySelector('.pop'))")
    click(page, f".pop button:nth-of-type({menu.index('Open with default app') + 1})")
    wait_until(lambda: len(launches) == 2, what="explicit default app request")
    assert launches[-1] == ["xdg-open", str(notes)]
    assert not page.exceptions


@pytest.mark.parametrize("mode", ["truncated", "prunable", "bare"])
def test_incomplete_or_inactive_worktree_listings_do_not_grant_access(project, root, served, mode):
    client, sid = project
    notes = add_worktree(client, root / 'release "quoted" 中文')
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 200
    client = served.with_git(mode)
    assert client.request(endpoint(sid, "file-preview", notes))[0] == 404


def test_worktree_session_can_preview_the_main_worktree(project, root, served):
    client, sid = project
    notes = add_worktree(client, root / "release")
    client = served.moved(sid, notes.parents[1])
    assert client.request(endpoint(sid, "file-preview", client.hub.cwd / "a.txt"))[0] == 200
