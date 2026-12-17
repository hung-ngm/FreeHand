from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))

from fakes import FakeResponses, call, say

TEST = """#!/bin/sh
if [ "$(cat /app/hello.txt)" = hello ]; then echo 1; else echo 0; fi > /logs/verifier/reward.txt
"""
COMPOSE = """services:
  main:
    extra_hosts:
      - "host.docker.internal:host-gateway"
"""


def task(directory: Path, image: str) -> Path:
    (directory / "environment").mkdir(parents=True)
    (directory / "tests").mkdir()
    (directory / "instruction.md").write_text("Create hello.txt containing hello.\n")
    (directory / "task.toml").write_text('schema_version = "1.4"\n\n[metadata]\n\n[verifier]\ntimeout_sec = 300.0\n\n'
                                         '[agent]\ntimeout_sec = 300.0\n\n[environment]\nbuild_timeout_sec = 300.0\n')
    (directory / "environment" / "Dockerfile").write_text(f"FROM {image}\nWORKDIR /app\n")
    (directory / "environment" / "docker-compose.yaml").write_text(COMPOSE)
    (directory / "tests" / "test.sh").write_text(TEST)
    (directory / "tests" / "test.sh").chmod(0o755)
    return directory


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True, help="the task image: no Python, Node or Bun")
    parser.add_argument("--runtime-dir", type=Path, default=ROOT / "build" / "runtime")
    parser.add_argument("--jobs-dir", type=Path, default=None)
    args = parser.parse_args()
    server = FakeResponses([[call("bash", 1, command="printf hello > hello.txt")], [say("Created hello.txt.")]],
                           host="0.0.0.0")
    port = server.url.rsplit(":", 1)[1]
    with tempfile.TemporaryDirectory() as scratch:
        jobs = args.jobs_dir or Path(scratch) / "jobs"
        done = subprocess.run(["harbor", "run", "-y", "-p", str(task(Path(scratch) / "hello", args.image)),
                               "-a", "freehand.integrations.harbor:FreehandAgent", "-m", "fake", "-o", str(jobs),
                               "--ak", f"api_base=http://host.docker.internal:{port}/v1",
                               "--ak", f"runtime_dir={args.runtime_dir.resolve()}", "--ak", "api_key_env=FAKE_KEY"])
        server.close()
        trials = [json.loads(p.read_text()) for p in jobs.glob("*/*/result.json")]
        harness = [p for p in jobs.glob("*/*/agent/harness")]
        print(json.dumps({"exit": done.returncode, "requests": len(server.requests),
                          "rewards": [(t.get("verifier_result") or {}).get("rewards") for t in trials],
                          "exceptions": [t.get("exception_info") for t in trials]}, indent=1))
        if not harness:
            print("no harness directory was downloaded")
            return 1
        session = harness[0]
        meta = json.loads((session / ".state" / "meta.json").read_text())
        source = sorted(p.name for p in (session / "src").iterdir())
        print(json.dumps({"src": source, "status": meta.get("status"), "model_calls": meta.get("model_calls")}))
        ok = (done.returncode == 0 and len(trials) == 1 and not trials[0].get("exception_info")
              and (trials[0].get("verifier_result") or {}).get("rewards") == {"reward": 1.0}
              and source == ["freehand-runtime", "run.sh"] and meta.get("status") == "done"
              and len(server.requests) == 2)
    print("harbor task completed" if ok else "harbor task failed")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
