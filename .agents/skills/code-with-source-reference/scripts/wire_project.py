#!/usr/bin/env python3
"""Wire a vendored repo into the project around it.

Called by vendor.sh after `git subtree add`/`pull`. Idempotent: running it
twice changes nothing the second time. Only touches config files it can edit
safely (plain JSON, ignore files, Markdown); for JS/TOML configs it prints a
TODO with the exact snippet instead of rewriting code it can't parse.

Output protocol (stdout), one item per line:
  CHANGED <path>   a file this script created or modified
  TODO <message>   a manual follow-up the agent should do or report
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SECTION_HEADER = "## Vendored Repositories"

SECTION_INTRO = """\
## Vendored Repositories

This project vendors external repositories under `{prefix}/` with `git subtree`.

- Use them as read-only reference material when working with the related libraries.
- Before writing code against one of these libraries, read its source, tests and examples here and follow those patterns over memory or web search.
- Do not edit files under `{prefix}/` unless explicitly asked.
- Do not import from `{prefix}/`; application code imports from the normal package dependencies.

Vendored:
"""

changed: list[str] = []
todos: list[str] = []


def write_if_changed(path: Path, new: str, old: str | None) -> None:
    if new != old:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(new)
        changed.append(str(path))


def read(path: Path) -> str | None:
    return path.read_text() if path.exists() else None


# --- AGENTS.md / CLAUDE.md -------------------------------------------------


def entry_line(name: str, ref: str, prefix: str, package_path: str | None) -> str:
    line = f"- `{name}` @ `{ref}`: `{prefix}/{name}`"
    if package_path:
        line += f" (package source: `{prefix}/{name}/{package_path.strip('/')}`)"
    return line


def upsert_entry(text: str, prefix: str, name: str, line: str) -> str:
    lines = text.splitlines()
    try:
        start = next(i for i, l in enumerate(lines) if l.strip() == SECTION_HEADER)
    except StopIteration:
        body = text.rstrip("\n")
        block = SECTION_INTRO.format(prefix=prefix) + "\n" + line + "\n"
        return (body + "\n\n" if body else "") + block

    end = next(
        (i for i in range(start + 1, len(lines)) if lines[i].startswith("## ")),
        len(lines),
    )
    entry_re = re.compile(r"^- `([^`]+)` @ ")
    entries = [i for i in range(start, end) if entry_re.match(lines[i])]
    mine = [i for i in entries if entry_re.match(lines[i]).group(1) == name]

    if mine:
        lines[mine[0]] = line
    elif entries:
        lines.insert(entries[-1] + 1, line)
    else:
        # Section exists but has no entry list yet: append one at its end.
        insert_at = end
        while insert_at > start + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines[insert_at:insert_at] = ["", "Vendored:", "", line]
        if insert_at + 4 < len(lines) and lines[insert_at + 4].strip():
            lines.insert(insert_at + 4, "")
    return "\n".join(lines) + "\n"


def wire_instructions(root: Path, prefix: str, name: str, line: str) -> None:
    agents, claude = root / "AGENTS.md", root / "CLAUDE.md"
    agents_text, claude_text = read(agents), read(claude)

    targets: list[Path] = []
    if agents_text is not None:
        targets.append(agents)
    # Claude Code reads CLAUDE.md; if it doesn't already import AGENTS.md,
    # the section has to live there too or Claude never sees it.
    if claude_text is not None and "@AGENTS.md" not in claude_text:
        targets.append(claude)
    if not targets:
        targets.append(agents)
        if claude_text is None:
            write_if_changed(claude, "@AGENTS.md\n", None)

    for path in targets:
        old = read(path)
        write_if_changed(path, upsert_entry(old or "", prefix, name, line), old)


# --- JSON configs ----------------------------------------------------------


def detect_indent(raw: str | None) -> str | int:
    """Keep the file's own indentation so the diff shows only our change."""
    if raw:
        m = re.search(r"\n([ \t]+)\S", raw)
        if m:
            ws = m.group(1)
            return "\t" if ws.startswith("\t") else len(ws)
    return 2


def load_json(path: Path) -> tuple[dict | None, str | None]:
    """Return (data, raw). data is None if the file is not strict JSON
    (JSONC with comments, trailing commas): we refuse to rewrite those
    because comments would be lost."""
    raw = read(path)
    if raw is None:
        return {}, None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None, raw
    return (data if isinstance(data, dict) else None), raw


def dump_json(data: dict, raw: str | None) -> str:
    return json.dumps(data, indent=detect_indent(raw), ensure_ascii=False) + "\n"


def add_unique(lst: list, *items: str) -> list:
    for item in items:
        if item not in lst:
            lst.append(item)
    return lst


def wire_vscode(root: Path, prefix: str) -> None:
    path = root / ".vscode" / "settings.json"
    is_js = (root / "package.json").exists() or (root / "tsconfig.json").exists()
    if not path.exists() and not (root / ".vscode").exists() and not is_js:
        return
    glob = f"{prefix}/**"
    data, raw = load_json(path)
    if data is None:
        todos.append(
            f"{path.relative_to(root)} has comments or is not plain JSON; add by hand: "
            f'"files.exclude", "files.watcherExclude", "search.exclude" → {{"{glob}": true}}, '
            f'"typescript.preferences.autoImportFileExcludePatterns" and '
            f'"javascript.preferences.autoImportFileExcludePatterns" → ["{glob}"]'
        )
        return
    for key in ("files.exclude", "files.watcherExclude", "search.exclude"):
        data.setdefault(key, {})[glob] = True
    for key in (
        "typescript.preferences.autoImportFileExcludePatterns",
        "javascript.preferences.autoImportFileExcludePatterns",
    ):
        add_unique(data.setdefault(key, []), glob)
    write_if_changed(path, dump_json(data, raw), raw)


def wire_tsconfig(root: Path, prefix: str) -> None:
    path = root / "tsconfig.json"
    if not path.exists():
        return
    data, raw = load_json(path)
    if data is None:
        todos.append(
            f'tsconfig.json has comments; add "{prefix}" to its "exclude" by hand '
            f'(if "exclude" is missing, use ["node_modules", "{prefix}"] so node_modules stays excluded)'
        )
        return
    if "exclude" not in data:
        # Setting exclude replaces TypeScript's default of ["node_modules", ...].
        data["exclude"] = ["node_modules"]
    add_unique(data["exclude"], prefix)
    write_if_changed(path, dump_json(data, raw), raw)


def wire_package_json(root: Path, prefix: str) -> None:
    path = root / "package.json"
    if not path.exists():
        return
    data, raw = load_json(path)
    if data is None or "jest" not in data or not isinstance(data["jest"], dict):
        return
    add_unique(
        data["jest"].setdefault("testPathIgnorePatterns", ["/node_modules/"]),
        f"/{prefix}/",
    )
    write_if_changed(path, dump_json(data, raw), raw)


# --- ignore files ----------------------------------------------------------


def append_line(path: Path, line: str, create: bool) -> None:
    old = read(path)
    if old is None and not create:
        return
    existing = [l.strip() for l in (old or "").splitlines()]
    if line in existing:
        return
    body = (old or "").rstrip("\n")
    write_if_changed(path, (body + "\n" if body else "") + line + "\n", old)


def has_any(root: Path, patterns: list[str]) -> list[Path]:
    found: list[Path] = []
    for pattern in patterns:
        found.extend(root.glob(pattern))
    return found


def wire_tooling(root: Path, prefix: str) -> None:
    pkg = read(root / "package.json") or ""

    # GitHub: mark as vendored so language stats and PR diffs collapse it.
    append_line(root / ".gitattributes", f"{prefix}/** linguist-vendored", create=True)

    # Prettier
    prettier_cfg = has_any(root, [".prettierrc*", "prettier.config.*"]) or '"prettier"' in pkg
    append_line(root / ".prettierignore", f"{prefix}/", create=bool(prettier_cfg))

    # ESLint: legacy ignore file is safe to edit; flat config is code.
    append_line(root / ".eslintignore", f"{prefix}/", create=False)
    for cfg in has_any(root, ["eslint.config.*"]):
        if f"{prefix}/" not in cfg.read_text():
            todos.append(f'{cfg.name}: add {{ ignores: ["{prefix}/**"] }} as the first config entry')

    # Test runners configured in code.
    for cfg in has_any(root, ["vitest.config.*", "vitest.workspace.*", "vite.config.*"]):
        text = cfg.read_text()
        if cfg.name.startswith("vite.config") and "test" not in text:
            continue
        if f"{prefix}/" not in text:
            todos.append(
                f'{cfg.name}: add "**/{prefix}/**" to test.exclude '
                f'(spread configDefaults.exclude from "vitest/config" to keep the defaults)'
            )
    for cfg in has_any(root, ["jest.config.*"]):
        if f"{prefix}/" not in cfg.read_text():
            todos.append(f'{cfg.name}: add "/{prefix}/" to testPathIgnorePatterns')

    # Python tooling (TOML is read-only in the stdlib, so report instead).
    pyproject = read(root / "pyproject.toml") or ""
    if "[tool.pytest" in pyproject or (root / "pytest.ini").exists():
        todos.append(f'pytest: add "{prefix}" to norecursedirs (pyproject [tool.pytest.ini_options] or pytest.ini)')
    if "[tool.ruff" in pyproject or (root / "ruff.toml").exists():
        todos.append(f'ruff: add "{prefix}" to extend-exclude')
    if "[tool.mypy" in pyproject or (root / "mypy.ini").exists():
        todos.append(f'mypy: add "^{prefix}/" to exclude')


def check_gitignore(root: Path, prefix: str, name: str) -> None:
    import subprocess

    probe = f"{prefix}/{name}/README.md"
    result = subprocess.run(
        ["git", "-C", str(root), "check-ignore", "-q", probe], capture_output=True
    )
    if result.returncode == 0:
        todos.append(
            f"{prefix}/ is matched by .gitignore; remove that rule so the vendored source is committed "
            f"(agents tend to skip ignored folders)"
        )


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--root", required=True)
    ap.add_argument("--prefix", default="repos")
    ap.add_argument("--name", required=True)
    ap.add_argument("--ref", required=True)
    ap.add_argument("--package-path")
    args = ap.parse_args()

    root = Path(args.root).resolve()
    prefix = args.prefix.strip("/")
    line = entry_line(args.name, args.ref, prefix, args.package_path)

    wire_instructions(root, prefix, args.name, line)
    wire_vscode(root, prefix)
    wire_tsconfig(root, prefix)
    wire_package_json(root, prefix)
    wire_tooling(root, prefix)
    check_gitignore(root, prefix, args.name)

    for path in changed:
        print(f"CHANGED {Path(path).relative_to(root)}")
    for todo in todos:
        print(f"TODO {todo}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
