#!/usr/bin/env bash
# Is this repo green? One command, one exit code.
#
#   scripts/check.sh            # build the skills, then run skillcheck
#
# Nothing here touches the network after setup. skills_build.ts may run `git submodule update` if submodules are missing, and writes only to the ignored skills/.build/.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 2

UV="${UV:-uv}"

if ! command -v "$UV" >/dev/null 2>&1; then
  echo "check: uv is required (https://docs.astral.sh/uv/). Set UV=/path/to/uv to point at it." >&2
  exit 2
fi

steps=0
failures=0

step() { printf '\n== %s\n' "$*"; steps=$((steps + 1)); }
run() { step "$*"; "$@" || failures=$((failures + 1)); }

# --- build upstream-backed skills (writes ignored skills/.build) --------------
run bun scripts/skills_build.ts

# --- rules ---------------------------------------------------------------------
run env PYTHONPATH="$ROOT/scripts" "$UV" run --with pyyaml==6.0.4 python -m skillcheck

# --- verdict -------------------------------------------------------------------
printf '\n'
if [ "$failures" -ne 0 ]; then
  printf 'FAIL: %s of %s step(s) failed\n' "$failures" "$steps"
  exit 1
fi
printf 'PASS: %s step(s)\n' "$steps"
