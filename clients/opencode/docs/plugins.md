# Plugins: where each one comes from

A plugin in `plugins/` loads only on a host whose OpenCode server scans this folder. A published plugin listed in `opencode.jsonc` `plugins` loads on every OpenCode that uses this config, because OpenCode fetches it by git tag.

```mermaid
flowchart LR
  C[opencode.jsonc plugins] -->|git tag, fetched to ~/.cache/opencode/npm| E[every host]
  L[~/.config/opencode/plugins/] -->|server scans folder| H[this host only]
```

## Published (load everywhere)

| Plugin | Entry in `opencode.jsonc` | Repo |
|---|---|---|
| Subagent board (sidebar) | `acastro2/opencode-subagent-board#v0.1.3` | https://github.com/acastro2/opencode-subagent-board |
| Current task panel (sidebar) | `acastro2/opencode-current-task#v0.1.0` | https://github.com/acastro2/opencode-current-task |
| Jev badge, toasts, `/jev` | `acastro2/opencode-jev-badge#v0.1.0` | https://github.com/acastro2/opencode-jev-badge |
| Charts | `acastro2/opencode-chart-tui#v0.3.0` | https://github.com/acastro2/opencode-chart-tui |
| System monitor (sidebar) | `acastro2/opencode-system-monitor#v0.1.0` | https://github.com/acastro2/opencode-system-monitor |

## Local only (`plugins/`)

`rex-agent-restore` is written per host and is gitignored.

| Plugin | What it does |
|---|---|
| `harness.ts` | Harness adapter installed by `harness/src/install.ts`. |
| `herdr-agent-state.js` | Reports session working/blocked/idle state to Herdr. |
| `shell-autorespond.ts` | Wakes the agent after a `!command` shell result. |
| `subtask.ts` | `/subtask` and the non-blocking subtask tool for child sessions. |
| `config-freshness.ts` | Throttled config/skills freshness check on load, prompt, and new root session; `/freshness [status]`. See [freshness.md](freshness.md). |

Local plugin loaded from `opencode.jsonc` (kept outside `plugins/` so its entry controls load order):

| Folder | What it does |
|---|---|
| `plugin-extras/cursor-options-scope/` | Loaded right after `cursor-opencode-provider`. Strips Cursor-only request options and tool-result status metadata from non-Cursor provider turns and compactions until upstream `oakimov/cursor-opencode-provider#307` ships in an npm release. |

Local CLI plugins (loaded from `cli.json` `plugins`):

| Folder | What it does |
|---|---|
| `open-sessions/` | Lets `harness open` see which session a TUI shows. Do not move the folder: the harness reads that path. |
| `rex-opencode-tab-label/` | Keeps the session emoji and shortens the Rex tab label to 3 hyphen words. |

## Emoji tab names (Rex)

New session titles start with one emoji, so Rex tabs are easy to spot by picture: `🔧 fix-flaky-bt`.

- `agents/title.md` overrides the built-in hidden `title` agent. The model picks the emoji. Edit the body to change the rules.
- `rex-opencode-tab-label/tui.ts` (CLI plugin, loaded from `cli.json`) keeps the leading emoji and shortens the rest to 3 lowercase hyphen words.
- Old sessions keep their old titles. Tabs opened by `harness_open_chats` keep the full `? Title` label; that comes from the harness, not this plugin.
- Verify: `sqlite3 -readonly ~/.local/share/opencode/opencode.db "select title from session_v2 order by time_created desc limit 3"`.

## Change a published plugin

1. Edit it in its own repo, not here. `plugins/subagent-board/`, `plugins/current-task/` and `plugins/jev-badge/` were removed on 2026-12-14, and the local `system-monitor/` was removed when it moved to `acastro2/opencode-system-monitor`; do not add them back, or they load twice.
2. Push as acastro2: `GH_TOKEN=$(gh auth token --user acastro2) git push`.
3. Tag a release: `GH_TOKEN=$(gh auth token --user acastro2) gh release create vX.Y.Z -R acastro2/<repo> --target main`.
4. Bump the tag in `opencode.jsonc` through `config_request` / `config_apply`.

## Removed

The Databricks providers (`databricks-anthropic`, `databricks-openai`) and their auth plugin (`~/.ucode/databricks-auth-plugin`, a host-specific path) were removed on 2026-12-14.

## Verify

```sh
grep -a -E 'opencode-(subagent-board|current-task|jev-badge)' ~/.local/share/opencode/log/opencode.log | tail -2   # server: entrypoint under ~/.cache/opencode/npm
tail -3 /tmp/opencode-subagent-board.log /tmp/opencode-current-task.log /tmp/opencode-jev-badge.log   # TUI: one setup per plugin, not two
tail -3 /tmp/opencode-system-monitor.log
```
