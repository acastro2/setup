---
name: prune-tests
description: Prune tests that guard no behavior, scoped to a path or to the tests the current change touched. Manual-only; coding runs the same prune on its own when a change adds or changes tests.
disable-model-invocation: true
argument-hint: "[optional path]"
---

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

## What to do

This is a shortcut into the `coding` skill. The method lives there, in one copy: a byte-identical upstream file that is refreshed from caldoai/skills.

1. Read [the prune](../coding/references/prune-tests.md) and follow it.
2. Scope: the path Alex names. If he names none, the tests the current change added or touched. Never the whole repo unless he says so.
3. End with one line: what you deleted, what you rewrote, or "nothing to prune". Then run the tests you kept and show the output.

**Why a wrapper:** Alex wants to call this by name without loading all of `coding`, and without it loading on its own. The file stays under `coding` so the upstream copy stays in one place.
