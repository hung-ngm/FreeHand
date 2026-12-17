# Model-visible sentences about the runtime source

Ticket 20 of `IMPLEMENTATION_PLAN.md` lists every sentence the model can see that describes the runtime source being
present in a container session, with proposed wording. Nothing here is applied. Ticket 21 presents each one to the
maintainer and changes only what the maintainer approves.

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
