# shellcheck shell=bash
# 26-macos-defaults.sh — keyboard, Finder, Dock and appearance.
# The preferences live in home/mise.macos-defaults.toml, rendered to
# ~/.config/mise/conf.d/den-macos-defaults.toml and applied with mise. A value
# that still differs after apply (an MDM profile can lock it) fails the phase.

den_phase macos-defaults \
  --title "macOS defaults" \
  --about "Key repeat, Finder, Dock, screenshots and dark mode" \
  --os macos \
  --toggle DEN_MACOS_DEFAULTS

phase_macos_defaults() {
  local dotfiles="${DEN_ROOT:-}/home"
  local target="$HOME/.config/mise/conf.d/den-macos-defaults.toml"
  local out="" status_json="" failed="" rc=0

  if ! command -v mise >/dev/null 2>&1; then
    den_skip "mise is not installed" "brew install mise, then run den fix"
  fi
  if ! mise dot --help >/dev/null 2>&1; then
    den_skip "mise is missing or too old for mise dot" "brew install mise || brew upgrade mise, then run den up --only=macos-defaults"
  fi
  if [ ! -r "$dotfiles/mise.toml" ] || [ ! -r "$dotfiles/mise.macos-defaults.toml" ]; then
    den_fail "no macOS defaults in mise config" \
      "restore home/mise.macos-defaults.toml and home/mise.toml in the den repo, then run den up --only=macos-defaults"
  fi
  mkdir -p "$HOME/.config/mise/conf.d"
  mise trust "$dotfiles/mise.toml" >/dev/null 2>&1 || ui_warn "mise trust failed; a shell may ask to trust the config"
  # Name the target: a bare apply also writes the dotfiles listed in home/mise.toml.
  if ! out=$(mise -C "$dotfiles" dot apply --yes "$target" 2>&1); then
    ui_err "mise dot apply failed"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /' >&2 || true
    den_fail "mise dot apply failed" "resolve the file mise names, then run den up --only=macos-defaults"
  fi

  ui_step "screenshots land in ~/Screenshots"
  mkdir -p "$HOME/Screenshots" 2>/dev/null || ui_warn "could not create ~/Screenshots"

  # From $HOME, so a mise.toml in the caller's folder cannot add settings.
  if out=$(mise -C "$HOME" bootstrap macos defaults apply --yes 2>&1); then
    rc=0
  else
    rc=$?
    ui_err "mise could not apply the macOS defaults"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /' >&2 || true
  fi

  # A locked key still differs after apply; name it and fail like a failed write.
  status_json=$(mise -C "$HOME" bootstrap macos defaults status --json 2>/dev/null) || status_json=""
  if printf '%s\n' "$status_json" | jq -e '.macos_defaults.entries | length > 0' >/dev/null 2>&1; then
    failed=$(printf '%s\n' "$status_json" |
      jq -r '.macos_defaults.entries[]? | select(.state != "set") | " \(.domain):\(.key)"' 2>/dev/null |
      tr '\n' ' ') || failed=""
    failed=${failed% }
  else
    failed=" (no status from mise, so nothing is confirmed)"
  fi

  # System Events saves the setting AND repaints every app, but it skips the
  # repaint when the saved value already says Dark. Flip it off and on.
  ui_step "appearance: dark"
  if ! osascript \
    -e 'tell application "System Events" to tell appearance preferences to set dark mode to false' \
    -e 'tell application "System Events" to tell appearance preferences to set dark mode to true' \
    >/dev/null 2>&1; then
    ui_warn "could not switch dark mode live (allow the terminal to control System Events); it applies at the next login"
    defaults write NSGlobalDomain AppleInterfaceStyle -string Dark 2>/dev/null || true
  fi

  killall Dock Finder SystemUIServer >/dev/null 2>&1 || true
  if [ "$rc" != 0 ] && [ -z "$failed" ]; then
    failed=" (mise bootstrap macos defaults apply exited $rc)"
  fi
  if [ -n "$failed" ]; then
    den_fail "these settings did not land:$failed" "check System Settings for an MDM lock, then den up --only=macos-defaults"
  fi
  ui_ok "macOS defaults set (key repeat and accent colour apply after a login)"
}
