# Personal setup

End goal: every first-party tool, check, test, and machine operation that needs logic is Bun and TypeScript inside the app that owns it. Installed hosts change only by explicit approval. The full Blood replacement stays closed until its gate below passes.

When a task changes an owned script, put the new logic in the owning app. Reuse an existing port only after you prove it behaves the same. If you cannot move the last caller safely, keep the old entry point and name that caller in the handoff. Do not expand an unrelated task into a migration.

This is Alex's personal setup repository. You can push directly to `main` without opening a pull request. This exception applies only to this repository.

## Build and commands

Use `mise` to declare tools. The goal is for humans, CI, hooks, and scheduled jobs to call the same commands without knowing where the source lives. Today, the build stages two commands. It does not switch installed callers.

```mermaid
flowchart LR
  M["mise: Bun 1.5.0"] --> B["bun run build"]
  B --> DS["dist/setup"]
  B --> DK["dist/kb"]
  DS --> SC["setup sync, apply, doctor,<br/>leak-check, lang-check"]
  DS -.->|"compiled internal child"| SB["scripts/skills_build.ts"]
  K["kb/src/cli.ts"] --> DK
  H["harness: own lock and build"] --> HC["harness candidate"]
```

- Current state: `apps/setup/main.ts` and `apps/kb/main.ts` are the compiled entry points. `mise run build` (it runs `bun run build`) builds host-native `dist/setup` and `dist/kb` with Bun 1.5.0 pinned in `mise.toml` and `mise.lock` (macOS arm64 and Linux x64). Setup logic stays in `cli/` and kb logic stays in standalone `kb/src/`. `harness/` keeps its own lock, build, and checks. `cli/bun.lock` and `harness/bun.lock` stay independent; the root build has no dependencies, so add none without a real need. `apps/skills` locks `yaml` 2.9.1 for YAML 1.1 frontmatter in `apps/skills/bun.lock`; run `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` from the repo root once per checkout and after lock changes before the local skill check, the direct CLI, the graph check, or pre-commit. Root, `cli`, and `harness` dependencies do not change.
- Local task scope: `mise run build` builds the two binaries. `mise run check` runs the fast local checks in `mise-tasks/check` (compiled checks first, then config audit, CLI typecheck, shell syntax, harness check, lint, and format). Neither installs anything on a host.
- Compiled checks: `./mise-tasks/check compiled` (also `mise run check compiled`, and CI) runs `bun run build` once, then this checkout's `./dist/setup leak-check`, `./dist/setup lang-check`, and `./dist/kb root --root /example`, which must print exactly `/example`. `leak-check` and `lang-check` alone rebuild first; other single steps do not build.
- Tests: `mise run test` runs `mise-tasks/test`, which sets `SETUP_TEST_SCOPE=repo` and runs the one happy-path E2E `harness/tests/setup.test.ts`. CI's `harness` job runs it once.
  - Full repo path: isolated harness requests, compiled `setup apply` to an isolated temporary home, client and skill links, and `kb import` of `Evidence`.
  - Harness-only path: a bare `bun test` in `harness/` with `SETUP_TEST_SCOPE` unset runs only the isolated harness requests step, because the installed harness archive holds only `harness/`.
  - The test checks one success path only and does not check failure or safety cases. `bun apps/skills/main.ts check` keeps only the skills build and skillcheck rules.
- Target layout: `apps/setup/`, `apps/den/`, `apps/kb/`, and `apps/skills/` own first-party applications. `packages/` holds code only when two or more apps really share it. `harness/` stays a separate build. Delete old surfaces instead of keeping two copies.
- Build limits: binaries are native to the host, embed the Bun runtime, are large, and are not cross-compiled. Both disable ambient dotenv and bunfig autoloading. Rebuild after source or config changes. `dist/` is ignored build output and is never committed or installed on a host. A failed build leaves the legacy entry points active.
- Checkout: keep the binary in `dist/` and link to it rather than copying it. `apply` and `doctor` take `--repo <dir>`. `sync`, `leak-check`, and `lang-check` take positional paths. The two checks prefer the current Git repo when you omit the path.

## Command ownership

Build one binary per command family, not one per helper. The first column is the target, not a list of commands available today.

| Contract | Current implementation | Target owner |
| --- | --- | --- |
| `mise run build`, `mise run check`, `mise run test` | root `mise.toml`, `mise-tasks/`, `scripts/build.ts` | root mise tasks calling apps |
| `setup sync`, `setup apply`, `setup doctor` | `cli/setup.ts` | `apps/setup` |
| `setup leak-check`, `setup lang-check` | `cli/setup.ts` | `apps/setup` |
| `setup check <group>`, `setup test <group>` | `mise-tasks/` | `apps/setup` |
| `kb root`, `kb import`, `kb push`, `kb pull`, `kb status` | `kb/src/cli.ts`, `kb/bin/kb` | `apps/kb` over standalone `kb/src/` |
| `den up`, `den doctor`, `den apply` | `bootstrap/` | `apps/den` |
| `harness` and its hook, queue, and MCP commands | `harness/` | independent `harness/` build |
| `skills build`, `skills check`, `skills scan` | `scripts/skills_build.ts`, `apps/skills/main.ts` (`check`), `cli/skill-scan.ts` | `apps/skills` |

## Why this shape

Keep arguments, stdout, stderr, exit codes, file formats, permissions, and approvals stable. That lets us replace the implementation without changing every caller at once. Keep host packages and profiles out of the project build.

Local and CI use the same root build. When changing Bun, update `mise.toml`, regenerate `mise.lock`, and match the workflow's `bun-version` values. Keep the existing CI jobs, gates, SHA-pinned actions, and `step-security/harden-runner`. Do not add unverified executable caches. Exercise macOS-only paths on a Mac.

## Migration order

Do not use the target layout as permission for unrelated work. Keep each change reviewable:

1. Inventory every owned entry point and caller before moving it, including skill instructions, hooks, scheduled jobs, VM scripts, and extensionless files. Compare behavior first. A same-stem TypeScript file is not proof that a port is complete.
2. Build `kb` and `setup` from `apps/` with checkout resolution, internal child dispatch, and ambient config fixed. Match streams, exits, and filesystem effects from another working directory, through a symlink, and with a temporary home. Run apply twice and confirm run two makes no changes. A broken build must never become active.
3. Switch local checks and CI to the same commands. Port owned skill tools, validation, client tools, and hooks by family. Delete an old entry point and remove its `scripts/lang-baseline.txt` line in the same diff only after its last caller has moved. Reject additions to the baseline, not just files absent from it.
4. Port `den` and VM orchestration after dry runs and disposable host tests. Keep explicit `den apply`, read-only USB recording access, and human OS authentication.
5. Cut over `harness` last, only through its own approval. Test approved rollback without the candidate. Ordinary setup builds must never load or replace the active harness.
6. Done means no owned implementation or test remains behind a shell or Python wrapper. Keep only documented platform interfaces: a pre-mise thin bootstrap that verifies and starts pinned mise, obtains the checkout, and handles platform prerequisites only (no profile logic or secrets; then use the project lock and build tasks), shell activation, host-required plugin formats, and a minimal fail-closed hook launcher when required. OS APIs, third-party executables, untouched upstream skills, fixtures, and Markdown are not ports. Any remaining owned native logic is a named blocker, not an automatic exception.

## Sync, links, and approvals

- Follow [docs/CONTRACT.md](docs/CONTRACT.md). Sync only clean checkouts and only by fast-forward. Never stash or discard local changes. Only the installed checkout can auto-apply. Link named files and individual skills, never whole client homes.
- Before switching installed callers to binaries, stage the new binary and assets together. Allow one activation at a time. Recheck the revision and let only the matching binary apply it. If staging fails, keep the last good version. If apply fails, restore managed links and backed-up settings. Report the mismatch and retry on the next sync even if Git is up to date.
- No change switches installed hosts, installs tools on a host, or edits `~/.config`, `~/.claude`, or `~/.agents` without explicit approval. Host apply stays explicit and separate.
- Rendering secrets (for example `den apply` to `.secrets/<KEY>`) needs its own explicit approval. Harness candidate activation needs its own separate approval through the harness path. Routine sync, builds, and CI never render secrets or activate a harness candidate.
- Rollback for the build foundation is a revert. The reviewed checkout stays the source; a failed build or staged binary never replaces the last working version, and the legacy entry points stay usable until their callers move.

## Skills

The detailed skills rules in [docs/skills-maintenance.md](docs/skills-maintenance.md) apply only to `skills/` and the root skill-build files it names (`upstreams.json`, `skills/upstream-steering/`, and the moved skill tools listed in [docs/skills.md](docs/skills.md#license)).
They do not govern the rest of this repo.
The skills inventory and provenance table is [docs/skills.md](docs/skills.md).
The license in [LICENSE.skills](LICENSE.skills) applies only to `skills/` and the moved skill tools listed in [docs/skills.md](docs/skills.md#license).

## Blood gate

Do not install Blood, add Blood CI, or build a dual-runtime dispatcher. Reopen the full replacement only when OpenCode handles editing and diffing `.blood` files, shows a deliberate error and clears it after a fix, supports navigation and formatting, runs checks and tests, preserves plugin and hook behavior without owned TypeScript logic, and provides reproducible Mac/Linux builds with safe upgrade and rollback. A shell command that runs Blood is not enough.

## Verification

- `mise run build` produces executable `dist/setup` and `dist/kb`.
- `./mise-tasks/check compiled` passes, including exact `/example` output.
- `mise run test` runs `harness/tests/setup.test.ts` through `mise-tasks/test` and exits `0`.
- `./dist/setup leak-check`, `./dist/setup lang-check`, and `./mise-tasks/check cli-typecheck` pass.
- `./dist/kb root --root /example` prints `/example`.
- `git check-ignore dist/setup dist/kb` lists both binaries.
