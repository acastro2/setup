# Intake: sources, calls, cursors

Read this before every `/project-management` run. Each source has one cursor in `state.json`, set with
`desk.py cursor <source> <value>` after the source was read in full. A cursor is the newest item read,
never the run time: an item that lands while the run reads must still be read next run.

Phase 1 reads the TODO sources below. Phase 2 and 3 add Jira-for-PM, wiki, transcripts and harness `shipped`.

| Source | Kind | How | Cursor |
|---|---|---|---|
| Slack DMs and group DMs | window | `slack_search_public_and_private`, `channel_types: im,mpim`, `filters: after:<day before cursor>`, then `slack_read_channel` per DM with a hit | `slack`, newest message ts as ISO time |
| Slack mentions and threads | window | `slack_search_public_and_private`, `keywords: ["<@U…>"]` (Alex's id from `slack_search_users`), then `slack_read_thread` per hit | `slack` (same cursor) |
| Teams chats and mail | window | Prefer `m365` CLI (`m365 --json`, read-only) when installed and signed in (`m365 --json doctor`); fall back to one `ask-claude` subagent when `m365` is unavailable (e.g. Linux host without cached token). Keep `ask-claude` for Teams meeting transcripts | `m365`, newest `createdDateTime` returned |
| Jira | snapshot | `searchJiraIssuesUsingJql`: `assignee = currentUser() AND statusCategory != Done AND (updated >= "<cursor yyyy-MM-dd HH:mm>" OR duedate <= 14d)`, then `getJiraIssue` `expand: changelog` per hit; keep a hit only when someone other than Alex changed it after the cursor, or it is due | `jira`, run start as ISO time |
| GitHub review requests | snapshot | `gh api -X GET search/issues -f q="is:pr is:open user-review-requested:@me org:<org>"` per work org (`gh api user/orgs --jq '.[].login'`), bot authors dropped. Personal requests only: `--review-requested=@me` also returns team (CODEOWNERS) requests, 60+ on 2026-12-04 against 0 personal | none (snapshot) |
| Meeting notes | window | scribe notes in `<vault>/Scribe/Meetings/Transcripts/` newer than the cursor: action items that name Alex (`mine`) or delegations Alex gave someone else (`waiting`). Use `vault://Scribe/Meetings/Transcripts/<filename>` as `source_url` | `scribe`, newest note's meeting time |

**Slack facts (verified 2026-11-11):** `after:` excludes the day you type, so search from the day before
and drop older messages by timestamp in code. There is no `to:` modifier. Read the whole thread before
judging: the answer to an ask is often a later reply. Most hits are Alex's own commitments ("will do"):
read his posts, not only theirs. Keep each hit's permalink: it is the promise's `source_url`.

**Jira facts (verified 2026-11-12):** never use `updatedBy` (returned 0, unproven). Alex's account id comes
from `atlassianUserInfo`; never write it in a file. Skip items titled `[CANARY] … DO NOT APPROVE`.
A ticket Alex reported, changed only by him or a bot (the "Enhancer Plugin for Jira" sets dates), is his own
work: it belongs to the PM pillar, not the TODO list. Read `reporter` in the JQL `fields` first; pull a
changelog only for tickets someone else reported. `expand: changelog` returns full description diffs (about
60 KB for one ticket on 2026-12-04), so never fetch it for every hit.

## M365 intake: `m365` CLI first, `ask-claude` fallback

Check `command -v m365` and run `m365 --json doctor` first.

- **When `m365` is available** (`auth` is `ok` and `mail` / `teams` surfaces report `ok`): read Teams chats
  and mail directly with read-only `m365 --json` commands (no `ask-claude` round-trip):
  1. `m365 --json teams chats --limit 25`, then `m365 --json teams messages <chat-id> --limit 50` for chats
     updated since the `m365` cursor (including 1:1s with Alex's manager and skip-level).
  2. `m365 --json mail search --after <cursor ISO> --limit 50` (remember `mail search` takes one axis at a
     time; filter by company sender domain and skip alerts/invites in code), then `m365 --json mail read <id>`
     for candidate asks or commitments.
  3. Report any surface that returned `fail:` in the coverage line and do not advance the `m365` cursor on a
     partial read.
- **When `m365` is unavailable** (binary missing, `no_token`, or Linux host without a cached token): fall back
  to the `ask-claude` brief below.
- **Teams meeting transcripts** always stay on `ask-claude` (via `scribe`): `m365` does not hold
  `OnlineMeetingTranscript.Read.All`.

### Fallback M365 brief for `ask-claude`

Claude starts fresh, so send every fact. Fill the window from the `m365` cursor (first run: 7 days back).

```text
Read-only. Change nothing, send nothing. Use the Microsoft 365 connector.
Window: <cursor ISO time> to now.
1. get_me for my mail address.
2. chat_message_search query "*", recipient = me, afterDateTime = window start. Page with nextOffset to the end.
3. chat_message_search query "*", sender = me, same window, all pages.
4. For my 1:1 chats with my manager and my skip-level, and any group chat with both: read_resource
   teams:///chats/<id>/messages for full bodies (search summaries are cut at ~250 chars).
5. outlook_email_search recipient = me, sender = <company domain>, afterDateTime = window start, all
   pages. Search by the company sender domain, never recipient alone: recipient alone returns 1,000+
   AWS SNS / Inspector alerts a day and stops at offset 1000 (2026-12-04). Skip invites and broadcasts.
6. outlook_email_search sender = me, same window.
Keep ONLY messages that ask me to do, answer, decide or provide something, or where I commit to do
something for someone, plus my own later replies in those threads. Return ONLY a JSON array, one object per message: {"source": "teams"|"mail", "thread": chatId or
conversationId, "time": createdDateTime, "from": display name, "from_me": bool, "text": full body,
verbatim, "url": webUrl or webLink}. No summary, no commentary.
```

Add this to the end of the brief: "Also return `gaps`: what you could not read, and why."
Expect several minutes: the first run (a two-day window) took more than 10, mostly mail paging.

If the reply is not a JSON array, or says the connector is not signed in, write
`m365: unavailable — <reason>` in the coverage report and leave the cursor where it is.

## Code filters, before any Jev call

Rules, not judgments. Drop: Alex's own messages as asks (keep them for "did he answer" and for his own
promises), mail from outside the company, monitoring cards (`[FIRING:`) with no person asking, approval-queue
notices (CAB, SailPoint), meeting invites, and duplicate notices for the same item id.
