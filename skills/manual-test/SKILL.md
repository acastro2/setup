---
name: manual-test
description: Run a collect-only end-to-end manual test across correctness, performance in ms, usability and accessibility, and obviousness on a live UI, API, CLI, or deployed change, then return a verdict-first report. Manual-only wrapper for coding/references/manual-test.md.
disable-model-invocation: true
argument-hint: "[target URL, command, or scope]"
---

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

## What to do

This is a shortcut into the `coding` skill. The protocol lives there, in one copy, so it never drifts.

1. Read [the manual test protocol](../coding/references/manual-test.md) in full and follow it end to end.
2. For browser targets, also load [browser-control](../browser-control/SKILL.md). For chat report layout, follow [terminal-report](../terminal-report/SKILL.md).
3. Scope: the URL, environment, service, or CLI Alex names. If he names none, infer it from the active repo or branch and confirm through the `question` tool when ambiguous.
4. Enforce collect-only mode: edit zero code during the pass, never stop at the first blocker, clean up all smoke artifacts, tabs, and servers, and deliver the verdict-first 4-axis report.

**Why a wrapper:** Alex wants to call this by name without loading all of `coding`, and without it loading on its own. The content stays under `coding` because `coding` uses it for full live acceptance passes.
