# Rules for coding agents in this repository

Freehand itself loads this file into the first message of a session started here. Other agents that read `AGENTS.md`
do the same.

## Commands

Freehand is TypeScript on Bun, compiled into one executable:

```bash
bun install --frozen-lockfile                      # set up
bun run lint                                       # oxlint; must print nothing
bun run typecheck                                  # tsc, strict
bun run test tests/test_<name>.ts                  # targeted test file (run this while iterating)
bun run test                                       # every TypeScript test
bun run check:deps                                 # runtime .ts modules import only effect and @effect/platform-bun
bun run check:tests                                # tests/test_x.ts has it("test_y", ...) for each test_y in
                                                   # tests/test_x.py, or scripts/check-tests-exemptions.json says why
bun run build:runtime                              # build/freehand-runtime, the agent loop for containers
bun run build                                      # build/freehand, the whole command line
```

The Python tests run those two executables, so build them first:

```bash
uv sync --extra dev                                # set up
uv run pyflakes src tests .github/scripts          # lint; must print nothing
uv run pytest -q tests/conformance                 # the executables against the frozen expected outputs
uv run pytest -q tests/test_harbor.py -k <name>    # targeted test
uv run pytest -q tests/test_web_e2e.py --require-browser  # targeted real-browser test file
# Broad local core check (3 parallel shards, ~1 min); avoid single-threaded `pytest -q` (~15 min with Chrome):
uv run --no-sync python .github/scripts/ci.py parallel --shards 3 -- uv run --no-sync pytest -q --suite=core
```

While iterating locally, run `bun run lint`, `bun run typecheck` and only the directly affected test files. Leave
the full cross-OS and full browser suites to GitHub CI rather than running single-threaded `uv run pytest -q` after
every edit. Run `bun run build` again after a source change before a Python test, which runs `build/freehand`.

When changing `desktop/`, run `python3 ../.github/scripts/npm_audit.py`, `npm run test:build-deps`, and
`npm run test:updates` inside `desktop/`.

## Layout

- `src/freehand/runtime/`: the agent loop and providers (`agent.ts`, `providers.ts`, `auth.ts`).
  `bun run build:runtime` compiles it into `build/freehand-runtime`, which is copied into benchmark containers. Its
  modules import only `effect` and `@effect/platform-bun`; `bun run check:deps` enforces that.
- `src/freehand/cli.ts`: the command line. `screen.ts`, `ui.ts` and `tui.ts` are the interactive interface (OpenTUI);
  `session.ts` holds sessions and the first message's context. `bun run build` compiles all of `src/freehand/` into
  `build/freehand`.
- `src/freehand/control.ts`, `server.ts`, `web/`: the browser interface (`freehand web`). The page is plain
  JavaScript, with no build step and no dependency. `desktop/` is an Electron shell around it and holds no agent code.
- `src/freehand/mcp.ts`: the MCP client behind `freehand mcp`. Servers are reached from bash; they are never turned
  into tools of the model. `acp.ts` is `freehand acp`.
- `src/freehand/prompt.md`: the system prompt.
- `src/freehand/integrations/harbor.py`: the Harbor adapter for benchmark runs, the only Python module in `src/`.
- `tests/`: offline tests. `test_*.ts` run under Vitest; `fakes.ts` and `fake_providers.ts` script the model APIs, and
  `repl_driver.ts` drives the interactive interface. The Python tests (`test_*.py`, `conformance/`) run the compiled
  executables; `fakes.py` and `fake_providers.py` script the model APIs for them, and `pty_driver.py` drives a
  pseudo-terminal.

## Rules

- For Effect TS, use skills `effect` and `effect-program-design`, and read the Effect source in `repos/effect`.
- What the model sees (`prompt.md`, the tool descriptions in `tool_specs`, the status line, harness notes, the
  first message's context block in `session.context_block`) is not changed as part of another task. Ask first.
- Do not add a feature that decides something for the model: no plan mode, todo tool, sub-agent tool, automatic
  compaction or approval prompt.
- A change in behaviour comes with a test. Never call a real model API from a test.
- The version is `version` in the root `package.json`; `desktop/package.json` and `desktop/package-lock.json` must
  match it.
- Do not edit `CHANGELOG.md` in ordinary pull requests; maintainers update it at release time to avoid merge conflicts.
- Lines are at most 120 characters. Comments say why, not what.
- Never write credentials, tokens or the contents of `~/.freehand/auth.json` to a log, transcript or test fixture.
- Do not commit temporary debugging or reproduction artifacts (such as local `reproductions/` scripts or screenshots).
- After implementing a feature and verifying that its tests pass, commit your changes for that feature.
- Commit only your own changes; leave unrelated or pre-existing changes untouched unless explicitly asked to
  include them.
- Do not push or tag unless asked.
