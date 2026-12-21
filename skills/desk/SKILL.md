---
name: desk
description: Alex's desk, one job per run, chosen by asking him first. TODO keeps promises (what he owes and Waiting on delegations) with who, what, due and a source link, in one Slack canvas plus a daily DM. Prep builds a read-only 1:1 or meeting brief. Project management keeps the initiative board, Jira epics and tickets, wiki pages, Ops Console executive view, engineering newsletter, and weekly manager report email true from verified evidence. Lessons distills sessions, scribe notes, and comms into Bard/ notes in the knowledge vault, copies authored deliverables to Evidence/, and manages Bard/Ideas and Bard/Specs. Use when Alex runs /desk or /desk prep, asks for his TODOs, what he owes, or who he is waiting on, says a promise is done, asks for his weekly report, 1:1/meeting prep, board maintenance, daily truth-up, wiki pass, portfolio view, or newsletter, or runs /desk lessons or /bard, sweeps sessions, or manages Bard/Ideas and Bard/Specs. Not for a design spec or doc in a code repo.
---

# desk

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

One skill for Alex's three outcomes. Each pillar loads only its own reference, so private notes,
personal promises and org-visible writes never share a prompt.

```mermaid
flowchart LR
  I[intake<br/>one cursor per source] --> T[TODO: promises<br/>built]
  I --> P[project management<br/>built]
  I --> L[lessons<br/>built]
```

| Pillar | Status | Reference |
|---|---|---|
| TODO: promises, Waiting on delegations, a Slack canvas, a due DM | built (phase 1) | [todo.md](references/todo.md) |
| Prep: 1:1 and meeting brief (read only) | built | [prep.md](references/prep.md) |
| Project management: Jira, wiki, weekly email, newsletter | built (phase 2) | [pm-board.md](references/pm-board.md) (board, Jira, wiki, newsletter, daily pass), [pm-weekly.md](references/pm-weekly.md) (weekly email) |
| Lessons: knowledge notes, blog material | built (phase 3) | [lessons.md](references/lessons.md) |

Every source, its call, and its cursor: [intake.md](references/intake.md).

## Ask first

Every run starts with one `question` call: **"What do you want from desk?"**. Offer every job
below as an option, recommended option first with its reason, then load only the reference for
the one he picks. Do not assume the daily pass, and do not run a second pillar because one was
named.

| Job | Where the procedure lives |
|---|---|
| Promises: intake from the sources, then the canvas and the due DM | [todo.md](references/todo.md) |
| Prep: 1:1 and meeting brief (`/desk prep`, read only) | [prep.md](references/prep.md) |
| Board: Jira tracker, initiative board, wiki, roll-up | [pm-board.md](references/pm-board.md) |
| Weekly report and the manager email | [pm-weekly.md](references/pm-weekly.md) |
| Lessons: sweep sessions, notes, ideas and specs | [lessons.md](references/lessons.md) |
| AI spend report | [pm-spend.md](references/pm-spend.md) |
| "What do I owe" / "Who am I waiting on" (read only, no intake) | read `promises.json` (`desk.py list`, `desk.py stale`) and answer |
| "Done <n>" or "drop <n>" | `desk.py close`, then rewrite the canvas |
| One-time `Todo.md` migration | [todo.md](references/todo.md) |

Recommend by what is most overdue, and say why:

- a 1:1 or exec meeting is upcoming today → Prep;
- the canvas or the promise DM is older than a working day → Promises;
- it is Friday, or a 1:1 with the manager is next → Weekly report;
- the board or the tracker is older than a week → Board;
- this week's sessions have no notes yet → Lessons.

**Legacy arguments.** Text typed after the command (`prep [person | meeting]`, `weekly`, `--maintain`, `lessons`,
`idea …`, `spec …`) still selects that job and is applied, but nothing advertises it any more:
the command asks first, and typed text is read as the answer to the question. The board flags
(`--daily`, `--maintain`, `--audit`, `--view`, `--changelog`, `--newsletter`) and `--spend` keep their meanings
in [pm-board.md](references/pm-board.md) and [pm-spend.md](references/pm-spend.md).

## Paths

- Data: `<vault>/Desk/` (`state.json`, `promises.json`). Resolve `<vault>` with
  `VAULT="$(kb root)"`; never a literal path. Private: never copy it into a repo.
- Vault sync: before any run that reads vault files, run `kb pull`; after it writes vault
  files, run `kb push`. On exit 2 stop, list the conflict paths, and ask Alex through the
  `question` tool; never force or retry. On exit 1 stop and report the error. See
  [Vault sync](references/lessons.md#vault-sync).
- Store script: `python3 ~/.agents/skills/desk/scripts/desk.py --dir <vault>/Desk <command>`. It owns every
  rule that must not drift: cursors never move back, one promise per source link, the Now cap of 7,
  Waiting on stale after 3 working days, one DM per day. Never edit the JSON by hand or by heredoc.

## Hard rules

1. **Only promises.** Someone asked Alex to do, answer, decide or provide something, or Alex promised
   someone. Each has who, what and a source link; the due date when one was said. Ideas, hygiene, agent
   follow-ups and meeting invites are not promises.
2. **Close on evidence, never on a guess.** A reply in the same thread, a merged PR, a ticket moved to
   done, or Alex saying so. The evidence is stored with the promise.
3. **Jev `state` is redacted** (roles, never names; no quotes, links, ids or channel names). Jev runs
   outside the company.
4. **Nothing org-visible.** The canvas and the DM go to Alex only.
5. **Report coverage.** One line per source: `searched, N hits`, `unavailable — <reason>`, or
   `not searched — <why>`. A 0 from Slack, Teams or mail on a working day is a coverage failure.
