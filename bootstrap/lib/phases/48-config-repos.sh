# shellcheck shell=bash
# lib/phases/48-config-repos.sh — sync and apply the acastro2/setup monorepo
# (OpenCode, Claude Code, shared agent skills, CLI links).
# Contract: docs/den/CONTRACT.md ("Host vs VM"). Bash 3.2.

den_phase config-repos \
  --title "Config repos" \
  --about "Sync and apply the setup monorepo (OpenCode, Claude Code, agent skills)" \
  --os any \
  --needs "net"

phase_config_repos() {
  local repo="" sync_out="" sync_rc=0 profile="" doctor_out="" doctor_rc=0
  local line="" opencode_install="" kb_bin=""

  repo=$(cd "$DEN_ROOT/.." && pwd -P) || den_fail "cannot resolve setup repo root from $DEN_ROOT" "den up --only=config-repos"

  if [ ! -x "$repo/bin/setup-sync" ] || [ ! -x "$repo/bin/setup-apply" ] || [ ! -x "$repo/bin/setup-doctor" ]; then
    den_fail "missing setup-sync, setup-apply, or setup-doctor in $repo/bin" "check $repo/bin"
  fi

  sync_rc=0
  sync_out=$("$repo/bin/setup-sync" "$repo" 2>&1) || sync_rc=$?
  if [ "$sync_rc" -eq 0 ]; then
    ui_ok "${sync_out:-setup repo synced}"
  else
    ui_warn "setup-sync skipped or failed (continuing with local checkout): ${sync_out:-exit $sync_rc}"
  fi

  if [ -n "${SETUP_PROFILE:-}" ]; then
    profile=$SETUP_PROFILE
  elif [ -e "$HOME/.opencode/opencode.jsonc" ] || [ -L "$HOME/.opencode/opencode.jsonc" ] ||
    [ -e "$HOME/.config/setup/work-policy.json" ] || [ -L "$HOME/.config/setup/work-policy.json" ]; then
    profile="work"
  else
    profile="home"
  fi

  if ! "$repo/bin/setup-apply" --profile "$profile" --home "$HOME" --repo "$repo"; then
    den_fail "setup-apply failed for profile $profile" "$repo/bin/setup-apply --profile $profile --home $HOME --repo $repo"
  fi
  ui_ok "setup-apply complete (profile: $profile)"

  doctor_rc=0
  doctor_out=$("$repo/bin/setup-doctor" --profile "$profile" --home "$HOME" --repo "$repo" 2>&1) || doctor_rc=$?
  if [ -n "$doctor_out" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && ui_info "setup-doctor: $line"
    done <<EOF
$doctor_out
EOF
  fi
  if [ "$doctor_rc" -ne 0 ]; then
    den_fail "setup-doctor failed for profile $profile" "$repo/bin/setup-doctor --profile $profile --home $HOME --repo $repo"
  fi

  opencode_install="$repo/clients/opencode/bin/install.sh"
  if [ -x "$opencode_install" ]; then
    if "$opencode_install" >/dev/null 2>&1; then
      ui_step "refreshed OpenCode CLI links in ~/.local/bin"
    else
      ui_warn "$opencode_install failed; ~/.local/bin/jev may be stale"
    fi
  fi

  kb_bin="$repo/kb/bin/kb"
  if [ -x "$kb_bin" ]; then
    if ! mkdir -p "$HOME/.local/bin" 2>/dev/null; then
      ui_warn "could not create ~/.local/bin for kb"
    elif [ "$(readlink "$HOME/.local/bin/kb" 2>/dev/null)" != "$kb_bin" ]; then
      if ln -sfn "$kb_bin" "$HOME/.local/bin/kb" 2>/dev/null; then
        ui_step "linked ~/.local/bin/kb -> $kb_bin"
      else
        ui_warn "could not link ~/.local/bin/kb -> $kb_bin"
      fi
    fi
  fi
}
