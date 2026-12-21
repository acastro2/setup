# Typed gates — the `ask_jev` question sets

Reference for **Typed gates** in [lessons.md](lessons.md). How to call Jev and read its answers on every
host: [`../../jev/SKILL.md`](../../jev/SKILL.md). Each block here is a copy-paste body.

## Why typed

Knowledge judgments used to be made in prose: keep or drop, which hub, same note. A prose call
drifts from sweep to sweep and hides the unsure ones. A typed call gives the same answer for
the same evidence and shows a number for the unsure ones. One call answers all questions about
one candidate at the same time, so it costs one round trip per item.

## What goes to Jev and what does not

| Jev (judgment) | Code or rule (never Jev) |
|---|---|
| keep or drop a knowledge candidate, its `type` | file exists, wikilink resolves |
| which hub fits | exact `source` session_id dedupe match |
| two candidates cover the same concept | PII exclusions, the confidentiality rules |

Jev never passes a hard rule.

## `state` — redacted summary only (Alex, 2026-10-14)

Jev runs on the OpenCode Zen endpoint, outside the company. Write `state` yourself; never paste
source text into it.

- 2 to 4 lines of your own words about the evidence.
- People by role ("a platform lead", "an application engineer"), never by name.
- No quotes, no mail subjects, no chat or channel names, no URLs, no locators, no ticket or PR
  numbers, no customer data of any kind, no direct identifier from the work data policy list.
- Name the parts you ask about with backticks: `candidate`, `hubs`, `new`, `existing_1`.

## Set K — one knowledge candidate (one call)

```json
{
  "state": "{\"candidate\": \"<2-4 redacted lines: what happened and why it matters>\", \"hubs\": [\"<hub titles>\"]}",
  "questions": {
    "kind": {"type": "choice",
      "instructions": "Which kind of durable knowledge is `candidate`? Pick drop when you cannot say in one line why it will matter in six months.",
      "criteria": {
        "decision": "a choice with a lasting reason",
        "lesson": "something broke and what to do differently",
        "pattern": "a reusable technique",
        "artifact": "a tool or approach worth remembering",
        "impact": "an outcome that mattered",
        "idea": "a proposal nobody has decided or built yet, naming both a real problem today and a concrete change that would fix it",
        "drop": "routine fix, transient debugging, one-off lookup, status chatter"}},
    "hub": {"type": "choice",
      "instructions": "Which hub in `hubs` does `candidate` belong under?",
      "criteria": {"<each hub title>": "<its scope in a few words>", "none": "no hub fits"}}
  }
}
```

## Set D — same note (one call, up to 5 pairs)

Pre-filter in code first: same `source` session id is a match without Jev. Only title-only
candidates go to Jev, and only the 5 nearest existing notes. Jev is weak at finding one row in
a long list (curator evals, 2026-10-12), so never send the whole vault index.

```json
{
  "state": "{\"new\": \"<redacted candidate title and summary>\", \"existing_1\": \"<redacted existing note title and summary>\", \"existing_2\": \"<redacted existing note title and summary>\"}",
  "questions": {
    "same_1": {"type": "noul", "instructions": "Do `new` and `existing_1` cover the same concept or lesson?"},
    "same_2": {"type": "noul", "instructions": "Do `new` and `existing_2` cover the same concept or lesson?"}
  }
}
```

## Bands

| Answer | Act |
|---|---|
| `kind` ≠ `drop`, confidence ≥ 0.80 | write the note with that `type` |
| `kind` = `drop`, confidence ≥ 0.80 | drop the candidate |
| `hub` confidence < 0.80 | escalate; the model picks the hub |
| `hub` = `none` at 0.80 or more, or the model finds no hub | omit `up`, tag `bard/unreviewed` (STEP 4) |
| `same_*` ≥ 0.80 | dedupe; ≤ 0.20 a new note; between, escalate |
| anything else between the bands | escalate |

## Unsure → escalate (Alex, 2026-10-14)

Every Jev answer between the bands goes to the model running the sweep. No exceptions, no
default answer, no "keep it and see". The model:

1. Reads the **full evidence**, not the redacted `state`: the raw message, thread, session,
   or work item. It stays inside this session; nothing new goes to Jev or outside the company.
2. Decides with the same rule the question encodes (STEP 1, STEP 4, STEP 5).
3. Writes one report line: `Jev unsure (0.xx) → model: <answer> — <one-line why>`.

Escalation never overrides a hard rule.

## Known-answer checks (2026-10-14, `jev-1.13`)

| Case | Expected | Jev |
|---|---|---|
| Set K: ADO filter lesson (historical, ADO era) | lesson, Azure DevOps hub | `lesson` 0.96 · `Azure DevOps` 1.00 |
| Set K: idea vs decision vs wish (2026-11-18, jev-1.13) | idea, decision, drop | `idea` 0.99 · `decision` 0.54 (unsure vs lesson) · `drop` 0.84 |

Re-run these after you change any question text.

## Jev unavailable

No `ask_jev` tool and no `jev` CLI, no key, or a network block: say so once in the report,
decide every call in prose with the STEP 1 / STEP 4 / STEP 5 rules, and mark the report
"Jev unavailable". Never write an answer Jev did not give.
