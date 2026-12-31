#!/usr/bin/env bash
# Link every skill in this repo into ~/.claude/skills, one symlink per skill.
# Why per skill: claude.ai syncs personal skills into ~/.claude/skills/synced/. With one symlink
# for the whole folder, that sync landed inside this repo, where OpenCode found stale copies.
# Upstream-backed skills are built first into skills/.build/<name>.
# Run it after you add or remove a skill. Safe to run again.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
repo="$root/skills"
dest="${HOME}/.claude/skills"
if [ -L "$dest" ]; then
  echo "$dest is still a symlink to the whole folder; remove it first (unlink \"$dest\")." >&2
  exit 1
fi
if command -v bun >/dev/null 2>&1; then
  bun "$root/scripts/skills_build.ts" >/dev/null
fi
mkdir -p "$dest"
for link in "$dest"/*; do
  [ -L "$link" ] && [ ! -e "$link" ] && { rm "$link"; echo "removed dangling $(basename "$link")"; }
done
link_skill() {
  local dir="$1" name="$2"
  [ -f "$dir/SKILL.md" ] || return 0
  [ -e "$dest/$name" ] || { ln -s "$dir" "$dest/$name"; echo "linked $name"; }
}
for dir in "$repo"/*/; do
  name="$(basename "$dir")"
  case "$name" in _*|.*) continue ;; esac
  link_skill "$repo/$name" "$name"
done
if [ -d "$repo/.build" ]; then
  for dir in "$repo"/.build/*/; do
    [ -d "$dir" ] || continue
    name="$(basename "$dir")"
    link_skill "$repo/.build/$name" "$name"
  done
fi
