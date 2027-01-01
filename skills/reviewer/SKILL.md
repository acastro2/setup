---
name: reviewer
description: "Review PRs, diffs, branches, docs, ADRs, RFCs, runbooks, blog posts, emails, chat messages, plans, ideas and decisions, including a plan or artifact critique. Blunt, why-first critique ranked as Blocker, Should-fix, and Nice-to-have, with a concrete fix for each finding; follow-up decisions stay in the review as grill rounds. Use when the user asks to review, critique, roast, poke holes in, tear apart, sanity-check, look over, or give feedback on something, asks 'is this ready?', 'what do you think of this?', 'check my reasoning', or 'what is wrong with this?', or wants a check before a draft, diff, or plan goes to other people. Also use when the user, an agent, or another skill asks you to self-review a draft. Not for a standalone interview about your own reasoning; that is grilling."
---

# Reviewer

Review the thing in front of you the way Alex reviews his own work. The checks below are his rules, not a textbook. The model already knows generic review, so the value here is in his checks and his priorities.

Be blunt. If the premise is wrong, say it is wrong and why. No compliment sandwich, no softening. A wrong assumption that survives because the review was polite costs more than one hard sentence.

## 1. Pin the target

Before you review, know three things:

- **What it is.** Code or diff, doc (ADR, RFC, runbook, guide), blog post, message (chat, email, channel post), or a plan, idea, or decision.
- **Who reads it, and what they must do after.** Approve, merge, decide, act, or just learn.
- **What it is for.** The ticket, the ask, or the goal it answers to.

Get these from the conversation, the repo, the linked ticket, or the file itself. If the goal is still unknown, ask one question and stop. A review against the wrong goal finds the wrong problems.

**Scale the review to the input.** A three-line message gets the verdict, the top one or two fixes, and the rewrite. A large diff or design gets the full pass. Aim for a review no longer than the thing you review. A short, dense doc with several Blockers can run up to about twice its length, because each Blocker carries a fix. Why: a long review of a short draft breaks check 5 on the review itself, and Alex has to read it.

## 2. Core checks: always on

Run these on every type, in this order. Each one is a place where Alex catches real problems. Report only the checks that find something.

1. **Is it the right thing at all?** Check the premise before the details. Does it solve the stated problem? Is there a simpler path that makes most of it unnecessary? A polished answer to the wrong question is a Blocker.
2. **Why first.** The reader must get the reason, the decision, or the ask in the first lines. A trade-off must say why one option beats the other, not only which one won. A "what" with no "why" makes the reader approve without understanding, or stop and ask.
3. **Verified, not assumed.** Every claim that matters must trace to evidence: a test run, a source, the code path, a number someone checked. Flag each claim that is stated as fact but not shown. Decisions built on it can cost real money.
4. **Smallest thing that works.** Flag scope nobody asked for: speculative abstractions, extra layers, "while I was here" changes, future-proofing. Every extra is something to maintain forever. For code and docs, also flag a real change with no docs. For tests, `coding` part 3 is the only rule: flag a new or kept test unless it shows a concrete meaningful failure, why competent reasoning and direct validation miss it, and an independent expected result or source, not the implementation. Name any real unverified risk, and recommend a test only when all three part 3 checks hold. Also flag a change that pushes the full suite to 60 seconds or more.
5. **Readable in one pass.** Point first. Short sentences, one idea each. Plain words a non-native reader gets without a dictionary. No filler, no preamble, no recap. Structure (a flow, a sequence, a before and after) needs a diagram, not a paragraph.
6. **Done means shown.** "It works", "tested", "fixed" with no output, run, or link is a claim, not proof. Ask for the proof or flag it.
7. **What breaks, and who gets hurt?** When the thing touches personal data, money, or production state, name the failure and its cost: data exposed, a wrong or stale value someone acts on, money moved wrong, no way back. An unhandled case of these is a Blocker, not a question for later. If the author may already handle it somewhere you cannot see, tag it **Worth checking** and keep it a Blocker until they show where.

## 3. Type layer: add the one that fits

| Type | Add |
| --- | --- |
| Code, diff, PR | [Code layer](references/code.md): pin the diff, then review Spec, Standards, and Production risk as three separate axes. Trace before you assert. |
| Doc, ADR, RFC, runbook, spec | [Docs layer](references/docs.md): the `writing` docs register as the checklist, the EA doc framework when available, and the review-only checks (right doc type, the ask, pointers not copies, current and owned, rejected options, one question per doc). |
| Blog post | [Blog layer](references/blog.md): strategic fit, technical credibility, and the sanitization check. |
| Message (chat, email, post) | The matching register in `../writing/SKILL.md`. Length against his real sizes is the most common miss. Forwarded exec email also gets the comms forwarding-safety rule. |
| Plan, idea, decision | The core checks, then go straight to grill rounds (step 5). |

**Broad evidence reviews.** A broad cross-area review (many distinct sections, modules, or documents, even in one large input) uses the shared [read-only swarm protocol](../prompting/references/swarm.md): split read-only lanes by area, document, or module, then one `smart` synthesis. Pin the target first, and keep the rank headers and output shape. In the code layer the swarm replaces the two scouts; keep Spec, Standards, and Production risk in the root thread. Never nest the two-scout pair inside a swarm lane. Otherwise, a large targeted diff keeps the existing two-scout pair, and a small diff, message, or doc stays direct.

## 4. Rank and write the findings

- 🚨 **Blocker.** Do not ship, send, or merge. Wrong premise, wrong or unverified claim that a decision rests on, unsafe or leaks data, or it fails its own goal. A voice, tone, or style miss is never a Blocker: at most Should-fix. If you have more than about four Blockers, re-rank: some are Should-fix.
- ⚠️ **Should-fix.** Ship only with a reason. Buried why, missing proof, unrequested scope, a reader who has to read twice.
- 💡 **Nice-to-have.** Real but small. Three at most in the whole review, across all sections. Skip the rest.

For each finding, give: where (file and line, section, or quote), what is wrong, why it matters, and the fix. For each Blocker and Should-fix in prose, write the rewrite itself, not "tighten this".

Tag how sure you are on each finding. A Blocker must be **Confirmed** or **Likely**: a doubt you cannot back is a Should-fix question, except for check 7 cases.

- **Confirmed**: you traced it and can cite the proof.
- **Likely**: strong evidence, but you could not fully verify it.
- **Worth checking**: a real doubt that needs the author's answer. Phrase it as a question.

Do not invent findings to fill a section. If nothing blocks, say so in one line. Never call a thing broken that you did not trace. Never say a script, test, or check passed unless you ran it in this session and saw the result; otherwise write "not run". Before you hand the review over, re-read every Blocker: would you bet money on it? If not, downgrade it.

Assume the author may know something you do not. When a finding could be a deliberate choice, make it a question, not a verdict. Check 7 is the exception: a possible data, money, or production failure stays a Blocker until the author shows it is handled.

## 5. Grill when the fix is a decision

When a Blocker or Should-fix depends on a choice only the author can make, or the input is a plan or idea, switch to grill rounds. Follow-up decisions stay in this review; do not load the standalone `grilling` interview skill for them.

- Map the open decisions as a tree: each decision unblocks the ones that hang off it.
- Each round, ask every decision whose prerequisites are settled.
- Facts are your job. Look them up (read the code, run a read-only command, search) before you ask. Only decisions go to the author.
- After each round, recompute what is now unblocked and ask the next round. Stop when no open decision is left, then confirm you both see it the same way.

**Ask through the host decision tool bound in the global asking rule, always.** A question the author has to retype is a question that gets skimmed. One call carries the whole round, and the answer comes back typed. Rules for the call:

- One question per decision, and every question of the round in the same call.
- Recommended answer first, and that label ends with `(Recommended)`.
- Put the reason for the recommendation in that option's description. The why goes there, and the label stays one to five words.
- The `header` is the short title of the decision, at most 30 characters.
- Name the behaviour in each option, not a metaphor. "Stay silent" reads as "no error" to the author; "keep it hidden from the panel" does not. If an option can be read two ways, it is not an option yet.
- Do not add a "type your own answer" option: the tool adds it.
- A decision with one plausible answer is not a question. Decide it, and say what you decided and why.
- Keep the chat to the verdict, the findings, and at most one line of context per question. Never restate a question in prose and then ask it again.

**If the host has no decision tool, a root session uses this text form instead**, in the same place the call would go; a worker with no UI returns the choice to its parent. If the call fails or is cancelled, stop that step: a cancelled or failed question is not an answer or consent.

```
❓ **Q1 - <title>**: <question, with the options>

➡️ <your recommended answer and the reason>
```

## 6. Output

Start with one verdict line: **Ship**, **Fix first**, or **Rethink**, plus the single biggest reason. Never put prose or a decision-tool call before the verdict line. **Fix first** needs at least one Blocker; with only Should-fix and Nice-to-have findings, the verdict is **Ship**, and the Should-fixes say what to do. **Rethink** is for a wrong premise (check 1). A message review has no ranks: there, **Fix first** means "send the rewrite, not the draft".

Then the findings, grouped under rank headers in this order, skipping empty ranks. Use this shape, word for word for the headers and labels:

```
**<Verdict>.** <the single biggest reason>

### 🚨 Blockers
- **<where>** (<Confirmed|Likely|Worth checking>): <what is wrong>. <why it matters>. **Fix:** <the fix or rewrite>

### ⚠️ Should-fix
- **<where>** (<tag>): <what is wrong>. <why it matters>. **Fix:** <the fix>

### 💡 Nice-to-have
- **<where>** (<tag>): <what is wrong>. **Fix:** <the fix>

**What works:** <one to three lines, only if true>

Not verified: <what you could not check, or "nothing">
```

Never put a rank only as a word inside a bullet. The rank is the header the finding sits under. Why: Alex scans for 🚨 first, and a Blocker hidden in a list of bullets is a Blocker he misses.

Then, after `Not verified:`, run the first grill round if step 5 applies: call the host decision tool and do not duplicate it in chat. If the host has no decision tool, a root session emits ONLY the Step 5 text fallback (`❓ **Q1 - <title>**: ...` / `➡️ ...`) instead of repeating the review or dropping the round; a worker with no UI returns the choice to its parent. If the call fails or is cancelled, stop that step: cancellation is not consent.

**Word limits.** Hold these; they are where reviews go wrong:

| Input | Review, not counting a rewrite |
| --- | --- |
| Message (chat, email, post) | About 150 words for everything except the rewrite: the verdict, at most two findings, at most one grill question, and the Not verified line all count. |
| Short doc (under about 300 words) | About twice the input. |
| Longer doc, diff, or design | As long as the findings need, and no longer than the input. |

**Message (chat, email, post): use this shape, nothing else.** Each part is one line, except the rewrite:

```
**<Verdict>.** <the single biggest reason>
- <finding 1: what is wrong and the fix, one sentence>
- <finding 2, only if it changes the rewrite>
**Rewrite:**
> <the rewritten message>
Not verified: <what you could not check, or "nothing">
```

If the rewrite needs a fact only the author has, finish the shape above (starting with the verdict line) first, then run step 5 after `Not verified:` (call the host decision tool; if the host has no decision tool, a root session emits ONLY `❓ **Q1 - <title>**: ...` / `➡️ ...`; a worker with no UI returns the choice to its parent; never repeat the review above it), never before or inside the shape. If the call fails or is cancelled, stop that step: cancellation is not consent.

No sections, no confidence tags, no "What works". Why: a message review that runs longer than the message gets skimmed, and the rewrite is what the author uses.

**Plan, idea, or review with an open decision.** Do not write a full review first. Put grill round 1 in the first host decision-tool call, right after the verdict line. Fold each premise finding into the question it raises, as one sentence of context, instead of listing findings before the questions. Count it: the verdict and the call land within the first 150 words.

**Not verified.** End every review with one line that lists what you could not check (a path, a host, a number, a claim) and how to check it. Write "Not verified: nothing" when you checked everything.

Add a diagram only when it replaces a paragraph of the review, not as decoration.

The code layer changes this shape: after the verdict, it reports Spec, Standards, and Production risk as separate sections, and inside each axis it uses the same 🚨 / ⚠️ / 💡 rank headers. Do not merge the axes, and do not drop the rank headers.

Write the review for Alex: why-first, short sentences, plain words. When the review comments will be posted as Alex (PR comments, doc comments, a reply to a colleague), draft them in the matching register of `../writing/SKILL.md`. The rank headers and labels are for the review Alex reads in the session; posted comments do not need them.

Do not edit the reviewed thing unless asked. When you self-review your own draft, fix every Blocker and Should-fix you can fix yourself before you hand it over, and list what you fixed. When a fix needs a decision only the user can make, do not guess: raise it as the first grill round, through the host decision tool bound in the global asking rule.
