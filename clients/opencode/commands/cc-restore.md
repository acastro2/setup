---
name: cc-restore
description: "Move a Claude Code session into OpenCode as a new resumable OpenCode session and print its new OpenCode session id."
argument-hint: "<claude-session-id>"
---

Restore a Claude Code session into OpenCode. Only the primary build agent runs this command; subagents are denied the script. The script is at `~/.config/opencode/scripts/cc_restore.py`.

Run the converter in the shell with the Claude Code session id from what Alex typed:

```bash
python3 ~/.config/opencode/scripts/cc_restore.py "$ARGUMENTS"
```

If several ids are given, run the command once per id, one id per invocation, so each id is quoted as one argument. Report each result.

It finds `~/.claude/projects/**/<uuid>.jsonl`, keeps every real user turn and every assistant text reply, and drops tool calls, tool results, thinking, sidechain lines, system reminders, and harness noise. It writes `cc-<uuid>-session.json` and `cc-<uuid>-transcript.md` under `~/.local/share/opencode/imports/`, then imports the session into the Claude session's own working directory and prints the new OpenCode session id.

Rules:

- Take the id from what Alex typed. A short prefix works. If no id is given, say "no Claude Code session id given" and stop. Do not guess or pick one.
- Do not pass `--dry-run` unless Alex asks. Do not pass `--directory` unless Alex names a target directory.
- If Alex gives several ids, run them one at a time and report each.
- Never delete, rename, or modify an OpenCode session. This command creates only.
- Verified on OpenCode 2.0.24: `opencode session import` recomputes the project from `--directory` and creates it when missing, so a directory OpenCode has never seen still lands.
- Read the script before changing it. `--dry-run` writes the JSON and the transcript without importing, which is the safe way to inspect a session.

Report back, in this order:

1. The new OpenCode session id, and `opencode --session <id>` as the open command.
2. Title, target directory, turns imported (user / assistant), lines dropped, and the subagent-file count if the script reported one.
3. Any error verbatim - id not found, ambiguous prefix - and what is needed from Alex to resolve it.

Do not summarise the imported conversation. The deliverable is the session, not a briefing.

What Alex typed:

$ARGUMENTS
