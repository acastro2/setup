# Session stores — per-store index mechanics

Reference for sweep step 3 in [lessons.md](lessons.md) ("Also scan the time indexes"). Read it before you
scan the stores. Each entry gives the path, the session-start field, and the pitfalls that
already cost a sweep.

- Claude Code: `~/.claude/history.jsonl` (`.timestamp` epoch-ms; `.sessionId`, `.project`).
- Cortex: `~/.snowflake/cortex/conversations/<uuid>.json` → `.created_at`.
- Cursor (CLI and IDE, since 2026-11-11):
  `~/.cursor/projects/<encoded-cwd>/agent-transcripts/<uuid>/<uuid>.jsonl`, one file per
  chat for both clients. Session start: CLI `~/.cursor/chats/*/<uuid>/meta.json` →
  `.createdAtMs`; IDE `composerHeaders.createdAt` in
  `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` (open with
  `sqlite3 -safe -readonly`). Select files by mtime newer than `watermark`, then keep only user
  turns whose `<timestamp>Weekday, Mon D, YYYY, H:MM AM (UTC-6)</timestamp>` tag is newer;
  parse it with its own offset, never as local time. The shape is NOT Claude Code's: a turn
  is `{"role":"user","message":{"content":[{"type":"text","text":...}]}}` with no `type`
  key, and `{"type":"turn_ended"}` lines have no `role`, so select on `.role`. There are no
  tool results in the file. Skip `private-tmp-*` project folders (scratch runs from other
  agents) and any project folder or cwd that contains `slack-via-cursor`: that is the old Slack
  bridge (deleted 2026-11-13; its old chats stay on disk). Full mechanics: archeologist
  [Source H](../../archeologist/references/cursor.md).
- **opencode (every sweep, since 2026-09-25)**: the path, schema, and query mechanics are
  canonical in the [archeologist's opencode store mechanics](../../archeologist/references/opencode.md);
  load it before querying. Keep these project-management rules on top of it:
  - **Cursor and timestamp:** follow B3. Include a session if either a user message
    (`session_message.time_created`) or an assistant text part (`session_part.time_created`)
    is newer than `watermark`. A reply can arrive after the last user turn. Start at the
    first millisecond after the watermark and page or split busy windows until complete.
    Never rely on `session_v2.time_created`. **Compute the cursor in code.** Convert
    `watermark` with `datetime.fromisoformat(...).timestamp()*1000` in the same script
    that queries. On 2026-10-14 a hand-typed epoch in a lane brief was three days in the
    future, so the lane saw zero messages until it caught the error itself.
  - **Subagent exclusions:** skip subagent sessions unless the parent points at them,
    skip `*-smoke`/`cctest` scratch directories, and skip leftover runner sessions whose
    directory sits under the retired `~/.gather` folder: mechanics, not work. Never use
    the legacy `session` table as the cursor (stale; last row 2026-08).
  - **Evidence:** verified 2026-09-25: 139 sessions (51 main) in one week, the
    second-largest store after Claude Code, and the first opencode-free sweep missed all
    of it. On 2026-11-24 the assistant rows of `claude-agent` sessions had `content: []`
    in `session_message`, so a lane that read only that table saw Alex's side of 14
    sessions and none of the replies. On 2026-10-14 a `LIKE` join on `session_v2.id` ran
    past the 120 s tool timeout twice; use the canonical query order.
- **Shell pitfall in the vault:** `grep` is aliased to `ugrep` in Alex's shell, and an
  `ls | grep` inside the vault hung until the tool timeout (2026-10-14). List or match
  vault files with Python (`glob`, `os.listdir`) instead.
- **Read and write the state through `scripts/lessons/state.py`** (`show`, `record`). It owns the
  merge rules, refuses a watermark that moves backwards or names a whole day, and writes
  atomically. Do not hand-edit `.bard-state.json`.
- **scribe meeting notes** (since 2026-09-03): `<vault>/Scribe/Meetings/Transcripts/*.md`,
  one note per meeting written by project-management's scribe job (Teams transcripts and HiDock
  call recordings). **Select by the seen-set, not by `date`:** sweep every note whose
  vault-relative path is not in `scribe_seen` in `.bard-state.json`. Frontmatter `date`
  is the meeting start, and scribe often writes a note a day or more after the meeting
  (late HiDock sync, Teams transcript not ready). By then `watermark` has moved past
  that `date`, so a date filter skips the note forever. Do not use file mtime either:
  a `kb pull` can rewrite it. If `scribe_seen` is absent, seed it with the notes whose
  `date` is more than 7 days before `watermark`, and sweep the rest; dedupe absorbs any
  repeat. A note scribe rewrites with `--force` keeps its path and is not re-swept; ask
  Alex if he wants it swept again. They are the meeting-side twin of the coding
  sessions: same STEP 1-5, same quote rule. Read the whole note; `## Summary`,
  `## Decisions`, `## Actions` are scribe's digest, `## Transcript` is the verbatim
  source and the only thing you may quote. Provenance is the note path
  (`Vault: Scribe/Meetings/Transcripts/<file>`) plus the frontmatter
  `provenance` block; never invent more. HiDock notes carry diarization labels
  (`speaker 0`, `speaker 1`, ...), and scribe adds a hedge — `speaker 1 (likely
  Alexandre Castro)` — only where the transcript's own text supports it, quoting that
  text in `provenance.speaker_hints`. Treat a hedged name as likely, not certain: when
  you attribute a quote or a commitment, keep the hedge or say the speaker is inferred.
  A plain `speaker N` is unattributed — never guess who it was. `## Actions` lines owned
  by Alex belong to project-management's TODO pillar ([todo.md](todo.md)), not lessons; the others are context. scribe
  writes everything, including standups and 1:1s: the half-life filter in STEP 1 is
  where the noise dies, so expect to drop most of them. People and HR material inside a
  note is distilled like any other durable knowledge, into the `People` hub — the
  consumer-PII ban covers third-party datafiles, not meeting knowledge (Alex,
  2026-09-24).
