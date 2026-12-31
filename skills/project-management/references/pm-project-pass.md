# The project pass: Team mode, weekly in full, daily in part

Read this on every Team-mode run where `scope: team`. This is the tracker half of `--maintain`, which runs every check below; `--daily` runs only a subset on what changed in its window (see [pm-daily-pass.md](pm-daily-pass.md) section 3). Board rows, stages, and comments stay in `pm-board.md`. This pass comes from the first full run on 2026-11-13, when Alex said: "this is the new project curator, this is what we should be doing plus updating the wiki". For the database board wiki half, see **The board** at the end.

Every area in `config.tracker.areas` is Alex's project regardless of assignee under `pm-board.md` hard rule 3. Each write below is still its own review line, so nothing lands without his yes.

```
intake ─┐
scribe ─┴─> project-management lessons ─> project-management weekly (facts file) ─> project pass ─> review as questions ─> write ─> read back
```

## 0. Inputs

- Run after `project-management weekly` in the same week, because its facts file at `evidence.team_facts` holds the team's merged and open PRs plus the week's tickets. Say so at the top if it is missing or stale.
- Read the live tracker on every run. Never judge from memory of last run or from the ledger.
- Count manager answers as evidence. A reply to the weekly email such as "1A 2A 3A" settles the decisions it names, so re-check `open_items` that waited on them.

## 1. Checks, in this order

Each check ends in proposed lines, or a one-line "checked clean" for the report.

1. **Keyed PRs → state.** Match every PR in the facts file whose title names a ticket key against that ticket. Merged work on a `To Do` ticket proposes `To Do → In Progress`.
2. **Unkeyed PRs → a home.** For each PR with no key, find the ticket it belongs to. Keys of other projects in another team's tracker are tracked there, not a gap. For work with no ticket anywhere, propose a remote link on the ticket it serves, or a new item: a Done item for shipped work, assigned to its author.
3. **In Progress done-check.** Read the description of every open `In Progress` item, not just its title, and test each "done when" line against evidence. Propose Done only when the list is fully met. List each unmet line per item in the report; a met list with no evidence of the last step is "unverified", never Done.
4. **Done items with live work.** When a Done item has an open PR under its key, **read its comments first.** Backlog cleanup closes duplicates with "Merged into <survivor>". Never reopen a merged duplicate; instead, put the open PR on the survivor as a comment. Reopen only a Done item that was not merged and whose work is still live.
5. **Bulk-closed audit.** For closes in bulk runs under `jira.bulk_runs`, count how many carry the merge comment, then sample 3 or more of the rest. A JQL `comment ~` search misses wording variants, so a low count is a reason to sample rather than proof of a bad close.
6. **Standing-decision conflicts.** When a recorded decision makes an open item moot (for example on 2026-11-13, sandbox is being decommissioned), propose closing it as won't do with a comment naming the decision. When a single criterion goes moot inside an open item, add a comment instead of closing it. When a decision removes an environment, test whether it removes one AC or the item's whole purpose. If it removes the whole purpose, as happened on 2026-11-13 when one item was all preprod, propose a close as its own question; never rewrite its ACs, because that leaves an empty item.
7. **Owners.** For each unassigned open item, propose an owner only where evidence names one: a handoff ticket, the PR author, or the epic owner of merged work. When there is no evidence, list it once so Alex can decide whether it goes to his manager.
8. **Parents.** List items with no parent (`parent is EMPTY`), and propose a parent only from evidence: the title's `[AREA]` prefix and the description's "Parent:" line.
9. **Epic weekly comment, every active epic.** Include Done this week by name, Next, and Blocked only when real. Post "No movement this week." when a week has no movement. Read the epic's comments first and skip any epic already updated this week. Personnel epics stay out under the exclusion screen.
10. **Epic gap check.** For each active epic, compute objective from the description minus Done children minus open children's ACs to find gaps. Each gap must trace to an objective line or to this week's evidence and equal one ticket of work. Run this with read-only workers on a large project, then verify their claims against the tracker before they reach the review. Any quote a worker returns must trace to a source before Alex sees it: check the vault, then Jira, then Slack. Never drive a question from a quote nobody can find.
11. **Anchor links.** Every epic in the areas must be an anchor linked from exactly one row, or link to exactly one anchor via `tracker.anchor_link_type`. Flag two anchor links and never pick between them; when none exists, propose one from evidence only. Compare each anchor with its row: epic status against Stage, epic due date against Milestone date from `2. Committed`, and the epic's theme label from `config.themes` against Theme. Any mismatch becomes a Needs-you line that fixes the side that does not own the fact: the epic owns status and due date, while the row owns the rest.

## 2. The review, as questions

Alex answers the project pass through the host decision tool rather than a one-line reply (2026-11-13: "ask as questions"). Show the written review first, then ask one question per group:

- State moves: multi-select, where each option names the ticket, its owner, and the evidence.
- Reopen or close calls: single choice, with the recommended option first.
- Owners, new items, and links: multi-select.
- Comments: one question for all, some, or none, with the exact text shown above the question.

Groups follow the review cap `review.max_lines` in `pm-board.md`, so ask only about lines that made it in. Routine is one question ("routine: all"), never one per line. Rolled lines wait on `open_items`.

Record any question Alex skips or answers "leave it" on `open_items`, and do not re-ask it the same week.

Apply each group as soon as Alex answers it, or write his answers to `open_items` or `updates` in the ledger first, because the host decision tool can cut long answers off in the conversation record (on 2026-11-13, two answers were lost and had to be asked again). Never rebuild answers from a summary.

## 3. Writing and read-back (Jira, Atlassian connector)

Each rule below comes from a live miss on 2026-11-13 that caused a silent wrong result:

- **Compact views hide `parent` and `description`** in both search and `getJiraIssue`. Read a parent with `getJiraIssue` and `view: full`. Treat an empty `fields: {}` as hidden, not missing.
- **Assignee needs an account object:** pass `{"assignee": {"accountId": "<id>"}}`, because a bare id string returns success and changes nothing. Take ids from `atlassianUserInfo` for Alex or from a reporter field of another ticket for teammates; never write an id into this repo.
- **Transitions:** list them per item first with `listJiraIssueTransitions`. A simplified workflow may have only To Do, In Progress, and Done with no won't-do resolution; in that case, close as Done, write "won't do" in the comment, and tell Alex that Done reports will count it.
- **Remote PR links:** call `addGraphContext` with `jira-work-item-links-jira-work-item-remote-link`.
- **Rewriting a description:** read it with `responseContentFormat: html`, change only the conflicting lines, add an "Updated <date>:" line quoting the old wording, and keep any "Original description" section word for word. Write it back as html so task-list `data-local-id` nodes survive. Board fields still never go in a description under `pm-board.md` hard rule 4.
- **Read back each touched key** with `getJiraIssue` and `view: full`, never with a search. JQL lags fresh writes: on 2026-11-13 a `parent = <epic>` search missed three new children and one moved child, making succeeded writes look failed. Search finds work; it does not prove a write, and an edit response can also echo the old value.

## 4. The ledger

Record every write under `tracker.<key>.updates` with the date and change or comment id, so a rerun in the same week posts nothing twice. Put any lesson from a mistake on `open_items` first, and move it into this file once it holds.

## 5. The board

Follow "Writing the database board" in `references/pm-team-board.md` for board writes: find the row by Row ID, write approved cells, and read back. Send writes to `board.scratch_database_id` until Alex approves the real database, and never write board fields into a Jira description under `pm-board.md` hard rule 4.

Follow `references/pm-wiki-pass.md` for page writes; `pm-board.md` hard rule 2 defines which wiki content may be written at all. For row comments, see the not-yet-tried note in `references/pm-team-board.md`.

## 6. Weekly Slack message

At the end of a weekly `--maintain` run, if `config.reports.changelog` has entries since the start of the week in `config.week`, run `project-management/scripts/curator/render_changelog.py` with `--slack-since <week-start> --slack-kind weekly --slack-style list --page-url <newsletter.changelog.artifact_url> --out-slack <path>`. Daily posts stay `--slack-style sentence` unless Alex asks for `list`.

Sample weekly output (`--slack-style list`, up to 5 ranked-first bullets):

```markdown
Hey all, this week we shipped:

- 🧪 [One-command local sandbox](https://sandbox.acme.test/): start a seeded database and hot reload in one command

Can you try them this week and tell me what breaks please?

Full list:

https://hub.acme.test/_a/art_12345
```

Run `python3 ../../writing/scripts/voice_check.py <path> --register comms` (from the skills root: `writing/scripts/voice_check.py`), fix every blocker and length warning, and print the verified message in the final reply inside a fenced `markdown` block so Alex can paste it into `config.newsletter.slack_channel`. Never send it to Slack.
