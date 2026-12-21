#!/usr/bin/env bash
set -euo pipefail

# One-shot host migration from the 4 legacy repos (mac-bootstrap, alex-skills,
# opencode_config, .claude) onto acastro2/setup.
# Never touches ~/.local/state/harness/current or runtime secrets/state.
# Bash 3.2 compatible (macOS default /bin/bash).

PROFILE="auto"
SOURCE_DIR=""
REPO_URL="https://github.com/acastro2/setup.git"
INSTALL_DIR=""
HOME_DIR="$HOME"
BACKUP_DIR=""
DELETE_BACKUPS=0
DRY_RUN=0
ASSUME_YES=0
RESOLVED_PROFILE=""
BACKUP_USED=0

usage() {
  cat >&2 <<EOF
Usage: ${0##*/} [--profile auto|home|work] [--source-dir <dir>] [--repo-url <url>] [--install-dir <dir>] [--home <dir>] [--backup-dir <dir>] [--delete-backups] [--dry-run] [--yes]
EOF
}

strip_trailing_slash() {
  local p="$1"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}

resolve_dir() {
  local p="$1"
  p="$(strip_trailing_slash "$p")"
  if [ -d "$p" ]; then
    (cd "$p" && pwd -P)
  else
    printf '%s' "$p"
  fi
}

log() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY-RUN %s\n' "$1"
  else
    printf '%s\n' "$1"
  fi
}

log_warn() {
  printf 'WARN: %s\n' "$1" >&2
}

link_points_into() {
  local link="$1"
  local prefix="$2"
  local target=""
  local target_dir=""
  local target_base=""
  local resolved_dir=""

  [ -L "$link" ] || return 1
  target="$(readlink "$link")" || return 1
  case "$target" in
    "$prefix"|"$prefix"/*) return 0 ;;
  esac
  case "$target" in
    /*) ;;
    *)
      target="$(dirname "$link")/$target"
      ;;
  esac
  target_dir="$(dirname "$target")"
  target_base="$(basename "$target")"
  if [ -d "$target_dir" ]; then
    resolved_dir="$(cd "$target_dir" && pwd -P)"
    case "$resolved_dir/$target_base" in
      "$prefix"|"$prefix"/*) return 0 ;;
    esac
  fi
  return 1
}

move_to_backup() {
  local src="$1"
  local dst="$2"
  local dst_dir=""
  local final_dst="$dst"
  local i=1

  if [ ! -e "$src" ] && [ ! -L "$src" ]; then
    return 0
  fi

  # Avoid overwriting an earlier backup entry if --backup-dir is reused.
  if [ -e "$final_dst" ] || [ -L "$final_dst" ]; then
    while [ -e "${dst}.${i}" ] || [ -L "${dst}.${i}" ]; do
      i=$((i + 1))
    done
    final_dst="${dst}.${i}"
  fi

  BACKUP_USED=1
  if [ "$DRY_RUN" -eq 1 ]; then
    log "MOVE: $src -> $final_dst"
    return 0
  fi

  dst_dir="$(dirname "$final_dst")"
  mkdir -p "$dst_dir"
  mv "$src" "$final_dst"
  log "MOVE: $src -> $final_dst"
}

detect_profile() {
  local f=""

  if [ "$PROFILE" != "auto" ]; then
    RESOLVED_PROFILE="$PROFILE"
    return 0
  fi

  for f in \
    "$HOME_DIR/.opencode/opencode.jsonc" \
    "$HOME_DIR/.config/setup/work-policy.json"; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      RESOLVED_PROFILE="work"
      return 0
    fi
  done

  for f in \
    "$HOME_DIR/.config/opencode/opencode.jsonc" \
    "$HOME_DIR/.claude/CLAUDE.md"; do
    if [ -f "$f" ] && [ ! -L "$f" ] && grep -qE 'myqlocal|ChamberlainGroup' "$f" 2>/dev/null; then
      RESOLVED_PROFILE="work"
      return 0
    fi
  done

  RESOLVED_PROFILE="home"
}

confirm_migration() {
  local answer=""

  if [ "$DRY_RUN" -eq 1 ] || [ "$ASSUME_YES" -eq 1 ]; then
    return 0
  fi

  if [ ! -t 0 ]; then
    printf 'ERROR: non-interactive stdin requires --yes or --dry-run\n' >&2
    exit 2
  fi

  printf 'Migration plan:\n'
  printf '  profile:     %s (requested: %s)\n' "$RESOLVED_PROFILE" "$PROFILE"
  printf '  home:        %s\n' "$HOME_DIR"
  printf '  install-dir: %s\n' "$INSTALL_DIR"
  printf '  backup-dir:  %s\n' "$BACKUP_DIR"
  printf '  delete-bak:  %s\n' "$DELETE_BACKUPS"
  printf 'Proceed? [y/N] '
  IFS= read -r answer || true
  case "$answer" in
    y|Y|yes|YES)
      return 0
      ;;
    *)
      printf 'Aborted.\n' >&2
      exit 1
      ;;
  esac
}

install_or_update_repo() {
  local parent_dir=""
  local sync_bin=""
  local resolved_src=""
  local resolved_dst=""

  if [ -e "$INSTALL_DIR/.git" ]; then
    sync_bin="$INSTALL_DIR/bin/setup-sync"
    if git -C "$INSTALL_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
      if [ "$DRY_RUN" -eq 1 ]; then
        log "SYNC: $sync_bin $INSTALL_DIR"
        return 0
      fi
      if [ -x "$sync_bin" ]; then
        log "SYNC: $sync_bin $INSTALL_DIR"
        if ! "$sync_bin" "$INSTALL_DIR"; then
          log_warn "setup-sync returned non-zero for $INSTALL_DIR; keeping existing checkout"
        fi
      else
        log_warn "$sync_bin not found or not executable; keeping existing checkout"
      fi
    else
      log "KEEP: $INSTALL_DIR (no upstream configured)"
    fi
    return 0
  fi

  if [ -e "$INSTALL_DIR" ] && [ ! -d "$INSTALL_DIR" ]; then
    printf 'ERROR: install-dir exists and is not a directory: %s\n' "$INSTALL_DIR" >&2
    exit 1
  fi

  if [ -d "$INSTALL_DIR" ]; then
    # Refuse to overwrite a non-empty non-git directory.
    if [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
      printf 'ERROR: install-dir exists and is not a git repo: %s\n' "$INSTALL_DIR" >&2
      exit 1
    fi
  fi

  parent_dir="$(dirname "$INSTALL_DIR")"

  if [ -n "$SOURCE_DIR" ]; then
    resolved_src="$(resolve_dir "$SOURCE_DIR")"
    resolved_dst="$(resolve_dir "$INSTALL_DIR")"
    if [ "$resolved_src" = "$resolved_dst" ]; then
      log "KEEP: $INSTALL_DIR (same as --source-dir)"
      return 0
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      log "COPY: $resolved_src -> $INSTALL_DIR"
      return 0
    fi
    # Copy preserves working tree, staged index, and .git even before first commit.
    mkdir -p "$INSTALL_DIR"
    cp -Rp "$resolved_src/." "$INSTALL_DIR/"
    log "COPY: $resolved_src -> $INSTALL_DIR"
  else
    if [ "$DRY_RUN" -eq 1 ]; then
      log "CLONE: $REPO_URL -> $INSTALL_DIR"
      return 0
    fi
    mkdir -p "$parent_dir"
    git clone "$REPO_URL" "$INSTALL_DIR"
    log "CLONE: $REPO_URL -> $INSTALL_DIR"
  fi
}

retire_opencode() {
  local oc_dir="$HOME_DIR/.config/opencode"
  local bak_dir="$BACKUP_DIR/opencode"
  local item=""
  local entry=""
  local base=""

  if [ -L "$oc_dir" ]; then
    printf 'ERROR: %s is a symlink; refusing to migrate whole-directory symlink\n' "$oc_dir" >&2
    exit 1
  fi
  if [ ! -d "$oc_dir" ]; then
    return 0
  fi

  if [ -e "$oc_dir/.git" ] || [ -L "$oc_dir/.git" ]; then
    move_to_backup "$oc_dir/.git" "$bak_dir/.git"
  fi

  # Named legacy entries only; never touches .secrets/, service.json, node_modules/.
  for item in \
    opencode.jsonc AGENTS.md cli.json agents commands bin \
    .github .gitignore REVIEW.md docs evals \
    herdr-opencode herdr-opencode-tab-label herdr-tui-session.js \
    open-sessions plugin-extras rex-opencode-tab-label scripts tests; do
    entry="$oc_dir/$item"
    if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    if link_points_into "$entry" "$INSTALL_DIR"; then
      continue
    fi
    move_to_backup "$entry" "$bak_dir/$item"
  done

  if [ -d "$oc_dir/plugins" ] && [ ! -L "$oc_dir/plugins" ]; then
    for entry in \
      "$oc_dir/plugins"/*.ts \
      "$oc_dir/plugins"/*.js \
      "$oc_dir/plugins"/*.harness-bak*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      base="$(basename "$entry")"
      case "$base" in
        rex-agent-restore) continue ;;
      esac
      if link_points_into "$entry" "$INSTALL_DIR"; then
        continue
      fi
      move_to_backup "$entry" "$bak_dir/plugins/$base"
    done
  fi

  for entry in "$oc_dir"/*.harness-bak* "$oc_dir"/.*.harness-bak*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base="$(basename "$entry")"
    move_to_backup "$entry" "$bak_dir/$base"
  done
}

retire_claude() {
  local cl_dir="$HOME_DIR/.claude"
  local bak_dir="$BACKUP_DIR/claude"
  local item=""
  local entry=""
  local base=""

  if [ -L "$cl_dir" ]; then
    printf 'ERROR: %s is a symlink; refusing to migrate whole-directory symlink\n' "$cl_dir" >&2
    exit 1
  fi
  if [ ! -d "$cl_dir" ]; then
    return 0
  fi

  if [ -e "$cl_dir/.git" ] || [ -L "$cl_dir/.git" ]; then
    move_to_backup "$cl_dir/.git" "$bak_dir/.git"
  fi

  # Named legacy entries only; never touches .credentials.json, .claude.json,
  # projects/, sessions/, history.jsonl, settings.json, plugins/, skills/synced/.
  for item in CLAUDE.md agents commands hooks; do
    entry="$cl_dir/$item"
    if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    if link_points_into "$entry" "$INSTALL_DIR"; then
      continue
    fi
    move_to_backup "$entry" "$bak_dir/$item"
  done

  for entry in "$cl_dir"/settings.json.harness-bak*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base="$(basename "$entry")"
    move_to_backup "$entry" "$bak_dir/$base"
  done
}

retire_agents_skills() {
  local agents_dir="$HOME_DIR/.agents"
  local skills_dir="$agents_dir/skills"
  local bak_root="$BACKUP_DIR/agents-skills"
  local bak_skills="$bak_root/skills"
  local entry=""
  local base=""
  local canon_src=""
  local scan_dir=""
  local tracked=""
  local saved_canon=""

  if [ -e "$skills_dir/.git" ] || [ -L "$skills_dir" ]; then
    scan_dir="$skills_dir"
    if [ -d "$scan_dir" ]; then
      for entry in "$scan_dir"/canon-*; do
        [ -d "$entry" ] || continue
        base="$(basename "$entry")"
        tracked=""
        if [ -e "$scan_dir/.git" ]; then
          tracked="$(git -C "$scan_dir" ls-files -- "$base" 2>/dev/null || true)"
        fi
        if [ -z "$tracked" ]; then
          if [ -z "$saved_canon" ]; then
            saved_canon="$base"
          else
            saved_canon="${saved_canon}"$'\n'"$base"
          fi
        fi
      done
    fi

    if [ -L "$skills_dir" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        log "MOVE: $skills_dir -> $bak_skills"
        log "MKDIR: $skills_dir"
        if [ -n "$saved_canon" ]; then
          while IFS= read -r base; do
            [ -n "$base" ] || continue
            log "COPY-BACK: $skills_dir/$base (untracked canon-* dir)"
          done <<EOF
$saved_canon
EOF
        fi
      else
        local link_target=""
        link_target="$(resolve_dir "$skills_dir")"
        move_to_backup "$skills_dir" "$bak_skills"
        mkdir -p "$skills_dir"
        log "MKDIR: $skills_dir"
        if [ -n "$saved_canon" ] && [ -d "$link_target" ]; then
          while IFS= read -r base; do
            [ -n "$base" ] || continue
            cp -Rp "$link_target/$base" "$skills_dir/$base"
            log "COPY-BACK: $link_target/$base -> $skills_dir/$base"
          done <<EOF
$saved_canon
EOF
        fi
      fi
    else
      if [ "$DRY_RUN" -eq 1 ]; then
        log "MOVE: $skills_dir -> $bak_skills"
        log "MKDIR: $skills_dir"
        if [ -n "$saved_canon" ]; then
          while IFS= read -r base; do
            [ -n "$base" ] || continue
            log "COPY-BACK: $bak_skills/$base -> $skills_dir/$base"
          done <<EOF
$saved_canon
EOF
        fi
      else
        move_to_backup "$skills_dir" "$bak_skills"
        mkdir -p "$skills_dir"
        log "MKDIR: $skills_dir"
        if [ -n "$saved_canon" ]; then
          while IFS= read -r base; do
            [ -n "$base" ] || continue
            canon_src="$bak_skills/$base"
            if [ -d "$canon_src" ]; then
              cp -Rp "$canon_src" "$skills_dir/$base"
              log "COPY-BACK: $canon_src -> $skills_dir/$base"
            fi
          done <<EOF
$saved_canon
EOF
        fi
      fi
    fi
  fi

  if [ -d "$agents_dir" ] && [ ! -L "$agents_dir" ]; then
    for entry in "$agents_dir"/skills.pre-sync-*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      base="$(basename "$entry")"
      move_to_backup "$entry" "$bak_root/$base"
    done
  fi
}

retire_legacy_repos() {
  local bak_root="$BACKUP_DIR/legacy-repos"
  local resolved_install=""
  local resolved_source=""
  local candidate=""
  local resolved_cand=""
  local base=""

  resolved_install="$(resolve_dir "$INSTALL_DIR")"
  if [ -n "$SOURCE_DIR" ]; then
    resolved_source="$(resolve_dir "$SOURCE_DIR")"
  fi

  for candidate in \
    "$HOME_DIR/Developer/github/acastro2/mac-bootstrap" \
    "$HOME_DIR/.local/share/den"; do
    if [ ! -e "$candidate" ] && [ ! -L "$candidate" ]; then
      continue
    fi
    resolved_cand="$(resolve_dir "$candidate")"
    if [ "$resolved_cand" = "$resolved_install" ]; then
      continue
    fi
    if [ -n "$resolved_source" ] && [ "$resolved_cand" = "$resolved_source" ]; then
      continue
    fi
    base="$(basename "$candidate")"
    move_to_backup "$candidate" "$bak_root/$base"
  done
}

ensure_local_bin_link() {
  local src="$1"
  local name="$2"
  local bin_dir="$HOME_DIR/.local/bin"
  local dst="$bin_dir/$name"
  local current=""

  if [ ! -e "$src" ] && [ ! -L "$src" ]; then
    return 0
  fi

  if [ -L "$dst" ]; then
    current="$(readlink "$dst")"
    if [ "$current" = "$src" ]; then
      return 0
    fi
  elif [ -e "$dst" ]; then
    log_warn "$dst exists and is not a symlink; leaving untouched"
    return 0
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    log "LINK: $dst -> $src"
    return 0
  fi

  mkdir -p "$bin_dir"
  ln -sfn "$src" "$dst"
  log "LINK: $dst -> $src"
}

retrofit_host() {
  local apply_bin="$INSTALL_DIR/bin/setup-apply"
  local doctor_bin="$INSTALL_DIR/bin/setup-doctor"
  local doctor_rc=0
  local tool=""

  if [ "$DRY_RUN" -eq 1 ]; then
    log "RUN: $apply_bin --profile $RESOLVED_PROFILE --home $HOME_DIR --repo $INSTALL_DIR"
    for tool in setup-sync setup-apply setup-doctor; do
      log "LINK: $HOME_DIR/.local/bin/$tool -> $INSTALL_DIR/bin/$tool"
    done
    if [ -e "$INSTALL_DIR/bootstrap/bin/den" ] || { [ -n "$SOURCE_DIR" ] && [ -e "$SOURCE_DIR/bootstrap/bin/den" ]; }; then
      log "LINK: $HOME_DIR/.local/bin/den -> $INSTALL_DIR/bootstrap/bin/den"
    else
      log "LINK: $HOME_DIR/.local/bin/den -> $INSTALL_DIR/bootstrap/bin/den (if present)"
    fi
    log "RUN: $doctor_bin --profile $RESOLVED_PROFILE --home $HOME_DIR --repo $INSTALL_DIR"
    if [ "$DELETE_BACKUPS" -eq 1 ]; then
      log "DELETE-BACKUPS: $BACKUP_DIR (only if setup-doctor exits 0)"
    else
      log "KEEP-BACKUPS: $BACKUP_DIR"
    fi
    return 0
  fi

  if [ ! -x "$apply_bin" ]; then
    printf 'ERROR: setup-apply not found or not executable: %s\n' "$apply_bin" >&2
    exit 1
  fi

  log "RUN: $apply_bin --profile $RESOLVED_PROFILE --home $HOME_DIR --repo $INSTALL_DIR"
  "$apply_bin" --profile "$RESOLVED_PROFILE" --home "$HOME_DIR" --repo "$INSTALL_DIR"

  for tool in setup-sync setup-apply setup-doctor; do
    ensure_local_bin_link "$INSTALL_DIR/bin/$tool" "$tool"
  done
  ensure_local_bin_link "$INSTALL_DIR/bootstrap/bin/den" "den"

  if [ ! -x "$doctor_bin" ]; then
    printf 'ERROR: setup-doctor not found or not executable: %s\n' "$doctor_bin" >&2
    exit 1
  fi

  log "RUN: $doctor_bin --profile $RESOLVED_PROFILE --home $HOME_DIR --repo $INSTALL_DIR"
  "$doctor_bin" --profile "$RESOLVED_PROFILE" --home "$HOME_DIR" --repo "$INSTALL_DIR" || doctor_rc=$?

  if [ "$DELETE_BACKUPS" -eq 1 ] && [ "$doctor_rc" -eq 0 ]; then
    if [ -d "$BACKUP_DIR" ]; then
      case "$BACKUP_DIR" in
        ""|"/"|"$HOME_DIR")
          log_warn "refusing to delete unsafe backup-dir: $BACKUP_DIR"
          ;;
        *)
          rm -rf "$BACKUP_DIR"
          log "DELETED-BACKUPS: $BACKUP_DIR"
          ;;
      esac
    fi
  elif [ -d "$BACKUP_DIR" ]; then
    printf 'Backups kept at: %s\n' "$BACKUP_DIR"
  elif [ "$BACKUP_USED" -eq 0 ]; then
    printf 'No legacy entries moved; backup-dir not created.\n'
  fi

  return "$doctor_rc"
}

main() {
  local stamp=""

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --profile)
        [ "$#" -ge 2 ] || { printf 'Missing value for --profile\n' >&2; usage; return 2; }
        PROFILE="$2"
        shift 2
        ;;
      --source-dir)
        [ "$#" -ge 2 ] || { printf 'Missing value for --source-dir\n' >&2; usage; return 2; }
        SOURCE_DIR="$2"
        shift 2
        ;;
      --repo-url)
        [ "$#" -ge 2 ] || { printf 'Missing value for --repo-url\n' >&2; usage; return 2; }
        REPO_URL="$2"
        shift 2
        ;;
      --install-dir)
        [ "$#" -ge 2 ] || { printf 'Missing value for --install-dir\n' >&2; usage; return 2; }
        INSTALL_DIR="$2"
        shift 2
        ;;
      --home)
        [ "$#" -ge 2 ] || { printf 'Missing value for --home\n' >&2; usage; return 2; }
        HOME_DIR="$2"
        shift 2
        ;;
      --backup-dir)
        [ "$#" -ge 2 ] || { printf 'Missing value for --backup-dir\n' >&2; usage; return 2; }
        BACKUP_DIR="$2"
        shift 2
        ;;
      --delete-backups)
        DELETE_BACKUPS=1
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --yes)
        ASSUME_YES=1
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

  case "$PROFILE" in
    auto|home|work) ;;
    *)
      printf 'Invalid profile: %s (expected auto, home, or work)\n' "$PROFILE" >&2
      usage
      return 2
      ;;
  esac

  HOME_DIR="$(resolve_dir "$HOME_DIR")"

  if [ -z "$INSTALL_DIR" ]; then
    INSTALL_DIR="$HOME_DIR/.local/share/setup"
  else
    INSTALL_DIR="$(resolve_dir "$INSTALL_DIR")"
  fi

  if [ -z "$BACKUP_DIR" ]; then
    stamp="$(date +%Y%m%d-%H%M%S)"
    BACKUP_DIR="$HOME_DIR/.local/state/setup-migration/$stamp"
  else
    BACKUP_DIR="$(resolve_dir "$BACKUP_DIR")"
  fi

  if [ -n "$SOURCE_DIR" ]; then
    if [ ! -d "$SOURCE_DIR" ]; then
      printf 'ERROR: source-dir not found: %s\n' "$SOURCE_DIR" >&2
      return 1
    fi
    SOURCE_DIR="$(resolve_dir "$SOURCE_DIR")"
  fi

  detect_profile
  printf 'Profile: %s (requested: %s)\n' "$RESOLVED_PROFILE" "$PROFILE"

  confirm_migration

  install_or_update_repo
  retire_opencode
  retire_claude
  retire_agents_skills
  retire_legacy_repos
  retrofit_host
}

main "$@"
