#!/usr/bin/env bash
# Is this repo green? One command, one exit code.
#
#   scripts/check.sh            # the rules, then every offline test suite
#
# Each suite keeps its own interpreter and dependencies: three run under pytest, two under
# unittest, and project-management/scribe needs pyusb. That is why
# this is a script and not one pytest invocation: the interpreter is the thing that varies,
# so the script owns it in one place.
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
run_in() { local dir="$1"; shift; step "$* (in $dir)"; ( cd "$dir" && "$@" ) || failures=$((failures + 1)); }

# --- build upstream-backed skills (writes ignored skills/.build) --------------
run bun scripts/skills_build.ts

# --- rules ---------------------------------------------------------------------
run env PYTHONPATH="$ROOT/scripts" "$UV" run --with pyyaml==6.0.4 python -m skillcheck

# --- tests ---------------------------------------------------------------------
run env PYTHONPATH="$ROOT/scripts" "$UV" run --with pytest==9.2.0 --with pyyaml==6.0.4 --with requests==2.34.2 python -m pytest scripts/tests -q
run_in skills "$UV" run --with pytest==9.2.0 --with requests==2.34.2 python -m pytest browser-control/cookie-auth/tests -q
run_in skills "$UV" run --with pytest==9.2.0 python -m pytest project-management/tests/lessons -q
run_in skills "$UV" run --with pytest==9.2.0 python -m pytest project-management/tests/weekly -q
run_in skills "$UV" run --with pytest==9.2.0 python -m pytest project-management/tests/test_desk.py -q
run_in skills "$UV" run --with pytest==9.2.0 --with pyusb==1.3.1 python -m pytest project-management/scribe/tests -q
run_in skills python3 -m unittest discover -s coding/tests -p 'test_*.py'
run_in skills python3 -m unittest discover -s prompting/tests -p 'test_*.py'
run_in skills python3 -m unittest discover -s project-management/tests/curator -p 'test_*.py'
# Apple Events exist only on macOS and the suite raises by design elsewhere, so skip it
# rather than fail the gate on a Linux runner.
if [ "$(uname -s)" = "Darwin" ]; then
  run_in skills python3 -m unittest discover -s browser-control/apple-events/tests -p 'test_*.py'
else
  echo "== browser-control/apple-events: skipping (Apple Events need macOS)"
fi
run_in skills python3 -m unittest discover -s writing/tests -p 'test_*.py'
run_in skills/project-management/m365/scripts python3 -m unittest tests
run_in skills bash research/tests/test_screen_cmd.sh

# --- verdict -------------------------------------------------------------------
printf '\n'
if [ "$failures" -ne 0 ]; then
  printf 'FAIL: %s of %s step(s) failed\n' "$failures" "$steps"
  exit 1
fi
printf 'PASS: %s step(s)\n' "$steps"
