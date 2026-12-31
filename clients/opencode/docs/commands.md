# Slash commands

Each file in `commands/` is one OpenCode slash command. The file name is the command name. The body is a prompt, and `$ARGUMENTS` is what you type after the command.

These commands come from skills. Do not add duplicate command files.

| Skill | What to ask for |
|---|---|
| `/writing` | Text for other people, including shared documents, messages, PRs, decks and tickets. Not private notes. |
| `/visual-design` | Layout, style, charts and illustrations. Keep the product's design first. Use Ops Console for unbranded work. |
| `/diagrams` | Show how things connect. Check the facts and the diagram in its destination. Use Mermaid here, not an HTML page by default. |
| `/research` | Lookups, grilling, broad searches (50 scouts by default, or `--lanes N`), measured loops and offline proposals. |
| `/project-management` | Meeting prep, transcripts, Microsoft 365 lookups, commitments, boards, Jira, Confluence, reports and lessons. |
| `/testing` | Test design, manual checks, pruning, and CI/CD audits and improvements. |
| `/procedures` | AWS SSO login, Git as acastro2, and recording repeatable procedures. |

The `m365` shell command stays read-only. The model for each role comes from
`plugins/provider-profile.ts`, not from any skill.

## Command files

| Command | What it does | Calls |
|---|---|---|
| `/wrap-up [note]` | Checks that the work is live in prod, then closes the session and shows the overview. | harness `wrap_up` MCP tool |
| `/status-report [focus]` | Reports done, in progress, live subagents, next, blocked, and why work is not running in parallel. Agents may also call it on their own. | harness `status_report` MCP tool |
| `/open-chats [--hours N] [--dry-run]` | Opens in-progress OpenCode chats as Rex tabs, waiting chats first. | harness `open_chats` MCP tool |
| `/cc-restore <claude-session-id>` | Restores a Claude Code session as a new resumable OpenCode session and prints its id (primary build agent only). | `~/.config/opencode/scripts/cc_restore.py` |

## `/wrap-up`

- It does not call `wrap_up` when the work is only local, in a branch, in an open PR, or only in dev. It names what is missing and stops.
- It fills `summary`, `shipped` (with links), `proof`, `docs`, `open` and `later` from the current session only. Your note becomes the summary.
- When `wrap_up` refuses (live workers, unkept processes, no verifier, proof not in prod, docs gate), it fixes what the refusal names, or shows the refusal.
- The reply starts with the overview that `wrap_up` returns.

## `/status-report`

- First it starts parallel lanes when two or more next steps are unblocked and touch different files. The tool refuses once if they are not running and no `not_parallel_reason` is given.
- It fills `summary`, `done` (with links), `in_progress`, `next`, `blocked` and, when needed, `note_for_agents` from the current session only. The harness adds live subagents, processes, the workstream objective and cost.
- Every report is saved as a `session.status` journal row. Another agent reads the latest with `harness_query report=status target_session=<id>`.
- It does not close the session. Use `/wrap-up` for that.

## Add or change a command

1. Work in a worktree (`worktree_new`). The guard blocks writes in `~/.config/opencode` itself.
2. Add `commands/<name>.md` with `name`, `description` and, if it takes input, `argument-hint` front matter. Add a row to the table above.
3. Push to `main`. Then `git -C ~/.config/opencode pull --ff-only` and run `/reload` or start a new session (restart the service only if needed). The pull fails if the live checkout has uncommitted edits.
