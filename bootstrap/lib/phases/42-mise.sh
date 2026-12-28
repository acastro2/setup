# shellcheck shell=bash
# lib/phases/42-mise.sh — mise toolchains on the VM and the Mac.
# LTS where a release line has one, latest stable elsewhere.
# Verified selectors (mise docs, docs/lang/dotnet.md and tool scopes):
#   node lts, dotnet lts (mise >= 2026.10.15), everything else latest.
# Contract: docs/den/CONTRACT.md ("Versions in the VM").

den_phase mise \
  --title "mise toolchains" \
  --about "go, node LTS, pnpm, python, .NET LTS, OpenTofu and the npm CLIs, in the VM" \
  --os linux \
  --needs "net"

den_phase host-mise \
  --title "mise on the Mac" \
  --about "host mise toolchains from profiles/<profile>.mise.toml" \
  --os macos \
  --toggle DEN_HOST_MISE \
  --needs "net"

# den_mise_apply <env> <src> <phase> <missing-reason> <missing-fix>: write
# ~/.config/mise/config.toml with mise dot from home/mise.<env>.toml, trust the
# config, then install the toolchains.
den_mise_apply() {
  local env=$1 src=$2 phase=$3 missing_reason=$4 missing_fix=$5
  local dotfiles="${DEN_ROOT:-}/home" cfg="$HOME/.config/mise/config.toml"
  local out="" log="" was_current=0

  if ! command -v mise >/dev/null 2>&1; then
    den_skip "mise is not installed" "brew install mise, then run den fix"
  fi
  if ! mise dot --help >/dev/null 2>&1; then
    den_skip "mise is missing or too old for mise dot" "brew install mise || brew upgrade mise, then run den up --only=$phase"
  fi
  if [ ! -r "$src" ]; then
    den_fail "$missing_reason" "$missing_fix"
  fi
  if [ ! -r "$dotfiles/mise.toml" ] || [ ! -r "$dotfiles/mise.$env.toml" ]; then
    den_fail "no mise dotfile entry for $env" \
      "restore home/mise.toml and home/mise.$env.toml in the den repo, then run den up --only=$phase"
  fi

  mkdir -p "$HOME/.config/mise"
  if [ -f "$cfg" ] && cmp -s "$src" "$cfg"; then
    was_current=1
  fi
  mise trust "$dotfiles/mise.toml" >/dev/null 2>&1 || ui_warn "mise trust failed; a shell may ask to trust the config"
  mise trust "$dotfiles/mise.$env.toml" >/dev/null 2>&1 || ui_warn "mise trust failed; a shell may ask to trust the config"
  # Name the target: a bare apply also writes the [dotfiles] of the global mise
  # config, which have no backup here. Load the new file as the global config and
  # ignore the old one, which mise also finds as a parent of the repo: a broken
  # one would stop mise from replacing it.
  if ! out=$(MISE_GLOBAL_CONFIG_FILE="$src" MISE_IGNORED_CONFIG_PATHS="$cfg" mise -E "$env" -C "$dotfiles" dot apply --yes "$cfg" 2>&1); then
    ui_err "mise dot apply failed"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /' >&2 || true
    den_fail "mise dot apply failed" "resolve the file mise names, then run den up --only=$phase"
  fi
  if [ "$was_current" = 1 ]; then
    ui_info "the mise global config is current"
  else
    ui_ok "wrote $cfg"
  fi

  # GitHub token only lifts the API rate limit while mise resolves releases.
  if [ -z "${GITHUB_TOKEN:-}" ]; then
    GITHUB_TOKEN=$(gh auth token 2>/dev/null | head -n 1 || true) || GITHUB_TOKEN=""
    export GITHUB_TOKEN
  fi

  log=$(mktemp "${TMPDIR:-/tmp}/den-mise-install.XXXXXX")
  ui_step "installing the mise toolchains"
  if ! mise install >"$log" 2>&1; then
    ui_err "some mise toolchains failed to install"
    tail -n 20 "$log" | sed 's/^/    /' >&2 || true
    rm -f "$log"
    den_fail "a mise install failed" "mise install"
  fi
  rm -f "$log"
  ui_ok "mise toolchains installed"
}

phase_mise() {
  local out=""
  den_mise_apply vm "${DEN_ROOT:-}/profiles/vm.mise.toml" mise \
    "no mise pins for the VM" \
    "restore profiles/vm.mise.toml in the den repo, then run den up --only=mise"

  # mise install keeps an installed version that satisfies "latest", so ask for
  # the newest release here.
  ui_step "updating Unity Gateway"
  out=$(mise upgrade "pypi:git+https://github.com/databricks/unity-gateway" 2>&1) ||
    den_fail "the Unity Gateway update failed" "mise upgrade 'pypi:git+https://github.com/databricks/unity-gateway'"

  # mise exits 0 when it cannot reach the release list; the installed one stays.
  case $out in
    *"Could not check"*) ui_warn "could not check for a new Unity Gateway release; kept the installed one (the next run tries again)" ;;
  esac

  # Old uv tool installs linked ug/ucode into ~/.local/bin; remove that copy so
  # it cannot shadow the mise tool.
  if [ -e "$HOME/.local/bin/ug" ] || [ -e "$HOME/.local/bin/ucode" ]; then
    ui_step "removing the old uv unity-gateway tool"
    if command -v uv >/dev/null 2>&1 && uv tool list 2>/dev/null | grep -q '^unity-gateway '; then
      uv tool uninstall unity-gateway >/dev/null 2>&1 || true
    fi
    rm -f "$HOME/.local/bin/ug" "$HOME/.local/bin/ucode"
    ui_ok "removed the old uv unity-gateway tool"
  fi
}

phase_host_mise() {
  local profile=${DEN_PROFILE:-personal}
  den_mise_apply "$profile" "${DEN_ROOT:-}/profiles/$profile.mise.toml" host-mise \
    "no mise pins for profile $profile" \
    "add profiles/$profile.mise.toml to the den repo, then run den up --only=host-mise"
}
