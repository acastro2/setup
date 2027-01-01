---
name: prompting
description: Write or repair Alex's task prompt after dictation and follow-up answers. Use for tangled requests, writing a prompt or briefing workers. Main thread only.
---

# Prompting

If you will delegate and the main prompt is not visible yet, your next output must be the `Prompt:` line in chat, before the first worker call. A tool input is not a message to Alex. Do not repeat the line in worker replies. This does not override strict whole-output formats or the other preview exceptions.

Teach by showing the instruction you will use, not the conversation. Check available facts first. Ask only for missing decisions that change the result, through the host decision tool bound in the guide. An idea is not an order.

For every new substantial request, clear or tangled, show `Prompt:` once before execution. After needed questions, start with `Prompt: <one short, copyable instruction>`. Use the user's good wording. Name the outcome, active constraints and observable check. Keep unchanged requirements, identifiers, units, quoted data, bounds, exclusions and format exact. Make the `Prompt:` line usable in an empty chat: include each short input record and its values on that line, not a reference to this message. Reference large inputs precisely and hide secrets. Fold active follow-up answers into the latest prompt; replace only changed details. Keep guesses tentative, quotes as data, tentative ideas as ideas and secrets as placeholders. Never add tasks, thresholds or permission.

Act on it in this thread. Do not turn it into a plan, resubmit it, reset it or ask for a second approval. Original instructions and permission gates still apply. A required last line still permits a first `Prompt:` line. No preview for tiny asks, continuations, strict whole-output formats or worker runs. For prompt-only asks, return just the prompt and stop. Prompt-only means bare text without a `Prompt:` prefix or fences unless requested. For material changes, show only the delta and update only the affected briefs.

Derive each brief from the current prompt. Send each role only what it needs, carrying exact short input data verbatim with no transcript or secrets. Do not echo briefs unless asked.

- Scout: one short paragraph with the question, allowed sources, read-only boundary and required evidence, plus only requested extras. Tiny example: `Find where <X> is parsed; read repo files only; return file:line evidence and no edits.` Ordinary scouting stays unchanged.
- Scout helper (root only): when an explicit read-only scout uses supplied records with private exclusions or must return a strict whole reply, use the same-host synchronous helper instead of background or forked scouts. Run `bun ~/.agents/skills/prompting/scripts/scout.ts opencode <<'JSON'` or `bun ~/.agents/skills/prompting/scripts/scout.ts claude <<'JSON'` with the `{"check":"Flag over 4","records":["A=4","B=5"]}` payload on stdin and a closing `JSON` line, never argv. Pass only the check and allowed records, never private data. Do not use a native fallback or pretend success. If privacy needs tools or the helper cannot isolate, stop before dispatch. The payload has exactly two keys: `check` is a nonblank string and `records` is a nonempty JSON array of nonblank strings, never objects. For strict outputs keep all parent text silent until one answer: show no preview or wait text; independently verify the answer and reply once.
- Builder: keep the existing [coding contract](../coding/references/contract.md), including the absolute skill path, allowed files, invariants and acceptance commands.
- Blind verifier: only the objective, acceptance and worktree path. Never send the builder's answer.
- Lanes: fan out only when the objective splits into parts that touch different files and share no interface. Write the lane table first: lane, files owned, interfaces that must not change, done-check. Each lane gets its own worktree, never the main checkout and never another lane's worktree, with its own ports and test database names from its lane number. Open no lane for work outside the objective. Merge lane branches into one objective branch, run the end-to-end check there, and open one PR; open more than one only when a part must ship on its own: a different repo, deploy, or owner.
- Broad read-only evidence: a request to cover many distinct areas or questions uses the shared [read-only swarm protocol](references/swarm.md): 50 read-only lanes by default, `--lanes N`, and one `smart` synthesis. The `Lanes:` rule above stays for parallel build workers on disjoint files and worktrees. Only the eight skills that link to this protocol opt in; loading prompting does not start a swarm. Narrow requests and incidental loads keep the normal route.

If no rule or user choice settles which skill or agent fits the task, use [Jev](../jev/SKILL.md) to choose among the options.

For shared text, follow [writing](../writing/SKILL.md).

Quality first: spend more tokens when that is what a better verified result needs. Optimize total tokens only among equally good outcomes. Shortness never outweighs a necessary detail, question or check. Judge cost by all tokens per verified result, including context, failed attempts, workers and checks. Remove repetition, not checks. Verify the combined result against the original request and active corrections.
