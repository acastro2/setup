# Weekly report

## Why this shape

The manager keeps a 1:1 doc as a running agenda, and Alex agreed to "add anything that needs
a decision from you and updates on what I'm currently working on" (Slack, 2026-11-09). So the
report leads with the decisions the manager owes, then the updates. A status list that buries
an ask is the report failing at its one job.

The team section comes after Alex's own work, never mixed into it. The manager reads Alex's
report to judge Alex; the team's progress is context. Alex's own PRs and tickets are flagged
`mine` in the team facts, so they are not counted twice.

```mermaid
graph LR
  F{lessons ran today?} -->|no| B[run /project-management lessons first]
  F -->|yes| J
  B --> J[Jira search pages, team Slack]
  J --> C[collect.py: facts for Mon-Fri, me + team]
  C --> D[draft: Decisions · Shipped · In flight · Next · Blocked · Ideas · Team]
  D --> E[vault Reports/Weekly/YYYY-Www.md + chat copy]
  E --> M[render_email.py: email HTML + web artifact]
```

## Steps

1. **Config.** Read `~/.config/weekly-report.json` (`manager`,
   `github_orgs`, `team`, `start_week`, `week_tag_until`). It lives outside this public repo on purpose: names and orgs never land
   here. No `manager` → ask Alex for the first name and write the file (mode 600).
   `team` is `{name, org, repos, jira_project, slack_channels}`. No `team` → skip every team
   step; the facts carry `team: null`. `team.org` must also be in `github_orgs`: Alex's own
   PRs are flagged `mine` from that search, and without it they are counted twice.
   With `start_week` and `week_tag_until` set, the email subject reads
   `<team>: <Wnn> (<from> week <N>) Recap` until `week_tag_until`, then `<team>: <Wnn> Recap`.
2. **Team inputs** (only with `team`). These come before the collector because the script
   cannot call MCP tools.
   - **Jira.** Follow [pm-weekly-team-jira.md](pm-weekly-team-jira.md): count first, then
     even pages, so each page is saved to a file the script can read. A short page comes
     back inline, and a skipped page silently skews the bulk flags. Run the second query
     for status moves too, and pass it with `--jira-moved`. A week with 7 moves and 1 close
     read as "1 done".
   - **Slack.** Read the team Slack channels (`team.slack_channels` in `~/.config/weekly-report.json`)
     with project-management's intake ([intake.md](intake.md), native Slack tools: `slack_read_channel` and
     `slack_read_thread`), save the reads as JSON (`{"calls": [{"tool", "args", "content"}]}`),
     and pass the file to `--slack`. When native Slack tools are unavailable on this host, use
     the hand-paste fallback in [pm-weekly-team-slack-prompt.md](pm-weekly-team-slack-prompt.md)
     and pass Alex's file to `--slack`. If neither is available, go on; the gap is named in the facts.
     No `slack_channels` in config → ask Alex for the channel names first.
3. **Fresh data.** Run the collector:

   ```bash
   mkdir -m 700 -p ~/.desk/weekly
   python3 ~/.agents/skills/project-management/scripts/weekly/collect.py --vault <vault> \
     [--jira <page-file> ...] [--slack <file>] > ~/.desk/weekly/facts-<week>.json
   ```

   The facts go to a private folder, not `/tmp`: they now hold private-channel Slack text,
   and a file in `/tmp` is readable by every user on the machine.

   The vault root is `$(kb root)`. If `bard_fresh` is
   false, run project-management's lessons sweep ([lessons.md](lessons.md)) now (Alex's rule: a report from a stale sweep
   silently misses the latest notes and PRs), then run the collector again. If the lessons sweep
   cannot run, write the report anyway and put the gap at the top in one line.
4. **Read the facts.** `window` is Mon-Fri in America/Chicago; a weekend run covers the week
   that just ended. `board` comes from project-management's promise store (`<vault>/Desk/promises.json`):
   `board.done` is promises closed this week, `board.open` is open promises with their canvas
   horizon (`Now` or `Later`), due date and source link, `notes` are this week's Bard notes (decisions, lessons, artifacts), and `github`
   holds authored and reviewed PRs: `state` is `open`, `merged`, or `closed` (closed without
   merge, never "shipped"), and a closed PR appears only when it closed inside the window. A
   `github_error`, or a search named in `github.truncated` (a full page, so PRs may be
   missing), is a gap to report, never an empty or complete week.
   Open the Bard note or PR behind any line before you claim more than its title says.
   **Mail.** Search the window's mail from the manager for asks he is waiting on: the
   Microsoft 365 connector where the host has one, else the `m365` CLI in `m365/guide.md`
   (`m365 --json mail search "<query>" --sender <manager>`). A failed search is one gap line
   in the chat summary, not silence.
5. **Team facts** (`team`, only when config has `team`). Read them after Alex's own facts.
   - `prs.merged` and `prs.open` cover every author in `team.repos`; `mine: true` is Alex's
     own PR, which already sits in `github`, so do not list it twice. A draft is not "in review".
   - `jira.resolved` and `jira.created` are tickets done and opened in the window (created
     ones are new requests); `jira.bugs` are bugs opened or closed in it. `mine` is Alex as
     assignee. Open the ticket before you claim more than its summary says.
   - `bulk: true` marks a ticket closed in a bulk run (`jira.bulk_runs`: 10 or more closes,
     each within a minute of the last). It says how a ticket closed, not whether the work is
     real. Seen live on 2026-11-12: one run closed 188 tickets. Most were created in June to
     October, but 3 were created that week and 12 were Alex's. So judge each bulk ticket on
     its own. Created in or near the window, or its summary names work you can see in a
     merged PR → real, and it can count. Otherwise it is stale, and the stale ones together
     are one line at most: "N stale tickets closed in a cleanup". Never count the whole run as
     shipped.
   - `slack.items` are raw channel reads. Pull from them, each with its link, or channel and
     time when the read carries no link: decisions,
     new ideas, new requests, problems solved, and bugs raised. Ask Jev one `noul` per
     candidate when the type is unclear: "Is `item` a decision the team made?" (or idea,
     request, problem solved).
   - `gaps` names every source not fetched or not complete. Each one is one line in the
     chat summary; a gap is never an empty week. `datadog: not fetched` stays until the
     Datadog connector is logged in and proven.
6. **Decisions needed.** Build candidates from the open promises owed to the manager,
   unowned tickets, and spend choices, then this week's notes and the manager's mail where
   the next step is the manager's call: approval, budget, priority between two bets, a hire,
   a policy fight he must own. Send each to Jev as one `noul`: "Does `item` need a decision
   or approval that only the user's manager can give?" (`state` is a redacted line, roles
   not names, per `../../jev/SKILL.md`). ≥ 0.80 goes in; ≤ 0.20 stays out. The unsure middle
   goes to Alex through the host decision tool, never into a silent "None this week."
   Why: the first pass said none, and Alex asked "no decisions for him?". Each decision is
   one line: the ask, the options if there are two, and your recommendation. Write "None
   this week." only when no candidate survives.
7. **Draft** in Alex's comms register ([writing](../../writing/SKILL.md)): short, point
   first, plain words. One screen.

   ```markdown
   ---
   type: report
   week: 2026-W46
   window: 2026-11-09..2026-11-13
   ---
   # Week 2026-W46 (Nov 9–13)

   ## Decisions needed
   - <ask> — <options>; I recommend <x> because <why>.

   ## Shipped (by theme)
   - **<theme>: <headline>**
     - <feature: what a person can now do> ([PR](url))

   ## In flight
   - **<title>**
     - <feature line: what it will let a person do>

   ## Next
   - <the next step, from This week / This month>

   ## Blocked
   - <what, and who it waits on>

   ## Ideas (backlog, not committed)
   - <problem> → <idea> (with <first name>)

   ## <team.name> this week
   - <what moved, outcome first> ([PR](url) / [ticket](url) / [thread](url))
   ```

   - **Shipped** is features, grouped by theme with a headline each: what a person can now do,
     never a PR title. PRs are small evidence links after the line (Alex, 2026-11-25:
     "these PRs don't mean anything"). Merged PRs and `board.done`
     lines are proof; an open PR is "in review", never "shipped". A Bard `decision` note can
     be a Shipped line ("agreed X with Y").
   - **In flight** is ongoing work, at most 3 items, each a title and 1 to 3 feature lines.
     Never a list of components. Omit the section when empty.
   - **Next** comes from the `🔥 This week` and `📅 This month` lines, at most 5.
   - **Blocked** is only real blockers: `⏳ Waiting on others` lines and 🔺 risks. Omit the
     section when empty.
   - **Ideas** come from `Bard/Ideas/` notes whose `timestamp` falls in the report window
     (Mon-Fri, Central time) and whose `status` is `seed` or `shaping`. At most 3, newest
     first. One line each: the problem, then the idea, then who it came from (first name).
     FYI only, never an ask: an idea that needs the manager's yes goes under Decisions. Omit
     the section when there are none. Why: brainstormed ideas (often with Matt) otherwise
     never reach the manager until they are work, and the label stops him reading one as a
     promise.
   - **Team** comes last, from step 5, without Alex's own lines. Its format is a draft:
     Alex shapes it later.
8. **Screen before you write.** Never a credential, token, or password value (say "a token
   that needs rotating", not the token). Nothing from an excluded heading (Alex's personal
   items). No customer data. People by first name only, and only when the line needs them.
   A line you cannot back with a promise, note, ticket, thread, or PR does not go in:
   empty beats soft. On any page the team or manager can open, also drop live weaknesses
   and tool plumbing gaps; see [pm-weekly-email.md](pm-weekly-email.md).
9. **Write** `report_path` from the facts (`<vault>/Reports/Weekly/<week>.md`). If the file
   exists, show what changed and ask before you overwrite it. Then print the report body in
   chat for Alex to paste. Never post it anywhere: sending it is Alex's click.
10. **Render and review.** Write `~/.desk/weekly/report-<week>.json` (schema in
    [pm-weekly-email.md](pm-weekly-email.md)). It carries the same content as the report
    plus diagram rows. Render both the Outlook-safe email and the web artifact without `--draft`:
    `python3 ~/.agents/skills/project-management/scripts/weekly/render_email.py --report <that file> --facts <facts file> --out <vault>/Reports/Weekly/<week>.email.html --out-artifact <vault>/Reports/Weekly/<week>.artifact.html`.
    It computes every number and chart from the facts, so never put a count in the report
    file. The email is the full report: write `shipped` and `in_flight` as features, with a
    diagram for each big in-flight item. In flight sits between Shipped and Next. Content
    rules: [pm-weekly-email.md](pm-weekly-email.md). Then review: screen the email for live
    weaknesses and tool plumbing gaps, run the `reviewer` skill on it, and check sections
    against each other. Fix the report file and render again until it is clean.
    Exit 2 names what is wrong: a `report:` or field error means fix the report file, a
    `facts:` error means run the collector again, never edit the script.
11. **Email draft or web artifact.**
    - **On the Mac:** render again with `--out` and `--draft`. It opens an Outlook draft via
      AppleScript; Alex sends it.
    - **Not at the Mac (Linux or browser preview):** drop `--draft` and upload
      `<vault>/Reports/Weekly/<week>.artifact.html` as a web artifact (or open it in a browser).
      The artifact wraps the same email card in an Ops Console viewer with a light/dark toggle
      and a **Copy as email** button. Clicking **Copy as email** puts the Outlook-safe HTML and
      plain-text fallback on the clipboard; in a normal tab it opens Outlook web compose, and
      inside a sandboxed Hub iframe (`window.origin === "null"`) it skips `window.open` and
      tells Alex to switch to Outlook and press Cmd/Ctrl+V.
    **Never send the email** (Alex, 2026-11-13): no `send` command, no connector send or reply
    tool, no recipient filled in for him. The run ends with the draft open or the artifact
    ready for Alex to review; sending is always his click. Never paste an arbitrary web page
    into Outlook; use `--draft` on the Mac or the artifact's **Copy as email** button. On the
    Mac, you can also open `--out` as a draft with `render_email.open_draft(<path>, <subject>)`.

## Limits

- Meetings show up only through project-management's lessons notes; the calendar is not read. Mail is read only
  for asks from the manager (step 4).
- Team Slack comes from native Slack channel reads (project-management intake) saved to `--slack`, with the
  hand paste as fallback when native Slack tools are unavailable. Datadog is not read yet.
- The report only knows what project-management's lessons notes, GitHub, Jira, and the Slack reads know. Work done off the record (a hallway call,
  a whiteboard) is missing unless Alex adds it; ask once in the chat summary whether anything
  is missing.
