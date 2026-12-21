#!/usr/bin/env bash
# Link the Jev scripts in this repo onto PATH so both harnesses can find them.
#
#   ./bin/install.sh            # links into ~/.local/bin (default)
#   ./bin/install.sh /some/dir  # links into a different dir
#
# Idempotent: re-run after a pull to refresh the links. The repo stays the
# single source of truth; nothing is copied.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${1:-$HOME/.local/bin}"

mkdir -p "$dest"

for f in jev jev-mcp; do
  chmod +x "$here/$f"
  ln -sfn "$here/$f" "$dest/$f"
  echo "linked $dest/$f -> $here/$f"
done

case ":$PATH:" in
  *":$dest:"*) ;;
  *) echo "WARN: $dest is not on PATH. Add it to your shell profile." >&2 ;;
esac

command -v jev-mcp >/dev/null 2>&1 || echo "WARN: jev-mcp not found on PATH in this shell." >&2
