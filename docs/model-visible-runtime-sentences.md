# Model-visible sentences about the runtime source

Ticket 20 of `IMPLEMENTATION_PLAN.md` lists every sentence the model can see that describes the runtime source being
present in a container session, with proposed wording. Ticket 21 presented each one to the maintainer and applied
only what the maintainer approved; the decisions are at the end.

## What was searched

- The system prompt, `src/freehand/prompt.md`.
- The tool descriptions, `tool_specs` in `src/freehand/runtime/agent.py`.
- The status line and every `[harness]` note in `agent.py`, `providers.py`, `compaction.py` and `progress.py`.
- The first message's context block, `session.context_block` with `environment` and `mcp.note`.
- The first message of a Harbor run, `ENV_NOTE` in `src/freehand/integrations/harbor.py`.
- Files a container session holds that the model can read with bash: `config.json` (with its `_doc` key),
  `.state/meta.json` and everything in `src/`.

Every string literal in those files was scanned for `src`, `source`, `.py`, `python`, `interpreter`, `runtime`,
`script` and `stdlib`, and each match was read.

## Result

No sentence in the text sent to the model says that the runtime source is in the session. The prompt, the tool
description, the status line, the harness notes, the context block and the Harbor preamble need no change.

Two texts the model can read describe source or an interpreter:

| Current sentence | Where the model sees it | Proposed sentence |
|---|---|---|
| `# Freehand runner for a session directory holding src/ (container mode): start once; source edits never restart it.` | Line 2 of `src/run.sh` in a container session, if the model reads that file. After ticket 20, `src/` holds `run.sh` and the compiled runtime, with no source. | `# Freehand runner for a session directory holding src/ (container mode): start once; it is never restarted.` |
| `` `{command} tools <server>` lists a server's tools, ... `` with `{command}` set to `<python> -m freehand` | The `<mcp_servers>` part of the context block, when Freehand runs from a source checkout or a `PATH` without its installation. Not in container sessions. | No change to the sentence. Once the full `freehand` executable replaces Python (tickets 27 and 34), `{command}` becomes that executable's path. |

Before ticket 20, `src/agent.py` was also in the session, and its module docstring says "`src/` this code when the
runtime is copied into a container; edits are not reloaded". The binary session no longer holds that file, so the
sentence can no longer reach the model and needs no replacement.

## Decisions (ticket 21)

| Sentence | Decision | Approval |
|---|---|---|
| Line 2 of `src/run.sh` | Changed to the proposed sentence. | Maintainer, 2026-12-17 |
| The `{command} tools <server>` MCP note | Unchanged; `{command}` changes in tickets 27, 34. | Maintainer, 2026-12-17 |

No other sentence was presented or approved. `APPROVED_SENTENCES` in `tests/conformance/harness.py` records the
`src/run.sh` change as the only permitted difference, and `tests/conformance/test_model_visible.py` fails if any
other sentence in a container session's text differs or if a request sent to the model differs.

## Since ticket 34

The Python harness is gone. `tool_specs`, the status line and the harness notes are now in
`src/freehand/runtime/agent.ts`, `providers.ts`, `compaction.ts` and `progress.ts`. `tests/conformance` still
compares what the model sees with the frozen expected outputs. `{command}` in the MCP note is `freehand mcp`, or the
executable's path followed by `mcp` when the `freehand` on `PATH` is another installation.
