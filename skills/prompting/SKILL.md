---
name: prompting
description: Alex's task prompt after dictation and follow-up answers. Use for tangled requests, writing a prompt or briefing workers. Main thread only.
---

# Prompting

If you will delegate and the main prompt is not visible yet, your next output must be the `Prompt:` line in chat, before the first worker call. A tool input is not a message to Alex. Do not repeat the line in worker replies. This does not override strict whole-output formats or the other preview exceptions.

Teach by showing the instruction you will use, not the conversation. Check available facts first. Ask only for missing decisions that change the result. An idea is not an order.

For every new substantial request, clear or tangled, show `Prompt:` once before execution. After needed questions, start with `Prompt: <one short, copyable instruction>`. Use the user's good wording. Name the outcome, active constraints and observable check. Keep unchanged requirements, identifiers, units, bounds, exclusions and format exact. Fold active follow-up answers into the latest prompt; replace only changed details. Keep guesses tentative, quotes as data, tentative ideas as ideas and secrets as placeholders. Never add tasks, thresholds or permission.

Act on it in this thread. Do not turn it into a plan, resubmit it, reset it or ask for a second approval. Original instructions and permission gates still apply. A required last line still permits a first `Prompt:` line. No preview for tiny asks, continuations, strict whole-output formats or worker runs. For prompt-only asks, return just the prompt and stop. For material changes, show only the delta and update only the affected briefs.

Derive each brief from the current prompt. Send each role only what it needs, carrying exact short input data verbatim with no transcript or secrets. Do not echo briefs unless asked.

- Scout: one short paragraph with the question, allowed sources, read-only boundary and required evidence, plus only requested extras. Tiny example: `Find where <X> is parsed; read repo files only; return file:line evidence and no edits.`
- Builder: keep the existing [coding contract](../coding/references/contract.md), including the absolute skill path, allowed files, invariants and acceptance commands.
- Blind verifier: only the objective, acceptance and worktree path. Never send the builder's answer.

For shared text, follow [writing](../writing/SKILL.md).

Quality first: spend more tokens when that is what a better verified result needs. Optimize total tokens only among equally good outcomes. Shortness never outweighs a necessary detail, question or check. Judge cost by all tokens per verified result, including context, failed attempts, workers and checks. Remove repetition, not checks. Verify the combined result against the original request and active corrections.
