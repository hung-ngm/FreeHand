# CI: fast feedback, complete checks

The normal entry point is [CI](../.github/workflows/ci.yml). It runs for every PR and every push to `main`.
The release workflows reuse it **on the release commit**, not on an unrelated green revision of `main`.

```text
change scope ──┐
quick checks ──┴─► python tests + browser + typescript + executable + delivery + release files/install + desktop
                   ─► CI result
```

## What runs

| Check | Coverage |
| --- | --- |
| Quick checks | Python lint, JavaScript and workflow syntax, CI contracts; runs once |
| Python tests | The non-browser Python tests against `build/freehand` and `build/freehand-runtime`: Linux, 3 shards |
| Browser | Chrome journeys and UI interactions, Linux × 3 shards; pages served by `build/freehand` |
| TypeScript | Lint, type-check, tests, dependency and test-name checks: Linux/macOS |
| TypeScript executable | Both executables, version and ACP SDK checks; conformance and terminal tests on macOS |
| Container delivery | The four Linux runtimes run a scenario in glibc and musl containers with no interpreters (arm64 under qemu); one Harbor task completes on each libc |
| Release files | `bun run build:release`: six executables, four Linux runtimes and `SHA256SUMS` |
| Install script | `install.sh` installs from them: Linux host, glibc/musl containers (x64, arm64), macOS |
| Desktop dependencies | Desktop dependency audit and contracts; the desktop app with the bundled `build/freehand` |
| CI result | Always runs; verifies that every applicable job succeeded and writes a readable summary |

The core and browser suites are disjoint test sets. The default `pytest -q` runs their union. CI does not retry failed
tests automatically, turn errors into warnings, or accept a missing browser. JUnit results and the 20 slowest test
phases are recorded; a test stalled for two minutes dumps thread stacks. Browser failures also retain screenshots
and bounded diagnostic state. Artifact names include
the platform and shard so that results cannot overwrite one another.

A small allowlist of root documentation and files under `docs/` takes the quick path. A source change mixed with
docs, an unknown file type, a missing diff base, or any release caller takes the full path. Renaming a source file
into documentation is still a source change. We do **not** skip the workflow with `paths-ignore`: every PR gets a
final check, including docs-only PRs.

Superseded PR runs and ordinary `main` runs are cancelled. Release callers have separate concurrency groups and are
not cancelled by ordinary CI runs. Desktop packaging relies on the shared source checks instead of running the full
suite again on all three packaging runners; native dependency and built-binary smoke checks remain in place.

## Required-check migration

Configure branch protection/rulesets to require **`CI result`**, rather than individual matrix job names. Do this
when adopting the workflow: the former `test (...)` and `ui` job names no longer exist, and platform jobs are
intentionally skipped for documentation-only PRs. Workflow files cannot change the repository's ruleset for you.

The result gate only accepts skipped platform jobs after a successful documentation-only classification. A failure,
cancellation, missing scope output or missing job result cannot pass the gate. Releases never use the docs exception.

## Reproduce locally

```sh
bun install --frozen-lockfile && bun run lint && bun run typecheck && bun run test
bun run build:runtime && bun run build            # the Python tests run these executables
uv sync --locked --extra dev
uv run pyflakes src tests .github/scripts
uv run pytest -q --suite=core --durations=20       # no Chrome needed
uv run pytest -q --suite=browser --require-browser --shard=2/3 --durations=20
uv run pytest -q tests/test_ci.py tests/test_release_workflows.py
```

All test functions and fixtures constructing a `CDPPage` request the shared `chrome_binary` fixture. Tests depending
on it are classified as browser tests automatically, including imported, renamed and nested page fixtures. A regression
test enforces this dependency so reusing a fixture cannot silently send browser work to a job without Chrome or fonts.
An explicit `browser` marker is also supported. Sharding hashes the full pytest node ID with SHA-256, not Python's
randomized `hash()`. Collection tests verify that the two suites cover every test exactly once, imported browser
fixtures stay in the browser suite, and shards cover that suite without overlap. Run the same shard number/count to
reproduce a CI failure; no parallel-test plugin is needed.

## Reading a red check

Browser jobs first restore Chrome's `.app` bundle on macOS and check that its renderer responds. An invalid browser
installation fails immediately at that step, rather than timing out once per test. Startup failures also close the
browser and its temporary profile. `--version` alone is not enough: Chrome can print its version while unable to render.

Start with the **CI result** job summary, then open the failed job's test output and artifacts. Do not infer the cause
from a red badge alone:

- A test assertion needs investigation; a passing rerun is evidence of instability, not proof of a fix.
- Browser startup or communication errors need the failure diagnostics and runner timings. Do not solve them by
  disabling assertions or endlessly increasing waits.
- A failed npm audit is a dependency issue. Do not omit build dependencies or run `npm audit fix --force` blindly.
  Accept an advisory in `.github/scripts/npm_audit.py` only after confirming that the installed code is unaffected
  (see `docs/releasing.md`).
- A green shared CI followed by a red publishing job is a **release** failure. Linux deb packaging requires valid
  package homepage and maintainer metadata. Rerunning the test suite does not fix it.

Compare actual job and queue timings after rollout before promising a wall-clock target. The workflow reduces
repeated work and splits browser tests; runner availability and the slowest shard still determine elapsed time.
