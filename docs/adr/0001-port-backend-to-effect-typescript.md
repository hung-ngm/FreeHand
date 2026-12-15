---
status: accepted
---

# Port the Python harness to TypeScript on Effect, as a hard fork

The harness (the agent runtime, session, control, server, command line and terminal interface) is being ported from
Python to TypeScript on Effect v4. Cancellation, retry and stream-stall handling are hand-built today from threads,
raw socket shutdowns and exception conventions; Effect's fiber interruption, schedules and typed errors replace that
machinery. This fork stops taking changes from upstream FreeHand, because every upstream Python change would have to
be ported again by hand.

## Considered Options

- Stay in Python and refactor the four hotspots (cancel path, retry loop, stall watchdog, control-thread
  coordination). Cheapest, and rejected only because a TypeScript codebase is itself a goal.
- Port only `runtime/` and drive it from Python as a subprocess. Rejected: two languages permanently, and a process
  boundary on the hot path.

## Consequences

- Each Python file is ported to a TypeScript file at the same path with the same top-level seams
  (`runtime/agent.py` becomes `runtime/agent.ts`), so a port can be reviewed against its original. Splitting large
  files into Effect services comes after the port, not during it.
- The port happens on a long-lived branch, bottom-up: `runtime/`, then `session`, `control`, `server`, `cli`, and the
  terminal interface last. Python on `main` stays shippable until the TypeScript side passes the suite.
- During the port each `.ts` file sits beside its `.py` original under `src/freehand/`. The Python files are
  removed in one step at the end, because the upper Python layers import the lower ones in-process.
- The terminal interface is the exception to "same seams": it is rebuilt on `effect/ui`, since prompt_toolkit's model
  has no direct equivalent.
- On-disk state (session directories, `transcript.json`, `config.json`, `auth.json`) keeps its exact format, so an
  existing user switches without a migration and the two implementations can be compared by their state directories.
- What the model sees (the prompt, tool descriptions, status line, harness notes, context block) stays byte-identical
  across the port and is checked by comparing the first request of both implementations. Text describing the Python
  runtime source is the one exception, and each changed sentence is approved individually.
- Nothing above `runtime/` is started until `runtime/` passes its translated tests, passes the Python fake-provider
  tests as a compiled binary, and completes a benchmark task in a container.
- `web/` stays plain JavaScript with no build step; it is not part of the port.
- FreeHand stops being a PyPI package. The Harbor benchmark adapter remains as one standalone Python file that copies
  the binary into the task container.
