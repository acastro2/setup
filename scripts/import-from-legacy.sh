#!/usr/bin/env bash
set -euo pipefail

# Import allowlisted non-secret files from legacy checkouts into acastro2/setup.
# Writes the harness plugin loader (harness/src/adapters/opencode-plugin.ts) instead of copying plugins/harness.ts.
# Bash 3.2 compatible (macOS default /bin/bash).

TARGET_DIR=""
DRY_RUN=0

LEGACY_MAC_BOOTSTRAP="${LEGACY_MAC_BOOTSTRAP:-$HOME/Developer/github/acastro2/mac-bootstrap}"
LEGACY_ALEX_SKILLS="${LEGACY_ALEX_SKILLS:-$HOME/Developer/github/acastro2/alex-skills}"
LEGACY_HARNESS="${LEGACY_HARNESS:-}"
LEGACY_KB="${LEGACY_KB:-}"
LEGACY_OPENCODE_CONFIG="${LEGACY_OPENCODE_CONFIG:-$HOME/Developer/github/acastro2/opencode_config}"
LEGACY_CLAUDE="${LEGACY_CLAUDE:-$HOME/Developer/github/acastro2/.claude}"

usage() {
  printf 'Usage: %s [--target <setup-repo>] [--dry-run]\n' "${0##*/}" >&2
}

require_rsync() {
  if ! command -v rsync >/dev/null 2>&1; then
    printf 'ERROR: rsync is required\n' >&2
    exit 1
  fi
}

sync_dir() {
  local src="$1"
  local dst="$2"
  shift 2

  if [ ! -d "$src" ]; then
    printf 'SKIP: missing source %s\n' "$src"
    return 0
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY-RUN SYNC: %s/ -> %s/\n' "$src" "$dst"
    rsync -a -n \
      --exclude='.git' \
      --exclude='node_modules' \
      --exclude='.secrets' \
      --exclude='service.json' \
      --exclude='*.bak*' \
      --exclude='*.harness-bak*' \
      --exclude='*cookies.json' \
      --exclude='opencode-charts' \
      --exclude='bard/' \
      --exclude='gather/' \
      --exclude='.pytest_cache' \
      --exclude='__pycache__' \
      --exclude='agents/ad_dns_updater.md' \
      --exclude='agents/sharepoint.md' \
      --exclude='plugins/rex-agent-restore' \
      --exclude='plugins/harness.ts' \
      ${@+"$@"} \
      "$src/" "$dst/"
  else
    printf 'SYNC: %s/ -> %s/\n' "$src" "$dst"
    mkdir -p "$dst"
    rsync -a \
      --exclude='.git' \
      --exclude='node_modules' \
      --exclude='.secrets' \
      --exclude='service.json' \
      --exclude='*.bak*' \
      --exclude='*.harness-bak*' \
      --exclude='*cookies.json' \
      --exclude='opencode-charts' \
      --exclude='bard/' \
      --exclude='gather/' \
      --exclude='.pytest_cache' \
      --exclude='__pycache__' \
      --exclude='agents/ad_dns_updater.md' \
      --exclude='agents/sharepoint.md' \
      --exclude='plugins/rex-agent-restore' \
      --exclude='plugins/harness.ts' \
      ${@+"$@"} \
      "$src/" "$dst/"
  fi
}

sync_named_entry() {
  local src_root="$1"
  local dst_root="$2"
  local name="$3"
  local src="$src_root/$name"
  local dst="$dst_root/$name"

  if [ ! -e "$src" ]; then
    return 0
  fi

  if [ -d "$src" ]; then
    case "$name" in
      agents)
        sync_dir "$src" "$dst" \
          --exclude='/ad_dns_updater.md' \
          --exclude='/sharepoint.md'
        ;;
      plugins)
        sync_dir "$src" "$dst" \
          --exclude='/rex-agent-restore' \
          --exclude='/harness.ts'
        ;;
      *)
        sync_dir "$src" "$dst"
        ;;
    esac
    return 0
  fi

  # Skip excluded file names even when named directly.
  case "$name" in
    service.json|*.bak*|*.harness-bak*|*cookies.json)
      return 0
      ;;
  esac

  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY-RUN COPY: %s -> %s\n' "$src" "$dst"
  else
    mkdir -p "$dst_root"
    rsync -a "$src" "$dst"
    printf 'COPY: %s -> %s\n' "$src" "$dst"
  fi
}

write_harness_loader() {
  local loader_path="$TARGET_DIR/clients/opencode/plugins/harness.ts"

  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY-RUN WRITE: %s (harness opencode-plugin.ts loader)\n' "$loader_path"
    return 0
  fi

  mkdir -p "$(dirname "$loader_path")"
  cat > "$loader_path" <<'EOF'
// Maintained in acastro2/setup clients/opencode/plugins/harness.ts.
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
const CURRENT = join(homedir(), ".local", "state", "harness", "current")
export default {
  id: "harness",
  async setup(ctx: any) {
    const m = await import(`${realpathSync(CURRENT)}/harness/src/adapters/opencode-plugin.ts`)
    return m.default.setup(ctx)
  },
}
EOF
  printf 'WRITE: %s (harness opencode-plugin.ts loader)\n' "$loader_path"
}

import_opencode_config() {
  local dst="$TARGET_DIR/clients/opencode"
  local item=""
  local plugin=""
  local base=""

  if [ ! -d "$LEGACY_OPENCODE_CONFIG" ]; then
    printf 'SKIP: missing source %s\n' "$LEGACY_OPENCODE_CONFIG"
    return 0
  fi

  for item in \
    opencode.jsonc AGENTS.md cli.json agents commands bin \
    .github .gitignore REVIEW.md docs evals \
    herdr-opencode herdr-opencode-tab-label herdr-tui-session.js \
    open-sessions plugin-extras rex-opencode-tab-label scripts tests; do
    sync_named_entry "$LEGACY_OPENCODE_CONFIG" "$dst" "$item"
  done

  if [ -d "$LEGACY_OPENCODE_CONFIG/plugins" ]; then
    for plugin in "$LEGACY_OPENCODE_CONFIG/plugins"/*; do
      [ -e "$plugin" ] || continue
      base="$(basename "$plugin")"
      case "$base" in
        harness.ts|rex-agent-restore|*.bak*|*.harness-bak*|*cookies.json)
          continue
          ;;
      esac
      sync_named_entry "$LEGACY_OPENCODE_CONFIG/plugins" "$dst/plugins" "$base"
    done
  fi
}

import_claude_config() {
  local dst="$TARGET_DIR/clients/claude"
  local item=""

  if [ ! -d "$LEGACY_CLAUDE" ]; then
    printf 'SKIP: missing source %s\n' "$LEGACY_CLAUDE"
    return 0
  fi

  for item in CLAUDE.md agents commands hooks settings.json.template; do
    sync_named_entry "$LEGACY_CLAUDE" "$dst" "$item"
  done
}

main() {
  local script_dir=""
  local harness_src=""
  local kb_src=""

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --target)
        [ "$#" -ge 2 ] || { printf 'Missing value for --target\n' >&2; usage; return 2; }
        TARGET_DIR="$2"
        shift 2
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        printf 'Unknown argument: %s\n' "$1" >&2
        usage
        return 2
        ;;
    esac
  done

  require_rsync

  if [ -z "$TARGET_DIR" ]; then
    script_dir="$(cd "$(dirname "$0")" && pwd -P)"
    TARGET_DIR="$(cd "$script_dir/.." && pwd -P)"
  else
    if [ ! -d "$TARGET_DIR" ]; then
      printf 'ERROR: target directory not found: %s\n' "$TARGET_DIR" >&2
      return 1
    fi
    TARGET_DIR="$(cd "$TARGET_DIR" && pwd -P)"
  fi

  sync_dir "$LEGACY_MAC_BOOTSTRAP" "$TARGET_DIR/bootstrap"
  sync_dir "$LEGACY_ALEX_SKILLS" "$TARGET_DIR/skills" \
    --exclude='/harness/' \
    --exclude='/kb/'

  harness_src="${LEGACY_HARNESS:-$LEGACY_ALEX_SKILLS/harness}"
  kb_src="${LEGACY_KB:-$LEGACY_ALEX_SKILLS/kb}"
  sync_dir "$harness_src" "$TARGET_DIR/harness"
  sync_dir "$kb_src" "$TARGET_DIR/kb"

  import_opencode_config
  import_claude_config
  write_harness_loader

  if [ "$DRY_RUN" -eq 0 ]; then
    if [ ! -f "$TARGET_DIR/scripts/leak-check.sh" ]; then
      printf 'ERROR: missing %s/scripts/leak-check.sh\n' "$TARGET_DIR" >&2
      return 1
    fi
    (cd "$TARGET_DIR" && bash "$TARGET_DIR/scripts/leak-check.sh")
  else
    printf 'DRY-RUN: skipped leak-check.sh\n'
  fi

  return 0
}

main "$@"
