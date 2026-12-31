# Prep: 1:1 and meeting brief (`/project-management prep`)

Read-only procedure. Change nothing, send nothing, and do not advance intake cursors.
Output one screen so Alex can walk into the meeting ready in 30 seconds.

## Steps, in order

1. **Pull the upcoming calendar event.**
   - Target is the person or meeting named after `/project-management prep [person | meeting]`, or the next upcoming 1:1 or
     exec meeting today when omitted.
   - Check `command -v m365` and `m365 --json doctor`. When `calendar` is `ok`, run
     `m365 --json request /me/calendarView --param startDateTime=<now ISO> --param endDateTime=<end-of-next-working-day ISO>`
     (do not use `m365 calendar search`, which drops recurring 1:1 instances).
   - When `m365` is unavailable, fall back to one read-only `ask-claude` call over the Microsoft 365 calendar
     for the same window.
   - Record the meeting title, start time, and attendee names.
2. **Read open promises for that person or topic.**
   - Run `desk.py list --direction mine`, `desk.py list --direction waiting`, and `desk.py stale`.
   - Filter to records where `who` matches an attendee or `what` matches the meeting topic.
   - Flag any waiting-on item returned by `desk.py stale` as `**overdue**` or `**stale**`.
3. **Read recent scribe notes.**
   - Search `<vault>/Scribe/Meetings/Transcripts/` for recent notes matching the person or meeting (especially
     `1on1` and `exec` notes).
   - Pull unresolved action items, open decisions, and carry-overs. Link each note as
     `vault://Scribe/Meetings/Transcripts/<filename>`.
4. **Check open PRs and Jira if relevant.**
   - Only when the person or meeting involves active engineering work; skip for non-code meetings and say so
     in coverage.
   - GitHub: check open PRs authored by or awaiting review from the attendee or Alex in the relevant orgs
     (`gh api -X GET search/issues ...`).
   - Jira: check shared open epics or tickets (`searchJiraIssuesUsingJql`) touched recently or due soon.
5. **Output a 1-screen brief.** Use these sections:
   - **I owe them:** open `mine` promises with due dates and source links (or `Nothing open.`).
   - **Waiting on them:** open `waiting` promises with `**overdue**` / `**stale**` tags and source links (or
     `Nothing open.`).
   - **Last meeting carry-overs:** unresolved items from recent scribe notes with `vault://` links.
   - **Suggested agenda:** 3–5 short talking points, ordered by urgency (overdue/stale items first, then
     decisions needed).
   - **Coverage:** one line per source (`calendar`, `promises`, `scribe`, `github`, `jira`) with hit count or
     reason skipped/unavailable.
