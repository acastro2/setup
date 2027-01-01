# TODO pillar: promises

Why this shape: `Todo.md` failed on every count (Alex, 2026-12-04): 70 open items, stale or wrong ones, in
a place he does not look, with no reminder. So: only promises, closed on evidence, a short list, delivered
in Slack.

## The pass, in order

1. **Intake** the TODO sources ([intake.md](intake.md)) from their cursors. Apply the code filters.
2. **Is it a TODO?** One `ask_jev` call per 10 threads, each a redacted line that covers the ask and what
   Alex said after it:

   ```json
   {"state": "{\"m1\": \"<one redacted line>\", \"m2\": \"...\"}",
    "questions": {
      "t_1": {"type": "noul", "instructions": "Does `m1` leave the user owing someone an action: someone asked the user to do, answer, decide or provide something, or the user committed to do something for someone? Chatter, an offer, an FYI, an idea or an invite is no."}}}
   ```

   ≥ 0.80 files it, ≤ 0.20 drops it. Between: read the thread yourself and decide; report it as
   `Jev unsure (0.xx) → model: <answer>`. Do not ask "ask or promise": both file the same way, and on
   2026-12-04 that split left 4 of 7 calls unsure while `none` was ≤ 0.01 on every one.
3. **Already answered?** For an ask, take Alex's later posts in the same thread or chat. None → open. One
   or more → one call:

   ```json
   {"state": "{\"ask\": \"<redacted ask>\", \"reply\": \"<redacted later post by the user>\"}",
    "questions": {"answered": {"type": "noul", "instructions": "Does `reply` answer or close what `ask` asks for?"}}}
   ```

   ≥ 0.80 answered: drop. ≤ 0.20: keep. Between: read and decide, and report it.
4. **File it.** `desk.py add --who "<name>" --what "<one imperative step>" --source-url <permalink>
   --kind slack|teams|mail|jira|github|meeting [--direction mine|waiting] [--due YYYY-MM-DD]`.
   - `--direction mine` (default): Alex owes someone an action; `who` is the person waiting or promised.
   - `--direction waiting`: someone else owes Alex an action or deliverable (delegation); `who` is the person
     Alex is waiting on.
   - `--source-url` accepts `http://`, `https://`, or `vault://`. For scribe meeting notes, use
     `vault://Scribe/Meetings/Transcripts/<filename>`. Bare paths and other schemes are rejected.
   - Set `--due` only from words in the source ("by Friday", a meeting date); never invent one. A repeat of
     the same link returns the existing promise: that is the dedupe.
5. **Ticks first.** `slack_read_canvas` the canvas (`canvas_id` in `state.json`). Every line that reads
   `* [x]` is Alex closing it by hand (in `# Now`, `# Later`, or `# Waiting on`): match it to the open
   promise by its `source` link and run `desk.py close <id> --evidence "ticked in the canvas"`. Do this before
   step 7 rewrites the canvas, or the tick is lost and the promise comes back.
6. **Close pass.** For each open promise (`desk.py list`, or filter with `--direction mine|waiting`), look
   for evidence since it was filed:
   - For `mine`: Alex's reply in the same thread, the PR merged (`gh pr view --json state`), or the Jira item
     in a done status.
   - For `waiting`: the other person's reply or deliverable in the same thread, their PR merged, their Jira
     item moved to done, or Alex confirming it is done.
   Found → `desk.py close <id> --evidence "<what and where>"`. Not found → leave it.
7. **Rewrite the canvas.** `desk.py canvas` prints `# Now (n)` and `# Later (n)` for `mine` items (capped at
   7 in `Now`), `# Waiting on (n)` for open `waiting` items (never consuming a `Now` slot), and
   `# Done this week (n)`. Run `desk.py stale` to list open `waiting` items that are overdue or created at
   least 3 working days (Mon–Fri) ago; the canvas marks overdue waiting items with `**overdue**` and
   non-overdue stale waiting items with `**stale**`. First run: `slack_create_canvas` with title
   `Desk — promises`, then `desk.py canvas-id <id>`. Every later run: `slack_read_canvas` for fresh section
   ids, then one `slack_update_canvas` call that deletes every body section and appends the new content.
   Never create a second canvas: the list lives in one place and never piles up.
8. **Due DM, at most one a day.** Run `desk.py due` (without `--mark`) to list open promises due today or
   overdue that are unmarked for today. This listing changes nothing. **If the list is empty, skip
   the DM: do not ask, send or mark.** A read-only query ("what do I owe", "who am I waiting on")
   never goes past listing. All other Slack and Teams text from this job is for Alex to paste.
   - **Check today's DM first.** Read today's messages in Alex's own DM (`slack_read_channel`, `channel_id`
     = his user id) before sending. If a due DM already posted today, send nothing more and never resend,
     even if `desk.py due` still lists the items. Skip to the mark check. If the read fails or is
     incomplete, stop the DM step and report the gap.
   - **Authorization.** Follow [exact-action authorization](../SKILL.md#exact-action-authorization).
     If Alex has not already authorized this exact send, show the message and get his explicit yes.
   - **Send once.** One `slack_send_message` to Alex's own DM with one line per item (include its ID)
     and the canvas link. Slack
     tools cannot edit or delete a message, so never send more than this one per day and never retry
     blindly. On HTTP 429 or an ambiguous result, read the DM with `slack_read_channel` first: if it
     posted, do not resend. Retry once only if you can confirm it did not post. Otherwise stop.
   - **Mark only after it posted and only when the list matches.** `desk.py due --mark` records
     `pinged_on` for ALL currently due unmarked items (it has no per-item mark) and sends nothing. After the
     confirmed DM posted, run `desk.py due` again and compare the current item ids with the items in that
     DM; run `desk.py due --mark` only when they match exactly. If the current list has any extra item the
     DM did not carry, do not mark (it would mark unsent items); report the extras and leave them
     unmarked. Never mark when sending was not authorized, no message posted, or an item was not in the
     confirmed DM.
9. **Set the cursors** for every source read in full. Report: coverage lines, promises added, closed, the
   Now count, the stale Waiting on count (`desk.py stale`), and every `Jev unsure` line.

## Open risk

A DM sent through the Slack tools is sent as Alex. Slack may not notify a user about their own message.
Not yet confirmed with Alex (test DM sent 2026-12-04 15:22 CST). If it does not ping, the DM is a record,
not a reminder, and the fix is a bot app (not available now) or a phone push.

A `slack_send_message` that returns HTTP 429 may still have posted (2026-12-04: the "failed" test DM is in
the channel). Before you resend after a 429, read the DM with `slack_read_channel` and check.

## One-time migration from `Todo.md`

Run only when Alex asks. Read the open lines of `<vault>/Todo.md`. Keep a line only when it names a person
waiting or promised, and carries a source link (the board's breadcrumb). For each kept line, check the source
for an answer (step 3 and step 6). Show Alex the kept list and the dropped count in one review message, file
what he approves, then rename `Todo.md` to `Todo (archived 2026-12).md`. Never delete it.
