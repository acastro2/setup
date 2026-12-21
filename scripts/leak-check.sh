#!/usr/bin/env bash
set -euo pipefail

# Fail-closed leak scanner for tracked secrets, credentials, secret files, and internal work data.
# Employer and org names are intentionally allowed (non-secret work config lives in profiles/work/).
# Bash 3.2 compatible (macOS default /bin/bash).

SECRET_REGEX='(gh[posur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|ATATT[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9_])ops_eyJ[A-Za-z0-9+/=_-]{20,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)'
AWS_ACCOUNT_REGEX='(arn:aws:[a-z0-9-]+:[a-z0-9-]*:[0-9]{12}:|amazonaws\.com/[0-9]{12}/)'
BARE_AWS_ACCOUNT_REGEX='(^|[^A-Za-z0-9.])[0-9]{12}([^A-Za-z0-9.]|\.[^0-9]|\.$|$)'
PRIVATE_IP_REGEX='(^|[^0-9.])(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3})([^0-9.]|$)'
INTERNAL_EMAIL_REGEX='(myqops|chamberlain)\.com'

usage() {
  printf 'Usage: %s [<repo-dir>]\n' "${0##*/}" >&2
}

resolve_script_dir() {
  local src="$1"
  local dir=""
  local target=""

  while [ -L "$src" ]; do
    dir="$(cd -P "$(dirname "$src")" && pwd -P)"
    target="$(readlink "$src")"
    case "$target" in
      /*) src="$target" ;;
      *) src="$dir/$target" ;;
    esac
  done
  (cd -P "$(dirname "$src")" && pwd -P)
}

scan_regex() {
  local pattern="$1"
  local label="$2"
  shift 2

  local rc=0
  local out=""
  local line=""
  local match_file=""
  local rest=""
  local lineno=""
  local found=0

  # -I skips binary files and -H always prefixes filenames on both BSD and GNU grep.
  out="$(grep -nIHE -- "$pattern" "$@" 2>/dev/null)" || rc=$?
  if [ "$rc" -gt 1 ]; then
    printf 'ERROR: grep exited %s while scanning tracked files\n' "$rc" >&2
    exit 2
  fi

  if [ "$rc" -eq 0 ] && [ -n "$out" ]; then
    while IFS= read -r line; do
      match_file="${line%%:*}"
      rest="${line#*:}"
      lineno="${rest%%:*}"
      printf '%s:%s: %s\n' "$match_file" "$lineno" "$label"
      found=1
    done <<EOF_LINES
$out
EOF_LINES
  fi

  return "$found"
}

scan_aws_accounts() {
  local rc=0
  local out=""
  local line=""
  local match_file=""
  local rest=""
  local lineno=""
  local content=""
  local scrubbed=""
  local found=0

  out="$(grep -nIHE -- "$AWS_ACCOUNT_REGEX" "$@" 2>/dev/null)" || rc=$?
  if [ "$rc" -gt 1 ]; then
    printf 'ERROR: grep exited %s while scanning tracked files\n' "$rc" >&2
    exit 2
  fi

  if [ "$rc" -eq 0 ] && [ -n "$out" ]; then
    while IFS= read -r line; do
      match_file="${line%%:*}"
      rest="${line#*:}"
      lineno="${rest%%:*}"
      content="${rest#*:}"
      # Allow documented synthetic AWS account IDs (123456789012, 000000000000, 111122223333).
      scrubbed="$(printf '%s' "$content" | sed -E 's/([:/])(123456789012|000000000000|111122223333)([:/])/\1PLACEHOLDER\3/g')"
      if grep -Eq -- "$AWS_ACCOUNT_REGEX" <<< "$scrubbed"; then
        printf '%s:%s: real AWS account ID in ARN or service URL\n' "$match_file" "$lineno"
        found=1
      fi
    done <<EOF_LINES
$out
EOF_LINES
  fi

  return "$found"
}

scan_bare_aws_accounts() {
  local rc=0
  local out=""
  local line=""
  local match_file=""
  local rest=""
  local lineno=""
  local content=""
  local scrubbed=""
  local found=0

  out="$(grep -nIHE -- "$BARE_AWS_ACCOUNT_REGEX" "$@" 2>/dev/null)" || rc=$?
  if [ "$rc" -gt 1 ]; then
    printf 'ERROR: grep exited %s while scanning tracked files\n' "$rc" >&2
    exit 2
  fi

  if [ "$rc" -eq 0 ] && [ -n "$out" ]; then
    while IFS= read -r line; do
      match_file="${line%%:*}"
      rest="${line#*:}"
      lineno="${rest%%:*}"
      content="${rest#*:}"
      # Allow documented synthetic AWS account IDs (123456789012, 000000000000, 111122223333).
      # Run twice so adjacent placeholders separated by a single delimiter are both scrubbed.
      scrubbed="$(printf '%s' "$content" | sed -E \
        -e 's/(^|[^A-Za-z0-9.])(123456789012|000000000000|111122223333)([^A-Za-z0-9.]|\.[^0-9]|\.$|$)/\1PLACEHOLDER\3/g' \
        -e 's/(^|[^A-Za-z0-9.])(123456789012|000000000000|111122223333)([^A-Za-z0-9.]|\.[^0-9]|\.$|$)/\1PLACEHOLDER\3/g')"
      if grep -Eq -- "$BARE_AWS_ACCOUNT_REGEX" <<< "$scrubbed"; then
        printf '%s:%s: bare AWS account ID\n' "$match_file" "$lineno"
        found=1
      fi
    done <<EOF_LINES
$out
EOF_LINES
  fi

  return "$found"
}

main() {
  local repo_root=""
  local script_dir=""
  local candidate_root=""
  local file=""
  local leak_found=0
  local -a secret_files=()
  local -a aws_files=()
  local -a bare_aws_files=()
  local -a ip_files=()
  local -a email_files=()

  if [ "$#" -gt 1 ]; then
    usage
    return 2
  fi

  if [ "$#" -eq 1 ]; then
    if ! repo_root="$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)"; then
      printf 'ERROR: must run inside a git repository\n' >&2
      return 2
    fi
  else
    if ! repo_root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
      script_dir="$(resolve_script_dir "$0")"
      candidate_root="$(cd "$script_dir/.." && pwd -P)"
      if ! repo_root="$(git -C "$candidate_root" rev-parse --show-toplevel 2>/dev/null)"; then
        printf 'ERROR: must run inside a git repository\n' >&2
        return 2
      fi
    fi
  fi

  cd "$repo_root"

  while IFS= read -r -d '' file; do
    # Self-exclude leak gate definitions so regexes do not self-match.
    case "$file" in
      scripts/leak-check.sh|.gitleaks.toml)
        continue
        ;;
    esac

    # Forbidden tracked secret and credential file paths.
    case "$file" in
      .env.example|*/.env.example|.env.sample|*/.env.sample|.env.template|*/.env.template)
        ;;
      .env|*/.env|.env.*|*/.env.*|.secrets/*|*/.secrets/*|service.json|*/service.json|cookies.json|*/cookies.json|.cookies.json|*/.cookies.json|.credentials.json|*/.credentials.json|*.pem|*.key|*.p12|id_rsa|id_rsa.*|*/id_rsa|*/id_rsa.*|id_ed25519|id_ed25519.*|*/id_ed25519|*/id_ed25519.*)
        printf '%s:0: forbidden tracked secret file\n' "$file"
        leak_found=1
        continue
        ;;
    esac

    if [ ! -f "$file" ]; then
      continue
    fi

    # Secret pattern scan (narrow allowlist for known secret scrubbers and synthetic token fixtures only).
    case "$file" in
      bootstrap/vm/transfer.py|harness/src/ledger/journal.ts|harness/src/policies/egress.ts|skills/archify/explainer/sources.mjs|skills/autoresearch/tests/test_screen_cmd.sh|clients/opencode/evals/strong-lane/tf/provider.tf|harness/tests/agents-roster.test.ts|harness/tests/sec-l08-jobs.test.ts|harness/tests/sec-l09-serve.test.ts)
        ;;
      *)
        secret_files+=("$file")
        ;;
    esac

    # AWS account ID/ARN and internal colleague email scans cover every tracked file, including fixtures and tests.
    aws_files+=("$file")
    # Bare 12-digit AWS account ID scan (narrow allowlist for ms-timestamp threshold and synthetic test fixture).
    case "$file" in
      bootstrap/vm/burn.sh|bootstrap/vm/ec2-replace.test.sh)
        ;;
      *)
        bare_aws_files+=("$file")
        ;;
    esac
    case "$file" in
      docs/CONTRACT.md)
        # Documents the email regex; no real colleague address.
        ;;
      *)
        email_files+=("$file")
        ;;
    esac

    # Private IPv4 scan (narrow allowlist for Lima gateway docs, synthetic unit tests, and out-of-scope doc).
    case "$file" in
      # Lima default gateway 192.168.5.2 documentation.
      bootstrap/docs/den/JAILBREAK.md|bootstrap/vm/README.md)
        ;;
      # Synthetic unit test fixtures using RFC1918 addresses (10.0.0.1, 10.0.0.5, 10.0.1.23, 10.0.9.99).
      bootstrap/vm/ec2-port-mirror.test.sh|bootstrap/vm/ec2-replace.test.sh|skills/autoresearch/tests/test_screen_cmd.sh|skills/security-audit/advise.test.cjs)
        ;;
      *)
        ip_files+=("$file")
        ;;
    esac
  done < <(git ls-files -z)

  if [ "${#secret_files[@]}" -gt 0 ]; then
    if ! scan_regex "$SECRET_REGEX" "forbidden secret pattern" "${secret_files[@]}"; then
      leak_found=1
    fi
  fi

  if [ "${#aws_files[@]}" -gt 0 ]; then
    if ! scan_aws_accounts "${aws_files[@]}"; then
      leak_found=1
    fi
  fi

  if [ "${#bare_aws_files[@]}" -gt 0 ]; then
    if ! scan_bare_aws_accounts "${bare_aws_files[@]}"; then
      leak_found=1
    fi
  fi

  if [ "${#ip_files[@]}" -gt 0 ]; then
    if ! scan_regex "$PRIVATE_IP_REGEX" "private IPv4 address" "${ip_files[@]}"; then
      leak_found=1
    fi
  fi

  if [ "${#email_files[@]}" -gt 0 ]; then
    if ! scan_regex "$INTERNAL_EMAIL_REGEX" "internal colleague email/domain" "${email_files[@]}"; then
      leak_found=1
    fi
  fi

  if [ "$leak_found" -ne 0 ]; then
    printf 'FAIL: secrets, internal data, or forbidden files found in tracked files\n' >&2
    return 1
  fi

  printf 'OK: no leaks found\n'
  return 0
}

main "$@"
