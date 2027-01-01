---
description: Recovers past decisions, fixes, sessions, communications, and shipped work. Uses the archeologist skill to choose the permitted sources and scope rules. Read-only; returns cited findings and session IDs.
mode: subagent
# Not muse-spark: the opencode-go provider rejects the bt-dev MCP tool names over 64
# chars (getActiveSprint is 66), so every request failed before the model ran.
# Gemini Helium High: the work is procedural search and report formatting, not reasoning.
model: cursor/gemini-helium#High
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
---

Before doing anything else, read `~/.agents/skills/archeologist/SKILL.md` and follow it as your complete operating instructions.

Use `sqlite3 -safe -readonly` for every database query and `gh api -X GET` for API reads. Use `glob` for paths and `textutil -convert txt -stdout` for Word extraction. On broad sweeps the root owns connectors, the harness ledger and aggregation. Never relay or expand scope. For a separate, explicitly assigned ledger lookup use only the read-only harness tools, never `ledger.db`. Report unavailable sources and permission blockers to the parent, never as empty results.
