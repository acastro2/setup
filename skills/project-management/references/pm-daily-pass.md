# The daily pass: `--daily`, a small truth-up that feeds the weekly run

Read this on every `--daily` run in Team mode. A daily run keeps the tracker close to true by running part of the project pass and the wiki pass on what changed since the last daily run, then writing one daily report note for the weekly run to read. Because the weekly run still owns stage moves, new rows, row comments, and the roll-up, the daily run must hand it everything it saw. Hard rules, invariants, and the exclusion screen stay in `pm-board.md` and hold here.

## 1. Purpose and chain

Alex runs `project-management scribe → project-management lessons → project-management --daily` every working day. Weekly runs (`--maintain`, the default) run `project-management weekly`, then the full pass.

```mermaid
flowchart LR
  S[scribe] --> L["project-management lessons"] --> D[daily pass]
  D --> R[review, cap daily_max_lines]
  R --> W[write and read back]
  W --> N[daily report note]
  N --> M["weekly --maintain, step 0"]
```

Never run `project-management weekly` during a daily run. Never draft or send the roll-up or any email, and never post an epic weekly comment.

## 2. Inputs and window

- **Harness `shipped`:** the `wrap_up` rows in the window, read and checked live per [pm-retrieval.md](pm-retrieval.md). Their checked links feed checks 1 and 2 (a keyed PR to its state, an unkeyed PR to a home) with the session as a source.
- **Desk intake** ([intake.md](intake.md)): read-only evidence from GitHub, Jira, Slack (including team channels via native Slack tools), Teams, and mail. Use its coverage lines.
- **Bard notes:** read notes written by project-management's lessons pillar since the last daily run.
- **Live Jira:** read each key with `getJiraIssue` and `view: full`.
- **Live wiki pages:** read pages listed in `config.wiki.pages`.

**Window:** run from `daily.last_run` to now. On the first run, start from `weekly.last_run`, or from the start of the current week in `config.week` if there is none. Report any unreachable store or gap as such, never as no results (see [pm-retrieval.md](pm-retrieval.md)).

## 3. Checks

Check numbers match section 1 of [pm-project-pass.md](pm-project-pass.md).

| Check | Daily scope |
|---|---|
| 1. Keyed PRs → state | Run |
| 2. Unkeyed PRs → a home | Run |
| 3. In Progress done-check | Only items touched in the window |
| 4. Done items with live work | Only keys on a PR opened or updated in the window |
| 6. Standing-decision conflicts | Only decisions recorded in the window |
| 7. Owners | Only items created in the window |
| 8. Parents | Only items created in the window |
| 11. Anchor links | Run, on every row: a board is small, and drift fixes are the daily job |

Skip checks 5 (bulk-closed audit), 9 (epic weekly comment), and 10 (epic gap check) in daily runs; they are weekly only.

## 4. Board drift

Propose field drift fixes only, where a row and its anchor epic disagree on a fact one side owns. Milestone date follows the anchor's due date from `2. Committed`, and the epic's theme label echoes the row's Theme. Fix the side that does not own the fact.

Leave stage moves, new rows, row comments, and merges for the weekly run. Record any stage-move signal seen daily in the note under For weekly in section 7, because Stage stays Alex's column.

## 5. Wiki

Run [pm-wiki-pass.md](pm-wiki-pass.md) only on pages in `config.wiki.pages` whose facts touch an item, PR, or decision that changed in the window. Keep the same buckets, evidence order, and write path.

## 6. Review

Use the same gate and groups as `pm-board.md`: R F W B P order, grouped into Needs you, Check the words, and Routine. In Team mode, Alex answers through the host decision tool with one question per group. Cap lines at `review.daily_max_lines` (default 8), while Routine stays exempt as one answer.

**Rolling changelog step:** if shipped evidence in the window produces one or more changelog candidates that pass the hard gates in [pm-changelog.md](pm-changelog.md), add **ONE** changelog question to this same review (it counts as one line toward `review.daily_max_lines`). On Alex's yes, run the append, render, in-place artifact update, live verification, cursor update, and Slack message steps from [pm-changelog.md](pm-changelog.md). Verify the Slack message with `voice_check.py --register comms` (fixing any blocker or length warning), store it in the `## Slack` section of the daily report note, and show the exact same message in the final reply inside a fenced `markdown` block for Alex to paste into `config.newsletter.slack_channel` (never send it to Slack). This keeps the shared changelog page current daily with no extra command.

Overflow rolls to `open_items`, as today. Mark each entry either `rolled` (never shown to Alex) or `asked: <date>` (shown, and he skipped it), because re-asking a skipped line the same week is noise while a rolled line never asked must not be lost.

- **Rolled:** propose it first on the next daily run, and propose it in the weekly run if it is still open.
- **Asked and skipped:** never ask it again in a daily run. Ask it once more in the weekly run only if it is still true and was not asked in the 2 days before; after that it waits for the next week, as [pm-project-pass.md](pm-project-pass.md) section 2 says.
- Never ask a line twice in one review, and mark any line in the weekly review first asked by a daily run with `asked <date>` in its Why line.

## 7. The daily report note

Store the daily log as a note in the knowledge vault, not a ledger list, so one source of truth prevents two copies from drifting apart.

**Path:** use `reports.daily`, defaulting to `$(kb root)/Reports/Daily/<YYYY-MM-DD>.md`. Resolve the vault with `$(kb root)` as project-management lessons does, and never write a literal path.

**Write the note on every run, even when the review writes nothing.** Update that day's note in place on a same-day rerun by appending a `Rerun HH:MM` block; never create a second file.

Keep the note plain text with no secrets and no @-mentions. Even though it sits in Alex's private vault, run the exclusion screen on any quoted text anyway.

```markdown
---
type: report
date: YYYY-MM-DD
window_from: <daily.last_run>
window_to: <now>
mode: daily
---

## Sources read
- <store> · <intake coverage line> · read | gap | unreachable

## Written
- <line id> · <item> · <change> · read-back: <result>

## Declined
- <line id> · <item> · <change>

## Rolled
- <line id> · <item> · rolled to open_items

## For weekly
Seen daily, not acted on. Weekly checks each source live before it writes a line.
- Stage-move evidence: <row> · <evidence>
- Comment-worthy signals: <row> · <signal>
- Epic progress (done, by name): <epic> · <item>
- New-initiative candidates: <candidate> · <evidence>
- Forum signals: <signal>
- Connections leads: <lead>

## Slack
Paste-ready message when changelog entries were added today (verified with `voice_check.py --register comms`; shown in the final reply inside a fenced markdown block).
```

## 8. Ledger and the weekly run

Keep only cursors and the note list in the ledger:

```json
"daily": {"last_run": "<ISO 8601 time with offset>", "notes": ["<path of each daily note written>"]},
"weekly": {"last_run": "<ISO 8601 time with offset>"}
```

- Store both cursors as full ISO 8601 times with an offset, never a bare date, because a date cursor forces a same-day rerun to re-read the whole day and makes a run near midnight skip hours.
- Update `daily.last_run` only after read-back verifies the writes, and set it to the run's `window_to` (when its evidence reads started), never when the run ends. Otherwise a change landing between the read and the end of the run falls in no window. Add the note path to `daily.notes`.
- During step 0 in `pm-board.md`, the weekly run lists the folder and reads every daily note whose `window_to` is later than `weekly.last_run`. Compare full timestamps rather than file dates, because a daily run after a weekly run on the same day shares the same date and a date test skips it. Mark any working day with no note as a gap: `UNVERIFIED`.
- Always anchor weekly's own evidence window to `weekly.last_run`, never to `daily.last_run`, so a daily cursor never hides a source from weekly.
