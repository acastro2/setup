# Config freshness checker

`clients/opencode/scripts/config-freshness.ts` syncs the setup monorepo (`~/.local/share/setup`) through the single-writer script `bin/setup-sync`, which runs `git merge --ff-only` with no stash.
One writer prevents concurrent git writes, keeps dirty or diverged worktrees untouched, and covers skills because skills live inside the monorepo.

`clients/opencode/plugins/config-freshness.ts` resolves its symlinked path with `realpathSync` to the monorepo root, runs checks in the background on load, on new root sessions, and on prompt, and adds `/freshness`.
It never runs `opencode upgrade`, edits config, stashes, resets, rebases, or force-updates the monorepo.

## How a check runs

```mermaid
flowchart TD
  L[Read cached status.json] --> T{Throttled and not --force?}
  T -->|yes| S[Return cached status]
  T -->|no| K[Acquire wx lock in state dir]
  K -->|held| B[Return locked]
  K -->|acquired| R[Run bin/setup-sync <repo>]
  R -->|UPDATED| U[State updated + reload notice]
  R -->|UP_TO_DATE| Q[State up-to-date]
  R -->|DIRTY or DIVERGED| D[Skip merge; keep local work]
  R -->|LOCKED| B
  R -->|NO_UPSTREAM or ERROR| E[Report state; backoff on error]
```

When `configRepo` contains an executable `bin/setup-sync`:

1. `clients/opencode/scripts/config-freshness.ts` checks only that single monorepo. Skills live inside the monorepo, so no separate skills repo is checked.
2. It runs `"<configRepo>/bin/setup-sync" "<configRepo>"` with non-interactive git environment variables and the hard timeout (`--max-seconds`).
3. `bin/setup-sync` acquires its own per-repo lock, runs `git fetch --prune origin`, skips dirty or diverged worktrees, and runs `git merge --ff-only @{u}` only when clean and strictly behind. After a fast-forward of the installed checkout it also runs `bin/setup-apply`.
4. `config-freshness.ts` maps `bin/setup-sync` output to a status row and reads metadata (`branch`, `dirty`, `ahead`, `behind`, `localSha`, `remoteSha`, `changedFiles`) with read-only git commands.

| `bin/setup-sync` output | Freshness state | Notable | Backoff |
|---|---|---|---|
| `UPDATED old..new` | `updated` | Yes | No |
| `UP_TO_DATE` | `up-to-date` | No | No |
| `DIRTY`, not behind | `dirty` | No | No |
| `DIRTY` and behind (updates are blocked) | `behind-dirty` | Yes | No |
| `DIVERGED` | `diverged` | Yes | No |
| `NO_UPSTREAM` | `no-upstream` | No | No |
| `LOCKED` | skipped (`reason: "locked"`) | No | No |
| `ERROR` or unmatched | `error` | Yes | Yes |

Legacy fallback: if `--config-repo` points to a repo without `bin/setup-sync`, `config-freshness.ts` falls back to its direct git check (kept for legacy tests).

## Commands

CLI:

```sh
bun clients/opencode/scripts/config-freshness.ts [options]
```

| Option | Meaning |
|---|---|
| `--force` | Ignore throttle and backoff and check now |
| `--json` | Print the full status JSON |
| `--config-repo PATH` | Monorepo path (default: repo root resolved through `realpathSync`) |
| `--skills-repo PATH` | Optional legacy skills repo (ignored when `bin/setup-sync` exists) |
| `--state-dir PATH` | State directory (default: `${XDG_STATE_HOME:-~/.local/state}/opencode-config-freshness`) |
| `--interval-seconds N` | Minimum seconds between network checks (default: `600`) |
| `--max-seconds N` | Hard timeout in seconds for one check (default: `30`) |
| `--help`, `-h` | Print usage |

Plugin commands:

- `/freshness`: run a forced check now and print the report.
- `/freshness status`: print the cached status without running `bin/setup-sync`.

## Environment variables

| Variable | Effect |
|---|---|
| `OPENCODE_FRESHNESS_CONFIG_REPO` | Override the monorepo path |
| `OPENCODE_FRESHNESS_STATE_DIR` | Override the state directory |
| `OPENCODE_FRESHNESS_INTERVAL_SECONDS` | Override the throttle interval |
| `OPENCODE_FRESHNESS_MAX_SECONDS` | Override the hard timeout |
| `OPENCODE_FRESHNESS_NOTIFY=0` | Disable synthetic notices in the plugin |
| `OPENCODE_FRESHNESS_SKILLS_REPO` | Optional legacy override (ignored in monorepo mode) |

## State files and locking

All state lives in the state directory, never inside `~/.local/share/setup`:

- `status.json`: machine-readable status (`timestamp`, `lastAttemptAt`, `nextAllowedAt`, `failureCount`, `repos[]`, `summary`, `signature`, `notable`).
- `status.txt`: plain-text report from `formatReport`.
- `lock`: atomic `open(..., "wx")` lock in the state directory. Stale locks older than `max(120s, 2 * maxSeconds)` are removed automatically.

`bin/setup-sync` also holds its own per-repo lock under `${XDG_STATE_HOME:-~/.local/state}/setup-sync/locks`. If `bin/setup-sync` reports `LOCKED`, `config-freshness.ts` returns `skipped: true, reason: "locked"` without incrementing `failureCount`.

## Reload notice and synthetic notices

Files updated on disk do not reload a running OpenCode session.
After `UPDATED`, the report and synthetic notice state that loaded config is NOT confirmed fresh and tell you to run `/reload`, start a new session, or run `opencode service restart`.

The plugin sends at most one synthetic notice per session per status signature for notable states (`updated`, `behind-dirty`, `diverged`, `error`, plus legacy states).
The prompt hook only schedules a background check and returns immediately. Child sessions (`parentID`) are skipped.

## Code, tests, and verification

- Plugin: `clients/opencode/plugins/config-freshness.ts`
- Checker CLI and library: `clients/opencode/scripts/config-freshness.ts`
- Single-writer sync script: `bin/setup-sync`
- Core tests: `clients/opencode/tests/config-freshness.test.ts`
- Plugin tests: `clients/opencode/tests/config-freshness-plugin.test.ts`

Verify after changes:

```sh
bun test clients/opencode/tests/config-freshness.test.ts
bun test clients/opencode/tests/config-freshness-plugin.test.ts
```

## What not to do

- Do not run `git stash`, `git merge`, or `git fetch` directly in monorepo mode: `bin/setup-sync` is the only writer.
- Do not point `config-freshness` at a separate skills repo: skills live inside `~/.local/share/setup`.
- Do not claim loaded config is fresh after a git fast-forward: the running process needs `/reload` or a restart.
