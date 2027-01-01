---
name: prompting
description: Write or repair Alex's task prompt after dictation and follow-up answers. Use for tangled requests, writing a prompt or briefing workers. Main thread only.
---

# Prompting

The always-on prompt-first rule, its exceptions and the other shared session rules live in [session rules](references/session-rules.md). This skill owns how to write the line, the briefs, and the scout helper, lane and fan-out method.

If you will delegate and the main prompt is not visible yet, your next output must be the `Prompt:` line in chat, before the first worker call. A tool input is not a message to Alex. Do not repeat the line in worker replies. This does not override strict whole-output formats or the other preview exceptions.

Teach by showing the instruction you will use, not the conversation. Check available facts first. Ask only for missing decisions that change the result, through the host decision tool bound in the guide. An idea is not an order.

Build the line from the user's good wording: outcome, active constraints and observable check. Keep guesses tentative, quotes as data, tentative ideas as ideas and secrets as placeholders. Never add tasks, thresholds or permission. Fold active follow-up answers into the latest prompt, replacing only changed details. For material changes, show only the delta and update only the affected briefs. Act on the prompt in this thread. Do not turn it into a plan, resubmit it, reset it or ask for a second approval. Original instructions and permission gates still apply. A required last line still permits a first `Prompt:` line.

Derive each brief from the current prompt. Send each role only what it needs, carrying exact short input data verbatim with no transcript or secrets. Do not echo briefs unless asked.

- Scout: one short paragraph with the question, allowed sources, read-only boundary and required evidence, plus only requested extras. Tiny example: `Find where <X> is parsed; read repo files only; return file:line evidence and no edits.` Ordinary scouting stays unchanged.
- Scout helper (root only): use the same-host synchronous helper for the shared scout-helper rule, never background or forked scouts. Run `bun ~/.agents/skills/prompting/scripts/scout.ts opencode <<'JSON'` or `bun ~/.agents/skills/prompting/scripts/scout.ts claude <<'JSON'` with the `{"check":"Flag over 4","records":["A=4","B=5"]}` payload on stdin and a closing `JSON` line, never argv. The payload has exactly two keys: `check` is a nonblank string and `records` is a nonempty JSON array of nonblank strings, never objects.
- Builder: follow [the coding contract](../coding/references/contract.md); it owns the template, absolute skill path, allowed files, invariants and acceptance commands.
- Blind verifier: follow [the coding contract](../coding/references/contract.md) for the blind brief and what to send.
- Lanes: fan out only when the objective splits into parts that touch different files and share no interface. Write the lane table first: lane, files owned, interfaces that must not change, done-check. Each lane gets its own worktree, never the main checkout and never another lane's worktree, with its own ports and test database names from its lane number. Open no lane for work outside the objective. Merge lane branches into one objective branch, run the end-to-end check there, and open one PR; open more than one only when a part must ship on its own: a different repo, deploy, or owner.
- Broad read-only evidence: a request to cover many distinct areas or questions uses the shared [read-only swarm protocol](references/swarm.md): 50 read-only lanes by default, `--lanes N`, and one `smart` synthesis. The `Lanes:` rule above stays for parallel build workers on disjoint files and worktrees. Only the eight skills that link to this protocol opt in; loading prompting does not start a swarm. Narrow requests and incidental loads keep the normal route.

If no rule or user choice settles which skill or agent fits the task, use [Jev](../jev/SKILL.md) to choose among the options.

For shared text, follow [writing](../writing/SKILL.md).

Quality first: spend more tokens when that is what a better verified result needs. Optimize total tokens only among equally good outcomes. Shortness never outweighs a necessary detail, question or check. Judge cost by all tokens per verified result, including context, failed attempts, workers and checks. Remove repetition, not checks. Verify the combined result against the original request and active corrections.
