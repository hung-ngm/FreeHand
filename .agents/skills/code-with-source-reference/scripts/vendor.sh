#!/usr/bin/env bash
# Vendor a library's source into this project with `git subtree`, then wire it
# up as read-only agent reference (AGENTS.md/CLAUDE.md, editor, tooling).
#
# Usage:
#   vendor.sh [options] <name> <repo-url> [ref]
#
#   <name>      directory name under the prefix, e.g. effect -> repos/effect
#   <repo-url>  git URL of the library's repository
#   [ref]       tag or branch to vendor; prefer the tag matching the installed
#               version (e.g. effect@3.12.1, v3.12.1). Default: remote HEAD.
#
# Options:
#   --update              pull a new ref into an existing subtree instead of adding
#   --package-path <p>    where the package lives inside a monorepo (packages/effect)
#   --prefix <dir>        parent directory for vendored repos (default: repos)
#   --no-wiring           only run git subtree; leave config files alone
#   --no-commit           apply wiring changes but leave them uncommitted
#
# Exit codes: 0 ok, 1 usage, 2 pre-flight failed (nothing changed), 3 git failed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX_DIR="repos"
PACKAGE_PATH=""
MODE="add"
WIRING=1
COMMIT=1

die() { local code=$1; shift; printf 'vendor.sh: %s\n' "$*" >&2; exit "$code"; }
usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --update) MODE="update"; shift ;;
    --package-path) [ $# -ge 2 ] || usage; PACKAGE_PATH="$2"; shift 2 ;;
    --prefix) [ $# -ge 2 ] || usage; PREFIX_DIR="${2%/}"; shift 2 ;;
    --no-wiring) WIRING=0; shift ;;
    --no-commit) COMMIT=0; shift ;;
    -h|--help) usage ;;
    -*) die 1 "unknown option: $1" ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done
[ ${#POSITIONAL[@]} -ge 2 ] && [ ${#POSITIONAL[@]} -le 3 ] || usage
NAME="${POSITIONAL[0]}"
URL="${POSITIONAL[1]}"
REF="${POSITIONAL[2]:-}"
case "$NAME" in */*|.*|"") die 1 "name must be a plain directory name, got '$NAME'" ;; esac
TARGET="$PREFIX_DIR/$NAME"

# --- pre-flight: fail before touching anything --------------------------------

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" \
  || die 2 "not inside a git repository. git subtree needs one: ask the user before running 'git init'."
cd "$ROOT"

git rev-parse --verify -q HEAD >/dev/null \
  || die 2 "the repository has no commits yet. git subtree needs at least one: ask the user before creating an initial commit."

git update-index -q --refresh >/dev/null 2>&1 || true
if ! git diff-index --quiet HEAD --; then
  {
    echo "vendor.sh: the working tree has uncommitted changes, and git subtree refuses to run with them:"
    git status --short | grep -v '^??' | sed 's/^/  /'
    echo "Ask the user whether to commit or stash them first. Do not do either on your own."
  } >&2
  exit 2
fi

if [ "$MODE" = "add" ] && [ -e "$TARGET" ]; then
  die 2 "$TARGET already exists. Use --update to pull a new ref into it."
fi
if [ "$MODE" = "update" ] && [ ! -d "$TARGET" ]; then
  die 2 "$TARGET does not exist. Run without --update to add it."
fi

# Resolve and validate the ref against the remote.
if [ -z "$REF" ]; then
  REF="$(git ls-remote --symref "$URL" HEAD 2>/dev/null | sed -n 's#^ref: refs/heads/\([^[:space:]]*\)[[:space:]]*HEAD$#\1#p')" \
    || true
  [ -n "$REF" ] || die 2 "could not reach $URL or find its default branch. Check the URL and network access."
  echo "vendor.sh: no ref given; using the remote default branch '$REF'." >&2
  echo "vendor.sh: if the project pins an older version, re-run with the matching tag instead." >&2
fi

if git ls-remote --exit-code "$URL" "refs/tags/$REF" "refs/heads/$REF" >/dev/null 2>&1; then
  :
elif printf '%s' "$REF" | grep -Eq '^[0-9a-f]{7,40}$'; then
  echo "vendor.sh: '$REF' looks like a commit; the remote must allow fetching it directly." >&2
else
  {
    echo "vendor.sh: '$REF' is not a branch or tag on $URL (or the remote is unreachable)."
    TAGS="$(git ls-remote --tags --refs "$URL" 2>/dev/null | sed 's#.*refs/tags/##' || true)"
    # Narrow the hint from the full version down to its major, so a typo'd
    # patch version still shows the tags for that minor/major.
    VER="$(printf '%s' "$REF" | grep -Eo '[0-9]+(\.[0-9]+)*' | head -1 || true)"
    CLOSE=""
    while [ -n "$VER" ] && [ -z "$CLOSE" ]; do
      CLOSE="$(printf '%s\n' "$TAGS" | grep -F "$VER" || true)"
      case "$VER" in *.*) VER="${VER%.*}" ;; *) VER="" ;; esac
    done
    [ -n "$CLOSE" ] || CLOSE="$TAGS"
    if [ -n "$CLOSE" ]; then
      echo "Tags on the remote that look close:"
      printf '%s\n' "$CLOSE" | tail -15 | sed 's/^/  /'
    fi
  } >&2
  exit 2
fi

# --- git subtree ---------------------------------------------------------------

mkdir -p "$PREFIX_DIR"
if [ "$MODE" = "add" ]; then
  git subtree add --prefix="$TARGET" "$URL" "$REF" --squash \
    -m "chore($PREFIX_DIR): vendor $NAME @ $REF" \
    || die 3 "git subtree add failed (see above). Nothing else was changed."
else
  git subtree pull --prefix="$TARGET" "$URL" "$REF" --squash \
    -m "chore($PREFIX_DIR): update $NAME to $REF" \
    || die 3 "git subtree pull failed (see above). Resolve any conflict, or 'git merge --abort'."
fi
SUBTREE_COMMIT="$(git rev-parse --short HEAD)"

if [ -n "$PACKAGE_PATH" ] && [ ! -d "$TARGET/${PACKAGE_PATH#/}" ]; then
  echo "vendor.sh: warning: --package-path '$PACKAGE_PATH' does not exist under $TARGET." >&2
fi

# --- wiring --------------------------------------------------------------------

CHANGED_FILES=()
TODOS=()
if [ "$WIRING" = 1 ]; then
  WIRE_ARGS=(--root "$ROOT" --prefix "$PREFIX_DIR" --name "$NAME" --ref "$REF")
  [ -n "$PACKAGE_PATH" ] && WIRE_ARGS+=(--package-path "$PACKAGE_PATH")
  WIRE_OUT="$(python3 -I "$SCRIPT_DIR/wire_project.py" "${WIRE_ARGS[@]}")" \
    || die 3 "wiring failed after the subtree commit $SUBTREE_COMMIT; the source is vendored, fix config by hand."
  while IFS= read -r line; do
    case "$line" in
      "CHANGED "*) CHANGED_FILES+=("${line#CHANGED }") ;;
      "TODO "*) TODOS+=("${line#TODO }") ;;
    esac
  done <<EOF
$WIRE_OUT
EOF

  if [ "$COMMIT" = 1 ] && [ ${#CHANGED_FILES[@]} -gt 0 ]; then
    git add -- "${CHANGED_FILES[@]}"
    git commit -q -m "chore($PREFIX_DIR): wire $TARGET as agent reference" -- "${CHANGED_FILES[@]}" \
      || die 3 "could not commit the wiring changes; they are applied but uncommitted."
  fi
fi

# --- summary -------------------------------------------------------------------

SIZE="$(du -sh "$TARGET" 2>/dev/null | cut -f1)"
echo
echo "Vendored $NAME @ $REF into $TARGET ($SIZE, squashed commit $SUBTREE_COMMIT)."
[ -n "$PACKAGE_PATH" ] && echo "Package source: $TARGET/${PACKAGE_PATH#/}"
if [ ${#CHANGED_FILES[@]} -gt 0 ]; then
  if [ "$COMMIT" = 1 ]; then echo "Wiring (committed):"; else echo "Wiring (uncommitted):"; fi
  printf '  %s\n' "${CHANGED_FILES[@]}"
fi
if [ ${#TODOS[@]} -gt 0 ]; then
  echo "Manual follow-ups (config this script won't rewrite):"
  printf '  - %s\n' "${TODOS[@]}"
fi
for guide in LLMS.md llms.txt AGENTS.md CLAUDE.md CONTRIBUTING.md; do
  [ -f "$TARGET/$guide" ] && echo "Read first: $TARGET/$guide"
done
exit 0
