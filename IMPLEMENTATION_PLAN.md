# Implementation plan: port the FreeHand harness to TypeScript on Effect

This plan breaks `SPEC.md` into 34 tickets. Each ticket is a vertical slice: it makes one observable behaviour work
end to end, with its tests, and can be verified on its own. Read `SPEC.md` and `docs/adr/0001` to `0004` first.

## How to use this plan

- Work the **frontier**: any ticket whose blockers are all done. The dependency graph is at the end.
- One ticket is sized for one fresh context window. Do not start a second ticket in the same session.
- A ticket is done only when every item under **Verify** passes. Tick the box in this file in the same commit.
- If a ticket turns out to be wrong or too large, change this plan in its own commit before changing code.

## Rules for every ticket

These apply to all tickets and are not repeated in them.

1. **Read before writing.** Read the Python original in full. For every Effect API you use, read its source and
   tests under `repos/effect` (start with `repos/effect/LLMS.md`) and use the `effect` and `effect-program-design`
   skills. Effect v4 differs from v3; do not write Effect code from memory.
2. **Same path, same shape.** A Python module becomes one TypeScript module beside it, with the same top-level
   function and class names. Do not split or redesign modules. Leave the Python file in place and working.
3. **Translate the tests with the code.** Each Python test file that covers the module becomes a TypeScript test
   file with the same name and the same test names. Use the test clock for anything that waits; no test sleeps.
   Never call a real model service.
4. **Nothing the model sees changes.** The system prompt, tool descriptions, status line, harness notes and context
   block stay byte-identical. If a ticket seems to need a change there, stop and ask the maintainer.
5. **Runtime dependency rule.** Modules under the runtime import only `effect` and Effect's Bun platform package.
6. **No behaviour change.** A difference from the Python harness is a bug. Do not fix Python bugs in passing; note
   them in the ticket's commit message instead.
7. **Errors are tagged types** in function signatures. Cancellation is fiber interruption. Background work is
   forked in a scope. Pure data transformation is plain TypeScript without Effect.
8. **House rules still apply:** lines at most 120 characters, comments say why, no credentials in logs or fixtures,
   no debugging artifacts committed, commit after each verified ticket.

## Standard verification

Ticket 01 creates these commands. From ticket 05 on, every ticket's **Verify** section implicitly begins with them:

| Command | Must show |
|---|---|
| `bun run lint` | no output |
| `bun run typecheck` | no errors |
| `bun run test <the ticket's test files>` | all pass |
| `bun run check:deps` | the runtime imports only Effect and its Bun platform package |
| `bun run check:tests` | no test name missing for any module already ported |
| `uv run pyflakes src tests .github/scripts` | no output |

Conformance scenarios are run with `uv run pytest -q tests/conformance -k <scenario> --impl=binary` after
`bun run build:runtime`. "Passes conformance" in a ticket means that command passes for the scenarios it names, and
that the same scenarios still pass with `--impl=python`.

---

## Phase 0: foundations

### 01: TypeScript project, commands and CI

- [ ] Done

**Delivers:** a contributor can lint, type-check, test and compile a trivial TypeScript program in this repository,
locally and in CI, with the same commands every later ticket uses.

**Blocked by:** none.

**Instructions**

1. Add a root package manifest for a Bun project, with `effect` and Effect's Bun platform package pinned to the 4.2
   line that `repos/effect` is checked out at, and Effect's Vitest integration as a development dependency.
2. Configure strict TypeScript for sources under the existing source tree and tests under the existing test tree,
   so `.ts` files sit beside `.py` files.
3. Add the scripts in the table above, plus `build:runtime` and `build`, which compile with Bun to single
   executables. For now both compile a placeholder entry that prints the version.
4. Implement `check:deps`: fail if any module under the runtime imports a package other than the two allowed.
5. Set the version to 0.2.0 in the root manifest and add a check that the desktop manifest and lock file match it.
   Leave the two Python version constants alone until ticket 34.
6. Add a CI job on this branch that runs lint, type-check, tests and both builds on Linux and macOS. Keep every
   existing Python job running.
7. Add the TypeScript commands to the contributor instructions, beside the Python ones.

**Verify**

- [x] All six standard commands run and pass on a clean checkout after `bun install`.
- [x] `bun run build:runtime` produces one executable, and running it prints `0.2.0`.
- [x] Adding a forbidden import to a file under the runtime makes `bun run check:deps` fail; removing it passes.
- [ ] The existing Python core suite still passes:
      `uv run --no-sync python .github/scripts/ci.py parallel --shards 3 -- uv run --no-sync pytest -q --suite=core`.
- [ ] CI is green on the pushed branch.

### 02: Conformance harness at the session-directory seam

- [x] Done

**Delivers:** one Python test harness that runs a scenario against either implementation and compares what a model
service received and what was left in the session directory. It passes against the Python runtime today.

**Blocked by:** none (Python only; can run in parallel with 01).

**Instructions**

1. Create a conformance test package in Python. A scenario is: a prepared session directory, a script for the fake
   provider server, and expectations.
2. The harness starts the existing scripted fake provider, points the runtime's API base at it, runs the runtime as
   a process on the session directory, and collects: every request (path, headers, body), the exit code, and the
   session directory's files.
3. Add an `--impl` option with values `python` (run the Python runtime as the container does) and `binary` (run the
   executable from `build:runtime`). Skip `binary` with a clear message when the executable is missing.
4. Add a normaliser for values that legitimately differ between runs: timestamps, durations, random identifiers,
   temporary paths, the runtime source hash, and the FreeHand version (the user agent `freehand/<version>` and the
   `"version"` in `.state/meta.json`), which differs between the implementations until ticket 34: the Python
   runtime reports 0.1.5 and the binary 0.2.0. A request header `accept: */*` is dropped before comparing: Bun's
   `fetch`, under Effect's HTTP client, adds it to every request and cannot leave it out, and the Python runtime
   never sends one. Everything else is compared exactly.
5. Add a comparison mode that runs a scenario against both implementations and diffs requests and files.
6. Write the first scenario: one turn, text reply, no tool calls, Chat Completions provider.

**Verify**

- [x] `uv run pytest -q tests/conformance --impl=python` passes.
- [x] `uv run pytest -q tests/conformance --impl=binary` reports a skip, not an error, with no executable built.
- [x] Changing one byte of the expected request body makes the scenario fail with a readable diff.
- [x] Running the scenario twice produces identical normalised output.
- [x] `uv run pyflakes src tests .github/scripts` prints nothing.

### 03: Test-name parity check

- [x] Done

**Delivers:** `bun run check:tests` tells a contributor exactly which Python tests have no TypeScript counterpart for
every module that has been ported.

**Blocked by:** 01.

**Instructions**

1. Collect test names from each Python test file and from the TypeScript test file of the same name.
2. A Python test file is in scope once its TypeScript twin exists. For files in scope, fail on any missing name.
3. Support an explicit, reviewed list of exemptions with a reason for each (for example a test of a
   Python-only detail). Keep the list in one file.
4. Print a summary: files in scope, files not yet ported, tests matched, tests exempt.

**Verify**

- [x] With no TypeScript tests yet, the command passes and reports every file as not yet ported.
- [x] Adding a TypeScript twin with one test missing makes it fail and name the missing test.
- [x] Adding that test to the exemption list with a reason makes it pass and shows it as exempt.

### 04: Spike: terminal interface inside a compiled executable

- [x] Done

**Delivers:** a recorded answer to "can Effect's UI layer with its OpenTUI host be compiled into one Bun executable
on all six targets?", which decides how ticket 31 is built. This is a throwaway prototype; no product code lands.

**Blocked by:** 01.

**Instructions**

1. Read Effect's UI package and its OpenTUI host under `repos/effect`, including their tests.
2. Build the smallest program that draws a bordered box, takes a line of input and echoes it, and exits on a key.
3. Compile it with Bun for Linux x64 and arm64 (glibc and musl) and macOS arm64 and x64.
4. Run each binary on a machine or container with no Bun, Node or Python installed.
5. Record the result as a short ADR: which targets work, binary size, and the decision (Effect UI with OpenTUI, or
   rendering directly on Effect's terminal module). Delete the prototype.

**Verify**

- [x] The ADR exists, states the result per target, and names the approach ticket 31 will use.
- [x] No prototype code remains in the tree.

---

## Phase 1: the runtime (milestone 1)

### 05: Tracer bullet: one text-only turn through the compiled runtime

- [x] Done

**Delivers:** the compiled runtime binary, started on a session directory, loads the configuration, prompt and task,
sends one Chat Completions request, reads the streamed reply, writes the transcript, journal, state and result, and
exits 0. Its request is byte-identical to the Python runtime's.

**Blocked by:** 01, 02.

**Instructions**

1. Port the entry point and the smallest path through the agent loop: defaults, configuration and prompt loading,
   building the first user message, one model call, saving the transcript and state, writing the result.
2. Port only the Chat Completions provider's request building and stream reading, on Effect's HTTP client.
3. Port the server-sent-events reader as a stream.
4. Make JSON output byte-compatible with Python's: key order, separators, non-ASCII escaping and trailing newline
   must match what the Python runtime writes. Put this in one helper and test it against captured Python output.
5. Stub what later tickets own (tools, retries, sign-in, other providers) so that reaching them fails loudly.
6. Point `build:runtime` at the real entry point.

**Verify**

- [x] Passes conformance: the text-only Chat Completions scenario, with `--impl=binary` and in comparison mode.
- [x] The first request body and headers are byte-identical between the two implementations.
- [x] The transcript written by the binary is byte-identical to Python's after normalisation.
- [x] The JSON helper's test passes against captured Python output containing non-ASCII text and nested objects.

### 06: The bash tool and the tool loop

- [x] Done

**Delivers:** the model can call the bash tool repeatedly within a turn; commands run in the session's working
directory, long output is truncated in the middle with the full output saved to a file, a failing tool call is
returned to the model as a result, and the status line is appended as today.

**Blocked by:** 05.

**Instructions**

1. Port the tool specifications exactly; they are model-visible text.
2. Port command execution on Effect's child-process API: process group, environment from the shell-environment
   module, exit code, combined output, timeout.
3. Port middle truncation, the output file path scheme and the status line.
4. Port argument validation and the "tool call failed" result.
5. Port the loop: digest the reply, run each call, append results, call the model again until it stops.

**Verify**

- [x] Passes conformance: a turn with two tool calls; a command that fails; a command whose output exceeds the
      limit (compare the truncated result and the saved output file).
- [x] The tool specification JSON in the request is byte-identical to Python's.
- [x] The status line text is byte-identical to Python's for the same state.

### 07: Interrupting a turn

- [x] Done

**Delivers:** interrupting stops the model call (before headers, or mid-stream) and kills the running command and
its process group, and the turn ends as "interrupted" with the same journal entries and transcript as today.

**Blocked by:** 06.

**Instructions**

1. Run each turn in a fiber. Make the request, its stream and the child process scoped resources of that fiber.
2. Implement the interrupt entry point as interruption of that fiber. Do not port the socket tracker, the abort
   callback or the cancel checks.
3. Preserve what happens after an interrupt: open tool calls are paired with the "interrupted" result text, the
   transcript is saved, and the next turn can start.
4. Preserve the rule that a transport error caused by an interrupt is reported as an interrupt, not as a failure.

**Verify**

- [x] Translated tests pass for: interrupt before response headers, interrupt mid-stream, interrupt during a
      running command (the whole process group is gone).
- [x] After each, the saved transcript equals the Python fixture for the same case.
- [x] No test uses a real sleep; all use the test clock.

Note: the standalone runtime has no external interrupt signal, so these are verified by translated tests here and
at the process level in ticket 23 through headless mode. An interrupt during a backoff wait is verified in ticket 08,
which ports the backoff; until then no model call waits.

### 08: Retry and failure policy

- [x] Done

**Delivers:** a failed model call is retried or reported exactly as today for every class of failure, with the same
waits, the same limits and the same message to the person.

**Blocked by:** 05.

**Instructions**

1. Turn each exception class involved into a tagged error: model error, HTTP status error, stream failure, stream
   interrupted, network error.
2. Write the policy as one schedule per class, composed in one place. Preserve: retryable statuses, the
   non-retryable codes, honouring a server-provided delay, the retry limit, the single retry for an unreadable
   response, and unbounded connection retries with capped exponential backoff.
3. Port the "gave up" text, the failure text and the connection-problem wording exactly.
4. Port the backoff notification so the journal and observer events are unchanged.

**Verify**

- [x] Translated failure tests pass, each driven by the test clock.
- [x] Passes conformance: HTTP 429 with a server delay; HTTP 500 then success; a non-retryable code; a dropped
      connection then success; an unreadable response twice.
- [x] For each, the number of requests and the journal's retry entries match Python's.
- [x] Interrupting during a backoff wait ends the turn as interrupted with no further request, and an interrupt
      wins over a stream failure that arrives with it (`test_retry.py`: `test_cancel_interrupts_the_network_wait`,
      `test_cancellation_takes_precedence_over_a_concurrent_stream_failure`).

### 09: Stall timeout

- [x] Done

**Delivers:** a stream that sends only keep-alives is cut after the stall limit and handled as a timeout, exactly as
today; a service-reported failure during the stall is kept as that failure.

**Blocked by:** 08.

**Instructions**

1. Express the stall limit as a timeout on the stream of reply data with ping and keep-alive events filtered out.
2. Preserve the response timeout and the rule for which error wins when both a stall and a service failure occur.
3. Do not port the watchdog thread.

**Verify**

- [x] Translated tests pass using the test clock: keep-alives only; data resumes just before the limit; a service
      failure arrives after the limit.
- [x] Passes conformance: a keep-alive-only stream with a short configured limit.

### 10: Responses provider over HTTP

- [x] Done

**Delivers:** sessions using the OpenAI Responses API work: request body, streamed events, reasoning items, usage.

**Blocked by:** 06.

**Instructions**

1. Port the Responses provider's message builders, request body, stream reader, digest and usage handling.
2. Port reasoning-item handling and stripping.

**Verify**

- [x] Passes conformance: a turn with tool calls on the Responses provider, in comparison mode.
- [x] Translated provider tests for Responses pass.

### 11: WebSocket transport and steering

- [x] Done

**Delivers:** Responses calls can run over a WebSocket, and a message typed during a call is delivered into it.

**Blocked by:** 10.

**Instructions**

1. Port the WebSocket client on Effect's socket module: handshake, framing, ping and pong, close.
2. Port the Responses WebSocket send path and the steering hook.
3. Port the inbox rules: text-only messages may steer; a message must not overtake an image waiting for the next
   call; steered messages are journalled where they went in.

**Verify**

- [x] Translated steering and WebSocket tests pass against the existing fake WebSocket server.
- [x] Handshake failure and unexpected close produce the same tagged errors and messages as today.

### 12: Anthropic provider on plain HTTP

- [x] Done

**Delivers:** sessions using Anthropic models work without the vendor SDK: same request body, cache points, system
prompt placement, streamed events and usage.

**Blocked by:** 06.

**Instructions**

1. Capture the exact requests the Python provider sends through the vendor SDK for the existing fake server
   scenarios; these are the fixtures.
2. Port the provider on Effect's HTTP client and the server-sent-events stream from ticket 05.
3. Port cache point placement, joined tool results, the sendable filter, system prompt handling per model, and
   deployment name resolution.
4. Reproduce the headers the SDK sent that the service or compatible endpoints depend on.

**Verify**

- [x] Passes conformance: a turn with tool calls on the Anthropic provider, in comparison mode; body identical,
      and headers identical apart from an explicit, reviewed list of SDK-identifying headers.
- [x] Translated Anthropic, Bedrock and Azure tests pass, including the Anthropic half of
      `test_cancel_cuts_urllib_and_anthropic_during_ttft_before_headers_arrive` (ticket 07 ported its Chat half).

### 13: Sign-in and credentials

- [x] Done

**Delivers:** the runtime finds an API key or saved sign-in as today, refreshes an expired sign-in once and retries,
and reports "sign in needed" with the same message.

**Blocked by:** 08.

**Instructions**

1. Port the sign-in module: home directory, saved credentials file and its lock, key lookup per provider, token
   refresh.
2. Define the Google credential source as a service interface in the runtime; its implementation, which needs the
   vendor library, lands above the runtime in ticket 27. In the runtime binary it reports "not available".
3. Port the one-refresh-then-retry rule on an authorisation failure.
4. Never log or journal a credential. Add a test that scans the journal and logs of a run for the fake token.

**Verify**

- [x] Translated sign-in tests pass, including concurrent refresh under the file lock.
- [x] Passes conformance: an authorisation failure, one refresh, then success.
- [x] The credential-leak test passes.

### 14: Edited transcript, configuration reload and harness notes

- [x] Done

**Delivers:** an edit to the transcript file is adopted before the next call and reverted with the error shown if the
service rejects it; invalid configuration produces a harness note instead of a crash; tool-call pairs are repaired.

**Blocked by:** 06.

**Instructions**

1. Port transcript hashing, edit detection, loading, and the last-good copy.
2. Port the revert path when the service rejects an edited transcript.
3. Port configuration and prompt reload and every harness note's exact text.
4. Port tool-pair repair and refusal handling.

**Verify**

- [x] Passes conformance: an accepted edit; a rejected edit that is reverted; invalid configuration JSON.
- [x] Every harness note string is byte-identical to Python's (compare against strings extracted from the original).

### 15: Resume, state and crash recording

- [x] Done

**Delivers:** a session resumes after a restart, the session lock prevents two runs on one directory, and a crash is
recorded with the error status. A session written by either implementation resumes in the other.

**Blocked by:** 06.

**Instructions**

1. Port state loading and saving, counters, the session lock and the "busy" error.
2. Port crash handling: last error file, status, exit code 1.
3. Add cross-implementation scenarios to the conformance harness: start in one implementation, resume in the other.

**Verify**

- [x] Passes conformance: resume Python to binary; resume binary to Python; a second run on a locked directory; a
      forced crash.
- [x] The state file written by the binary is accepted unchanged by the Python runtime.
- [x] The resumed-edit half of `test_api_rejected_transcript_edit_restores_last_accepted_context` passes (ticket 14
      ported its same-run half).

### 16: Switching provider mid-session

- [x] Done

**Delivers:** a session can change provider and the transcript is converted between formats as today.

**Blocked by:** 10, 12.

**Instructions**

1. Port the conversion functions between the three transcript formats as plain TypeScript.
2. Port the switch path in the agent.

**Verify**

- [x] Translated conversion tests pass.
- [x] A property test converts generated transcripts there and back and compares with Python's output captured for
      the same inputs.

### 17: Images in the runtime

- [x] Done

**Delivers:** image parts are sent, viewed, counted and stripped as today, and an image the service rejects is
recovered from.

**Blocked by:** 06, 12.

**Instructions**

1. Port image part construction, type detection, size reading, payload handling and materialising from files.
2. Port image stripping and the recovery path on an image-input error.

**Verify**

- [x] Translated image, image-recovery and image-storage tests pass.
- [x] Passes conformance: a turn that views an image; a service that rejects the image.

### 18: Compaction on context overflow

- [x] Done

**Delivers:** when the service reports a context overflow, the runtime compacts as today and the turn continues.

**Blocked by:** 08, 14.

**Instructions**

1. Port the compaction module and its overflow detection.
2. Port the compaction event and the agent's compaction entry point.

**Verify**

- [x] Translated compaction and context-window tests pass.
- [x] Passes conformance: an overflow error followed by a successful compacted request, in comparison mode.

### 19: Call trace, usage accounting and progress

- [x] Done

**Delivers:** every request, outcome and context edit is traced in the same place and format; token usage and cost
are accounted as today; progress events are emitted as today.

**Blocked by:** 06.

**Instructions**

1. Port the call trace module, keeping its location outside the session tree.
2. Port pricing lookup, usage accounting and token estimation.
3. Port the progress module and the observer events.

**Verify**

- [x] Translated call-trace tests pass.
- [x] Passes conformance: the trace files of a multi-call turn match Python's after normalisation.
- [x] Cost and token counters in the state file match Python's for the same scripted usage.
- [x] The resume scenarios pass without `fresh_trace`: request numbers continue across runs, as in Python.

### 20: Container delivery and the Harbor adapter

- [x] Done

**Delivers:** a benchmark operator runs a Harbor task with the compiled runtime in a container that has no Python,
Node or Bun, on glibc and on musl.

**Blocked by:** 06.

**Instructions**

1. Build the runtime binary for Linux x64 and arm64, each for glibc and musl, and macOS arm64 and x64.
2. Change the runner script to start the binary.
3. Change the Harbor adapter to detect the container's architecture and libc, upload the matching binary instead of
   the source directory, and keep its import path and options. Keep it a single standalone Python file.
4. List every model-visible sentence that describes the runtime source being present in the session, with proposed
   replacement wording. Do not change them; hand the list to ticket 21.

**Verify**

- [x] Each Linux binary runs the text-only scenario inside a minimal container of its libc with no interpreters.
- [x] One Harbor task completes with the glibc binary and one with the musl binary, using fake providers.
- [x] The adapter's existing tests pass.

### 21: Maintainer review of model-visible sentences about the runtime source

- [x] Done

**Delivers:** every sentence the model sees that described the Python runtime source is accurate for the binary, each
approved by the maintainer.

**Blocked by:** 20. Needs the maintainer.

**Instructions**

1. Present the list from ticket 20: current sentence, where the model sees it, proposed sentence.
2. Apply only the sentences the maintainer approves, one commit each.
3. Record the approved differences as the only permitted exceptions in the byte-identity conformance check.

**Verify**

- [x] Every changed sentence has a recorded approval.
- [x] The byte-identity check passes with exactly those exceptions and fails if any other model-visible text differs.

### 22: Milestone 1 gate

- [x] Done

**Delivers:** proof that the runtime port is complete, so work above the runtime may begin.

**Blocked by:** 07, 09, 11, 13, 15, 16, 17, 18, 19, 21, 22a.

**Instructions**

1. Run everything below. Fix nothing here; open a ticket in this plan for each failure and block this one on it.

**Verify**

- [x] `bun run check:tests` reports every runtime test file as ported with no missing names.
- [x] `uv run pytest -q tests/conformance --impl=binary` passes in full, and in comparison mode.
- [x] For each provider, the first request is byte-identical between implementations.
- [x] `bun run check:deps` passes.
- [x] The glibc and musl binaries each complete a Harbor task in an interpreter-free container.
- [x] The Python core suite still passes unchanged.

### 22a: Runtime tests left in test files that also test later modules

- [x] Done

**Delivers:** every Python test of runtime behaviour has its TypeScript twin, so `bun run check:tests` reports every
runtime test file as ported. Found by the ticket 22 gate: these files were never ported because most of their tests
drive the session, server or command line, but the tests below exercise only the runtime.

**Blocked by:** 21.

**Instructions**

1. Create the TypeScript twin of each file below and port the listed tests:
   - `tests/test_provider_http.py`: `test_provider_http_user_agent_passes_gateway_check`,
     `test_post_user_agent_preserves_explicit_headers_and_uses_running_version`,
     `test_post_user_agent_does_not_hide_unrelated_forbidden_errors`,
     `test_mistral_hosted_deepseek_passes_strict_schema_and_tool_round_trip`,
     `test_model_list_and_sign_in_requests_pass_the_gateway_check`,
     `test_standalone_auth_requests_pass_the_gateway_check` (Python sends a bare `freehand` there because the copied
     runtime cannot read its package version; the TypeScript runtime has the version built in and sends it).
   - `tests/test_service_tier.py`: `test_responses_tier_is_explicit_and_independent`,
     `test_other_providers_do_not_take_the_responses_tier`, `test_tier_reaches_the_wire_with_either_credential`,
     `test_rejected_tier_does_not_retry_downgrade_or_switch_credentials`.
   - `tests/test_tool_descriptions.py`: `test_tool_protocol_always_requires_description_and_returns_fresh_specs`,
     `test_descriptions_survive_all_providers_and_progress_toggle_without_extra_requests`.
   - `tests/test_key_stays_with_its_service.py`: `test_a_chat_address_set_by_hand_is_not_sent_the_openai_key`,
     `test_chat_completions_has_no_address_of_its_own_so_no_key_of_its_own`.
   - `tests/test_model_efforts.py`: `test_claude_turns_thinking_off_for_none_instead_of_sending_an_effort_it_rejects`.
   - `tests/test_trust.py`: `test_the_tool_is_bash_with_a_command_description_and_timeout`,
     `test_commands_run_with_the_persons_permissions`.
   - `tests/test_stop_under_lock.py`: `test_submit_tidies_a_stopped_turn_before_it_lets_the_lock_go` (create the
     session directory without the session module, as the runtime tests do),
     `test_output_shared_between_turns_goes_after_what_another_window_did`,
     `test_only_one_of_two_windows_gets_to_run_a_turn_at_a_time` (port `Agent.add_user_context`).
   - `tests/test_key_stays_with_its_service.py`, also: `test_the_key_named_for_an_address_is_the_one_it_is_sent`,
     `test_openai_key_named_on_purpose_for_another_address_is_sent`,
     `test_a_responses_address_set_by_hand_is_not_sent_the_openai_key`,
     `test_a_session_saved_by_an_older_version_without_a_key_name_does_not_fall_back_to_the_openai_key`,
     `test_a_rejected_request_that_carried_no_key_says_how_to_name_one`. They use the session module only to create
     the session directory.
   - `tests/test_upstream_faults.py`: every test. The whole file is runtime-only; the gate's search missed it.
2. Add every other test of those files to `scripts/check-tests-exemptions.json`, each reason naming its ticket.
3. A ported test that fails is a difference from Python: fix the runtime, not the test.

**Verify**

- [x] The tests listed above pass in TypeScript.
- [x] `bun run check:tests` no longer lists any of these eight files as not yet ported, and reports no missing names.

---

## Phase 2: session, controller, server and command line

### 23: Tracer bullet: headless mode

- [x] Done

**Delivers:** `freehand -p TASK` and `freehand -p TASK --json` work from the full executable: a session is created,
the task runs, activity goes to standard error, and the summary or JSON events go to standard output.

**Blocked by:** 22.

**Instructions**

1. Port the minimum of the session module: session creation, settings, defaults, and the first message's context
   block (model-visible; byte-identical).
2. Port the minimum of the command line: argument parsing for headless mode, `--model`, `--effort`, `-c`,
   `--resume`, reading the task from standard input, exit codes.
3. Port the JSON event output.
4. Point `build` at the real command-line entry point.
5. Add headless scenarios to the conformance harness, including an interrupt signal during a model call and during
   a command.

**Verify**

- [x] Passes conformance (headless): a task; `--json` output compared event by event; continue; resume by
      identifier; task from standard input.
- [x] An interrupt signal during a model call and during a command ends the run with the same exit code and
      transcript as Python.
- [x] The context block in the first request is byte-identical to Python's.

### 24: Tracer bullet: one turn in the browser interface

- [x] Done

**Delivers:** `freehand web` serves the unchanged browser interface; a person opens a session, sends a message, and
sees the reply stream in.

**Blocked by:** 23.

**Instructions**

1. Port the HTTP server's static file serving, authentication, and the endpoints needed to list and open a session,
   send a turn and stream events.
2. Port the controller's turn path: a turn runs in a fiber in the session's scope; events are published to
   subscribers.
3. Do not edit any browser file. If one seems to need a change, the server is wrong.

**Verify**

- [x] The real-browser tests for basic interaction pass against the executable:
      `uv run pytest -q tests/test_web_interactions.py --require-browser`.
- [x] The browser files have no diff.

### 25: Controller: interrupt, queued messages, shell commands and background work

- [x] Done

**Delivers:** in the browser a person can interrupt a turn, queue or steer a message during one, run a shell command,
watch its output, and see session titles and suggestions appear.

**Blocked by:** 24.

**Instructions**

1. Port the rest of the controller: interrupt, message queue and steering, shell command execution and its cancel,
   output tailing, title naming, suggestions, the file watcher.
2. Every background worker is a fiber forked in the session's scope. Closing a session interrupts them all.
3. Replace the lock and events with Effect's synchronisation primitives, preserving ordering guarantees.

**Verify**

- [x] Translated controller tests pass.
- [x] Closing a session leaves no running fiber or child process (asserted in a test).
- [x] The real-browser tests for interrupt, queueing and notices pass.
- [x] With steering on, the first WebSocket `response.create` frame is byte-identical between implementations
  for the same session (the standalone runtime never steers, so the ticket 22 gate could not compare it).

### 26: Snapshots, undo, rewind, branch and the workbench

- [x] Done

**Delivers:** file snapshots are taken around tool calls, and undo, rewind and branch restore files as today; the
workbench and its Git operations work.

**Blocked by:** 25.

**Instructions**

1. Port the snapshot module, its timeout and conflict errors, and the gate that holds the first command until the
   snapshot exists.
2. Port the Git flow and workbench modules, including branch and remote name validation.
3. Translate the snapshot half of `test_interrupt_does_not_wait_for_slow_snapshot_and_emits_stopping` (ticket 25
   ported the slow model call) and drop the `--deselect` of
   `test_web_notices.py::test_rewind_refreshes_stale_busy_state_after_stop` from Browser shard 1.

**Verify**

- [x] Translated snapshot, Git flow and workbench tests pass.
- [x] The real-browser tests for rewind, snapshot repositories, the branch picker and the workbench pass.

### 27: Command line: sign-in, models and maintenance commands

- [x] Done

**Delivers:** `login`, `logout`, `status`, `models`, `sessions`, `trace`, `skills`, `stats`, `doctor`, `gc`, `update`
and `check` work as today, including Google sign-in.

**Blocked by:** 23.

**Instructions**

1. Port the remaining subcommands and the modules they use: connections and model discovery, model metadata and
   icons, limits, meter, stats, export, hooks, user commands, brand.
2. Implement the Google credential source from ticket 13 with the vendor's authentication library, above the
   runtime.
3. Keep output text, exit codes and file formats unchanged.
4. Port the parts of the sign-in module that only these commands use: the browser sign-in, sign-out, model listing,
   the host ID, saving an API key, and the Google sign-in checks (`google_problem` and the files it reads). Port
   with them the tests of `tests/test_auth.py` and `tests/test_vertex.py` that ticket 13 left exempt.
5. Port the workbench's Service health, usage, tasks, workspaces, trash, advanced settings, skills and saved API key
   routes, which ticket 26 left as `unported(27)`, and drop the `--deselect` of
   `test_web_workbench.py::test_context_settings_are_opt_in` and `test_web_workbench.py::test_activity_shows_what_runs`
   from Browser shard 1.

**Verify**

- [x] Translated tests for each of these modules pass.
- [x] Passes conformance (command line): each subcommand's output and exit code match Python's against fakes.
- [x] `bun run check:deps` still passes.

### 28: Server: files, attachments, terminals and previews

- [x] Done

**Delivers:** in the browser a person can attach and preview files and images, use the embedded terminal, see HTML
previews, usage, and model and connection settings.

**Blocked by:** 25, 27.

**Instructions**

1. Port the remaining server endpoints and the modules behind them: attachments, inputs, HTML preview, terminals
   and the terminal child process.
2. Choose the image library to replace Pillow: prefer pure JavaScript or WebAssembly. Confirm it compiles into the
   executable on all six targets and reproduces today's output dimensions and formats. Record the choice in a short
   ADR.
3. Drop the `--deselect` of `test_web_workbench.py::test_workbench_panels_file_csv_git` and
   `test_web_workbench.py::test_terminal_does_not_send_model_messages` from Browser shard 1; they need the file
   preview and terminals, and the panels test also needs ticket 27's routes.

**Verify**

- [x] Translated attachment, input, preview and terminal tests pass.
- [x] The real-browser tests for attachments, images, sent files, dialogs, layout, usage and syntax pass.
- [x] The image ADR exists and the executable builds for all six targets with the library included.

### 29: MCP client and daemon

- [x] Done

**Delivers:** `freehand mcp list`, `add`, `remove`, `tools` and `call` work as today, including persistent servers
through the daemon. Servers are still reached from bash and never become model tools.

**Blocked by:** 27.

**Instructions**

1. Port the MCP client: standard input and output, server-sent events and socket transports, pagination, errors.
2. Port the daemon and its lifecycle.

**Verify**

- [x] Translated MCP and daemon tests pass, including the closed-output, crash, pagination and socket-path cases.
- [x] The request tool list sent to the model is unchanged by adding an MCP server.

### 30: ACP

- [x] Done

**Delivers:** an ACP client can drive FreeHand as today.

**Blocked by:** 25.

**Instructions**

1. Port the ACP server and the ACP-to-MCP bridge.

**Verify**

- [x] Translated ACP tests pass.
- [x] The ACP SDK smoke script completes against the executable.

### 31: Copilot

- [x] Done

**Delivers:** Copilot works as a provider without Python installed.

**Blocked by:** 27.

**Instructions**

1. Replace the out-of-process Python bridge with the vendor's TypeScript SDK, above the runtime. Vendor its source
   under `repos` first and read it.
2. Keep the one-turn adapter contract: no tools execute in the SDK; pending tool calls are returned to FreeHand.
3. Keep the sign-in, status cache and error messages.
4. `Agent.switch_api` closes the provider it leaves when that provider has `close`, as Python does for Copilot;
   ticket 16 ported the switch before Copilot had one, so add the call with it.

**Verify**

- [x] Translated Copilot tests and the SDK contract test pass.
- [x] `bun run check:deps` passes: the SDK is not imported from the runtime.

### 32: Terminal interface

Split into 32a, 32b, 32c, 32c2, 32d and 32d2 along instruction 3 below, because it does not fit one context window.
Ticket 32 is done when all six are done.

**Delivers:** running `freehand` with no arguments opens the terminal interface, which looks and behaves as today.

**Blocked by:** 04, 25, 27.

**Instructions** (shared by 32a to 32d2)

1. Build on the approach chosen in ticket 04.
2. This is the one place the same-shape rule does not apply. Keep the module names; design the internals for the
   chosen toolkit.
3. Work in this order, verifying after each: the prompt and one turn; streaming and markdown rendering; tool
   activity display; interrupt and queued messages; shell commands; pickers and settings; themes and styles;
   full-screen mode.
4. If this does not fit one context window, split it along that list by editing this plan first.

Each sub-ticket ports the tests of its part. A sub-ticket that creates a TypeScript twin of a Python test file
exempts the tests a later sub-ticket owns in `scripts/check-tests-exemptions.json`, naming that sub-ticket, and the
later sub-ticket removes those exemptions. The pseudo-terminal checks are Python tests that drive `freehand` in a
pseudo-terminal through `tests/pty_driver.py`; they run against the executable with `--terminal-binary
build/freehand` and against Python without it.

### 32a: Terminal interface: the prompt, one turn, streaming, markdown and tool activity

- [x] Done

**Delivers:** `freehand` with no arguments in a terminal opens the terminal interface on the alternate screen: the
welcome, the log above the input, the input with its rules and footer, one message sent and its turn shown as it
streams, replies rendered as Markdown, reasoning titles, tool calls folded into summary lines with failed commands
in sight, the activity line while the model works, Ctrl-D to quit, and the conversation and goodbye line left in
the terminal on leaving.

**Blocked by:** 04, 25, 27.

**Instructions**

1. Add `@effect/ui-opentui` and `@opentui/core` at the versions ADR 0005 names. Port `brand` and the footer's
   context bar from `meter` (the slam stays for 32d), and the palettes of `style` that the log and footer use.
2. Port the terminal renderer of `ui.Renderer` (live mode), `ui.Interactive` as far as one turn needs (open,
   banner, observe, send, the read loop, goodbye, the session title after the first exchange, `/status`), and the
   parts of `tui.InputArea` that show the input, its placeholder, the activity line and the footer.
3. Add `--terminal-binary` to `tests/conftest.py`, so `tests/pty_driver.py` starts that executable instead of
   `python -m freehand`, and give the driver a screen that replays the escape sequences into rows of cells.
4. Port `ui.compaction_note` with the terminal's notes, then add the last check of the Python
   `test_with_summaries_off_a_fallback_waits_for_the_window_edge` to its twin in `tests/test_compaction.ts`; ticket 18
   left it out because it calls the terminal's note.
5. Port the tests of this part: the 15 exemptions that name ticket 32a; `tests/test_terminal_safety.py` and
   `tests/test_wrap.py`; and create `tests/test_terminal.ts` with the welcome, failed-command, long-line, activity
   line, footer, link and `/status` tests, exempting the rest of that file for 32c and 32d.

**Verify**

- [x] Translated tests of this part pass, and `bun run check:tests` reports no ticket-32a exemption left.
- [x] Pseudo-terminal checks of a first message, a streamed Markdown reply and a run of commands pass against
  `build/freehand` and against Python.
- [x] `bun run check:deps` passes and `build/freehand` compiles for all six targets with the terminal toolkit in it.

### 32b: Terminal interface: interrupt, queued messages and shell commands

- [x] Done

**Delivers:** Esc and Ctrl-C stop a turn; a message typed while the model works waits for its next step and ↑ takes
it back; `!` and `!!` shell commands; pasted text and images as placeholders; image paths attached.

**Blocked by:** 32a.

**Instructions**

1. Port the rest of `tui.InputArea`'s editing: paste placeholders, history, the `/` and `@` menus, shell mode,
   Ctrl-G, vim keys, and the queued-message lines of the activity display.
2. Port `ui.Interactive` interrupt, `shell`, `compose`, `take_back` and `return_pending`.
3. Port the tests of this part: the 9 exemptions that name ticket 32b; create `tests/test_tui.ts`,
   `tests/test_tui_audit.ts` and `tests/test_tui_details.ts`, exempting what 32c and 32d own.

**Verify**

- [x] Translated tests of this part pass, and no ticket-32b exemption is left.
- [x] Pseudo-terminal checks of stopping a command, a queued message and a shell command pass against
  `build/freehand` and against Python.

### 32c: Terminal interface: pickers, settings and commands

Split into 32c and 32c2 because the commands do not fit one context window: 32c has the pickers, the questions,
signing in, the trust question and the commands that read or change settings; 32c2 has the commands that move
between sessions and back through one.

- [x] Done

**Delivers:** the pickers and questions (`select`, `confirm`, `ask`, `secret`, `wait`), the first-start sign-in and
the trust question, `/help`, `/model`, `/effort`, `/thinking`, `/theme` (its picker), `/vim`, `/mouse`, `/login`,
`/logout`, `/new`, `/rename`, `/export`, `/usage`, `/skills`, `/context`, `/diff`, `/copy` and `/mcp`.

**Blocked by:** 32b.

**Instructions**

1. Port the pickers of `tui` and these commands of `ui.Interactive`, and `cli.ask_trust`. A picker or question
   takes the input's place on the screen; before the session opens (the trust question) it is drawn on its own.
2. Port the tests of this part: the exemptions that name ticket 32c, except those 32c2 owns (Esc Esc rewind,
   `/undo`, Ctrl-R and `Renderer.replay`, which are renamed to 32c2). Add the `picker=True` cases (a `/theme` picker
   open when the request fails) to
   `test_a_failed_request_returns_all_pending_messages_before_the_draft_and_clears_the_inbox` in
   `tests/test_tui_audit.ts`.

**Verify**

- [x] Translated tests of this part pass, and no ticket-32c exemption is left.
- [x] Pseudo-terminal checks of the first-start sign-in, the model picker and the trust question pass against
  `build/freehand` and against Python.

### 32c2: Terminal interface: sessions, undo and rewind

- [x] Done

**Delivers:** `/resume`, `/fork`, `/undo`, Esc Esc rewind, Ctrl-R search of what was sent, `--fork`, picking a
session for `--resume` without an id, and the replay of a resumed session.

**Blocked by:** 32c.

**Instructions**

1. Port `ui.Interactive` `resume`, `fork`, `undo`, `put_back`, `rewind`, `search_history`, `Renderer.replay` (and
   the replay in `start_over`), and `cli.pick_session` and `--fork`.
2. Port the tests of this part: the exemptions that name ticket 32c2, `tests/test_snapshot_repository_terminal.py`,
   and create `tests/test_tui_fixes.ts`, exempting what 32d owns.

**Verify**

- [x] Translated tests of this part pass, and no ticket-32c2 exemption is left.
- [x] A pseudo-terminal check of resuming a session (`freehand -c`, then `/resume`) passes against `build/freehand`
  and against Python.

### 32d: Terminal interface: themes, styles and the context-edit slam

Split into 32d and 32d2 because themes and the full screen do not fit one context window: 32d has the palettes,
the terminal's background, syntax colours and the slam; 32d2 has the full screen's scrolling, search, selection,
copy, `/mouse`, Ctrl-O and resizing while scrolled back.

- [x] Done

**Delivers:** dark and light palettes, the terminal's background asked for at every start and followed while
`/theme` is auto (`/theme auto` asks again), syntax colours in code blocks, and the context-edit slam on its stage
between the activity line and the input.

**Blocked by:** 32c2.

**Instructions**

1. Port `style` (the background reply, the start answer and the syntax colours), `terminal_theme` and the rest of
   `meter` (the slam and its stage). OpenTUI already sets mode 2031 at start, resets it on exit and asks for the
   background; `terminal_theme` reads the reports through OpenTUI's input handlers and asks again on `/theme auto`.
2. Port `meter` and `brand` with `tests/test_meter.py`; ticket 27 left them because only the terminal draws them,
   and 32a ported only the parts the welcome and the footer draw.
3. Port the tests of this part: `tests/test_terminal_theme.py`, `tests/test_meter.py`, the code-block test of
   `tests/test_terminal.ts` and the theme test of `tests/test_tui_fixes.ts`; rename the other 32d exemptions and
   those of `tests/test_terminal_theme.py` that need the full screen to 32d2.

**Verify**

- [x] Translated tests of this part pass, and no ticket-32d exemption is left.
- [x] A pseudo-terminal check of the terminal's background (a light terminal at start, then `/theme auto` after it
  turns dark, and a mode-2031 report) passes against `build/freehand` and against Python.
- [x] The existing pseudo-terminal checks still pass against `build/freehand`.

### 32d2: Terminal interface: the full screen

- [x] Done

**Delivers:** the full screen's scrolling, search, selection, copy, `/mouse`, Ctrl-O and resize.

**Blocked by:** 32d.

**Instructions**

1. Port the full screen of `tui` (`ScreenLog`, `LogConsole`); 32a has the log, tail and resize parts of
   `ScreenLog` in `src/freehand/tui.ts`. Wire Ctrl-O to `Interactive.expand_last()`, `Renderer.expand_last()` and
   `ScreenLog.reflow()`, and replace the `/mouse` note.
2. Port the tests of this part: the exemptions that name ticket 32d2.

**Verify**

- [x] The interactive and pseudo-terminal conformance tests pass against the executable.
- [x] The full-screen tests pass, with pseudo-terminal checks of scrolling back, search, Ctrl-O and resize.
- [x] Screens captured from both implementations for the same scripted session match after normalisation.

---

## Phase 3: shipping and removing Python

### 33: Desktop app bundles the executable

- [x] Done

**Delivers:** the desktop app starts, updates and recovers with the compiled executable inside it.

**Blocked by:** 28.

**Instructions**

1. Replace the step that packages a Python interpreter with one that embeds the executable for the target.
2. Never copy a developer's home directory, settings or credentials into the bundle.

**Verify**

- [x] Inside the desktop directory: `python3 ../.github/scripts/npm_audit.py`, `npm run test:build-deps` and
      `npm run test:updates` pass.
- [x] The desktop test files pass.
- [x] The bundled executable prints its version with an empty home directory.

### 34: Release pipeline, install script, and removal of the Python harness

Split into 34a, 34b, 34c, 34d, 34d2 and 34e below, because it does not fit one context window and each part must be
green on its own. 34a ships instruction 2 with the evidence of instruction 1; 34b and 34c make the kept Python tests
run without the Python harness (instruction 5 and the browser suite); 34d translates the Python-only tests that have
no TypeScript twin yet; 34d2 deletes the harness (instructions 3 and 4); 34e rewrites the documentation (instructions
6 and 7). Ticket 34 is done when all six are done.

- [ ] Done

**Delivers:** a person installs FreeHand with one command and gets the right binary; the repository contains no
Python harness.

**Blocked by:** 26, 29, 30, 31, 32d2, 33.

**Instructions**

1. Run the full suite first: translated tests, the whole conformance suite in comparison mode, the browser suite.
   This is the last moment the two implementations can be compared. Do not continue unless it is green.
2. Change the release workflow to build and publish the six binaries, and the install script to select one by
   platform, architecture and libc. Stop PyPI publishing.
3. Delete the Python harness modules in one commit. Keep the Harbor adapter, the fakes, the drivers, and the Python
   conformance and browser tests.
4. Reduce the Python project file to the development dependencies those tests need.
5. Remove the comparison mode's Python side and freeze its expected outputs as fixtures.
6. Rewrite the contributor instructions and the documentation for the TypeScript project: commands, layout, the
   runtime dependency rule, the single version source.
7. Do not edit the changelog; note what the maintainer should add at release time.

**Verify**

- [ ] Before deletion: every suite green in comparison mode.
- [ ] After deletion: all standard commands pass; the conformance suite passes against frozen fixtures; the browser
      suite passes.
- [x] No Python file remains under the harness source tree except the Harbor adapter.
- [ ] The install script, run in clean containers for glibc and musl and on macOS, installs a working `freehand`.
- [x] `bun run check:tests` reports no Python test file without a counterpart or an exemption.

### 34a: Release pipeline and install script

- [ ] Done

**Delivers:** pushing a release tag builds the six `freehand` executables and the four Linux runtimes and publishes
them with their checksums on the GitHub release; `install.sh` installs the executable for the machine's platform,
architecture and libc; PyPI publishing stops. The record of instruction 1 is kept with this ticket.

**Blocked by:** 26, 29, 30, 31, 32d2, 33.

**Instructions**

1. Record instruction 1: the full suite (translated tests, Python core suite, the whole conformance suite with
   `--impl=compare`, the browser suite, the pseudo-terminal checks) is green on the head this ticket starts from.
2. Add `bun run build:release`, which builds the ten executables into `dist/` and writes `dist/SHA256SUMS`.
3. Replace the PyPI job of `.github/workflows/release.yml` with one that checks the tag against `package.json`,
   runs `build:release` and creates the tag's GitHub release with those files, or adds them to a release the desktop
   workflow already made, never replacing an asset.
4. Rewrite `install.sh` to download `freehand-<os>-<arch>[-musl]` and `SHA256SUMS` from the latest release (or
   `FREEHAND_VERSION`, or `FREEHAND_DOWNLOAD_BASE`), verify the checksum, check the executable starts, and put it
   in `FREEHAND_INSTALL_DIR` (default `~/.local/bin`). Python is no longer needed to install.
5. CI builds the release files once and runs the install script against them in clean glibc and musl containers
   (x64 and arm64) and on macOS. A real release is never made from a test.

**Verify**

- [ ] The full suite is green in comparison mode on the starting head (instruction 1), with the run linked.
- [ ] `tests/test_install.ts` passes: every platform, architecture and libc picks its asset, a bad checksum and an
      unsupported machine stop the install, and nothing is left behind.
- [ ] The install script, run in clean containers for glibc and musl and on macOS, installs a working `freehand`.
- [ ] `tests/test_release_workflows.py` and `tests/test_ci.py` pass for the new release workflow and CI jobs.

### 34b: Conformance and pseudo-terminal checks without the Python harness

- [ ] Done

**Delivers:** the conformance suite runs only the compiled runtime against frozen expected outputs, and the
pseudo-terminal checks only the executable; neither imports the Python harness.

**Blocked by:** 34a.

**Instructions**

1. Freeze each scenario's `expected/` as it stands (recorded from Python and matched by the binary in 34a) and
   remove `--impl`: the suite runs the executables, and `--update-expected` re-records from them. A scenario that
   resumed a session Python wrote starts from that session, frozen; the one where Python resumed the executable's
   session goes.
2. Freeze what the comparison-only checks compared: the first WebSocket frame with steering on (and the session it
   is sent from), and the screens of `test_both_implementations_draw_the_same_screens`, which then compares the
   executable with them. The Python-only interrupt fixture recorder goes; the fixtures stay for the TypeScript tests.
3. Move what the harness and the drivers take from the Python harness into the tests (`tests/home_files.py` writes
   and reads settings, trust and saved keys), so `tests/conformance`, `tests/pty_driver.py` and
   `tests/test_terminal_pty.py` import nothing from `freehand`; the pseudo-terminal checks start `build/freehand`
   unless `--terminal-binary` names another executable.
4. The Harbor adapter reads nothing from the Python harness: its defaults come from a `freehand-runtime-config.json`
   that `build:runtimes` and `build:release` write beside the runtimes, its version from `package.json`, and it
   downloads the runtime from the release for its version when no local build has it.

**Verify**

- [ ] `uv run pytest -q tests/conformance` passes with the Python harness modules moved away.
- [ ] `uv run pytest -q tests/test_terminal_pty.py --terminal-binary build/freehand` passes the same way.
- [ ] The Harbor tasks of the Container delivery job pass.

### 34c: The browser suite against the executable

Split by test file into 34c, 34c2, 34c3 and 34c4, because the browser suite (about 460 tests in 46 files) does not
fit one context window. Instructions 1 to 3 below hold for all four; each part moves the files it names and is green
on its own, and 34c4 turns on instruction 3.

- [ ] Done

**Delivers:** every kept real-browser test runs against `build/freehand web` and imports nothing from `freehand`.

**Blocked by:** 34b.

**Instructions**

1. Give the browser tests one way to start the executable's web server, and test-side helpers for the settings,
   trust and sessions they write on disk before it starts.
2. A browser test that reads the Python server's memory reads the same through the HTTP API or the files on disk
   instead. A test of server internals with no page in it is covered by its TypeScript twin; delete it here and name
   it in the commit message.
3. Run the whole browser suite with `--web-binary build/freehand` in CI.

**Verify**

- [ ] `uv run pytest -q --suite=browser --require-browser --web-binary build/freehand` passes with the Python harness
      modules moved away.

#### 34c: The shared page fixture and the files that use it

- [ ] Done

**Delivers:** `tests/web_page.py` (Chrome over the DevTools Protocol, `freehand web` from the executable kept off
the network, no `freehand` import), the `page` fixture of `test_web_timeline.py` on the executable, and these files
on it with no `freehand` import: `test_web_timeline`, `test_web_tool_titles`, `test_web_math_ui`, `test_web_toasts`,
`test_web_images`, `test_web_polish`, `test_web_suggestions`, `test_web_no_reasoning`, `test_web_progress`,
`test_web_feel`, `test_web_composer`, `test_web_streamed_images`, `test_browser_driver`, `test_browser_harness`.
`test_web_dialogs`, `test_web_ui` and `test_web_retry` use the fixture and pass on the executable; their remaining
imports move in 34c2 and 34c4.

**Verify**

- [ ] The files above pass with `--require-browser` and import nothing from `freehand`, directly or through another
      test module.

#### 34c2: The workbench and project files

- [ ] Done

**Blocked by:** 34c.

**Delivers:** the `client` fixture of `test_workbench.py` on `web_page.Web`, and `test_web_daily`,
`test_web_workbench`, `test_web_layout`, `test_web_interactions`, `test_web_notices`, `test_web_dialogs`,
`test_web_ui`, `test_web_files`, `test_web_preview`, `test_web_file_review`, `test_worktree_files`,
`test_web_branch_picker`, `test_web_usage`, `test_desktop_service_ui`, `test_web_rewind_compatibility`,
`test_web_snapshot_repositories`, `test_web_no_project` and `test_web_copilot` on the executable with no `freehand`
import. The helpers they take from core test modules (`test_no_project.record`, `test_gitflow.repo`,
`test_rewind_preview`, `test_snapshot_repositories.contents`) move to test-side modules.

**Verify**

- [ ] The files above pass with `--require-browser` and import nothing from `freehand`.

#### 34c3: The model and connection files

- [ ] Done

**Blocked by:** 34c2.

**Delivers:** `test_web_model_picker`, `test_web_model_picker_groups`, `test_web_model_settings`,
`test_web_saved_model_lists`, `test_web_model_metadata`, `test_web_connection_checks` and `test_web_service_tier` on
the executable with no `freehand` import: the model lists come from a scripted `/models` endpoint instead of a
patched `freehand.ui._fetch_models`, and the connections are saved through `/api/workbench/connection`. These are
most of the tests that fail on the executable today (about 70 of the 82).

**Verify**

- [ ] The files above pass with `--require-browser` and import nothing from `freehand`.

#### 34c4: The end-to-end files, and the suite on the executable in CI

- [ ] Done

**Blocked by:** 34c3.

**Delivers:** `test_web_e2e`, `test_web_e2e_more`, `test_web_attachments`, `test_web_sent_files`,
`test_large_attachments`, `test_desktop_notice_page` and `test_web_retry` on the executable with no `freehand`
import (no `server.make_server`, no hub or controller reads), and instruction 3.

**Verify**

- [ ] The browser jobs in CI run `--web-binary build/freehand`, and the 34c Verify item holds.

### 34d: The Python-only tests without a TypeScript twin

- [ ] Done

**Delivers:** every test of a Python harness test file that 34d2 deletes runs on the TypeScript code or the
executable, so deleting the harness loses no test.

**Blocked by:** 34c4.

**Instructions**

1. Translate `test_invalid_session_metadata`, `test_session_title_fallback`, `test_skill_disable_model_invocation`,
   `test_progress_settings`, `test_no_project`, `test_ux_matrix` and `test_web_server_extras` into TypeScript twins
   with the same test names, and the `first_message` test of `test_fullscreen`.
2. The pseudo-terminal tests of `test_fullscreen.py` drive `build/freehand` with test-side home files, like
   `test_terminal_pty.py`, and import nothing from `freehand`.

**Verify**

- [ ] The new TypeScript files pass, and `test_fullscreen.py` passes against `build/freehand`.
- [ ] Every test name of the files above is in its TypeScript twin or runs against the executable.

### 34d2: Removal of the Python harness

- [ ] Done

**Delivers:** the repository contains no Python harness; the Python project holds only what the kept tests need.

**Blocked by:** 34d.

**Instructions**

1. Delete the Python harness modules, their Python-only tests (each has a TypeScript twin) and the Python build and
   packaging files in one commit. Keep the Harbor adapter, the fakes, the drivers, and the conformance and browser
   tests.
2. Reduce `pyproject.toml` to the development dependencies those tests need and stop building a wheel.
3. Restructure CI to what remains: drop the Python core and Python 3.9 runtime jobs, run the kept Python tests
   against the executable, and update `ci.py` `CHECKS`, the result job, `tests/test_ci.py` and
   `tests/test_release_workflows.py` together.
4. Let `scripts/check-tests.ts` take whole-file exemptions and give every remaining Python test file without a twin
   one, with its reason.
5. Close ticket 34's follow-ups: `run.sh`'s python3 fallback, `desktop/bundle_entry.py` and the frozen-entry branch
   of `acp_mcp`, the desktop's development fallback to `../build/freehand`, the model-metadata generator, `update`
   for the compiled executable, and a review of the pid-file locks that replaced `flock`.

**Verify**

- [ ] All standard commands pass; the conformance suite passes against frozen fixtures; the browser suite passes.
- [x] No Python file remains under the harness source tree except the Harbor adapter.
- [x] `bun run check:tests` reports no Python test file without a counterpart or an exemption.

### 34e: Documentation for the TypeScript project

- [x] Done

**Delivers:** the contributor instructions and documentation describe the TypeScript project.

**Blocked by:** 34d2.

**Instructions**

1. Rewrite `AGENTS.md`'s commands, layout and version source, keeping its rules; rewrite `CONTRIBUTING.md`,
   `docs/` and the READMEs' installation and development sections for the executable, the runtime dependency rule
   and the single version source in `package.json`.
2. Do not edit the changelog; note what the maintainer should add at release time.

**Verify**

- [x] Every command in `AGENTS.md` and `CONTRIBUTING.md` runs as written.
- [x] No document tells a person to install Python, uv or the PyPI package to run Freehand.

---

## Dependency graph

| Ticket | Title | Blocked by |
|---|---|---|
| 01 | TypeScript project, commands and CI | none |
| 02 | Conformance harness at the session-directory seam | none (Python only; can run in parallel with 01) |
| 03 | Test-name parity check | 01 |
| 04 | Spike: terminal interface inside a compiled executable | 01 |
| 05 | Tracer bullet: one text-only turn through the compiled runtime | 01, 02 |
| 06 | The bash tool and the tool loop | 05 |
| 07 | Interrupting a turn | 06 |
| 08 | Retry and failure policy | 05 |
| 09 | Stall timeout | 08 |
| 10 | Responses provider over HTTP | 06 |
| 11 | WebSocket transport and steering | 10 |
| 12 | Anthropic provider on plain HTTP | 06 |
| 13 | Sign-in and credentials | 08 |
| 14 | Edited transcript, configuration reload and harness notes | 06 |
| 15 | Resume, state and crash recording | 06 |
| 16 | Switching provider mid-session | 10, 12 |
| 17 | Images in the runtime | 06, 12 |
| 18 | Compaction on context overflow | 08, 14 |
| 19 | Call trace, usage accounting and progress | 06 |
| 20 | Container delivery and the Harbor adapter | 06 |
| 21 | Maintainer review of model-visible sentences about the runtime source | 20. Needs the maintainer |
| 22a | Runtime tests left in test files that also test later modules | 21 |
| 22 | Milestone 1 gate | 07, 09, 11, 13, 15, 16, 17, 18, 19, 21, 22a |
| 23 | Tracer bullet: headless mode | 22 |
| 24 | Tracer bullet: one turn in the browser interface | 23 |
| 25 | Controller: interrupt, queued messages, shell commands and background work | 24 |
| 26 | Snapshots, undo, rewind, branch and the workbench | 25 |
| 27 | Command line: sign-in, models and maintenance commands | 23 |
| 28 | Server: files, attachments, terminals and previews | 25, 27 |
| 29 | MCP client and daemon | 27 |
| 30 | ACP | 25 |
| 31 | Copilot | 27 |
| 32a | Terminal interface: the prompt, one turn, streaming, markdown and tool activity | 04, 25, 27 |
| 32b | Terminal interface: interrupt, queued messages and shell commands | 32a |
| 32c | Terminal interface: pickers, settings and commands | 32b |
| 32c2 | Terminal interface: sessions, undo and rewind | 32c |
| 32d | Terminal interface: themes, styles and the context-edit slam | 32c2 |
| 32d2 | Terminal interface: the full screen | 32d |
| 33 | Desktop app bundles the executable | 28 |
| 34 | Release pipeline, install script, and removal of the Python harness | 26, 29, 30, 31, 32d2, 33 |
| 34a | Release pipeline and install script | 26, 29, 30, 31, 32d2, 33 |
| 34b | Conformance and pseudo-terminal checks without the Python harness | 34a |
| 34c | The browser suite against the executable: the shared page fixture | 34b |
| 34c2 | The browser suite against the executable: workbench and project files | 34c |
| 34c3 | The browser suite against the executable: model and connection files | 34c2 |
| 34c4 | The browser suite against the executable: end-to-end files and CI | 34c3 |
| 34d | The Python-only tests without a TypeScript twin | 34c4 |
| 34d2 | Removal of the Python harness | 34d |
| 34e | Documentation for the TypeScript project | 34d2 |

Tickets that can start immediately: 01 and 02. After 06, up to seven runtime tickets can proceed in parallel.

## Open items carried from the spec

- Ticket 04 decides the terminal interface toolkit; ticket 28 decides the image library. Both end in an ADR.
- Ticket 21 needs the maintainer's approval sentence by sentence.
- The spec lists interruption among the session-directory conformance scenarios. The standalone runtime has no
  external interrupt signal, so this plan verifies it by translated tests in ticket 07 and at process level through
  headless mode in ticket 23.
