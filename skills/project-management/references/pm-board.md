# Project board

Turn scattered evidence of what a team did into a small set of executive-legible rows on a board. You are a **filter and transformer**, not a retriever or a scribe. Receive raw signals, decide what qualifies, shape each item for a non-technical executive, and **ask** before you write.

```
archeologist ─┐
tracker + git ┼─→ curate: cluster · screen · shape ─→ REVIEW ─→ write ─→ verify ─→ report
comms, notes ─┘                                      (approve by line)
```

For prose, follow [Alex's voice](../../writing/SKILL.md).

Three invariants override every rule below:

1. **Never invent.** Add no initiative without evidence, and add no impact claim without a source. An empty cell is better than a soft one.
2. **Never write unconfirmed.** The board is org-visible, so the review gate *is* the mandatory human review. Never write skipped or excluded candidates. The user owns what gets published.
3. **`Stage` is Alex's column.** He curates lifecycle position himself. Never bundle a Stage move into other edits. Put every proposed move on its own line in the review, and flag it as needing his explicit yes. When you apply his dictated updates, touch only the fields he named.

## Modes

| Flag | What it does |
|---|---|
| `--daily` | Small truth-up of what changed since the last daily run. Writes a daily report note with what weekly needs. Procedure: [pm-daily-pass.md](pm-daily-pass.md). |
| `--maintain` | Weekly run, and the default when no flag is given. Reads every daily report note first, then runs the full weekly controls. Publishes the executive portfolio view as a mandatory final step after approved writes are verified. |
| `--audit` | Discovery plus maintenance in one review. |
| `--view` / `--rollup` | Renders the standalone Ops Console executive portfolio HTML page and Outlook-safe summary email after the review gate. Uploads a `private` web artifact for review, and shares it only on Alex's explicit yes. Procedure: [pm-exec-view.md](pm-exec-view.md). |
| `--changelog` | Updates the rolling Ops Console changelog page in place (one shared artifact URL) from verified shipped work since `newsletter.changelog.last_run` with one batched Jev call and one approval. Procedure: [pm-changelog.md](pm-changelog.md). |
| `--newsletter` | Builds the monthly engineering newsletter as a one-pass digest from the rolling changelog (`render_changelog.py --digest-since`). Scores candidates in one batched Jev call, uploads a private preview for one approval, shares on explicit yes, and hands off an unsent Outlook draft. Procedure: [pm-newsletter.md](pm-newsletter.md). |
| `--spend` | Renders the reconciled 30-day AI spend report in Ops Console HTML from local OpenCode and Claude Code logs (`project-management/scripts/curator/render_spend.py`). Uploads a `private` web artifact for review, and shares it only on Alex's explicit yes. Procedure: [pm-spend.md](pm-spend.md). |

Why two cadences: a daily run keeps the tracker and wiki close to true. The weekly run still owns stage moves, new rows, row comments, and the roll-up, so it must see everything the daily runs saw.

```mermaid
flowchart LR
  S[scribe] --> L["project-management lessons"] --> D["project-management --daily"]
  D -->|daily report note| W["project-management --maintain"]
  WR["project-management weekly"] --> W
```

## Setup: once per org

Org names, URLs, and vocabulary must never land in this repo, so this skill holds no org facts. Before the first run, ask Alex for these keys and store them under `config` in the gitignored ledger `curated.json`.

| Key | What it holds |
|---|---|
| `board` | Where the board lives, how to read and write it, and the real field names for the columns below |
| `tracker` | The work tracker, and the areas or projects that count as this team's work |
| `forum` | The decision forum and its queue, if the org has one. No forum: skip the forum control |
| `themes` | The allowed Theme values, and any tie-break rule |
| `audience` | Who reads the board, and which executive it must make sense to |
| `week` | The time zone and the week boundaries |
| `scope` | `personal` (Alex's own record, the default) or `team` (the team's portfolio; see Team mode) |
| `brand` | Ops Console brand preset (`ops-orange` default) or `#RRGGBB` hex for the executive view; see [ops-console-design](../../ops-console-design/SKILL.md) |
| `board.database_id`, `board.scratch_database_id`, `board.fields`, `board.read_only_pages` | The database that is the board; a private scratch database for the first write; the exact database field names, including `Row ID`; pages never written (a vision page, a hand-kept hub) |
| `tracker.anchor_link_type`, `tracker.parked_label` | The issue link type that ties a child epic to its anchor epic; the label that marks an epic as parked (read only) |
| `tracker.label_contract` | Where a tracker's label contract lives (repo, path, ref), when agents or automation act on labels |
| `wiki.pages` | Pages the wiki pass keeps true: id, title, bucket (portfolio, status, mirror, check, retire), scope. IDs live only in the ledger |
| `review.max_lines` | Line cap per review, default 15 |
| `review.daily_max_lines` | Line cap per daily review, default 8 |
| `reports.daily` | Path pattern of the daily report note, default `$(kb root)/Reports/Daily/<YYYY-MM-DD>.md`. Resolve the vault from `$(kb root)` as project-management lessons does, never a literal path |
| `reports.view` | Path pattern for the generated executive HTML view, default `$(kb root)/Reports/Portfolio/<YYYY-Www>.html` (companion summary email uses `.email.html`) |
| `reports.newsletter` | Output directory pattern for newsletter JSON and rendered files. Default `$(kb root)/Reports/Newsletter/<YYYY-MM>` for a monthly cadence, `<YYYY-WNN>` for weekly |
| `reports.changelog` | Path to the rolling changelog JSON store for `--changelog` and `--daily`. Default `$(kb root)/Reports/Newsletter/changelog.json` |
| `artifacts` | Web artifact store settings for `--view` and `--newsletter` real runs (`create_tool`, `update_tool`, `visibility_preview`, `visibility_publish`, `retention`, `content_type`). Org IDs and URLs live only in the ledger |
| `outlook` | Optional Graph draft settings for draft-only `project-management/scripts/curator/outlook_draft.py` (`tenant` domain or UUID; defaults to `"organizations"`). Never stored under `artifacts` |
| `newsletter` | Publication settings for `--newsletter`: `name`, `audience`, `brand`, `cadence`, `artifact_tags`, `feedback_url` (see [pm-newsletter.md](pm-newsletter.md)) |
| `newsletter.slack_channel` | Slack channel name Alex pastes changelog updates into, for example `#dev-tools` (never sent automatically) |
| `spend` | Org-specific settings for `--spend`: `monorepo`, `projects`, `monorepo_features`, `brand`, `related_brief_url`, `actions`, and prose templates (see [pm-spend.md](pm-spend.md)) |
| `evidence.team_facts` | The `project-management weekly` facts file that already holds the team's PRs and tracker tickets |

If a `config` key is missing, ask Alex instead of guessing. Read the live field names and allowed values before the first write, because a board drifts and a stale column name fails the request.

## Where work lives

Place every item using this rule before you write it anywhere: **the tracker holds what the team does (work), the forum holds what is being decided (decisions), and the board holds the team's bets and the value they deliver.** The board is the track record a future executive reads.

| Surface | Holds | Row or item |
|---|---|---|
| **Tracker** | Hands-on work | Epic, story, spike, request |
| **Board** | Bets and value | One database row per initiative, at a stage: `1. Exploring` → `2. Committed` → `3. Delivering` → `4. Delivered`, or `5. Stopped` |
| **Forum** | Decisions | One item per topic |

**Roll-up rules:**

1. **Every epic in the team's areas is an anchor epic or links to one.** Exactly one row links to each anchor epic. Every other epic links to one anchor with `tracker.anchor_link_type`.
2. **Run work rolls up too.** The team has one operations epic and one operations row for keep-the-lights-on work, so everything shows without one row per epic.
3. **Each fact has one owner, never typed on both sides.** The row owns Title, Theme, Stage, Role, Sponsor, Impact, Milestone, Key Artifact, Decisions, and Milestone date until `2. Committed`. The anchor epic owns status, due date (from `2. Committed`, the row's Milestone date follows it), and child epics. The epic's theme label (a `config.themes` value) echoes the row's Theme. A mismatch is a Needs-you line that fixes the side that does not own the fact.
4. **The board is complete, and the roll-up is selective.** Every initiative keeps its row. The weekly roll-up leads with what mattered most, chosen from evidence.

**Stage and anchor status** (from `2. Committed`, one anchor): `2. Committed` = To Do; `3. Delivering` = In Progress; `4. Delivered` = Done; `5. Stopped` = Done plus a "won't do" comment (because no won't-do resolution exists). `1. Exploring` has no epic. An epic with the parked label (`tracker.parked_label`) is not committed, whatever its status. One epic holds one bet.

**Promotion** (row to `2. Committed`): pick an existing epic as anchor or propose a new one (Needs-you). Set the row's Jira work item field to that epic, and add the row URL as a remote link on the epic.

**Stage flow:**

```
1. Exploring --(trigger hit)--> forum item
forum item decided --> propose 2. Committed     forum item parked or deflected --> propose 5. Stopped
2. Committed --(building, piloting or rollout starts)--> propose 3. Delivering
3. Delivering --(outcome live, work finished)--> propose 4. Delivered
```

- **Triggers:** new spend, cross-team impact, a security implication, or a one-way door. Flag an Exploring row that hits a trigger with no forum item.
- **Committed means late commitment:** the decision is made and building is about to start. Explore cheaply before you commit.
- Every stage move is a **Needs you** line. The forum outcome is the evidence, not the decision.

## Granularity: the rule that matters most

**One row = one initiative.** Not one artifact, not one meeting, not one ticket. An initiative is a body of work with its own outcome, decision path, and "done" state. The test: *would the executive ask about this by name?*

- ADR + design doc + a POC + a comparison + a tracker feature serving one decision → **one** row.
- Six workstreams on one platform (telemetry, alerting, onboarding, cost) → **one** row.
- Merge only when two rows pursue the same outcome, or one is a part or phase of the other. Never merge distinct bets to cut the row count, because each row needs one stage, one sponsor, and one role. Put every merge on its own line: move the merged row to `5. Stopped` with Milestone `Stopped: merged into <row>`, post a comment on both rows, and add the merged row's ledger `sources` to the survivor. Never delete a row.

## Inclusion: a candidate must pass all four

1. **Delivery or influence, not attendance.** For a delivery row, the verb must be authored / executed / shipped / decided / established / migrated / secured / consolidated. For an influence row, the team advised or reviewed **with a recorded outcome**: a decided forum item, an adopted standard, or written advice the owning team acted on. Exclude attended / joined / participated unless folded into an initiative.
2. **Initiative-scale.** Has a decision path or a milestone, not a one-off favor or a single meeting outcome.
3. **Owner-of-record.** You drove it or own the decision. A contribution qualifies only if it is itself an artifact. For an influence row, the team owns the advice, not the delivery. In Team mode, the team is the owner (see [pm-team-board.md](pm-team-board.md)).
4. **Org-shareable.** Passes the exclusion screen below.

## Exclusion screen: hard gates, run on EVERY candidate (and on every user-edited title)

1. **Privileged / counsel-touched.** Legally privileged, confidential, forensic assessments, legal hold, counsel communications, breach-forensics detail, and security codenames. **Exclude entirely, not even a redacted or renamed row.** A partially privileged initiative may cover only its non-privileged surface; if that surface is empty, exclude the whole thing.
2. **Vendor-sensitive naming.** Use neutral platform-strategy names, never vendor-replacement framing: "Access Platform Renewal", not "<vendor> Replacement". Tool names live inside the linked decision record.
3. **Scope-claiming.** Add no rows for unsolicited org-wide transformation plans or future territory. Include delivered, in-flight, or decision-ready work only.
4. **HR / personnel.** A published process artifact is includable. Individual candidates, interview assessments, and personnel opinions never are.

## Field mapping

- **Title:** outcome-named, exec-legible, about 6 words at most. Use no component names or acronym soup.
- **Theme:** exactly one value from `config.themes`. If two fit, pick the *current* center of gravity, not where the work started.
- **Stage:** exit criteria: `1. Exploring` → `2. Committed` when the decision is made (a decided forum item, or the named owner's written yes). `2. Committed` → `3. Delivering` when building or rollout starts. `3. Delivering` → `4. Delivered` when the outcome is live, with Milestone `Delivered`, the closing date, and Impact rewritten as documented impact. Any stage → `5. Stopped` with Milestone `Stopped: <why>` and the closing date. An honest step back is legitimate; only `4. Delivered` and `5. Stopped` are immutable. Blocked-ness is never a stage: a decision block is a forum item, and any other block is a comment.
- **Role:** exactly one: `Builds` (the team does the hands-on work), `Influences` (another team builds; this team advises, reviews, or sets the standard), or `Runs` (keep-the-lights-on). A decision record alone is Influences.
- **Decisions:** link every forum item that decides or advises the row.
- **Impact:** **lead with the outcome the work unlocks, not the metric or the money.** Pattern: *outcome first, evidence metric in parens*. **Documented impact** (no prefix) traces to a decision record, costed analysis, or stated metric: no estimates, no "up to". **Target impact** (`Target:` prefix) is the forward-looking claim a row is funded for; remove the prefix only when evidence exists. Never mix both in one cell. **Progress number:** when the outcome is countable and a live source counts it, append `(now X <unit>; baseline Y on YYYY-MM-DD)` using the same unit every week. Set the baseline once from evidence; never estimate. Blank beats soft. **Effect-side only:** never publish current-weakness specifics (a raw count of open vulnerabilities is an admission; publish the drop since baseline) or commercial posture.
- **Key Artifact:** one canonical link to the document itself, not the folder. Flag links to personal storage, because they fail for the org audience.
- **Execution Link:** the anchor epic, in the row's Jira work item field. Required from `2. Committed`; before that, omit it.
- **Milestone + Milestone date:** on an open row, the next outcome a non-technical reader can parse, with its date. When a row closes, the same pair records the close.
- **Sponsor:** the leader who owns the outcome and answers for it. Never the team lead, a delegate, or a working-level contact; populate only from evidence. A name mentioned in a meeting is not a sponsor. Blank beats a guess. Expected from `2. Committed` on, so a blank is a maintenance finding.

## Comments: the narrative layer

Rows carry the *state*; comments carry the *story*. A comment fits a real signal that changes no column: progress inside a stage, the rationale for a move, or a caveat about a link. **Propose one** when the week produced a meaningful signal, or alongside a field update to say *why*, because an unexplained slip reads worse than an explained one. **Do not** restate a column, log routine activity, or narrate every run. One comment per row per run is the rough ceiling.

- **The full exclusion screen applies.** Comments are org-visible.
- **Exec-legible, 1 to 2 sentences**, outcome-first, with no session or ticket IDs.
- **Transient dependencies live in comments, not link columns.** Say what IS done first: "delivered, waiting on X" beats a bare slip.
- **Plain text only, no @-mentions.** A mention notifies someone, so that stays a human call.
- **Append-only.** Write a new comment for a correction.
- **Read existing comments first**, and record posted ones in the ledger, so re-runs do not repost.

## Team mode and the database board

When `scope` is `team`, or the board is a Confluence database, read [pm-team-board.md](pm-team-board.md) first for what changes in Team mode and the only safe way to write the database board. In Team mode, also read [pm-project-pass.md](pm-project-pass.md) (the weekly pass over the whole tracker project, the review as questions, and the tracker write facts) and [pm-wiki-pass.md](pm-wiki-pass.md) (the pages it keeps true).

**Hard rules.** These are rules, not gates, so Jev never passes them. Rules 1 and 4 hold in every mode (rule 1 when `tracker.label_contract` is set); rules 2 and 3 hold in Team mode.

1. **Never add or remove a label named in `tracker.label_contract`.** Read the contract every run. Agents or automation act on those labels, so one label change can start or stop work. Drop any line that would touch one, and report it under Also found.
2. **Never write a page in `board.read_only_pages`.** On the wiki, write only `board.database_id` or `board.scratch_database_id`, the weekly roll-up draft, and pages in `wiki.pages` with bucket portfolio, status, or mirror (check pages: broken-link fixes only). Never write any other page.
3. **Tracker writes cover the whole project in `config.tracker.areas`, on any assignee's item (Alex, 2026-11-13: he treats the whole project as his own):** comments, links, a one-step state move, field edits, and new items. Put each state move, field edit, and new item on its own Needs-you line; nothing lands without his yes on that line. Contract labels stay under rule 1.
4. **Never write board fields into a Jira description.** Jira writes the whole description with no version check, so it races other editors.

## Retrieval and typed gates

Read [pm-retrieval.md](pm-retrieval.md) before any sweep. Always read the live board first, so curation produces UPDATEs instead of duplicates. Report an unreachable store as unreachable, never as no results.

The judgments that repeat every run (does it qualify, which stage, which theme, which role, is it a duplicate) are typed `ask_jev` calls. The same evidence gets the same label next week, and unsure calls surface as questions. Question sets, thresholds, and limits: [pm-jev-gates.md](pm-jev-gates.md). **Jev never passes a hard gate.** The exclusion screen, `not_doing`, and the invariants are rules.

## The review gate: decisions first, approve in one line

This is the point of the skill. The board is org-visible and the user must own what is published, so **you recommend and the human decides.** Alex reads the review in the terminal between other work: numbered lines he answers by number, split by surface, items named and never bare IDs, decisions first, and no wide tables.

1. **Build the candidate set internally.** Cluster signals into initiatives. Apply granularity, inclusion, and the exclusion screen. Run the typed gates, match against live rows (NEW or UPDATE), and attach provenance and a recommended value for every field. Do ALL the deciding before the review.
2. **Number every proposed change by surface:** roll-up `R#`, forum `F#`, tracker `W#`, board `B#`, wiki pages `P#`. Write one line per field change. A comment is a line, and a NEW row is one line that shows the full row. Keep the order R, F, W, B, P, because each surface truth-checks against the state the earlier lines fix.
3. **Sort every line into exactly one group:**
   - **Needs you:** every stage or state move, each on its own line; every NEW row or item; every pick between options; every fact only Alex knows; every line where the evidence ran out or a gate was unsure.
   - **Check the words:** every line whose value is new org-visible text. Show the exact text in a `>` quote.
   - **Routine:** a field or link straight from the evidence with no new prose.

   **Cap.** Needs you plus Check the words hold at most `review.max_lines` lines. Routine is exempt and takes one group answer. Over the cap, keep by priority: wrong status shown today, stage moves, new items, field edits, comments, oldest evidence first. Roll the rest to `open_items` with full text and date. Report in Also found how many rolled and to which group. Next week proposes them first, within cap. A line rolled twice goes to the top of Needs you with "rolled twice" in Why. Never relax hard rules or the screen.
4. **Emit the review in this shape.** Use no markdown tables. Wrap lines at 100 characters. Count exactly so each `(<n>)` equals the IDs in that group.

   ```
   ## Review: <date> · <mode>
   **<n> need you · <n> to check the words · <n> routine.**

   ### 1. Needs you (<n>)
   **B3** Event Streaming Platform · Stage: 1. Exploring → 2. Committed
   Why: the forum decided the platform choice on 10-14.
   Answer: y / n

   ### 2. Check the words (<n>)
   **W3** Team operations epic · weekly comment
   > Done this week: ... Next: ...
   Why: no update yet this week.

   ### 3. Routine (<n>)
   - **W1** Streaming evaluation epic · row link → Event Streaming Platform.

   ### Also found
   - Screened out: <what, and the one-line reason>
   - Checked clean: <rows and items with no change>
   - Alerts with no line: <what Alex must know but cannot approve>

   ### Answer
   needs: B3 y · words: all · routine: all
   ```

   The `Why` line leads with the reason, because it is what he reads. The Answer line is a ready-to-edit default.

5. **He answers in one line.** In Team mode he answers through the `question` tool instead, one question per group, as [pm-project-pass.md](pm-project-pass.md) says. Group words take `all`, `none`, or IDs; a line takes `y`, `n`, a letter, or `edit: <text>`. Apply exactly what he approved. Never write a line he did not answer; put a skipped Needs-you line on `open_items`. Never fill a gap with a guess.
6. **Re-screen anything he edits.** An edited title or comment can quietly reintroduce a vendor name or a privileged reference. Write only after re-screening passes.

## Connections pass: ideas after the review

The run checks rules. This pass runs last and looks across everything gathered for relations no single row shows. It never writes, and its ideas are hypotheses for Alex only. Brief, filter, format, and ledger rules: [pm-connections-pass.md](pm-connections-pass.md).

## Writing

Write only approved lines, through the tool named in `config`. For a Jira tracker, follow `../../writing/references/jira.md`. For the database board, follow [pm-team-board.md](pm-team-board.md). **Verify every write by reading it back:** a write is done only once verified. Never change permissions, areas, or process rules, and never delete a row or item. Page writes follow [pm-wiki-pass.md](pm-wiki-pass.md). If a batch dies midway, save the unwritten changes as a re-runnable script in the scratchpad, tell Alex exactly what landed and what is pending, and re-run when the connection returns.

## Idempotency and the ledger

- **Match before emit.** Compare each candidate to live rows by title similarity and Key Artifact URL. Emit an UPDATE on a match, never a duplicate.
- **Delivered and Stopped are immutable.** A resurrected initiative is a NEW row, with a comment on each row pointing to the other.
- **Ledger `curated.json`** (in this skill's directory, gitignored) maps each source to the row it fed, so overlapping re-runs are no-ops. Read it at the start, and update it after writing:

  ```json
  {
    "config": {},
    "rows": {
      "<rowId>": {
        "initiative": "Event Streaming Platform",
        "key_artifact_url": "https://...",
        "sources": ["cc:<session-uuid>", "oc:<opencode-session-id>", "ticket:12345", "gh:<pr-url>"],
        "stage": "2. Committed",
        "last_curated": "YYYY-MM-DD",
        "comments": [{"date": "YYYY-MM-DD", "text": "exact posted text"}]
      }
    },
    "tracker": {
      "<itemId>": {"title": "...", "row": "<rowId>", "created_by_curator": false, "updates": []}
    },
    "ideas": {},
    "daily": {"last_run": "<ISO 8601 time with offset>", "notes": ["<path of each daily report note written>"]},
    "weekly": {"last_run": "<ISO 8601 time with offset>"},
    "newsletter": {
      "issues": [],
      "changelog": {
        "last_run": "<ISO 8601 time with offset>",
        "artifact_id": "<shared artifact id>",
        "artifact_url": "https://..."
      }
    },
    "open_items": ["<row>: milestone date needs a real date from Alex"],
    "not_doing": [{"what": "<initiative>", "decided": "YYYY-MM-DD", "note": "Declined. Never re-propose."}]
  }
  ```

- **`open_items`:** gaps a run could not close. Read them every run and re-surface what is still open.
- **`tracker`:** stops a re-run from posting a second weekly update or filing the same work twice.
- **`ideas`:** stops a dropped idea from coming back.
- **`daily` and `weekly`:** the cursors only (`daily.last_run`, `weekly.last_run`), plus `daily.notes`, the paths of the daily report notes written. The daily log is the note in the vault, one source of truth, so nothing drifts between two copies. Its shape and cursor rules: [pm-daily-pass.md](pm-daily-pass.md).
- **`newsletter`:** past issues (`newsletter.issues`) with their dates, artifact URLs, and covered items so `--newsletter` does not repeat shipped items, plus `newsletter.changelog` (`last_run`, `artifact_id`, `artifact_url`) for the rolling changelog page. See [pm-newsletter.md](pm-newsletter.md) and [pm-changelog.md](pm-changelog.md).
- **`not_doing`:** evaluated-and-rejected initiatives. Check before proposing any NEW row, because it stops every fresh session from rediscovering the same dead idea.

## Weekly controls

Run in this order, reporting one line per check as `PASS` / `ALERT` / `UNVERIFIED` with the evidence. Put any unresolved ALERT on `open_items`.

**Forum control** (skip when `config.forum` is empty):

1. **Pick the session dynamically**, never from a hard-coded weekday: use the latest scheduled date before today. A session dated today counts only when live evidence shows it happened.
2. **Every item from that session is closed out:** it must have a non-empty outcome and a status past scheduled. Flag every item still scheduled with a past date.
3. **Alert if next week has nothing scheduled.** Never auto-schedule or invent a date, because scheduling is Alex's call.
4. **Never create a forum item on someone else's behalf.** The queue is where people submit their own topics.

**Tracker control:**

1. **Anchor link.** Every epic is an anchor or links to exactly one. Two: flag, never pick. None: propose from evidence only. Then compare each anchor's status, due date, and theme label with its row. An epic whose description lists several outcomes is a split candidate: flag it, never split it.
2. **Parent link.** A child item with no parent epic gets a proposed parent from evidence only. No clear parent: flag it, because a guessed parent rolls work into the wrong row.
3. **Weekly epic update, on every active epic.** Post one short comment: **Done this week** (by name), **Next**, and **Blocked or at risk** only when it is real. A week with no movement still gets a comment, because silence reads as a dead epic. Post at most one per epic per week.
4. **State truth-ups.** Propose a state move only when evidence contradicts the state, and only to the next state. In Team mode this covers every item in the team's areas, whoever is assigned; name the assignee in the Why line. In personal mode, cover only Alex's items: an item assigned to someone else is theirs, so report the mismatch.
5. **Missing items.** Hands-on work with no tracker item gets a proposed item. Never propose one for attendance, and never only to fill a link column.

**Weekly roll-up** (mandatory on every real run): render the Ops Console HTML executive portfolio view (`--out`) and Outlook-safe summary email (`--out-email`) with `project-management/scripts/curator/render_view.py` ([pm-exec-view.md](pm-exec-view.md)), or stage a short wiki draft when requested. It shows an executive summary of 3 to 4 points, what shipped, and every stage move. It adds nothing the review did not approve. Every item must pass the exclusion screen and the review gate before rendering or staging. Always upload the rendered HTML as a `private` web artifact via `config.artifacts` for Alex's review. You can optionally create a draft-only Outlook message via `--create-outlook-draft` (`project-management/scripts/curator/outlook_draft.py` uses delegated `Mail.ReadWrite` only, never `Mail.Send`, after a one-time `login --device-code`) so the private page's `Open in Outlook` button links directly to his draft. Switch the artifact visibility to shared only on Alex's explicit yes. Re-render the shared copy with `--no-outlook-draft` (and without `--outlook-draft-url`) so every reader gets the `Copy for Outlook` button (self-contained Copy-Rich-HTML + Outlook compose fallback). Sending mail always stays Alex's click.

## Weekly maintenance mode (`--maintain`, the default)

Skip discovery of new initiatives. True up what exists, and gate every change through the review. The daily run (`--daily`, [pm-daily-pass.md](pm-daily-pass.md)) feeds this one.

0. First, read every daily report note whose `window_to` is later than `weekly.last_run`. List the `reports.daily` folder and compare full times, never the file date, because a daily run after a weekly run on the same day has the same date. If `weekly.last_run` is not set yet, start at the start of the current week in `config.week`. Treat each signal under its "For weekly" section as evidence, and still run a live check on its source before proposing a line. Use the per-epic progress for "Done this week". Re-propose declined lines that are still true, and rolled lines, by the existing rules. Report a working day with no note as `UNVERIFIED` (a gap). The weekly evidence window is always since `weekly.last_run`, never since `daily.last_run`. Set `weekly.last_run` at the end, after the writes are verified, to the time this run's evidence reads started, never the end time.
1. Run the weekly controls, forum first. In Team mode, the tracker control is the full project pass in [pm-project-pass.md](pm-project-pass.md), run after `project-management weekly` so its facts file is fresh.
1a. After the project pass, run the wiki pass ([pm-wiki-pass.md](pm-wiki-pass.md)).
2. Diff stage and milestone against fresh evidence, and propose moves.
3. Flag a milestone date more than 7 days past due, because a stale board is evidence against you.
4. Flag a `4. Delivered` row whose Impact still carries `Target:`, and flag a blank Sponsor from `2. Committed` on.
5. Flag `2. Committed` rows older than 30 days with no active epic and no build evidence.
6. Flag `1. Exploring` rows not updated in about 6 weeks: propose "take it to the forum, keep exploring with a date, or stop".
7. For every linked forum item that closed since the last run, propose the stage move it supports.
8. Flag rows whose promise is contradicted by a ticket or fresher comms. Understating done work is as bad as overstating it.
9. Flag a `3. Delivering` row with empty Impact, milestone, and artifact, because the emptiest row is the one readers click.
10. Propose a comment for a meaningful signal with no column change, rather than forcing a field move.
11. Re-surface every `open_items` entry.
12. Last, run the Connections pass.

## Full audit mode (`--audit`, or "is the board missing or misrepresenting anything?")

Discovery plus maintenance: run parallel retrieval, then run the three-way cross-check (missing / misrepresented / coherence), then emit everything in ONE review. Lead with any coherence problem, and say which rows check out clean. Run the Connections pass last.

## Output: the record

After the write, emit four tables so the run is auditable:

1. **WRITTEN:** new rows and items, with their IDs or URLs.
2. **UPDATED:** each changed field or link (old → new).
3. **COMMENTED:** the exact text posted.
4. **EXCLUDED:** every rejected candidate and the gate that killed it (`privileged` / `attendance` / `sub-initiative` / `scope-claim` / `personnel` / `vendor-sensitive-unresolved`), so over-aggressive filtering is caught on review.

## Safety recap

The review is the mandatory gate. Never invent initiatives or impact figures: empty beats soft. Never write an unconfirmed line, and never move a stage without an explicit yes on that line. Screen every candidate, every edited title, and every comment. Comments are plain text, no @-mentions, and append-only. Check `not_doing` first. Never touch permissions. Never move state on an item outside the team's areas, and in personal mode never on an item assigned to someone else. Ideas never leave the run report and the ledger. Upload web artifacts `private` for review first. Never switch an artifact to shared without Alex's explicit yes, never leak a personal `--outlook-draft-url` into a shared artifact, and never send email automatically (Outlook draft creation is `Mail.ReadWrite` draft-only). Meeting notes carry one more risk: a room speaks freely about live gaps, vendors, and people, so quote nothing the exclusion screen would block, and never promote uncontested discussion into a decision.
