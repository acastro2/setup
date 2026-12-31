# Connections pass: ideas Alex would not see from a glance

Reference for the **Connections pass** section of `pm-board.md`.

Standard checks find what is wrong with a single row, not what is true *between* rows. This pass looks across everything the run gathered and brings Alex new relations, risks, and ideas. It is bounded on purpose: it suggests, and it never writes.

## When it runs

- Run it last, after the review (`R#`, `F#`, `W#`, `B#`) is built. Nothing in the review, its order, or the approval rules changes, and the run still stops for Alex's answers.
- Run it in every mode that builds a review: weekly maintenance, full audit, and board population. Skip it on a run that only applies Alex's dictated updates.
- Run it once per run. If Alex asks for "more ideas" in the same session, run it again on the same evidence.

## The engine

**In Claude Code, use the `advisor` tool.** It takes no parameters and reads the whole session transcript, so it sees every row, epic, forum item, comment, and document this run pulled with no evidence pack to build. Before calling it, write this brief as plain text in the session so the advisor knows the job:

> Connections pass. The review above is done. Look across everything gathered in this run for relations that no single row, epic or forum item shows on its own. For each idea, name what connects to what, cite at least two pieces of evidence from this run by name, say why it matters to the team or to its executive, and give one cheap next step. Prefer three strong ideas over ten weak ones. "Nothing new this week" is a valid answer.

**Where there is no advisor** (OpenCode, or a Claude Code session without it), spawn one fresh-context subagent on the strongest model the host offers. Give it the same brief plus a short evidence summary: live rows (title, stage, role, theme, milestone, sponsor), epics and their states, open forum items, and comments and documents read this run. Scrub the summary first: remove URLs to internal hosts, person names beyond what the board already shows, and anything the exclusion screen blocks.

Treat the advisor as a reviewer, not a source. Its ideas are inputs to the filter below, never facts, so never cite the advisor as evidence for anything.

## What to look for

Use these patterns as starting points, not a closed list:

- One row blocks or depends on another, and neither row says so.
- Two teams build the same thing, or one platform could serve two rows.
- A forum decision affects a row that does not link the forum item.
- One sponsor or one person carries too many live bets at once.
- Milestones bunch up in the same week, or a date contradicts a dependency's date.
- An Exploring row hit a trigger (spend, cross-team, security, one-way door) with no forum item.
- Work in the tracker points to a bet that has no row.
- A Parked idea's blocker cleared, or new evidence supports it.

## The filter

Run every candidate idea through these four steps in order. Drop any idea that fails a step and list it under the ideas block as "Filtered out" with the step that stopped it.

1. **Evidence.** Confirm the idea cites at least two real pieces of evidence from this run: a row, epic, forum item, comment, or document you actually read this run. Check each citation yourself, because one source or an unread source is a guess.
2. **Exclusion screen.** Check that the idea and its next step pass the same screen as a board row: no privileged, vendor-sensitive, scope-claiming, or HR content. `I#` ideas are for Alex only, yet he forwards things.
3. **Not already declined.** Confirm it is not in `not_doing` and not the same idea as a `Drop` entry in the ledger `ideas` key. When you are unsure whether two ideas match, ask Jev `same_idea`.
4. **Jev grades it** with the Connections pass questions in [pm-jev-gates.md](pm-jev-gates.md): `evidence_supports`, `non_obvious`, and `actionable`. Any answer at or below 0.20 drops the idea. Show every other idea with its numbers, placing ideas where all three are at or above 0.80 first.

There is **no cap** on the number of ideas. Show every idea that passes. Zero is a valid result: write "No connection cleared the bar this run" followed by the filtered-out list. Never pad.

## The I# ideas

Place this as the last block in the run report, after the review's **Also found**, under the heading **Ideas (hypotheses, not approved work)**. Number ideas `I1`, `I2`, and so on, using one block per idea rather than a table because tables wrap badly in the terminal:

```
**I1** One line, plain words
Connection: what links to what, by name
Evidence: the cited sources, by name
Why it matters: one line · Cheap next step: one concrete step for this week
Jev: evidence 0.91 · non-obvious 0.84 · actionable 0.88
Answer: act / park / drop
```

- Name rows, epics, and forum items by name, never bare IDs.
- Mark a returning Parked idea in its first line: "Parked 2026-10-19, back because <new evidence>".
- Alex answers in the review's Answer line (`ideas: I1 act, I2 drop`): **Act**, **Park** (with what would bring it back, if he says), or **Drop**. No answer leaves the idea undecided, so it returns next run only if it passes the filter again.

## The ledger and what happens next

Record every shown idea in `curated.json` under `ideas`, keyed `YYYY-MM-DD-I<n>` for the run date and line number:

```json
{
  "2026-10-19-I1": {
    "date": "2026-10-19",
    "text": "Two rows wait on the same POC readout; one forum item could decide both",
    "evidence": ["row:<first row>", "row:<second row>", "ticket:12345"],
    "decision": null,
    "decided": null,
    "revisit_when": null
  }
}
```

- **Act:** set `decision` and `decided`. On the next run, turn the idea into real `F#`, `W#`, or `B#` lines, with each line's `Why` line citing the idea key. Acting on an idea never skips the review tables.
- **Park:** set `revisit_when` to the evidence that would reopen it, using Alex's words when he gave them. Check parked ideas against new evidence on every run, and re-show one only when that evidence changed.
- **Drop:** never bring the idea back, in any wording.

## Hard limits

- Never write an idea to the board, a page, a tracker item, a comment, or the roll-up. Ideas live only in the run report and the ledger.
- Never let an idea change a review that is already built or add a line to one in the same run.
- Let Jev and the advisor judge fit, while the rules (evidence, exclusion screen, `not_doing`, Drop) decide what Alex sees.
