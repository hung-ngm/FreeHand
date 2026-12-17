# Milestone 1 gate (ticket 22)

The record of running every Verify item of ticket 22 in `IMPLEMENTATION_PLAN.md`. Run on 2026-12-17 on branch
`effect-ts-port/22-milestone-1-gate` (base `94733d5`), Linux x86_64, Bun 1.4.4. The Python runtime reports version
0.1.5 and the binary 0.2.0.

Result: all six items pass. The first run failed `check:tests`; ticket 22a fixed it, and the rerun below passes.

| Verify item | Result |
|---|---|
| `bun run check:tests` reports every runtime test file as ported | passes after ticket 22a |
| Conformance passes with `--impl=binary` and `--impl=compare` | passes |
| The first request is byte-identical for each provider | passes, with the header differences below |
| `bun run check:deps` | passes |
| The glibc and musl binaries each complete a Harbor task with no interpreter | passes |
| The Python core suite still passes | passes |

## check:tests

`bun run check:tests` exits 0 and prints `Files in scope: 25, not yet ported: 133, tests matched: 200, exempt: 86,
missing: 0`. The 25 files it checks have no missing names. But 7 of the 133 files it lists as not yet ported hold tests
that exercise only the runtime: they call `Agent`, `providers` or `auth` with fake providers and touch no session,
server or command-line module. Most other tests in those files belong to later tickets, so the files were never
ported. Nobody ported these runtime tests either:

| File | Runtime-only tests |
|---|---|
| `tests/test_provider_http.py` | 6 of 7 (user agent on provider, model-list and sign-in requests; Mistral schema) |
| `tests/test_service_tier.py` | 4 of 8 (`service_tier` in the Responses body and on the wire, no retry on rejection) |
| `tests/test_tool_descriptions.py` | 2 of 3 (tool specs across all providers and the progress toggle) |
| `tests/test_key_stays_with_its_service.py` | 2 of 12 (no OpenAI key sent to another Chat address) |
| `tests/test_model_efforts.py` | 1 of 13 (Claude turns thinking off for effort `none`) |
| `tests/test_trust.py` | 2 of 10 (the bash tool's parameters; unknown sandbox arguments are ignored) |
| `tests/test_stop_under_lock.py` | 1 of 7 (`submit` tidies a stopped turn before it releases the lock) |

To find them, every unported file that imports `freehand.runtime` was parsed. A test counts as runtime-only when it
names a runtime module and none of `cli`, `session`, `server`, `ui`, `control`, the web API client or the workbench.
Each hit was then read by hand. Copilot tests (ticket 31) and tests that go through the server or interface were left
out. Ticket 22a lists the tests by name.

### Rerun after ticket 22a

Rerun on branch `effect-ts-port/22a-runtime-tests`. `bun run check:tests` exits 0 and prints `Files in scope: 33,
not yet ported: 125, tests matched: 231, exempt: 121, missing: 0`. The same search was run on the 122 unported files
outside `tests/conformance`. Every test it still flags is one the first run had already read and left out:

| File | Tests flagged | Why it is not a runtime test |
|---|---|---|
| `tests/test_copilot.py`, `tests/test_copilot_sdk_contract.py` | 18, 1 | Copilot, ticket 31 |
| `tests/test_packaging.py` | 1 | release version checks across `package.json` and `desktop/` |
| `tests/test_progress_settings.py` | 1 | the browser settings API |
| `tests/test_signin_refresh_during_discovery.py` | 1 | the browser's model picker |
| `tests/test_web_polish.py` | 1 | a real-browser page |

Reading the files by hand found what the search had missed. `tests/test_upstream_faults.py` is runtime-only: the
search flagged 4 of its 6 tests, and the first run left the file out. Five tests in
`tests/test_key_stays_with_its_service.py` and two in `tests/test_stop_under_lock.py` use the session module only to
create the session directory. Ticket 22a ported all of them. A wider search then found no other candidate: it looked
for tests that use a fake provider, `make_session` or `Agent` and name no interface module. Its only hits were ACP
tests (ticket 30) and real-browser tests.

## Conformance

All 24 scenarios plus the interrupt fixtures and the model-visible check, 35 tests per mode:

| Command | Result |
|---|---|
| `bun run build:runtime && uv run pytest -q tests/conformance --impl=binary` | 35 passed, 0 skipped |
| `uv run pytest -q tests/conformance --impl=compare` | 35 passed, 0 skipped |
| `uv run pytest -q tests/conformance --impl=python` | 35 passed, 0 skipped |

## First request per provider

The runtime has four providers (`PROVIDERS` in `providers.py`): Responses, Chat, Anthropic and Copilot. Copilot runs
through the Copilot SDK adapter and is ported in ticket 31, so the milestone covers the first three. The harness
writes each request's raw body to `requests/NNN`, adding a line break after each comma outside strings. That keeps the
body exactly. Compare mode checks every request of every scenario that way:

| Provider | Scenarios with requests compared |
|---|---|
| Anthropic | `anthropic_progress_reminder`, `anthropic_two_tool_calls`, `anthropic_view_image` |
| Chat | all 11 `chat_*` scenarios |
| Responses | `responses_two_tool_calls`, `responses_overflow_compaction`, both resume and both transcript edits |
| Responses (ChatGPT sign-in) | `responses_sign_in_refresh` |

For a direct check, a scratch script ran each implementation once and took the raw bytes of the first request.
It replaced the temporary directory and the random session id (also sent as `prompt_cache_key`) with placeholders and
compared the bytes:

| Scenario | Path | Body bytes | sha256 (both) | Identical |
|---|---|---|---|---|
| `chat_text_only` | `/chat/completions` | 3086 | `4315601adcbf06e3...` | yes |
| `anthropic_two_tool_calls` | `/v1/messages?beta=true` | 3140 | `28ebf15a6083c245...` | yes |
| `responses_two_tool_calls` | `/responses` | 3252 | `5b2e88457c291544...` | yes |
| `responses_sign_in_refresh` | `/responses` | 3220 | `fcadd57b2e534e0c...` | yes |

Headers are the same apart from three known differences, which the harness masks:

- `user-agent` carries each implementation's version (`freehand/0.1.5` and `freehand/0.2.0`). The version rule in
  `AGENTS.md` keeps Python's number until the Python harness is removed.
- Bun's fetch adds `accept: */*` to Chat and Responses requests (ticket 05).
- Anthropic: Python sends the vendor SDK's `user-agent: Anthropic/Python 1.13.0` and twelve `x-stainless-*` headers.
  The binary sends `user-agent: freehand/0.2.0` and none of those. The SPEC moves Anthropic from the SDK to plain HTTP
  (ticket 12).

Not compared here: the Responses WebSocket frame. The runtime only uses the WebSocket when an interface sets
`agent.steerable`, so a standalone runtime started on a session directory never sends one, and no scenario can
compare it. The frame is checked against fixed expectations in `tests/test_steering.ts` and `tests/test_transport.ts`.
A byte comparison between implementations is now in ticket 25's Verify list. The Anthropic body on Vertex AI is
checked by `tests/test_vertex.ts`, not by a scenario.

## check:deps

`bun run check:deps` exits 0 and prints nothing.

## Harbor tasks

Built with `bun run build:runtimes` (Linux x64 and arm64 for glibc and musl, macOS arm64 and x64). Then run:
`uv run --no-project --python 3.12 --with harbor==0.28.0 --with-editable . python .github/scripts/harbor_task.py
--image <image>`:

| Image | libc | Interpreters found | Result |
|---|---|---|---|
| `debian:bookworm-slim` | glibc | none of python3, python, node, bun | reward 1.0, exit 0, 2 model calls |
| `freehand-task:musl` (alpine 3.22, bash, libstdc++, libgcc) | musl | none | reward 1.0, exit 0, 2 model calls |

In both runs the session's `src/` held only `freehand-runtime` and `run.sh`. The CI job `Container delivery` runs the
same tasks on this branch, and also runs the text-only scenario with each Linux binary in its minimal container.

## Python core suite

The branch edits only the plan and this file, so the suite runs unchanged. CI run
[50003419848](https://github.com/hung-ngm/FreeHand/actions/runs/50003419848) at `e60a993`:
`Core (ubuntu-latest, Python 3.10)` and `Core (ubuntu-latest, Python 3.14)` both succeeded. In the same run,
`Container delivery` succeeded: it ran the text-only scenario with each Linux binary in its minimal container, and
both Harbor tasks. Locally, `tests/test_acp_mcp.py::test_stdio_processes_are_reaped_and_owner_cannot_be_stolen`
fails in this container on the base too, so CI is the judge.
