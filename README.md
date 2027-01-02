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
| `package.json` | Private root Bun package with the `build` script; no root dependencies, so `cli/bun.lock` and `harness/bun.lock` stay independent |
| `mise.toml`, `mise.lock` | Bun 1.5.0 pin and locked downloads for macOS arm64 and Linux x64; `mise run build` runs the root build, and `mise run check` and `mise run test` run the tasks in `mise-tasks/` |
| `apps/setup/main.ts` | Entry point for compiled `dist/setup` (bundles `cli/setup.ts`) |
| `apps/kb/main.ts` | Entry point for compiled `dist/kb` (bundles the standalone `kb/src/cli.ts`) |
| `apps/skills/main.ts` | Entry point for the full skills check: `bun apps/skills/main.ts check` requires the installed pinned app deps and initialized submodules, builds upstream-backed skills, checks all local skills and each unique skill declared in `upstreams.json`, and prints `PASS: 2 step(s)` |
| `apps/skills/package.json`, `apps/skills/bun.lock` | Lock `yaml` 2.9.1 for YAML 1.1 frontmatter inside `apps/skills`; root, `cli`, and `harness` dependencies do not change |
| `scripts/build.ts` | Host-native Bun compile of `dist/setup` and `dist/kb` with ambient dotenv and bunfig autoload off; `dist/` is ignored |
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
| `dist/` | Ignored build output for the compiled `setup` and `kb` binaries; never committed or installed on a host |
| `harness/` | Agent harness source and apply tooling |
| `skills/` | Shared agent skills: local skills plus pristine `skills/_upstream/` submodules and `skills/upstream-steering/` overlays built into ignored `skills/.build/` by `scripts/skills_build.ts`, then linked one skill at a time into `~/.agents/skills` and `~/.claude/skills`; see the Skills section below |
| `upstreams.json` | Manifest at the repo root mapping each upstream-backed skill to its submodule, path, and optional `exclude` globs and `into` subfolder; `.gitmodules` pins the submodule commits |
| `docs/skills.md` | Detailed skills inventory and upstream provenance table |
| `docs/skills-maintenance.md` | Detailed maintenance rules for `skills/` and the moved skill tools only |
| `docs/HANDOFF.md` | Skills handoff moved from the old standalone skills repo |
| `REVIEW.md` | Pull request review rules for skills changes |
| `LICENSE.skills` | Apache License 2.0 for `skills/` and the moved skill tools listed in `docs/skills.md#license`; it does not license the rest of this repo |
| `clients/opencode/` | Named OpenCode config files, plugins, scripts, docs, and evals linked into `~/.config/opencode` |
| `clients/claude/` | Named Claude config files linked into `~/.claude` |
| `profiles/work/` | Non-secret work config (applied on work hosts, skipped on home Mac) |
| `kb/` | Public personal knowledge base templates and notes |

## Client instructions

Edit a rule once. Both clients load [the shared session rules](skills/prompting/references/session-rules.md) at startup. OpenCode uses `instructions` in `clients/opencode/opencode.jsonc`. Claude Code imports the same file from `clients/claude/CLAUDE.md`.

```mermaid
flowchart LR
  O[OpenCode] -->|instructions| R[Shared rules]
  C[Claude Code] -->|import| R
  O -->|tool bindings| A[AGENTS.md]
  C -->|tool bindings| B[CLAUDE.md]
  R -->|delegation| W[Worker contract]
```

Keep client-specific tools and model settings in the host files. Keep procedures in their skills, including the [worker contract](skills/coding/references/contract.md). The harness checks actions and proof. A reminder does not load a skill.

After sync, run `cmp skills/prompting/references/session-rules.md ~/.agents/skills/prompting/references/session-rules.md` from the installed checkout. Expect exit 0. In a fresh session in each client, ask for the private report limits and the decision tool without calling tools. Expect 40 rows, 60 maximum, and `question` on OpenCode or `AskUserQuestion` on Claude Code. A disk update alone does not prove an existing session loaded it. Do not reload sessions with pending approvals.

## Skills

Skills are instruction packs for Claude Code and OpenCode. They teach an agent facts it cannot know on its own. Each folder under `skills/` with a `SKILL.md` is one skill. Keep a skill only if it holds facts about a tool, Alex's systems, or Alex's taste. Generic method alone does not belong here.

Install and discovery: from the installed setup checkout, run `./bin/setup-apply`.

`setup-apply` updates submodules when `.gitmodules` exists, runs `bun scripts/skills_build.ts`, then links each local skill from `skills/<name>/` and each upstream-built skill from `skills/.build/<name>/` into `~/.agents/skills` and `~/.claude/skills`, one symlink per skill. It skips `skills/_upstream/`. OpenCode reads `~/.agents/skills`; Claude Code reads `~/.claude/skills`. Run it again after you add or remove a skill. The SessionStart hook runs `bin/setup-sync`, then `bin/setup-apply`, in the background. Check installed skills in a fresh session: a new skill appears only next session, and a real folder with the same name in `~/.claude/skills` blocks that skill's link.

Do not point `~/.claude/skills` at this repo with one symlink. Claude Code syncs personal claude.ai skills into `~/.claude/skills/synced/`. With a whole-folder link those copies land inside the repo, where OpenCode loads them as skills.

Each folder under `skills/` with a `SKILL.md` is one skill; `skills/.build/` holds the upstream-backed builds. Root `upstreams.json` maps each built skill to its submodule and path. Local edits live in `skills/upstream-steering/<name>/add/` and `skills/upstream-steering/<name>/patch/`. Never edit files inside `skills/_upstream/` or `skills/.build/`.

Detailed inventory and provenance: [docs/skills.md](docs/skills.md). Detailed maintenance rules: [docs/skills-maintenance.md](docs/skills-maintenance.md). Review rules for skills changes: [REVIEW.md](REVIEW.md).

License: [LICENSE.skills](LICENSE.skills) is Apache License 2.0 for `skills/` and the moved skill tools listed in [docs/skills.md](docs/skills.md#license). It does not license the rest of this repo.

## Work profile, secrets, and leak gate

`acastro2/setup` is the only repository.
Non-secret work config (work MCPs, work rules addendum, work policy) lives in `profiles/work/`.
Work hosts apply `profiles/work/`; home Mac skips it.
All real secrets (API keys, passwords, tokens, cookies) stay in 1Password `den.json` and render locally to `.secrets/<KEY>`.
`bun cli/setup.ts leak-check` scans all tracked files, including `harness/eval-fixtures/*` and `harness/tests/*`, for expanded secret patterns (`gh[posur]_`, `github_pat_`, `AKIA`, `sk-ant-`, `sk-proj-`, `sk-`, `xox[baprs]-`, `AIza`, JWTs, `ATATT`, `ops_eyJ`, private key headers), forbidden tracked paths (`.env`, `*.pem`, `*.key`, `*.p12`, `.credentials.json`, `id_rsa*`, `id_ed25519*`, `.secrets/`, `service.json`, `cookies.json`), real AWS account IDs/ARNs, private IPv4 ranges, and internal colleague emails.
CI (`.github/workflows/checks.yml`) also runs a pinned `gitleaks` full-history scan with `.gitleaks.toml` on every push and pull request.
CI (`.github/workflows/checks.yml`) runs 4 parallel jobs on every push to `main` and every pull request: `checks` (compiled setup and kb checks via `./mise-tasks/check compiled`, config audit via `cli/config-audit.ts`, Bun CLI typecheck, SHA-256-verified `gitleaks` full-history scan, `bash -n`, `shellcheck`, `zsh -n` on `bootstrap/home/`, SHA-256-verified `arbitre`), `harness` (Bun 1.5.0 install, check, lint, fmt, and `../mise-tasks/test` once), `skills` (`bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` before the check, with submodules; `bun apps/skills/main.ts check` builds upstream-backed skills, checks all local skills and each unique skill declared in `upstreams.json`, and prints `PASS: 2 step(s)`), and `skill-scan` (`bun scripts/skills_build.ts && bun cli/skill-scan.ts`, with submodules). CI calls `mise-tasks/check` and `mise-tasks/test` for the steps they share; run `mise run check` and `mise run test` locally. Every action is pinned to a 40-char commit SHA with `step-security/harden-runner` (`egress-policy: audit`) as the first step of each job.
See `docs/CONTRACT.md` for the full contract and schema.

## Build binaries

`mise run build` (it runs `bun run build`) compiles host-native `dist/setup` and `dist/kb` from the entry points in `apps/setup/` and `apps/kb/`. The build uses the pinned Bun 1.5.0 in `mise.toml` and `mise.lock` (macOS arm64 and Linux x64). Both binaries disable ambient dotenv and bunfig autoloading, so a file in the working directory cannot change a built command.

- Binaries are native to the host and embed the Bun runtime, so each binary is large. There is no cross-compile.
- `dist/` is ignored build output. It is never committed and never installed on a host.
- Rebuild after source or config changes. A failed build leaves the legacy entry points (`bin/setup-*`, `cli/setup.ts`, `kb/bin/kb`, `bun scripts/skills_build.ts`) usable.
- Keep `setup` in `<checkout>/dist/`. A symlink works from another directory. Without `--repo`, `apply` stops before writing if it cannot identify the checkout. Compiled `apply` runs its bundled skill builder in the target checkout. Source `apply` still runs the target's `scripts/skills_build.ts`.
- The `checks` CI job and `mise run check` share `./mise-tasks/check compiled`. It runs `bun run build` once, then `./dist/setup leak-check`, `./dist/setup lang-check`, and `./dist/kb root --root /example`, which must print exactly `/example`. `./mise-tasks/check leak-check` and `./mise-tasks/check lang-check` rebuild when run alone; other single steps do not build. Existing CI jobs, gates, and action pins stay in place.

## Tests

This repo keeps one happy-path test, `harness/tests/setup.test.ts`, and no other test suite.

- Full repo path: run `mise run test`. It runs `mise-tasks/test`, which sets `SETUP_TEST_SCOPE=repo` and runs the test through isolated harness requests, compiled `setup apply` to an isolated temporary home, client and skill links, and `kb import` of `Evidence`. CI's `harness` job runs it once.
- Harness-only path: run `bun test` in `harness/`. With `SETUP_TEST_SCOPE` unset, it runs only the isolated harness requests step, because the installed harness archive contains only `harness/`.

The test is one happy-path E2E test. It does not check failure or safety cases. `bun apps/skills/main.ts check` is the full skill check: it requires the installed pinned app deps and initialized submodules, builds upstream-backed skills, checks all local skills and each unique skill declared in `upstreams.json`, and prints the command to run when a prerequisite is missing. Targeted mode still works: pass skill folders to `bun scripts/skillcheck/cli.ts`; untargeted CLI and graph runs need built outputs first (`bun scripts/skills_build.ts`). Run `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` from the repo root once per checkout, and after `apps/skills/bun.lock` changes, before the full check, the direct CLI, the graph check, or pre-commit. `apps/skills` locks `yaml` 2.9.1 for YAML 1.1 frontmatter inside the app; root, `cli`, and `harness` dependencies do not change.

## Quick commands

| Goal | Command |
| --- | --- |
| Build compiled setup and kb commands | `mise run build` |
| Run the shared compiled setup and kb checks | `./mise-tasks/check compiled` (also `mise run check compiled`) |
| Scan tracked files for secret leaks with the binary | `./dist/setup leak-check [<repo-dir>]` |
| Check the script language lock with the binary | `./dist/setup lang-check [<repo-dir>]` |
| Print a kb vault root with the binary | `./dist/kb root --root /example` |
| Check sync status without changes | `./bin/setup-sync --check [<repo-dir>...]` |
| Fast-forward clean repos | `./bin/setup-sync [<repo-dir>...]` |
| Apply named links for a profile | `./bin/setup-apply --profile work` |
| Run stack health checks | `./bin/setup-doctor --profile work` |
| Scan tracked files for secret leaks | `bun cli/setup.ts leak-check [<repo-dir>]` |
| Check script language lock | `bun cli/setup.ts lang-check [<repo-dir>]` |
| Audit agent config for hidden Unicode and unpinned MCP runners | `bun cli/config-audit.ts [<repo-dir>]` |
| Scan skills for new HIGH/CRITICAL findings | `bun cli/skill-scan.ts` |
| Run the fast local checks | `mise run check` |
| Run the one happy-path setup test | `mise run test` |
| Check macOS defaults drift | `mise bootstrap macos defaults status` |
| Audit GitHub Actions workflows | `mise x github:jdx/arbitre@3.1.0 -- arbitre --no-online` |
| Build upstream-backed skills | `bun scripts/skills_build.ts` |
| Install skill-check dependencies (once per checkout, and after `apps/skills/bun.lock` changes) | `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` |
| Run all skill checks (the CI command) | `bun apps/skills/main.ts check` (after the install; builds upstream-backed skills, checks all local skills and each unique skill declared in `upstreams.json`; prints `PASS: 2 step(s)`) |
| Run skillcheck directly (pre-commit rule, targeted mode, `--list-rules`) | `bun scripts/skillcheck/cli.ts [<skill-dir>...]` (after the install; untargeted runs need built outputs, so run `bun scripts/skills_build.ts` first) |
| Link skills into `~/.claude/skills` (builds first) | `bun scripts/link_claude_skills.ts` |
| Run trigger evals for one skill | `bun scripts/run_triggers.ts --skill <name> <out-dir>` |
| Audit upstream-copied skills against their upstreams | `bun scripts/upstream_audit.ts [--detail]` |
| Run root pre-commit | `pre-commit run --all-files` |
| Lint shell scripts | `shellcheck bin/* scripts/*.sh` |

`apply` and `doctor` take `--repo <dir>`. `sync` takes positional directories. All three default to the checkout containing the script or binary, following symlinks. `leak-check` and `lang-check` take a positional directory, then try the current Git repo and finally the tool's checkout if you omit it.

## What not to do

- Do not commit API keys, passwords, tokens, private keys, real AWS account IDs/ARNs, private IPv4 addresses, colleague emails, `.env`, `*.pem`, `*.key`, `*.p12`, `.credentials.json`, `id_rsa*`, `id_ed25519*`, `.secrets/`, `service.json`, or `cookies.json`.
- Do not run `git reset --hard`, `git stash`, or `git pull --rebase --autostash` in sync scripts.
- Do not symlink whole `~/.config/opencode` or `~/.claude` directories because they hold local runtime state.
