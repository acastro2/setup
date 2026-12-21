---
name: desk
description: "Alex's desk: promises, project board, weekly report, lessons, spend. Asks what he wants each run."
argument-hint: "[optional: what you want this run]"
---

Load the `desk` skill (`~/.agents/skills/desk/SKILL.md`).

Then **ask Alex what he wants from desk this run** with the `question` tool. Offer every job the
skill can do, recommended option first with its reason, and follow the skill's "Ask first"
section. Do not assume a default, and do not run the daily pass unasked.

If he typed text after the command, treat it as his answer to that question, not as a mode name.

What he typed:

$ARGUMENTS
