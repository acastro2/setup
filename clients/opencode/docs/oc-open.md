# Open phone chats on the computer

This moved into the harness. Use `harness open` (shell) or `/open-chats` (OpenCode).
The old `oc-open` script is gone.

- Code and rule: `~/.agents/skills/harness/src/open/chats.ts`, documented in
  `~/.agents/skills/harness/README.md` (`harness open`, `open_chats`).
- PATH: `~/.local/bin/harness` -> `~/.local/state/harness/current/harness/bin/harness`.
  It follows the applied harness, so a new apply needs no relink.
- Slash command: `commands/open-chats.md` calls the `open_chats` MCP tool.
- Presence plugin: `open-sessions/tui.js` (in `cli.json` plugins). Each TUI writes
  `~/.cache/opencode/open-sessions/<pid>.json` with the root session it shows, and
  deletes it on exit. `harness open` counts a session as open when its pid is alive,
  so a plain `opencode` or `opencode -c` TUI no longer gets a second tab.
  It hot-loads into running TUIs. Do not move the folder: the harness reads that path.

```sh
harness open --dry-run       # list, open nothing
harness open --hours 48      # wider window
```
