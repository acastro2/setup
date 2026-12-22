---
name: prune-tests
description: Prune tests that guard no behavior, scoped to a path or to the tests the current change touched. Manual-only; coding runs the same prune on its own when a change adds or changes tests.
disable-model-invocation: true
argument-hint: "[optional path]"
---

## What to do

This is a shortcut into the `coding` skill. The method lives there, in one copy: a byte-identical upstream file that is refreshed from caldoai/skills.

1. Read [the prune](../coding/references/prune-tests.md) and follow it.
2. Scope: the path Alex names. If he names none, the tests the current change added or touched. Never the whole repo unless he says so.
3. End with one line: what you deleted, what you rewrote, or "nothing to prune". Then run the tests you kept and show the output.

**Why a wrapper:** Alex wants to call this by name without loading all of `coding`, and without it loading on its own. The file stays under `coding` so the upstream copy stays in one place.
