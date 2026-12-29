# setup

This public monorepo is the only repo for personal machine bootstrap, agent harness code, skills, client config, and non-secret work config.
It replaces `mac-bootstrap`, `alex-skills`, `opencode_config`, and `.claude` with one clean repository and fresh history.

```mermaid
flowchart LR
  Repo[acastro2/setup] --> Sync[bin/setup-sync]
  Sync --> Links[Named files and per-skill links]
  Repo --> Work[profiles/work non-secret config]
  OP[1Password den.json] --> Secrets[.secrets/KEY files]
  Links --> Host[Local host]
  Work --> WorkHost[Work hosts only]
  Secrets --> Host
  Leak[bun cli/setup.ts leak-check] -.gates.-> Repo
```

## Layout

| Path | Owns |
| --- | --- |
| `cli/setup.ts` | Unified Bun + TypeScript setup CLI (`sync`, `apply`, `doctor`, `leak-check`, `lang-check`) |
| `cli/skill-scan.ts` | Offline `cisco-ai-skill-scanner==2.3.2` gate for `skills/`; fails only on new HIGH/CRITICAL findings absent from `scripts/skill-scan-baseline.txt` |
| `cli/config-audit.ts` | Two-check agent-config audit for `clients/` and `profiles/`: hidden Unicode (CRITICAL) and unpinned `npx`/`bunx`/`uvx`/`pnpm dlx`/`bun x` MCP runners (HIGH); fails only on new findings absent from `scripts/config-audit-baseline.txt` |
| `bin/setup-*` | Thin bash shims that invoke `cli/setup.ts` (`setup-sync`, `setup-apply`, `setup-doctor`) |
| `.gitleaks.toml` | Gitleaks config for the CI full-history secret scan (`fetch-depth: 0`) |
| `.github/workflows/checks.yml` | Hardened SHA-pinned CI workflow with 4 parallel jobs (`checks`, `harness`, `skills`, `skill-scan`), `step-security/harden-runner`, and `arbitre` |
| `.github/CODEOWNERS` | Root code owners (`@acastro2`) covering `/.github/`, `/harness/`, `/scripts/`, `/skills/`, and `/bootstrap/` |
| `.github/dependabot.yml` | Weekly Dependabot updates with a 7-day cooldown for `github-actions`, Bun manifests, and `gitsubmodule` pins (ignores the CLI-matched `text-to-cad` and `peekaboo` pins) |
| `docs/CONTRACT.md` | Unified contract, 5 invariants, profile and secrets model, migration phases |
| `bootstrap/` | Host bootstrap scripts and package manifests; mise configs live in `bootstrap/home/` and `bootstrap/profiles/` (`vm.mise.toml` for the VM) |
| `mise-tasks/` | File tasks behind `mise run check` and `mise run test`; CI calls the same scripts |
| `harness/` | Agent harness source and apply tooling |
| `skills/` | Shared agent skills: local skills plus pristine `_upstream/` submodules and `steering/` overlays built into ignored `skills/.build/` by `skills/scripts/skills_build.ts`, then linked one skill at a time into `~/.agents/skills` and `~/.claude/skills` |
| `skills/upstreams.json` | Manifest mapping each upstream-backed skill to its submodule, path, and optional `exclude` globs and `into` subfolder; `.gitmodules` pins the submodule commits |
| `clients/opencode/` | Named OpenCode config files, plugins, scripts, docs, evals, and tests linked into `~/.config/opencode` |
| `clients/claude/` | Named Claude config files linked into `~/.claude` |
| `profiles/work/` | Non-secret work config (applied on work hosts, skipped on home Mac) |
| `kb/` | Public personal knowledge base templates and notes |

## Work profile, secrets, and leak gate

`acastro2/setup` is the only repository.
Non-secret work config (work MCPs, work rules addendum, work policy) lives in `profiles/work/`.
Work hosts apply `profiles/work/`; home Mac skips it.
All real secrets (API keys, passwords, tokens, cookies) stay in 1Password `den.json` and render locally to `.secrets/<KEY>`.
`bun cli/setup.ts leak-check` scans all tracked files, including `harness/eval-fixtures/*` and `harness/tests/*`, for expanded secret patterns (`gh[posur]_`, `github_pat_`, `AKIA`, `sk-ant-`, `sk-proj-`, `sk-`, `xox[baprs]-`, `AIza`, JWTs, `ATATT`, `ops_eyJ`, private key headers), forbidden tracked paths (`.env`, `*.pem`, `*.key`, `*.p12`, `.credentials.json`, `id_rsa*`, `id_ed25519*`, `.secrets/`, `service.json`, `cookies.json`), real AWS account IDs/ARNs, private IPv4 ranges, and internal colleague emails.
CI (`.github/workflows/checks.yml`) also runs a pinned `gitleaks` full-history scan with `.gitleaks.toml` on every push and pull request.
CI (`.github/workflows/checks.yml`) runs 4 parallel jobs on every push to `main` and every pull request: `checks` (leak check, language lock, config audit via `cli/config-audit.ts`, Bun CLI typecheck, SHA-256-verified `gitleaks` full-history scan, `bash -n`, `shellcheck`, `zsh -n` on `bootstrap/home/`, SHA-256-verified `arbitre`), `harness` (Bun 1.5.0 install, check, lint, fmt, test), `skills` (`skills/scripts/check.sh`, with submodules), and `skill-scan` (`bun skills/scripts/skills_build.ts && bun cli/skill-scan.ts`, with submodules). CI calls `mise-tasks/check` and `mise-tasks/test` for the steps they share; run `mise run check` and `mise run test` locally. Every action is pinned to a 40-char commit SHA with `step-security/harden-runner` (`egress-policy: audit`) as the first step of each job.
See `docs/CONTRACT.md` for the full contract and schema.

## Quick commands

| Goal | Command |
| --- | --- |
| Check sync status without changes | `./bin/setup-sync --check [<repo-dir>...]` |
| Fast-forward clean repos | `./bin/setup-sync [<repo-dir>...]` |
| Apply named links for a profile | `./bin/setup-apply --profile work` |
| Run stack health checks | `./bin/setup-doctor --profile work` |
| Scan tracked files for secret leaks | `bun cli/setup.ts leak-check [<repo-dir>]` |
| Check script language lock | `bun cli/setup.ts lang-check [<repo-dir>]` |
| Audit agent config for hidden Unicode and unpinned MCP runners | `bun cli/config-audit.ts [<repo-dir>]` |
| Scan skills for new HIGH/CRITICAL findings | `bun cli/skill-scan.ts` |
| Run the fast local checks | `mise run check` |
| Run the harness tests | `mise run test` |
| Check macOS defaults drift | `mise bootstrap macos defaults status` |
| Audit GitHub Actions workflows | `mise x github:jdx/arbitre@3.1.0 -- arbitre --no-online` |
| Build upstream-backed skills | `bun skills/scripts/skills_build.ts` |
| Run skill checks | `cd skills && ./scripts/check.sh` |
| Lint shell scripts | `shellcheck bin/* scripts/*.sh` |

When `<repo-dir>` is omitted, `setup-sync`, `setup-apply`, `setup-doctor`, and `leak-check` default to the repo containing the script (following symlinks), or the current git repo for `leak-check`.

## What not to do

- Do not commit API keys, passwords, tokens, private keys, real AWS account IDs/ARNs, private IPv4 addresses, colleague emails, `.env`, `*.pem`, `*.key`, `*.p12`, `.credentials.json`, `id_rsa*`, `id_ed25519*`, `.secrets/`, `service.json`, or `cookies.json`.
- Do not run `git reset --hard`, `git stash`, or `git pull --rebase --autostash` in sync scripts.
- Do not symlink whole `~/.config/opencode` or `~/.claude` directories because they hold local runtime state.
