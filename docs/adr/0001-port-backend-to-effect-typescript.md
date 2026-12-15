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
- `web/` stays plain JavaScript with no build step; it is not part of the port.
- The Harbor benchmark adapter imports FreeHand as a Python package and needs a replacement.
