# Spec: port the FreeHand harness to TypeScript on Effect

Status: ready for implementation. The decisions behind this spec are recorded in `docs/adr/0001` to `0004`; where
this spec and an ADR disagree, the ADR is wrong and should be corrected.

## Problem Statement

FreeHand's harness is written in Python. Three things about that make it harder to maintain than it should be:

- **Cancellation is hand-built.** Stopping a turn means shutting down raw sockets from another thread, killing a
  process group, and then recognising whatever transport error surfaces as "the person cancelled". The check that
  turns an arbitrary failure back into a cancellation is repeated at more than twenty places in the runtime.
- **Retry and stall handling are hand-built.** One loop decides, through six exception branches and three separate
  counters, whether a failed model call is retried, how long to wait, and when to give up. A separate watchdog
  thread cuts connections that send only keep-alives.
- **Concurrency is by convention.** The session controller starts around a dozen threads (turn, output tail, title,
  snapshot, watch) and coordinates them with a re-entrant lock and several events. Nothing ties a thread's lifetime
  to the session that started it, and nothing in the types says which errors a call can produce.

None of these is a known bug today. They are the places where every change is slow and risky, and they are exactly
what Effect provides as primitives: fiber interruption, schedules, typed errors and scoped resources. The maintainer
also wants a TypeScript codebase.

The runtime additionally has a deployment property worth keeping: it is copied into benchmark task containers and
run there with nothing but a system interpreter.

## Solution

The harness is ported from Python to TypeScript on Effect v4 and shipped as a compiled executable built with Bun.

From the outside nothing changes:

- The `freehand` command, its subcommands and flags, the terminal interface, `freehand web`, the desktop app and the
  ACP and MCP integrations behave as they do today.
- An existing session directory, configuration and sign-in keep working without a migration.
- The model receives the same system prompt, tool descriptions, status line, harness notes and context block.
- Benchmark runs copy one binary into the container instead of a directory of Python source.

What changes for the person installing it: FreeHand is installed as a binary from GitHub releases through the
install script, and is no longer a PyPI package. Python is not needed to run it.

What changes for a contributor: the code is TypeScript, each file sits where its Python original sat, and the
hand-built cancellation, retry, stall and thread machinery is replaced by Effect's.

## User Stories

### People using FreeHand

1. As a person using the terminal interface, I want it to look and behave as it does today, so that the port costs
   me nothing to relearn.
2. As a person using `freehand web`, I want the browser interface unchanged, so that I do not notice the port.
3. As a person using the desktop app, I want it to start, update and recover as before, so that the new executable
   inside it is invisible to me.
4. As a person with existing sessions, I want to resume them after upgrading, so that I lose no work.
5. As a person with an existing configuration, I want every setting to keep its name and meaning, so that I do not
   reconfigure anything.
6. As a person already signed in, I want my saved sign-in to keep working, so that I do not sign in again.
7. As a person who interrupts a turn, I want the model call and the running command to stop promptly, so that
   interrupting stays reliable.
8. As a person who interrupts a turn while a request is still connecting, I want it to stop before the response
   headers arrive, so that I am never left waiting on a call I cancelled.
9. As a person on a flaky network, I want a dropped connection retried with backoff without my typing again, so
   that a brief outage does not end my turn.
10. As a person hitting a rate limit, I want the wait the service asks for to be honoured, so that the retry
    succeeds.
11. As a person whose model service stalls while sending only keep-alives, I want the call cut and retried after the
    stall limit, so that the session does not hang for hours.
12. As a person who gets a non-retryable error, I want it reported immediately with the service's own message, so
    that I can act on it.
13. As a person whose saved sign-in has expired, I want it refreshed once and the call retried, so that I am not
    interrupted.
14. As a person using an OpenAI Responses endpoint, I want requests, streaming and WebSocket steering to work as
    before, so that my provider choice is unaffected.
15. As a person using a Chat Completions compatible service, I want the same request shaping, reasoning and effort
    handling per host as before, so that third-party services keep working.
16. As a person using Anthropic models, I want the same cache points, image handling and system-prompt placement,
    so that cost and behaviour do not change.
17. As a person using Bedrock, Azure or Vertex, I want my deployment names and credentials resolved as before, so
    that my setup keeps working.
18. As a person using Copilot, I want it available without installing Python, so that the optional Python
    requirement disappears.
19. As a person who switches model mid-session, I want the transcript converted between provider formats as before,
    so that the conversation carries over.
20. As a person attaching images, I want them resized and stored as before, so that large attachments still work.
21. As a person who edits `transcript.json` during a run, I want the edit adopted before the next call and reverted
    with the error shown if the service rejects it, so that the model's and my control over context is unchanged.
22. As a person who edits `config.json` or the prompt, I want the same reload behaviour and the same harness note on
    invalid JSON, so that a typo never crashes a session.
23. As a person using undo, rewind and branch, I want snapshots taken and restored as before, so that file history
    is safe.
24. As a person using MCP servers, I want `freehand mcp` to reach them from bash exactly as before, so that my
    servers keep working and are still never turned into model tools.
25. As a person using an ACP client, I want FreeHand to speak the protocol as before, so that my editor integration
    keeps working.
26. As a person exporting a session, I want the export formats unchanged, so that my tooling still reads them.
27. As a person reading usage and cost, I want the same meter, pricing and statistics, so that my numbers stay
    comparable across the upgrade.
28. As a person running hooks and user commands, I want them discovered and run as before, so that my automation
    survives.
29. As a person installing FreeHand, I want one install command that fetches the right binary for my machine, so
    that I need neither Python nor Node.
30. As a person on Apple silicon or Intel macOS, or on x64 or arm64 Linux, I want a binary for my platform, so that
    installation works everywhere it worked before.
31. As a person whose run crashes, I want the crash recorded in the session's state and the status set to error, so
    that I can see what happened and resume.

### The model

32. As the model, I want the system prompt, tool descriptions, status line, harness notes and first-message context
    block to be byte-identical, so that my behaviour does not shift because the harness was rewritten.
33. As the model, I want tool results, truncation and output files formatted as before, so that what I learned about
    this harness still holds.
34. As the model, I want a failed tool call reported to me as a result and not as a crash, so that I can recover.
35. As the model, I want `transcript.json` in the same format, so that my edits to my own context keep working.
36. As the model, I want any sentence that described the Python runtime source to be accurate about the new
    runtime, so that I am not told about files that are not there.

### Benchmark operators

37. As a benchmark operator, I want the runtime to be one file I copy into a task container and run, so that a
    container without Node, Bun or Python can still run FreeHand.
38. As a benchmark operator using Alpine-based images, I want a musl build, so that the binary starts there.
39. As a benchmark operator using Harbor, I want the adapter to keep its import path and options, so that my run
    commands do not change.
40. As a benchmark operator, I want the session directory layout and the result file unchanged, so that my scoring
    scripts keep working.
41. As a benchmark operator, I want the call trace kept where it is today, so that my analysis tools find it.

### Contributors

42. As a contributor, I want each TypeScript file at the path of its Python original with the same top-level
    functions and classes, so that I can review a port against the file it replaces.
43. As a contributor, I want each translated test file to keep its name and its test names, so that I can check
    mechanically that no test was dropped.
44. As a contributor, I want errors to be tagged types in the signature of the function that fails, so that I can
    see what a call can produce without reading its body.
45. As a contributor, I want cancellation expressed as interruption of the turn's fiber, so that new code is
    cancellable without my adding checks.
46. As a contributor, I want retry policy expressed as one schedule per class of failure, so that I can change a
    policy in one place.
47. As a contributor, I want every background worker scoped to its session, so that ending a session ends its
    workers.
48. As a contributor, I want providers to depend on a declared interface and not on the agent's private fields, so
    that a provider can be tested alone.
49. As a contributor, I want a rule I can check automatically that the runtime depends only on Effect and its Bun
    platform package, so that the container binary stays self-contained.
50. As a contributor, I want the Python tree to keep working on the port branch until the last step, so that I can
    always compare the two implementations.
51. As a contributor, I want a single command that lints, type-checks and runs the affected tests, so that
    iterating is fast.
52. As a contributor, I want the contributor instructions updated with the TypeScript commands in the first
    TypeScript commit, so that agents and people use the right ones from day one.
53. As a contributor, I want the version to live in one place, so that the four-places rule goes away.
54. As a maintainer, I want the main branch untouched and shippable until the port passes the whole suite, so that
    releases are not blocked by the port.
55. As a maintainer, I want the terminal interface approach proven by a small spike before it is built, so that a
    native dependency that cannot be compiled into the executable is found early.

## Implementation Decisions

### Scope and order

- The port covers the agent runtime, session handling, the session controller, the HTTP server behind the browser
  interface, the command line, the terminal interface, and the supporting modules those use (MCP client, ACP,
  snapshots, attachments, export, meter, limits, hooks, user commands, model metadata, the Copilot bridge, the
  daemon).
- The browser interface's JavaScript, CSS and HTML are not ported and keep having no build step and no dependency.
- The desktop shell is not ported. Its bundling step switches from packaging a Python interpreter to embedding the
  compiled executable.
- Work proceeds bottom-up on the port branch: runtime, then session, controller, server, command line, and the
  terminal interface last. A layer is not started until the layer below meets its acceptance criteria.
- The main branch is not touched until the whole suite passes on the port branch.

### Shape of the code

- Every Python module becomes one TypeScript module at the same path with the same top-level functions and classes.
  Splitting large modules into smaller Effect services is a follow-up, not part of the port.
- During the port each TypeScript module sits beside its Python original. The Python modules are deleted in a single
  final step, because the upper Python layers import the lower ones in-process and cannot lose them one at a time.
- A package manifest at the repository root declares the TypeScript project.
- The terminal interface is the exception to "same shape": it is rebuilt on Effect's UI layer with its OpenTUI
  host, because the current toolkit's model has no direct equivalent. A spike must first show that this compiles
  into the single executable; if it does not, the fallback is rendering directly on Effect's terminal module.

### Effect usage

- Effect v4, on Bun, using Effect's Bun platform package for HTTP, sockets, child processes, the file system and
  the terminal.
- Each existing exception class becomes a tagged error. Functions declare the errors they can fail with.
- Cancelling a turn interrupts the fiber running it. The in-flight request, its stream and any running command are
  resources in that fiber's scope and are released by interruption. The socket-tracking and cancel-check machinery
  is not ported.
- The retry loop becomes a set of schedules, one per class of failure, preserving today's policy exactly:
  which HTTP statuses and error codes are retryable, the non-retryable codes, honouring a server-provided delay,
  the single sign-in refresh on an authorisation failure, the bounded retry budget for stream failures, and the
  unbounded, capped exponential backoff for a lost connection.
- The stall watchdog becomes a timeout on the stream of reply data with keep-alive events filtered out, producing
  the same "stalled" error after the same limit.
- The controller's worker threads become fibers forked in the session's scope. The lock and events that coordinate
  them become Effect's synchronisation primitives.
- Providers receive the capabilities they need through a declared service interface instead of the agent object.
- Pure data transformation, such as converting a transcript between provider formats, is plain TypeScript without
  Effect.

### Providers

- Provider wire code is FreeHand's own, ported as it is. Effect's AI provider packages are not used.
- The Anthropic provider moves from the vendor SDK to plain HTTP with server-sent events, like the other providers.
- Request bodies, headers, cache points, reasoning and effort handling per host, image handling and WebSocket
  steering are preserved exactly.

### Dependencies

- The runtime depends on `effect` and Effect's Bun platform package and on nothing else. This replaces the
  "standard library only" rule and is enforced by an automated check.
- Code above the runtime may use other packages. Copilot moves to the vendor's TypeScript SDK and Google sign-in to
  the vendor's authentication library; both live above the runtime so the rule holds.
- A compiled executable cannot import a dependency only if it happens to be installed. Every dependency is either
  bundled or absent, so today's optional extras become always-present features of the full executable.
- Image resizing uses a pure-JavaScript or WebAssembly library in preference to a native one, so the full
  executable stays a single file. The specific library is chosen when the attachments module is ported.

### Compatibility contracts

- **Session directory.** The layout and every file format are unchanged: the prompt, configuration, task statement,
  transcript, journal, harness log, full tool outputs, result, and the state files (counters and hashes, last good
  transcript, last error). A session written by either implementation can be resumed by the other.
- **Home directory.** The saved sign-in, settings and cached status files keep their formats and locations.
  Credentials are never written to a log, transcript or fixture.
- **Call trace.** Kept in the same location and format, outside the session tree.
- **Model-visible text.** The system prompt, tool descriptions, status line, harness notes and context block are
  byte-identical. The only permitted changes are sentences that describe the Python runtime source being present in
  a container session; each such sentence is listed and approved by the maintainer individually before it changes.
- **Control API.** The HTTP and streaming interface between the server and the browser interface is unchanged, so
  the browser code needs no edits.
- **Command line.** Subcommands, flags, exit codes and output are unchanged.
- **Container mode.** A container session no longer holds the runtime's source. The runner script starts the binary
  instead of an interpreter.

### Build and distribution

- Two artifacts are compiled with Bun: a runtime-only binary for containers, and the full `freehand` executable.
- Targets are Linux x64 and arm64, each for glibc and musl, and macOS arm64 and x64. Windows is not a target.
- Binaries are published on GitHub releases and installed by the install script, which selects the right one.
- PyPI publishing stops.
- The Harbor adapter stays a single standalone Python file with the same import path. It copies the runtime binary
  for the container's architecture and libc into the task container and starts it.
- The version starts at 0.2.0 on the port branch. The root package manifest is the single source; the desktop
  manifest and lock file are kept in step by a check.

### Milestone 1: the runtime

The first deliverable is the runtime alone: the agent loop, providers, sign-in, the WebSocket client, compaction,
the call trace, shell environment handling and progress reporting. It is complete when all of these hold:

1. Its translated tests pass.
2. The conformance suite (see Testing Decisions) passes against the compiled runtime binary.
3. For the same session directory, the first request sent by the binary is byte-identical to the one sent by the
   Python runtime, for each provider.
4. A session directory written by one implementation is resumed correctly by the other.
5. The dependency check passes: the runtime imports only Effect and its Bun platform package.
6. The musl and glibc binaries each complete one Harbor task in a container that has no Python, Node or Bun.

## Testing Decisions

### What a good test is here

A test states what goes in and what must come out at a boundary a person, the model or another program can observe:
the request a model service receives, the files in a session directory, the bytes on a terminal, the response to an
HTTP call. It does not assert on how many fibers were forked, which schedule was used, or the internal structure of
a module. A test that would still pass if the implementation were swapped back to Python is the ideal. No test ever
calls a real model service.

### Seams

Three seams are used. All three exist today; no new seam is introduced.

1. **The session-directory process seam** (runtime). Start the runtime on a prepared session directory with its API
   base pointed at a scripted fake provider server; observe the requests the server received and the files the run
   left behind. This is how the container runs the runtime, so it is the highest seam the runtime has, and it is the
   same for the Python and TypeScript implementations.
2. **The control API seam** (session, controller, server). Start the server and drive it over HTTP and its event
   stream, as the browser interface does, with fake providers behind it. The existing real-browser tests already
   sit on this seam.
3. **The pseudo-terminal seam** (command line and terminal interface). Run the executable in a pseudo-terminal,
   send keys, read the screen. The existing interactive driver already does this.

### Two kinds of test

- **Conformance tests** stay in Python and run against the compiled binary through the seams above. They are the
  independent proof of equivalence, because they are not rewritten together with the code. They comprise the
  roughly thirty existing tests that already drive FreeHand from outside (the browser, desktop and fake-server
  tests), plus a new Python conformance set at seam 1 that runs one scenario against both implementations and
  compares requests and session directories. The scripted fake provider servers are reused as they are.
- **Translated tests.** The roughly 120 test files that import Python internals are translated one for one into
  TypeScript, with the same file name and the same test names, alongside the module they cover. A script compares
  the test names of each pair and fails if a test is missing. They run on Effect's Vitest integration, with the
  test clock for anything that waits (backoff, stall limits, timeouts) so no test sleeps.

### Scenarios the seam 1 conformance set must cover

- A complete turn with tool calls, per provider, comparing every request body and header set.
- Interrupt before response headers, interrupt mid-stream, interrupt during a running command.
- Each retryable and non-retryable failure: status codes, stream failure codes, server-provided delay, sign-in
  refresh, lost connection with backoff, unreadable response.
- A stream that sends only keep-alives until the stall limit.
- An edited transcript that is accepted, and one the service rejects and that is reverted.
- Invalid configuration JSON producing the harness note instead of a crash.
- Resume after a restart, in both directions between the two implementations.
- A crash recorded in the session state with the error status.
- Compaction on context overflow.

### Prior art

- The scripted provider and WebSocket fakes and the fake-server tests show how a model service is scripted.
- The interactive driver and pseudo-terminal driver show seam 3.
- The real-browser test files show seam 2.
- The runtime, failure, hardening and compaction test files are the main source of scenarios for seam 1.
- The existing suite and shard options of the test runner are kept so the conformance suite still runs in three
  parallel shards in CI.

### Continuous integration

- CI on the port branch runs the TypeScript lint, type-check and translated tests, builds the binaries, then runs
  the Python conformance suite against them on Linux and macOS.
- The Python tree's own suite keeps running on the port branch until the final deletion step.

## Out of Scope

- Any new feature or change of behaviour. This is a port; a behavioural difference from the Python harness is a bug
  unless it is one of the listed model-visible sentences.
- Rewriting the browser interface or adding a build step to it.
- Rewriting the desktop shell.
- Windows support.
- Adopting Effect's AI provider packages.
- Splitting large modules into finer Effect services, or any redesign of module boundaries, beyond the terminal
  interface.
- Taking further changes from upstream FreeHand.
- Features that decide something for the model: plan mode, a todo tool, a sub-agent tool, automatic compaction or
  approval prompts remain excluded, as today.
- Publishing an npm package.

## Further Notes

- **Reference material.** The Effect source is checked out, untracked, under `repos/effect` and the `effect` and
  `effect-program-design` skills are in the repository. Effect questions are answered from that source and its
  `LLMS.md`, not from memory, because v4 differs from v3.
- **Unverified at the time of writing.** Whether OpenTUI's native core can be embedded in a Bun-compiled
  executable, and which image library replaces Pillow. Neither blocks milestone 1.
- **Cost.** The backend being ported is roughly 12,000 lines and the terminal interface roughly 5,000; the tests
  are roughly 35,000 lines, so test translation is the larger half of the work.
- **Risk.** The cancellation and retry paths are the reason for the port and also where a subtle behavioural
  difference is most likely. They are covered first and most densely at seam 1.
- **Vocabulary.** No `CONTEXT.md` exists; no domain term was disputed while these decisions were made. Terms used
  here (session, turn, transcript, harness note, call trace, provider, steering, snapshot) carry the meanings they
  have in the existing documentation.
