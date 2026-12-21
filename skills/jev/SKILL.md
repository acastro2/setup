---
name: jev
description: "Use when a judgment needs a typed answer with a probability: route, classify, gate, score against a rubric, pick one of a fixed set, check a claim against a document, or match two items. Covers ask_jev, question shapes, confidence bands, and routing patterns. Prefer a Jev call over a prose guess."
---

# Jev

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

Jev is a System One model: you send `state` (the evidence) and typed questions, and it returns typed answers with probabilities. It does not write text, call tools, or reason in steps. Use it for the judgments you would otherwise make in prose, so the same evidence gets the same answer next time and an uncertain call shows up as a number instead of hiding in a paragraph.

## When to send a judgment to Jev

Use it when the answer is one of these:

- **A choice from a fixed set**: a route, a category, a status, which skill, which existing record matches (`choice`).
- **Yes or no about the evidence**: does the output flag X, does the doc state Y, does this qualify (`noul`, the probability of yes).
- **A position on a rubric**: severity, quality, risk, evidence strength (`score`).

It pays most when the same judgment runs on many items (grading every eval expectation, labeling every board row), when you need a number to set a threshold on, or when someone will audit the call later.

Keep it out of: generating or rewriting text, arithmetic, counting (words, items, occurrences), comparing dates, exact lookups, and anything a regex or parser can decide. Do those in code or yourself; Jev's own known-limits page lists them as weak spots.

## Routing

Routing is the highest-value use. If the answer is one of a fixed set, it is a `choice`, not a prose decision. TypeSafe documents it as a first-class pattern: a fast, cheap classifier in front of expensive handlers.

- **Put the labels in `criteria` and define each one.** The answer can only be a label you supplied, so the router cannot return a bucket the code does not handle.
- **Add an escape label** (`none`, `other`, `not_sure`) when no option may fit. A forced pick is worse than an honest miss.
- **Ask intent and difficulty in one call**: a `choice` for the route, a `score` for complexity. Gate on both.
- **Read `confidence`, not just `choice`.** Below your bar, send it to a person or the general path; do not guess. TypeSafe's own example sends anything under 0.5 to a human.
- **Up to 255 options fit one Choice.** Above about 20, do a cheap first pass over coarse groups, then a second Choice over the shortlist.
- **Thresholds live in one place in code**, never per run. Use 0.80 when a wrong route is expensive, 0.50 when the handler is cheap to correct.

## How to call it

| Host | Path |
| --- | --- |
| OpenCode | The direct tool `jev_ask_jev` when it is in your tool list; else `tools.jev.ask_jev` inside `execute` (Code Mode). Input: `{"state": "...", "questions": {...}}`; add `assets` for images |
| Claude Code | The `ask_jev` tool of the `jev` MCP server, when that server is connected |
| When the MCP is missing | `jev -` with the same JSON on stdin; add `--raw` for the API's JSON |

Try every path in your host's row, then the CLI, before you say Jev is unavailable. The host names the tool differently, so a missing name is not a missing tool: check your tool list.

Images: give `assets` as `{"<ref>": {"path": "/abs/pic.png"}}` and write `<ref>`, in backticks, in the state, an instruction, or a criterion. `state` stays a JSON string, so put a reference inside it as text, e.g. `"{\"photo\": \"<ref>\"}"`. jev reads the file, base64s it, and sends the experimental header for you. PNG or JPEG, 280 to 1568 px per side, 16 MiB per file, every asset referenced. Verified 2026-10-28 against `jev-1.13`: a 300×300 red PNG returned 0.98 for "is `img` a solid red square" and 0.00 for blue. OpenCode Zen serves `jev-1.14` since at least 2026-12-11 (Box questions need 1.14); there is no `jev-1.14-free` (`400 Model is unavailable`).

Question shapes:

```json
{"type": "noul",   "instructions": "Does `review` say the email gives no reason for the delay?"}
{"type": "choice", "instructions": "Which severity does `review` give the call offer?",
 "criteria": {"Blocker": "listed under Blockers", "Should-fix": "listed under Should-fix", "Not mentioned": "not in the review"}}
{"type": "score",  "instructions": "How strong is this evidence set for the question?", "criteria": ["LOW", "MEDIUM", "HIGH"]}
```

The default model is the paid `jev-1.14` on the OpenCode Zen endpoint (Alex pays for Zen since 2026-10-12; default moved from `jev-1.13` on 2026-12-11, same $0.042/1M input price, output free). `jev --model jev-1.13` pins the old model. On HTTP 402 jev retries once on `jev-1.13-free`, because no `jev-1.14-free` exists. `jev --model jev-1.13-free` uses the free model, which returns HTTP 429 `FreeUsageLimitError` after a few hundred calls.

## Write questions Jev can answer

- **One judgment per question**, stated exactly. Jev reads instructions literally: when you catch yourself explaining what you meant, that explanation belongs in the instruction or the criteria.
- **Ask in the positive.** Negations and double negatives are a known weak spot. To check "the call offer is not a Blocker", ask a Choice for its severity, not a Noul for "is it below Blocker?". Measured 2026-10-07: on the same short state, the negated Noul gave an unsure 0.39, the Choice gave `Blocker` at confidence 1.
- **Name the part of `state`** the question is about, with backticked paths such as `review` or `ticket.messages[0].text`. Use JSON `state` when the evidence has several parts.
- **Send only what the questions need.** Accuracy drops as unrelated detail grows. Filter first.
- **Give every Choice a way out** ("None", "Not mentioned", "new") when nothing may fit, and define every option in the criteria.
- **Ask every question for one state in one call, follow-ups included.** TypeSafe's [Speculative fan-out](https://docs.typesafe.ai/patterns/fan-out.md) pattern: put a follow-up that matters only when a gate passes in the same call. In code, check the gate first, then read the follow-up; ignore the answers you do not need. When one Choice picks a path, ask the follow-ups for every path. Questions in a call are evaluated in parallel and on their own, so an extra question adds little time and costs only its own tokens ([Primitives](https://docs.typesafe.ai/primitives.md)). Every extra call sends the state again.
- **Write each follow-up so it reads alone.** Never write "if yes above". Jev answers it even when its gate fails.
- **Make a second call only when your code cannot build it without an earlier answer**: to fetch or narrow the state (the clause the first call picked), or to pick the next question's options. Two calls with the same state are a smell: merge them.
- **For a high-stakes Choice, ask it twice in the same call, with the options in another order.** Jev can lean toward the first option; the two answers must agree.

## Read the answers

- **Noul**: `noul` is the probability of yes. There is no separate confidence: a value near 0.5 is the model saying it is unsure.
- **Choice**: the answer, a probability per option, and `confidence` from 0 to 1 (how concentrated the probabilities are).
- **Score**: a position on the ordered levels, such as `1.38` on `0=LOW 1=MEDIUM 2=HIGH`, plus confidence. Read the lean (1.38 leans MEDIUM), never the nearest integer, and never use the number for arithmetic between levels.

Set thresholds by what a wrong answer costs. Default bands, which a calling skill may move on purpose (never per run):

| Answer | Act |
| --- | --- |
| Noul at 0.80 or more, or Choice confidence at 0.80 or more | Act on it |
| Noul at 0.20 or less | Act on "no" |
| Noul between 0.20 and 0.80, or Choice confidence below 0.80 | Unsure: decide it yourself with the evidence, or ask the user, and say Jev was unsure |

For an action that is hard to undo, raise the bar (0.90 or more) or always confirm with the user.

When you report a Jev answer, give the number and name the band you applied ("0.86, over the 0.80 bar: billing"), so the reader can see how close the call was.

## Hard rules

- **Jev never passes a hard gate.** A rule, a policy, an exclusion list, or a user decision outranks any probability. Jev judges fit; rules judge what is allowed.
- **Jev is not a source.** It judges the evidence you send; it adds no facts. Never cite it as evidence that something exists or happened.
- **`state` leaves the machine.** Send only minimal sanitized fields; never send credentials, secrets, raw transcripts, or privileged text.
- **Never invent a Jev answer.** If `ask_jev` and the CLI are unavailable (no server, no key, blocked network), say so and decide as you would without it. Report only answers from calls that ran.
- **Typed output guarantees the shape, not the truth.** Test a new question set on a few cases with known answers before you trust it at scale.

## References

- [Eval grading with Jev](references/eval-grading.md): one Noul per expectation, with an LLM grader only for the unsure middle.
- TypeSafe docs index: https://docs.typesafe.ai/llms.txt. Known limits of the current model: https://docs.typesafe.ai/model-jaggedness/jev-1.13.md. Read these with the `search` skill before you design a large question set.
