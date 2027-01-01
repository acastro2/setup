# Intake: sources, calls, cursors

Read this before every `/project-management` run. Each source has one cursor in `state.json`, set with
`desk.py cursor <source> <value>` after the source was read in full. A cursor is the newest item read,
never the run time: an item that lands while the run reads must still be read next run.

Phase 1 reads the TODO sources below. Phase 2 and 3 add Jira-for-PM, wiki, transcripts and harness `shipped`.

| Source | Kind | How | Cursor |
|---|---|---|---|
| Slack DMs and group DMs | window | `slack_search_public_and_private`, `channel_types: im,mpim`, `filters: after:<day before cursor>`, then `slack_read_channel` per DM with a hit | `slack`, newest message ts as ISO time |
| Slack mentions and threads | window | `slack_search_public_and_private`, `keywords: ["<@U…>"]` (Alex's id from `slack_search_users`), then `slack_read_thread` per hit | `slack` (same cursor) |
| Teams chats and mail | window | Follow the [M365 intake rule](#m365-intake-m365-cli-first-ask-claude-fallback) below. Teams meeting transcripts stay on `ask-claude` | `m365`, newest `createdDateTime` returned |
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

This section owns every M365 read in the skill, including prep's calendar. Read only the
requested window and the surfaces the job needs; never sweep other surfaces or longer
windows just because they are healthy. Routine reads never install `m365` and never ask
Alex to log in. Teams meeting transcripts are the one exception and stay on `ask-claude`
(via `scribe`): `m365` does not hold `OnlineMeetingTranscript.Read.All`.

Check `command -v m365` and run `m365 --json doctor` first.

- **Healthy `m365`** (`auth` is `ok`, `user` is you, and the requested surfaces report
  `ok`): read directly with read-only `m365 --json` commands over the requested window,
  with no `ask-claude` relay, using the matching command for each requested surface:
  1. Teams: `m365 --json teams chats --limit 25`, then `m365 --json teams messages <chat-id> --limit 50` for chats
     updated since the `m365` cursor (including 1:1s with Alex's manager and skip-level).
  2. Mail: `m365 --json mail search --after <cursor ISO> --limit 50` (remember `mail search` takes one axis at a
     time; filter by company sender domain and skip alerts/invites in code), then `m365 --json mail read <id>`
     for candidate asks or commitments.
  3. Calendar (prep): use the `calendarView` request in [prep.md](prep.md) for its requested upcoming window.
- **Per-surface failure** (partial doctor or a read returns `fail:`): report it as a
  coverage gap, keep using the other healthy requested surfaces, never relay the failed
  surface to `ask-claude`, and never report it as empty. Do not advance the `m365` cursor
  when a requested surface is missing.
- **`m365` unavailable** (binary missing or absent auth: `missing` / `no_token`): make at
  most one read-only fallback call scoped to the requested surfaces and window. In OpenCode
  use one `ask-claude` subagent; on a Claude host use the host equivalent (its Microsoft 365
  connector directly, or one read-only subagent holding it). Never call the fallback when
  `m365` is healthy or for a failed surface; never make more than one fallback call per run.
  If the fallback fails or says the connector is not signed in, record
  `m365: unavailable — <reason>` as a gap and leave the cursor.
- **Wrong identity** (`auth` is `ok` but `user` is not you): stop, report the mismatch, and
  read nothing. Do not fall back.

### Fallback M365 brief (adapt to the requested window and surfaces)

Claude starts fresh, so send every fact. Fill the window from the job (intake: the `m365`
cursor, first run 7 days back; prep: now to end of the next working day) and keep only the
requested surfaces; for prep ask for the calendar window only. On a Claude host, give the
same brief to its connector or read-only subagent.

```text
Read-only. Change nothing, send nothing. Use the Microsoft 365 connector.
Window: <requested window>.
Requested surfaces only; ignore every other surface.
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
something for someone, plus my own later replies in those threads. Return only JSON:
{"items": [...], "gaps": [...]}. List any failed reads and their reasons in gaps.
Use one item per message: {"source": "teams"|"mail", "thread": chatId or
conversationId, "time": createdDateTime, "from": display name, "from_me": bool, "text": full body,
verbatim, "url": webUrl or webLink}. No summary, no commentary.
```

Replace steps 2–6 with the requested read when the job needs another surface (for example
prep's calendar for its requested window). For a calendar-only read (prep), omit steps 2–6
entirely and send only:

```text
Read-only. Change nothing, send nothing. Use the Microsoft 365 connector.
Window: <start ISO time> to <end ISO time>.
Return only my calendar events in that window, with recurring instances expanded: subject, start, end,
organizer, and attendee display names. Return only JSON: {"items": [...], "gaps": [...]}.
Use one item per event. List failed reads and their reasons in gaps.
```

Keep both arrays even when empty. Use complete items only. Report any gaps and leave the
cursor unchanged if coverage is incomplete. If the reply lacks either array or the connector
is not signed in, report `m365: unavailable — <reason>` and leave the cursor unchanged.

## Code filters, before any Jev call

Rules, not judgments. Drop: Alex's own messages as asks (keep them for "did he answer" and for his own
promises), mail from outside the company, monitoring cards (`[FIRING:`) with no person asking, approval-queue
notices (CAB, SailPoint), meeting invites, and duplicate notices for the same item id.
