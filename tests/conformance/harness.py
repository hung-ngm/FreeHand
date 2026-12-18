from __future__ import annotations

import contextlib
import difflib
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import uuid
from pathlib import Path
from typing import NamedTuple

from fake_providers import FakeAnthropic, FakeChat
from fakes import FakeAuth, FakeResponses, signed_in_store

ROOT = Path(__file__).resolve().parents[2]
SCENARIOS = Path(__file__).resolve().parent / "scenarios"
RUNTIME = ROOT / "src" / "freehand" / "runtime"
PROMPT = ROOT / "src" / "freehand" / "prompt.md"
BINARY = ROOT / "build" / "freehand-runtime"
EXECUTABLE = ROOT / "build" / "freehand"
USER = "conformance"
FAKES = {"anthropic": FakeAnthropic, "chat": FakeChat, "responses": FakeResponses}
CLIENT_HEADERS = frozenset({"accept-encoding", "user-agent", "x-stainless-arch", "x-stainless-async",
                            "x-stainless-helper-method", "x-stainless-lang", "x-stainless-os",
                            "x-stainless-package-version", "x-stainless-read-timeout", "x-stainless-retry-count",
                            "x-stainless-runtime", "x-stainless-runtime-version", "x-stainless-stream-helper",
                            "x-stainless-timeout"})
PYTHON_SENTENCES = {"src/run.sh": ("# Freehand runner for a session directory holding src/ (container mode): "
                                    "start once; source edits never restart it.",)}
APPROVED_SENTENCES = {
    PYTHON_SENTENCES["src/run.sh"][0]: ("# Freehand runner for a session directory holding src/ (container mode): "
                                        "start once; it is never restarted.", "maintainer, 2026-12-17"),
}

TIMES = re.compile(r'("(?:ts|t0)":\s*)-?\d[\d.eE+-]*')
DURATIONS = re.compile(r'("(?:elapsed_s|latency_s|duration_s|model_latency_s)":\s*)-?\d[\d.eE+-]*')
SOURCE_HASH = re.compile(r'("src_hash":\s*")[^"]*"')
SESSION_ID = re.compile(r'"session_id":\s*"([0-9a-f]{32})"')
MINUTES = re.compile(r"\d+\.\d min elapsed")
TOOL_SECONDS = re.compile(r"(\[exit -?\d+, )\d+\.\ds\]")
CLOCK = re.compile(r"^\d\d:\d\d:\d\d ", re.M)
USER_AGENT = re.compile(r"^(user-agent: freehand/)\S+$", re.M)
META_VERSION = re.compile(r'("version":\s*")[^"]*"')
FETCH_ACCEPT = re.compile(r"^accept: \*/\*\n", re.M)
JITTERED_WAIT = re.compile(r"(retrying in )\d+\.\d\d+s")
JITTERED_TOTAL = re.compile(r'("throttle_wait_s":\s*)\d+\.\d\d+')
TRACEBACK = re.compile(r"^Traceback \(most recent call last\):\n(?:[ \t].*\n)*", re.M)
ACP_SOCKET = re.compile(r"/tmp/freehand-acp-[^/\"]+")
ARCHIVE_ID = re.compile(r"(compaction-\d{4}-)[0-9a-f]{8}(?=\.json)")
COMPACTION_ESTIMATES = re.compile(r'("kind": "compaction", "tokens_before": )\d+(, "estimated_tokens_after": )\d+')
BLOB_HASH = re.compile(r"[0-9a-f]{64}")
SENT = re.compile(r'"sha":"[0-9a-f]{64}","bytes":\d+')
SESSION_DIR = re.compile(r"\d{8}-\d{6}-[0-9a-f]{6}")
CREATED = re.compile(r'("created":\s*")[^"]*"')
CONTEXT_OS = re.compile(r'(os: )[^"\n\\]+')
CHECK_DIR = re.compile(r"/(?:private/)?tmp/freehand-check-[^/\\\"]+")
CONTEXT_DATE = re.compile(r"(date: )\d{4}-\d\d-\d\d")
UNSEEN_SESSION = re.compile(r'(session_id: |"prompt_cache_key": ")(?:[0-9a-f]{32}|[0-9a-f-]{36})')
CHECK_VERSION = re.compile(r"^(Freehand )\S+( check: )", re.M)
DOCTOR_RUNTIME = re.compile(r"^(Freehand )\S+( doctor \()[a-z0-9]+, (?:Python|Bun) [^)]+\)", re.M)
DOCTOR_HOST = re.compile(r"^(  [✓!] (?:git|shell) +).*$|(clipboard=)[^,]*(, node=)\w+", re.M)
LOCAL_TIME = re.compile(r"\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?")
TOKEN_MINUTES = re.compile(r"(Access token: valid for )\d+( min)")
TRACE_SIZE = re.compile(r"(trace )\d+\.\d( MB)")
CHOICES = re.compile(r"(\(choose from )([^)]*)\)")
WRAPPED_ELLIPSIS = re.compile(r"\n +\.\.\.$", re.M)


class Binary(NamedTuple):
    path: Path = BINARY
    image: str | None = None

    def command(self, session: Path, tmp: Path, env: dict[str, str]) -> list[str]:
        if self.image is None:
            return [str(self.path)]
        root = str(tmp.resolve())
        with open(self.path, "rb") as elf:
            platform = {b"\x3e\x00": "linux/amd64", b"\xb7\x00": "linux/arm64"}[elf.read(20)[18:]]
        return ["docker", "run", "--rm", f"--platform={platform}", "--network=host",
                f"--user={os.getuid()}:{os.getgid()}",
                f"--volume={root}:{root}", f"--volume={self.path.resolve()}:/freehand-runtime:ro",
                f"--workdir={session}", *(f"--env={key}={value}" for key, value in env.items() if key != "PATH"),
                self.image, "/freehand-runtime"]


def names() -> list[str]:
    return sorted(path.parent.name for path in SCENARIOS.glob("*/scenario.json"))


def headless(name: str) -> bool:
    return "invocations" in json.loads((SCENARIOS / name / "scenario.json").read_text(encoding="utf-8"))


class Child:
    def __init__(self) -> None:
        self.process: subprocess.Popen | None = None
        self.released = threading.Event()

    def interrupt(self, body: dict) -> list[dict]:
        if self.process is not None:
            self.process.send_signal(signal.SIGINT)
        self.released.wait(10)
        return []


def run_headless(name: str, tmp: Path, executable: Path = EXECUTABLE) -> dict[str, str]:
    spec = json.loads((SCENARIOS / name / "scenario.json").read_text(encoding="utf-8"))
    child = Child()
    server = FAKES[spec["provider"]]([child.interrupt if entry == "interrupt" else
                                      tuple(entry) if isinstance(entry, list) else entry for entry in spec["script"]],
                                     **({"models": spec["models"]} if "models" in spec else {}))
    home, work = tmp / "home", tmp / "work"
    freehand = home / ".freehand"
    freehand.mkdir(parents=True)
    work.mkdir()
    for relative, text in spec.get("files", {}).items():
        (work / relative).write_text(text, encoding="utf-8")
    settings = json.dumps(spec.get("settings", {})).replace("{api_base}", server.url)
    (freehand / "config.json").write_text(settings + "\n", encoding="utf-8")
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "FREEHAND_HOME": str(freehand), "LOGNAME": USER,
           "USER": USER, "TZ": "UTC", **spec.get("env", {})}
    auth = FakeAuth() if "sign_in" in spec else None
    if auth:
        signed_in_store(freehand, **spec["sign_in"])
        env["FREEHAND_AUTH_BASE"] = auth.url
    command = [str(executable)]
    observed: dict[str, str] = {}
    seen: dict[str, str | None] = {}
    try:
        for n, invocation in enumerate(spec["invocations"], 1):
            sessions = sorted(path.name for path in (freehand / "sessions").glob("*")) if (
                freehand / "sessions").is_dir() else []
            argv = [arg.replace("{session}", sessions[-1] if sessions else "").replace("{python}", sys.executable)
                    for arg in invocation["argv"]]
            child.released.clear()
            child.process = subprocess.Popen(command + argv, cwd=work, env=env, stdin=subprocess.PIPE,
                                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            stdin = invocation.get("stdin", "").replace("{session}", sessions[-1] if sessions else "")
            stdin = stdin.replace("{work}", str(work))
            out, err = child.process.communicate(stdin.encode("utf-8"), timeout=120)
            child.released.set()
            observed[f"runs/{n}/exit_code"] = f"{child.process.returncode}\n"
            observed[f"runs/{n}/stdout"] = out.decode("utf-8", "backslashreplace")
            observed[f"runs/{n}/stderr"] = err.decode("utf-8", "backslashreplace")
            for path in sorted((freehand / "sessions").glob("*")) if (freehand / "sessions").is_dir() else []:
                meta = path / ".state" / "meta.json"
                found = SESSION_ID.search(meta.read_text(encoding="utf-8")) if meta.exists() else None
                seen[path.name] = found[1] if found else seen.get(path.name)
    finally:
        child.released.set()
        server.close()
        if auth:
            auth.close()
    literals = {str(tmp): "<tmp>", str(tmp.resolve()): "<tmp>", server.url.split("//", 1)[1]: "<server>",
                sys.executable: "<python>"}
    if auth:
        literals[auth.url.split("//", 1)[1]] = "<auth>"
        for n, form in enumerate(auth.forms + auth.revoked, 1):
            observed[f"auth/{n:03d}"] = json.dumps(form, indent=1, sort_keys=True) + "\n"
    ids: dict[str, str] = {}
    for name, sid in seen.items():
        path = freehand / "sessions" / name
        ids[path.name] = f"<session {len(ids) + 1}>"
        meta = path / ".state" / "meta.json"
        found = SESSION_ID.search(meta.read_text(encoding="utf-8")) if meta.exists() else None
        sid = found[1] if found else sid
        if sid:
            literals[sid] = literals[str(uuid.UUID(sid))] = f"<session_id {len(ids)}>"
        transcript = path / "transcript.json"
        if transcript.exists():
            literals[hashlib.sha256(transcript.read_bytes()).hexdigest()] = "<sha256 of transcript.json>"
    literals.update(ids)
    files = {path.relative_to(freehand).as_posix() + ("/" if path.is_dir() else ""): path
             for path in freehand.rglob("*") if path.name not in ("config.lock", "auth.lock")}
    observed["files"] = "".join(f"{SESSION_DIR.sub(lambda m: ids.get(m[0], m[0]), entry)}\n"
                                for entry in sorted(files))
    for n, (path, headers, raw) in enumerate(zip(server.paths, server.headers, server.raw_bodies), 1):
        observed[f"requests/{n:03d}"] = request(path, headers, raw, frozenset())
    for entry, path in files.items():
        if path.is_file() and entry.startswith(("sessions/", "trace/")):
            entry = SESSION_DIR.sub(lambda m: ids.get(m[0], m[0]), entry)
            if entry.startswith("trace/"):
                continue
            observed[entry] = path.read_bytes().decode("utf-8", "backslashreplace")
    for directory in sorted((freehand / "trace").glob("*")) if (freehand / "trace").is_dir() else []:
        for entry, text in traced(directory).items():
            observed[f"trace/{ids.get(directory.name, directory.name)}/{entry[6:]}"] = text
    out = {}
    for entry, text in observed.items():
        text = normalise(entry, text, literals)
        text = CREATED.sub(r'\1<created>"', SESSION_DIR.sub(lambda m: ids.get(m[0], m[0]), text))
        text = CONTEXT_DATE.sub(r"\1<date>", CONTEXT_OS.sub(r"\1<os>", text))
        if entry.startswith("runs/") or entry.endswith(".state/meta.json"):
            text = META_VERSION.sub(r'\1<version>"', text)
        if entry.startswith("requests/"):
            text = UNSEEN_SESSION.sub(r"\1<another session>", text)
        if entry.startswith("runs/"):
            text = CHECK_VERSION.sub(r"\1<version>\2", text)
            text = DOCTOR_RUNTIME.sub(r"\1<version>\2<platform>, <runtime>)", text)
            text = DOCTOR_HOST.sub(lambda m: f"{m[1]}<host>" if m[1] else f"{m[2]}<host>{m[3]}<host>", text)
            text = TOKEN_MINUTES.sub(r"\1<minutes>\2", TRACE_SIZE.sub(r"\1<size>\2", LOCAL_TIME.sub("<time>", text)))
            text = CHOICES.sub(lambda m: m[1] + m[2].replace("'", "") + ")", WRAPPED_ELLIPSIS.sub(" ...", text))
        out[ARCHIVE_ID.sub(r"\1xxxxxxxx", entry)] = text
    return out


def run(name: str, tmp: Path, binary: Binary = Binary()) -> dict[str, str]:
    scenario = SCENARIOS / name
    spec = json.loads((scenario / "scenario.json").read_text(encoding="utf-8"))
    server = FAKES[spec["provider"]]([tuple(entry) if isinstance(entry, list) else entry for entry in spec["script"]])
    auth = FakeAuth() if "sign_in" in spec else None
    env = dict(spec.get("env", {}))
    if auth:
        sign_in = dict(spec["sign_in"])
        auth.refresh_error = sign_in.pop("refresh_error", None)
        signed_in_store(tmp / "home" / ".freehand", **sign_in)
        env["FREEHAND_AUTH_BASE"] = auth.url
    try:
        session = prepare(scenario / "session", tmp, server.url)
        codes = []
        for _ in range(spec.get("runs", 1)):
            with held_elsewhere(session) if spec.get("locked") else contextlib.nullcontext():
                codes.append(start(session, tmp, env, binary))
    finally:
        server.close()
        if auth:
            auth.close()
    files = {path.relative_to(session).as_posix() + ("/" if path.is_dir() else ""): path
             for path in session.rglob("*") if path.relative_to(session).parts[0] != "src"}
    literals = {str(tmp): "<tmp>", str(tmp.resolve()): "<tmp>", server.url.split("//", 1)[1]: "<server>",
                sys.executable: "<python>"}
    if auth:
        literals[auth.url.split("//", 1)[1]] = "<auth>"
    meta = files.get(".state/meta.json")
    found = SESSION_ID.search(meta.read_text(encoding="utf-8")) if meta else None
    if found:
        literals[found[1]] = literals[str(uuid.UUID(found[1]))] = "<session_id>"
    if "transcript.json" in files:
        literals[hashlib.sha256(files["transcript.json"].read_bytes()).hexdigest()] = "<sha256 of transcript.json>"
    observed = {"exit_code": "".join(f"{code}\n" for code in codes),
                "files": "".join(f"{entry}\n" for entry in sorted(files))}
    dropped = CLIENT_HEADERS if spec["provider"] == "anthropic" else frozenset()
    for n, (path, headers, raw) in enumerate(zip(server.paths, server.headers, server.raw_bodies), 1):
        observed[f"requests/{n:03d}"] = request(path, headers, raw, dropped)
    for n, form in enumerate(auth.forms if auth else [], 1):
        observed[f"auth/{n:03d}"] = json.dumps(form, indent=1, sort_keys=True) + "\n"
    for entry, path in files.items():
        if path.is_file():
            observed[f"session/{entry}"] = path.read_bytes().decode("utf-8", "backslashreplace")
    observed.update(traced(trace_dir(session)))
    return {ARCHIVE_ID.sub(r"\1xxxxxxxx", entry): normalise(entry, text, literals) for entry, text in observed.items()}


def trace_dir(root: Path) -> Path:
    if root.parent.name == "sessions":
        return root.parent.parent / "trace" / root.name
    return root.parent / f".{root.name}.trace"


def records(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


class Reader:
    def __init__(self, directory: Path) -> None:
        self.blobs = {rec["h"]: rec["v"] for rec in records(directory / "blobs.jsonl")}
        self.requests: dict[int, dict] = {}
        last: list[str] = []
        for rec in records(directory / "requests.jsonl"):
            if rec.get("kind") == "request":
                rec["list"] = last = last[:rec["keep"]] + rec["add"]
                self.requests[rec["n"]] = rec

    def body(self, n: int) -> dict:
        rec = self.requests[n]
        items = [self.blobs[h] for h in rec["list"]]
        for i in rec.get("cache_points") or []:
            content = list(items[i]["content"])
            content[-1] = {**content[-1], "cache_control": {"type": "ephemeral"}}
            items[i] = {**items[i], "content": content}
        return {**self.blobs[rec["frame"]], rec["key"]: items}


def traced(directory: Path) -> dict[str, str]:
    if not directory.is_dir():
        return {}
    reader = Reader(directory)
    blobs = directory / "blobs.jsonl"
    labels: dict[str, str] = {}
    for line in blobs.read_text(encoding="utf-8").splitlines() if blobs.exists() else []:
        labels.setdefault(line[6:70], f"<blob {len(labels) + 1}>")
    out = {}
    for path in sorted(directory.iterdir()):
        text = path.read_bytes().decode("utf-8", "backslashreplace")
        if path.name == "requests.jsonl":
            text = "".join(rebuilt(line, reader) for line in text.splitlines(keepends=True))
        out[f"trace/{path.name}"] = BLOB_HASH.sub(lambda found: labels.get(found[0], found[0]), text)
    return out


def rebuilt(line: str, reader: Reader) -> str:
    rec = json.loads(line)
    if rec.get("kind") != "request":
        return line
    raw = json.dumps(reader.body(rec["n"])).encode("utf-8")
    if (hashlib.sha256(raw).hexdigest(), len(raw)) != (rec["sha"], rec["bytes"]):
        return line
    return SENT.sub('"sha":"<sha256 of the request>","bytes":"<its length>"', line)


def prepare(source: Path, tmp: Path, api_base: str) -> Path:
    session = tmp / "session"
    shutil.copytree(source, session)
    for path in session.rglob("*"):
        if path.is_file():
            path.write_bytes(path.read_bytes().replace(b"{api_base}", api_base.encode())
                             .replace(b"{tmp}", str(tmp).encode()))
    shutil.copyfile(PROMPT, session / "prompt.md")
    return session


@contextlib.contextmanager
def held_elsewhere(session: Path):
    state = session / ".state"
    state.mkdir(parents=True, exist_ok=True)
    (state / "session.lock").touch()
    owner = state / "session.pid"
    owner.write_text(f"{os.getpid()}\n")
    try:
        yield
    finally:
        owner.unlink()


def start(session: Path, tmp: Path, extra: dict[str, str], binary: Binary = Binary()) -> int:
    home = tmp / "home"
    home.mkdir(exist_ok=True)
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "FREEHAND_HOME": str(home / ".freehand"),
           "FREEHAND_SESSION": str(session), "LOGNAME": USER, "USER": USER, **extra}
    (session / "log").mkdir(exist_ok=True)
    (session / ".state").mkdir(exist_ok=True)
    with open(session / "log" / "stderr.log", "ab") as stderr:
        return subprocess.run(binary.command(session, tmp, env), cwd=session, env={**os.environ, **env}
                              if binary.image else env, stdout=subprocess.DEVNULL, stderr=stderr,
                              timeout=120).returncode


def request(path: str, headers: dict[str, str], raw: bytes, dropped: frozenset[str]) -> str:
    lines = [f"POST {path}"]
    for key, value in sorted((key.lower(), value) for key, value in headers.items() if key.lower() not in dropped):
        lines.append(f"{key}: {'<body length>' if key == 'content-length' and value == str(len(raw)) else value}")
    return "\n".join(lines) + "\n\n" + split_json(raw.decode("utf-8", "backslashreplace")) + "\n"


def split_json(text: str) -> str:
    out, quoted, escaped = [], False, False
    for char in text:
        out.append(char)
        if escaped:
            escaped = False
            if char == "n":
                out.append("\n")
        elif quoted:
            escaped, quoted = char == "\\", char != '"'
        elif char == '"':
            quoted = True
        elif char == ",":
            out.append("\n")
    return "".join(out)


def normalise(entry: str, text: str, literals: dict[str, str]) -> str:
    for value in sorted(literals, key=len, reverse=True):
        text = text.replace(value, literals[value])
    text = TIMES.sub(r"\1<time>", text)
    text = DURATIONS.sub(r"\1<duration>", text)
    text = SOURCE_HASH.sub(r'\1<src_hash>"', text)
    text = MINUTES.sub("<minutes> min elapsed", text)
    text = TOOL_SECONDS.sub(r"\1<seconds>s]", text)
    text = JITTERED_WAIT.sub(r"\1<jittered>s", text)
    text = JITTERED_TOTAL.sub(r"\1<jittered>", text)
    text = ARCHIVE_ID.sub(r"\1xxxxxxxx", text)
    text = ACP_SOCKET.sub("/tmp/freehand-acp-<random>", text)
    text = COMPACTION_ESTIMATES.sub(r"\1<estimate>\2<estimate>", text)
    if entry.startswith("requests/"):
        text = CHECK_DIR.sub("<check>", text)
        text = FETCH_ACCEPT.sub("", USER_AGENT.sub(r"\1<version>", text))
    if entry == "session/.state/meta.json":
        text = META_VERSION.sub(r'\1<version>"', text)
    if entry.endswith((".log", "/last_error.txt")):
        text = TRACEBACK.sub("Traceback (most recent call last):\n<frames>\n", text)
    return CLOCK.sub("<time> ", text) if entry.endswith(".log") else text


def expected(name: str) -> dict[str, str]:
    root = SCENARIOS / name / "expected"
    return {path.relative_to(root).as_posix(): path.read_bytes().decode("utf-8")
            for path in root.rglob("*") if path.is_file()}


def record(name: str, observed: dict[str, str]) -> None:
    root = SCENARIOS / name / "expected"
    shutil.rmtree(root, ignore_errors=True)
    for entry, text in observed.items():
        (root / entry).parent.mkdir(parents=True, exist_ok=True)
        (root / entry).write_bytes(text.encode("utf-8"))


def container_text() -> dict[str, str]:
    return {"src/run.sh": (RUNTIME / "run.sh").read_text(encoding="utf-8")}


def sentences(text: str) -> str:
    return "".join(f"{line}\n" for line in text.splitlines() if line.startswith("#") and not line.startswith("#!"))


def unapproved_sentences(delivered: dict[str, str]) -> str:
    want = {path: "".join(f"{APPROVED_SENTENCES.get(line, (line,))[0]}\n" for line in lines)
            for path, lines in PYTHON_SENTENCES.items()}
    return diff(want, {path: sentences(text) for path, text in delivered.items()}, ("approved", "delivered"))


def diff(want: dict[str, str], got: dict[str, str], labels: tuple[str, str] = ("expected", "actual")) -> str:
    out = []
    for entry in sorted(set(want) | set(got)):
        if want.get(entry) != got.get(entry):
            old = f"{labels[0]}/{entry}" if entry in want else "(none)"
            new = f"{labels[1]}/{entry}" if entry in got else "(none)"
            lines = list(difflib.unified_diff(want.get(entry, "").splitlines(keepends=True),
                                              got.get(entry, "").splitlines(keepends=True), old, new))
            out.extend(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                       for line in lines or [f"--- {old}\n", f"+++ {new}\n"])
    return "".join(out)
