from __future__ import annotations

import json
import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

PROVIDER_SETTINGS = ("model", "api_base", "auth", "api_key_env", "request_extra", "context_window",
                     "max_output_tokens", "image_max_bytes", "model_options", "service_tier")
CONNECTION_SETTINGS = ("provider", "gateway", "reasoning_effort", *PROVIDER_SETTINGS)


def home() -> Path:
    return Path(os.environ.get("FREEHAND_HOME") or (Path.home() / ".freehand"))


def sessions_dir() -> Path:
    return home() / "sessions"


def settings_path() -> Path:
    return home() / "config.json"


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def read_settings() -> dict[str, Any]:
    try:
        data = json.loads(settings_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    return data if isinstance(data, dict) else {}


load_settings = read_settings


def save_setting(key: str, value: Any) -> None:
    data = read_settings()
    data[key] = value
    active, profiles = data.get("active_connection"), data.get("connections", {})
    if active and isinstance(profiles, dict) and isinstance(profiles.get(active), dict):
        profiles[active]["config"] = {k: data[k] for k in CONNECTION_SETTINGS if k in data}
    write_json(settings_path(), data)


def project_key(cwd: Path) -> str:
    out = subprocess.run(["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], cwd=cwd,
                         capture_output=True, text=True, timeout=5)
    root = out.stdout.strip() if out.returncode == 0 else ""
    return root or str(Path(cwd).resolve())


def set_trust(cwd: Path, trusted: bool) -> None:
    data = read_settings()
    projects = dict(data["projects"]) if isinstance(data.get("projects"), dict) else {}
    projects[project_key(cwd)] = "trusted" if trusted else "untrusted"
    data["projects"] = projects
    write_json(settings_path(), data)


def trust(cwd: Path) -> bool | None:
    projects = read_settings().get("projects")
    level = projects.get(project_key(cwd)) if isinstance(projects, dict) else None
    return {"trusted": True, "untrusted": False}.get(level) if isinstance(level, str) else None


def api_keys() -> dict[str, str]:
    try:
        keys = json.loads((home() / "auth.json").read_text(encoding="utf-8")).get("api_keys")
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in keys.items() if isinstance(v, str) and v} if isinstance(keys, dict) else {}
