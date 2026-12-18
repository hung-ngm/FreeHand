#!/usr/bin/env bash
# Freehand runner for a session directory holding src/ (container mode): start once; it is never restarted.
H="${FREEHAND_SESSION:-/freehand}"
cd "$H" || exit 2
mkdir -p log .state
exec src/freehand-runtime 2>> log/stderr.log
