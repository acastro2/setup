# Unified Setup Contract

Date: 2026-12-21
Status: Active (migrated). Core code is live in `acastro2/setup`; remaining host cutovers and verification are tracked in Migration phases below.

This document defines the contract for the single public `acastro2/setup` monorepo.
It sets the invariants, the `profiles/work/` and 1Password secrets model, and the migration phases so people and agents act without guessing.

```mermaid
flowchart TB
  Setup[acastro2/setup single repo] --> Gate["./mise-tasks/check compiled"]
  Setup --> Sync[bin/setup-sync]
  Sync --> OC[~/.config/opencode named files]
  Sync --> CL[~/.claude named files]
  Sync --> SK[~/.agents/skills per-skill links]
  Setup --> Work[profiles/work on work hosts]
  OP[1Password den.json] --> Den[den apply]
  Den --> Sec[.secrets/KEY local files]
  Setup --> Harness[harness_apply SHA-gated]
```

## The 5 invariants

Every change to this repo must keep all 5 invariants true.

| # | Invariant | Rule | Enforced by | Verify |
| --- | --- | --- | --- | --- |
| 1 | Fresh public history | Start `acastro2/setup` with a new git history. Do not import commits from `mac-bootstrap`, `alex-skills`, `opencode_config`, or `.claude`. | Initial repo setup and PR review | `git log --oneline` shows only `setup` commits |
| 2 | Single `--ff-only` no-stash sync | Use `bin/setup-sync` as the only automated git sync command. It takes a per-repo atomic lock, fetches `origin --prune`, skips dirty or diverged repos, and only runs `git merge --ff-only @{u}`. | `bin/setup-sync` | `./bin/setup-sync --check <repo-dir>` |
| 3 | Named-file ownership | Link only named config files into `~/.config/opencode` and `~/.claude`. Link each skill individually into `~/.agents/skills`. Never replace those whole directories because they contain runtime state, caches, and auth files. | Bootstrap manifest (Phase 1+) | Inspect symlinks in target directories |
| 4 | Split apply gates | Keep `harness_apply` SHA-gated and path-scoped to harness artifacts. Keep `den apply` separate for rendering 1Password secrets into `.secrets/<KEY>`. | Separate entry points and CI checks | Confirm neither command calls the other |
| 5 | Fail-closed secret gate | Block commits and PRs when any tracked file or git history commit contains a secret, credential, internal work data (real AWS account IDs/ARNs, private IPv4 addresses, colleague emails), or forbidden secret file path. Employer and org names are allowed because `profiles/work/` holds non-secret work config. `harness/eval-fixtures/*` and `harness/tests/*` are scanned. | `cli/leak-check.ts`, `.gitleaks.toml`, and `.github/workflows/checks.yml` | `bun cli/setup.ts leak-check` exits 0 |

## Single-repo work profile and secrets model

Date: 2026-12-21 (decided by Alex). There is no second repo.

| Layer | Location | Committed to git? | Applied where |
| --- | --- | --- | --- |
| Base config, harness, skills | `bootstrap/`, `harness/`, `skills/`, `clients/`, `kb/` | Yes | All hosts |
| Non-secret work config (work MCPs, work rules addendum, work policy) | `profiles/work/` | Yes | Work hosts only (skipped on home Mac) |
| Real secrets (API keys, passwords, tokens, cookies) | 1Password `den.json` -> `.secrets/<KEY>` | Never | Rendered locally by `den apply` |

Rules for `profiles/work/`:
- Keep only non-secret config in `profiles/work/`.
- Reference secret values by key name (for example `.secrets/<KEY>`) instead of embedding values.
- Apply `profiles/work/` only when the host profile is `work`. Skip it on home Mac.

Example `den.json` secret entry structure (placeholder values only):

```json
{
  "version": 1,
  "secrets": {
    "EXAMPLE_API_KEY": {
      "target": ".secrets/EXAMPLE_API_KEY",
      "mode": "0600",
      "source": "op://Vault/Item/field"
    }
  }
}
```

## Secret gate scope (`bun cli/setup.ts leak-check` and `.gitleaks.toml`)

`bun cli/setup.ts leak-check [<repo-dir>]` blocks secrets, credentials, forbidden secret files, and internal work data across all tracked files, including `harness/eval-fixtures/*` and `harness/tests/*`. It does not block employer or org names. Repo resolution order: positional `<repo-dir>`, current git repo, then the repo containing the script (symlink-resolved).

CI and `mise run check` share `./mise-tasks/check compiled`. It builds the checkout once, runs `./dist/setup leak-check` and `./dist/setup lang-check`, then checks that `./dist/kb root --root /example` prints only `/example`.

CI also checks out full Git history (`fetch-depth: 0`) and runs the pinned `gitleaks` scan (`gitleaks detect --source . --config .gitleaks.toml --redact --exit-code 1`).

| Check type | Blocked entries |
| --- | --- |
| Token and key patterns | GitHub tokens (`gh[posur]_`, `github_pat_`), AWS access key IDs (`AKIA`), Anthropic (`sk-ant-`) and OpenAI (`sk-proj-`, `sk-`) keys, Slack (`xox[baprs]-`), Google (`AIza`), JWTs (`eyJ...`), Atlassian (`ATATT`), 1Password service tokens (`ops_eyJ`), and PEM private key headers |
| Tracked file paths | `.env`, `.env.*` (except `.env.example`, `.env.sample`, `.env.template`), `.secrets/`, `service.json`, `cookies.json`, `.cookies.json`, `.credentials.json`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*` |
| Internal work data | Real 12-digit AWS account IDs in `arn:aws:` ARNs, `amazonaws.com/` URLs, or standalone prose (synthetic placeholders `123456789012`, `000000000000`, `111122223333` are allowed), RFC1918 private IPv4 addresses (`10.x`, `172.16-31.x`, `192.168.x`), and internal colleague emails (`@myqops.com`, `@chamberlain.com`) |
| Fixtures and tests | `harness/eval-fixtures/*` and `harness/tests/*` are scanned (no blanket skips); only named secret scrubbers and exact synthetic token fixtures are narrow-allowlisted |
| History lock (CI) | Full-history `gitleaks detect` with `.gitleaks.toml` runs on every push to `main` and every pull request |
| Self-exclusion | `cli/leak-check.ts` and `.gitleaks.toml` are skipped so pattern definitions do not self-match |

## Script language

Bun + TypeScript is the default language for all owned scripts in `acastro2/setup`.

Exceptions:
- **Bootstrap** (`bootstrap/`): stays in bash until ported; a thin bash shim stays forever because Bun is not installed yet on a fresh host.
- **Vendored skills**: kept in their upstream language (`skills/{anatomy,archify,cad,fea,mcp-builder,peekaboo,security-audit,skill-creator,unslop,xlsx}/`). The vendored `prune-tests` reference lives at `skills/testing/references/prune-tests.md`.
- **Claude hook runner** (`clients/claude/hooks/run`): a bash shim that finds Bun and runs `clients/claude/hooks/<name>.ts`. It never exits 2, because Claude Code reads 2 on a Stop hook as "block".
- **Eval task data**: Python on purpose (`clients/opencode/evals/strong-lane/tasks/`, `clients/opencode/evals/promptfoo/fixtures/`).

`./dist/setup lang-check` enforces this lock in CI and fails on any new `.py`, `.sh`, `.bash`, `.zsh`, or shell/Python-shebang file outside the allowed paths. Existing legacy scripts are listed in `scripts/lang-baseline.txt`, which only shrinks (`lang-check` fails if a listed path no longer exists).

## How a merge reaches every host

One merge to `main` reaches every host already on this repo. Nobody runs a command.

```mermaid
flowchart LR
  M[Merge to main] --> O[OpenCode in use, at most every 10 min]
  M --> C[Claude Code session start]
  M --> N[Nightly job, 04:00]
  O --> S[setup-sync]
  C --> S
  N --> S
  S -->|UPDATED| A[setup-apply from the new code]
```

- `setup-sync` runs `setup-apply` itself after it fast-forwards the installed checkout (`~/.local/share/setup`). A clone anywhere else never triggers an apply.
- `setup-apply` switches the old Python hook commands in `~/.claude/settings.json` to `clients/claude/hooks/run`. It changes only the exact commands listed in `cli/claude-settings.ts`, saves `settings.json.setup-bak-<time>` first, and writes nothing if anything looks wrong.
- The old `clients/claude/hooks/*.py` files stay until every host has switched. Do not delete them earlier: `python3` exits 2 on a missing file, and that blocks Claude's Stop hook.
- Still manual on purpose: `harness_apply` (one-tap approval per host) and secrets (`den apply`).
- A host whose checkout is `DIRTY` or `DIVERGED` stops updating until a person fixes it. OpenCode shows a notice in the session, and `setup-doctor` reports it. Claude Code shows nothing yet. Nothing stashes or discards the local edits.
- Never edit the installed checkout. Make changes in a worktree and open a PR.

Check a host: `~/.local/share/setup/bin/setup-doctor` shows `UP_TO_DATE`, and `grep -c 'hooks/run' ~/.claude/settings.json` is above 0 if the host uses these hooks.

## Sync status contract (`bin/setup-sync`)

`bin/setup-sync [--check] [<repo-dir>...]` writes machine-readable status lines to stdout and runs with macOS Bash 3.2. When no `<repo-dir>` is given, it defaults to the repo containing the script (symlink-resolved).

| Status | Meaning | `--check` exit | Sync exit |
| --- | --- | --- | --- |
| `UP_TO_DATE` | Local `HEAD` matches upstream | `0` | `0` |
| `BEHIND` | Behind upstream with clean tree | `0` | Fast-forwards and prints `UPDATED <old>..<new> (reload required)` (`0`) |
| `DIRTY` | Uncommitted tracked changes present | `0` (report only) | Non-zero (skips merge) |
| `DIVERGED` | Local commits ahead of upstream or diverged | Non-zero | Non-zero (skips merge) |
| `NO_UPSTREAM` | No upstream tracking branch configured | Non-zero | Non-zero |
| `LOCKED` | Another process holds the per-repo lock | Non-zero | Non-zero |
| `ERROR` | Missing repo, fetch failure, or merge failure | Non-zero | Non-zero |

Locks live under `${XDG_STATE_HOME:-$HOME/.local/state}/setup-sync/locks/`.
Each lock is an atomic `mkdir` directory containing a `pid` file.
Stale locks whose PID is no longer running are cleaned before retry.

## Migration phases

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Scaffold `acastro2/setup`, `profiles/work/`, `bin/setup-sync`, leak check, CI, and `docs/CONTRACT.md` | Done |
| 1 | Move `mac-bootstrap` content into `bootstrap/` | Done |
| 2 | Move `opencode_config` and `.claude` named files into `clients/` and non-secret work config into `profiles/work/` | In progress (work/home split) |
| 3 | Move `alex-skills` into `skills/` with per-skill link manifest | Done |
| 4 | Move harness source into `harness/` and wire SHA-gated `harness_apply` | In progress (next `harness_apply` from `setup` unproven) |
| 5 | Cut over hosts, verify `den apply` secrets rendering to `.secrets/<KEY>`, archive old repos | In progress (EC2 cut over; Mac/Lima pending; `den apply` unverified; legacy repos archived) |

Note on `config_request` / `config_apply`: both currently fail closed because `~/.config/opencode` and `~/.claude` are no longer git repos (they hold named-file symlinks into `acastro2/setup`). Edit tracked config in `acastro2/setup` and apply with `bin/setup-apply`.

## Verification

Run these commands from the repo root:

```bash
git add -N .
bun cli/setup.ts leak-check
bun cli/setup.ts lang-check
bun cli/config-audit.ts
bash -n bin/* scripts/*.sh bootstrap/bootstrap.sh bootstrap/lib/*.sh bootstrap/lib/phases/*.sh bootstrap/vm/*.sh
shellcheck bin/* scripts/*.sh
mise x github:jdx/arbitre@3.1.0 -- arbitre --no-online
(cd harness && bun install --frozen-lockfile && bun check && bun lint && bun fmt --check)
mise run test
bun install --cwd apps/skills --frozen-lockfile --ignore-scripts
bun apps/skills/main.ts check
bun cli/skill-scan.ts
```

Expected results:
- `bun cli/setup.ts leak-check` prints `OK: no leaks found` and exits `0`.
- `bun cli/setup.ts lang-check` prints `OK: no new non-Bun scripts` and exits `0`.
- `bun cli/config-audit.ts` prints a summary with `0 new` findings and exits `0`.
- `bash -n ...` exits `0`.
- `shellcheck bin/* scripts/*.sh` exits `0` with no warnings.
- `mise x github:jdx/arbitre@3.1.0 -- arbitre --no-online` prints no findings and exits `0`.
- `bun cli/skill-scan.ts` prints `OK: no new HIGH/CRITICAL skill findings` and exits `0`.
- `mise run test` runs `harness/tests/setup.test.ts` through `mise-tasks/test` with `SETUP_TEST_SCOPE=repo` and exits `0`.
- `harness` job exits `0` (`bun check`, `bun lint`, `bun fmt --check`, `../mise-tasks/test` once).
- `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` runs once per checkout, and after `apps/skills/bun.lock` changes, before the local skill check, the direct CLI, the graph check, or pre-commit. It installs `yaml` 2.9.1 for YAML 1.1 frontmatter inside `apps/skills`; root, `cli`, and `harness` dependencies do not change.
- `bun apps/skills/main.ts check` builds upstream-backed skills, then runs skillcheck, prints `PASS: 2 step(s)`, and exits `0` (skills build and skillcheck rules only). The CI `skills` job installs the same way before this two-step check.

CI (`.github/workflows/checks.yml`) runs these checks across 4 parallel jobs (`checks`, `harness`, `skills`, `skill-scan`), with all actions pinned to 40-char commit SHAs, `step-security/harden-runner` (`egress-policy: audit`) as the first step of every job, `persist-credentials: false` on checkout, and SHA-256 verification for the `gitleaks` 8.30.1 download. `.github/CODEOWNERS` covers `/.github/`, `/harness/`, `/scripts/`, `/skills/`, and `/bootstrap/` (2026-12-21, Alex), and `.github/dependabot.yml` checks `github-actions` weekly with a 7-day cooldown.

## What not to do

- Do not copy git history from old repositories into `acastro2/setup`.
- Do not create a second repo for work config; put non-secret work config in `profiles/work/`.
- Do not add `git reset --hard`, `git stash`, or `git pull --rebase --autostash` to any sync tool.
- Do not commit secrets, `.secrets/`, `service.json`, `cookies.json`, or `.cookies.json`.
- Do not bypass `bun cli/setup.ts leak-check` or remove CI checks in `.github/workflows/checks.yml`.
