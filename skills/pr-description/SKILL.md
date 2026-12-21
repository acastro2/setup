---
name: pr-description
description: Write, rewrite, or deepen a pull request description to Alex's standard, then post it and check how it renders. Manual-only; coding loads the same rules on its own when it opens a PR.
disable-model-invocation: true
argument-hint: "[optional PR number or URL]"
---

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

## What to do

This is a shortcut into the `coding` skill. The rules live there, in one copy, so they never drift.

1. Read [the PR description standards](../coding/references/pr-description.md) and follow it end to end: gather the facts, write the body, publish, verify the render.
2. It points to [the template](../coding/references/pr-description-template.md) and [the diagram patterns](../coding/references/pr-description-diagrams.md). Read them when it says to.
3. The target is the PR Alex names. If he names none, use the open PR for the current branch. If there is none, write the body to a file and say so; do not open a PR he did not ask for.

**Why a wrapper:** Alex wants to call this by name without loading all of `coding`, and without it loading on its own. The content stays under `coding` because `coding` uses it on every PR.
