---
description: Sweep AI-coding session history into the Obsidian knowledge base (Bard/). Use the bard skill.
argument-hint: "[bootstrap | full]   (empty = incremental sweep)"
allowed-tools: Read, Write, Edit, Grep, Glob, Bash, Agent, mcp__plugin_exa_exa__web_search_exa
---

Invoke the **bard** skill. It finds the vault itself.

Argument: `$ARGUMENTS`

Route by argument:
- `bootstrap` → run the bootstrap mode: cluster real sessions via the archeologist,
  propose ~8-12 Topic Hubs, and STOP for my approval before scaffolding hubs +
  `Bard.base` + state file.
- `full` → re-sweep all history (ignore the watermark); dedupe prevents duplicates.
- empty → incremental sweep: read `Bard/.bard-state.json`, pull sessions newer than
  the watermark via the archeologist, distill, write notes, update the watermark,
  report. If no hubs / no `Bard.base` exist yet, run bootstrap first.

Follow the bard skill's Hard constraints section exactly; they are not restated here.
