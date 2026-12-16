#!/usr/bin/env bash
# Freehand runner for a session directory holding src/ (container mode): start once; source edits never restart it.
H="${FREEHAND_SESSION:-/freehand}"
cd "$H" || exit 2
mkdir -p log .state
[ -x src/freehand-runtime ] && exec src/freehand-runtime 2>> log/stderr.log
exec python3 src/agent.py 2>> log/stderr.log
