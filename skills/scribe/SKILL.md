---
name: scribe
description: >-
  Turn Alex's meetings into cleaned transcript notes in the knowledge vault at
  Scribe/Meetings/Transcripts, from three sources: Microsoft Teams transcripts (via the
  Microsoft 365 connector — directly in Claude Code, or through the ask-claude
  subagent in OpenCode), HiDock P1 call recordings (pulled over USB), and Apple Voice
  Memos on the Mac (iPhone memos arrive through iCloud); recordings are transcribed
  locally with Hex and speaker-diarized locally with mlx-audio. Use when the user
  runs /scribe, asks to fetch, pull, clean, transcribe or save meeting transcripts,
  call recordings, voice memos or one recording, to add speaker labels or diarize a call,
  to sync the HiDock, or to prepare meeting notes for desk. Not for writing notes into
  the vault, that is desk (lessons pillar), or searching past sessions, that is archeologist.
  On-demand only. Read-only on the device, Voice Memos, and Microsoft 365.
  Never commits, never runs a server.
allowed-tools: Read, Write, Edit, Grep, Glob, Bash, Task, ToolSearch, mcp__claude_ai_Microsoft_365__outlook_calendar_search, mcp__claude_ai_Microsoft_365__read_resource
---

# scribe — meetings → cleaned transcript notes

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

scribe is the intake step of Alex's knowledge pipeline: **scribe → desk (lessons)**.
It fetches raw transcripts, cleans them, adds a short summary, and writes one note per meeting
into the vault. It does not distill knowledge (desk's lessons pillar does) and does not publish anything.

```mermaid
graph TD
  T[Teams meeting] --> T2[M365 connector: calendar event + transcript URI]
  T2 --> P1[teams_transcript.py: VTT to turns]
  T2 -.OpenCode only: ask-claude fetch, payload recovered from its session logs.-> S[claude_session_payloads.py: payload + WEBVTT]
  S --> P1
  H[HiDock P1 on USB] --> H2[hidock_pull.py sync: .hda to ~/.scribe/audio/*.mp3]
  H2 --> H3[hidock_batch.sh: transcribe pool, up to 3 at once]
  V[Voice Memos on the Mac] --> V2[voicememos.py list: read a copy of CloudRecordings.db]
  V2 --> V3[voicememo_transcript.py: Apple's own transcript; exit 4 → transcribe.py --source voicememo]
  V3 --> H4
  H3 --> H4[you: name the labels from the text, hedged]
  H4 --> C[you: full transcript, summary - one subagent per meeting in a batch]
  P1 --> C
  C --> W[write_note.py: glossary, filler, note]
  W --> O[vault Scribe/Meetings/Transcripts/]
  O --> B[desk lessons sweep later]
```

## Paths (verified 2026-09-03)

- Vault root, call it `$VAULT`: `VAULT="$(kb root)"`. `kb root` prints the local
  working-copy root (`$KNOWLEDGE_ROOT` if set). Never a literal path.
- Notes: `<vault>/Scribe/Meetings/Transcripts/<YYYY-MM-DD HHMM> <title>.md`
- Glossary: `<vault>/Scribe/Glossary.md` (`- wrong => Right` lines; scribe applies, you may append)
- State: `<vault>/Scribe/.scribe-state.json`
- Local store (outside the vault, never synced): `~/.scribe/audio/` (MP3s from the device,
  deleted after transcription; the device keeps the only copy), `~/.scribe/transcripts/`
  (normalized JSON, kept), `~/.scribe/raw/` (raw M365 payloads)
- Scripts: `~/.agents/skills/scribe/scripts/` — run from that directory with
  `uv run --with pyusb --with mlx-audio python <script>` (uv caches the env; first run ~45 s).
  `scripts/.python-version` pins Python 3.12. Without it uv picks the macOS system Python 3.9,
  which crashes `write_note.py` on Teams timestamps with 7 fractional digits and resolves
  mlx-audio 0.2.9, which has no `vad` module, so diarization never ran (both verified 2026-11-23).

**ASR is Hex** (Alex, 2026-11-13; it replaced mlx-whisper). `transcribe.py` drives the running
Hex app (`~/Applications/Hex.app`, override with `SCRIBE_HEX_BIN`): it cuts the audio into 30 s
WAV chunks with ffmpeg, runs `hex transcribe --json` per chunk with **the model Hex has
selected** (`hex settings get transcription.model`), and stamps each chunk's text with the chunk
start, so turn times are 30 s coarse. Pass `--model <id>` only to force another installed model.
Provenance `asr_model` records the model Hex really used. Since 2026-11-17 that is the imported
`custom-4b50b6dd862bf6e3` (Parakeet Unified EN 0.6B); `parakeet_v3` is not installed on this Mac,
and naming it fails with `model-unavailable`. Hex prints its errors as JSON on stdout, and
`transcribe.py` now shows that message. It turns Hex's Labs `transcribe-files` on for the run and
back off after if it was off. Hex must be running (`hex start`); one Hex means one transcription
at a time.

**First run on a new Mac**: `brew install libusb ffmpeg`, install Hex
(`brew install --cask anomalyco/tap/hex`), and give Hex a speech model: install one with
`hex model install <id>` or import a GGUF file with `hex model import <file>`, then check
`hex settings get transcription.model`. The diarizer `mlx-community/Nemotron-3-Diarization`
(~200 MB) must be in the Hugging Face cache (`~/.cache/huggingface/hub`, missing on this Mac on
2026-11-23, so every note is unlabeled until it arrives). The corporate network blocks
huggingface.co on every network (Prisma), so models arrive by AirDrop of the cache folders,
zipped with `ditto -c -k --keepParent` to keep the snapshot symlinks.

## Sync the vault

The R2 bucket is the source of truth; the local folder is a working copy. Before a run reads
any vault file (including `/scribe status` and the existing-note check in Teams-first dedupe),
run `kb pull` from the vault root. Exit 0 continues. On exit 2 (conflict: a file changed both
locally and remotely; the local file was not overwritten and nothing was overwritten remotely)
or exit 1 (network, auth, or missing bucket), stop, show the output, and ask Alex through the
`question` tool (or report the failure) rather than running on a stale copy. The fix for a
conflict is a person merging the files, never forcing or retrying. After writing vault files,
step 7 of **Summary and write** runs `kb push`.

## Hard constraints (never violate)

- **On-demand only.** No scheduler, no watcher, no autonomous run.
- **Read-only on the device.** `hidock_pull.py` implements only list and download. Never add a
  delete, format, or settings command. HiNotes manages device storage, not scribe.
- **Read-only on Voice Memos.** `voicememos.py` reads a temp copy of the database and the
  audio in place. Never edit, move, rename, or delete a memo or the store.
- **Read-only on Microsoft 365.** Calendar search and transcript read only.
- **Local transcription.** Hex on this Mac or Apple's on-device memo transcript only. HiNotes cloud is not a
  source (no API, no export). A summary subagent must run this session's model; its only write
  targets are the meeting's JSON and its summary file.
- **Nothing is held and nothing is withheld.** Every work recording and every Teams transcript
  becomes a note, in full, including turns about HR, compensation, performance, personal topics,
  and HR cases about named people. No recording is skipped on HR grounds and no note carries a
  `[Segment withheld ...]` marker; trimmed JSON copies are no longer produced. Alex's decision,
  2026-09-24, replacing the segment-withholding rule of 2026-09-08. Notes go to the R2 bucket
  (see **Sync the vault**), so this content is intended to leave this Mac.
- **scribe does not curate.** Every work recording and every Teams transcript becomes a note,
  including standups, 1:1s, and calls that turn out to be personal. Deciding what matters is
  desk's lessons job, not scribe's. The Teams-wins dedup in Source B drops a HiDock copy that carries
  strictly less information (anonymous labels instead of names) than the Teams note of the same meeting; it is
  not a judgment about relevance. The sync date and minimum-duration filters still apply.
- **Write only** inside `<vault>/Scribe/`, `~/.scribe/`, and the state file. Never touch
  `Bard/`, `Evidence/`, `Desk/`, or any other vault folder. Never edit an existing transcript
  note; re-run with `--force` only when Alex asks for a rewrite.
- **Never invent.** No guessed names, owners, dates, or decisions in the summary: desk and any
  meeting recap build on these notes as the record of what was said, so one invented owner becomes a
  wrong commitment downstream. A garbled proper noun you cannot confirm stays described, not
  named. A transcript that ends mid-sentence gets a footer line saying so.
- **Never `git`, never a server, never commit.** Alex reviews and signs every commit himself.
  `kb push` at the end is fine (see **Sync the vault**); never force or retry a conflict.

## Modes

Argument decides the mode. With no argument, run every source, each from its own cursor.

- `/scribe` — Teams + HiDock + Voice Memos, everything new since each source's cursor (default 7 days back on
  a first run). **Teams window** starts 48 h before `teams_last_run`: a transcript is not ready
  until some minutes after the meeting ends, so a meeting that was running or just ended at the
  last run must stay in the next window. Events already under `teams` are skipped, so the
  overlap costs only a calendar page. Inside that lookback, retry events skipped as
  `no-transcript` or `not-ready`; older skips stay skipped. **HiDock window** starts at the date
  of `hidock_last_run`. **Voice Memos window** starts at the date of `voicememos_last_run`.
- `/scribe teams [YYYY-MM-DD | YYYY-MM-DD..YYYY-MM-DD]` — Teams only, for a day or a range.
- `/scribe hidock` — HiDock only: sync the device, skip what Teams covers, transcribe the
  rest, write notes. Run Teams first in a combined run so the coverage check sees the notes.
- `/scribe memos` — Voice Memos only: list new memos, skip what Teams covers, transcribe the
  rest, write notes.
- `/scribe status` — writes nothing. Read `.scribe-state.json`, run `hidock_pull.py list --json`
  and `voicememos.py list --json`, and list the calendar events in the window; report four
  tables: device recordings not yet in state, memos not yet in state, Teams events not yet in
  state, and the skipped map. Use it before a big run or when a
  note seems missing.

Teams needs the Microsoft 365 connector. Claude Code reads it directly. OpenCode
delegates the fetch to the `ask-claude` subagent and recovers the payload from that
subagent's session logs — read [Source A in OpenCode](references/teams-opencode.md)
first. A host with neither runs `/scribe hidock` and `/scribe memos` only. HiDock and Voice
Memos are local scripts, so they run on every host (Voice Memos on macOS only).

## Source routing

- **Teams intake:** for `/scribe teams` or the Teams part of `/scribe`, read
  [Source A: Microsoft Teams](references/teams.md) before fetching transcripts. In
  OpenCode, read [Source A in OpenCode](references/teams-opencode.md) too: there the
  fetch is delegated to `ask-claude` and the payload is recovered from that
  subagent's session logs on disk.
- **HiDock intake:** for `/scribe hidock` or the HiDock part of `/scribe`, read
  [Source B: HiDock P1](references/hidock.md) before accessing the device.
- **Voice Memos intake:** for `/scribe memos` or the Voice Memos part of `/scribe`, read
  [Source C: Apple Voice Memos](references/voicememos.md) before reading the store.
- **Combined run:** finish Teams notes through **Summary and write** first. Then
  process HiDock and Voice Memos so the coverage check sees the Teams notes.
- **Status:** read the source references, but use only Teams steps 1–2 for calendar
  inventory, HiDock step 1 with `list --json` for device inventory, and Voice Memos step 1
  for the memo inventory. Report the four tables in **Modes** and stop. Do not fetch transcripts, sync/download audio,
  transcribe, write summaries/notes, or update state.

Run all shell commands from `~/.agents/skills/scribe/scripts/`, not from the
reference directory; `claude_session_payloads.py` is the exception, because it
derives the Claude Code project from the working directory. A HiDock-only run on a host
with no M365 connector: use the no-calendar fallback in Source B; do not assume Teams
coverage.

### Teams-first dedupe

**Teams wins.** Before transcribing, match the recording to the calendar:
`outlook_calendar_search` with `query: "*"` over start −10 min to start +10 min. Skip the
recording with reason `teams-covers` ONLY when a scribe Teams note already exists for that slot
and the match is unambiguous (one event, same start within 10 min, similar length). Teams has
speaker names; the HiDock copy carries only anonymous labels, so it adds nothing then. In every other case,
including concurrent meetings, a Teams note with almost no cues, or Source A not yet run, write
the HiDock note; a duplicate is desk's problem, a missing meeting is not recoverable.
`meetingTranscriptUrl` on the event is NOT proof of a transcript: every Teams meeting carries
it. Expect `no-transcript` for most standups and 1:1s and `FORBIDDEN 3003` for meetings
organized by someone whose transcript you may not look up; both mean the HiDock copy is the
record. A recording whose window overlaps two calendar events matches neither: write the
HiDock note and let the summary say which meeting it turned out to be.

## Source A — Microsoft Teams

Use the Teams intake route above. The source mechanics end at **Summary and write**.
In OpenCode they run through [Source A in OpenCode](references/teams-opencode.md).

## Source B — HiDock P1

Use the HiDock intake route above. Apply **Teams-first dedupe** before any
transcription, including a batch run. The source mechanics end at **Summary and write**.

## Summary and write (every source)

Steps 1–3 are the slow part of a run: for each meeting they read a full transcript and write
its summary. When a run cleans more than one meeting and the host has subagents, run them as
**one subagent per meeting, all launched together**; every other step stays in this session.

- Brief each subagent with: the JSON path; the title; the attendee names; steps 1–3 below,
  copied in full; the two write targets (that same JSON for the label rewrites and
  `provenance.speaker_hints`, and `~/.scribe/transcripts/<id>.summary.md`); and the
  no-invention rules. Tell it: no other files; reply with
  the paths it wrote, the classified meeting type, and any confirmed `wrong => Right` glossary lines.
- Use a subagent that runs this session's model (Claude Code: Task; OpenCode: `general`).
  Never hand transcript text to a cheap or remote-model agent.
- When all are back: check that each summary file exists, and for every `likely` label check
  its quote in `provenance.speaker_hints`. Then run steps 4–8 here, serially.

One meeting, or no subagents on this host: run all eight steps serially.

1. **Name the speakers, then read the normalized JSON in full.** For a HiDock recording, work out
   who each label is from the transcript text: a self-introduction ("I'm Alex"), someone being
   addressed ("Thanks, Greg."), or an exchange that settles it (a name is called and that person
   answers). Then rewrite that label everywhere in the JSON (`turns[].speaker` and the
   `speakers` list) to `speaker 1 (likely Alexandre Castro)` and record the quote and its
   timestamp in `provenance.speaker_hints`. Use only a name from the attendee list, or one the
   transcript states. When the text does not settle a label, leave it as
   `speaker N`: an unnamed label is fine, a wrong name is not. A one-word acknowledgement
   ("Yeah.", "Okay.", "Sure.") is not proof that the person was addressed — the reply must be
   substantive and responsive. A bare first name that several attendees share ("Chris") names
   nobody: use the full name when the transcript supports it, otherwise leave the label alone.
   Then read `turns[].text` in full. Do not summarize from grep hits.
2. **Keep the full meeting** (see **Hard constraints**): nothing is withheld. Summarize
   every topic. Apply the normal transcript cleaning below.
3. **Classify the meeting type and write the summary file** to
   `~/.scribe/transcripts/<id>.summary.md`. First classify the meeting from title,
   attendees, and transcript text as one of: `1on1` (two-person check-in or coaching),
   `exec` (leadership, executive, or steering review), `team` (recurring team sync or
   standup), `design` (architecture, RFC, or design review), `vendor` (external vendor or
   partner call), or `general` (anything else or unclear). Keep all hard constraints: no
   curation, nothing withheld, and never invent owners, dates, decisions, risks, or
   feedback. Voice: neutral reference, terse, factual, like a Bard note. Shape:

   ```markdown
   ## Summary
   One-sentence description first (it becomes the frontmatter `description`).
   3-8 bullets: what was discussed, in order, outcome-first. Name people only when the
   transcript names them. Unclear proper noun → describe it, do not guess.

   ## Decisions
   Only decisions someone stated as decided. Empty section → omit it.

   ## Actions
   ### Alex's Commitments
   `Owner → action (due if stated)`. Only explicit commitments Alex made. Empty → omit.

   ### Waiting On Others
   `Owner → action (due if stated)`. Only explicit commitments others made. Empty → omit.
   (Omit `## Actions` if both subsections are empty.)

   ## Open Risks / Escalations
   Only for `exec`, `design`, `team`, or `vendor` when stated in the transcript. Empty → omit.

   ## Coaching / Feedback
   Only for `1on1`, factual only, never invented or inferred. Empty → omit.
   ```

   HiDock turns carry speaker labels (`speaker 0`, `speaker 1`, ...). A label reads
   `speaker 1 (likely Alexandre Castro)` only when step 1 found text evidence for it; otherwise
   write "speaker 2 asked ..." instead of "the caller" / "the other party". Never label a voice
   from tone alone and never invent a name: voiceprint naming was evaluated and rejected, so do
   not re-propose it (see `.scratch/scribe-diarization/phase2-decision.md`).
4. **Write the note**:

   ```bash
   uv run python write_note.py ~/.scribe/transcripts/<id>.json \
     --vault "$VAULT" \
     --summary-file ~/.scribe/transcripts/<id>.summary.md \
     --glossary "$VAULT/Scribe/Glossary.md" \
     [--meeting-type 1on1|exec|team|design|vendor|general] \
     [--title "..."] [--attendees "A,B"] [--tags aab,forum]
   ```

   The script applies the glossary (case-insensitive, whole words), drops filler words, merges
   same-speaker turns, and writes frontmatter (`type: transcript`, `source`, `meeting_type` when
   passed, `date`, `speakers`, `provenance`). `--meeting-type <type>` adds
   `meeting_type: <type>` to frontmatter and `meeting/<type>` to `tags` (deduplicated). It
   refuses to overwrite without `--force`. stdout is the note path.
5. **Glossary upkeep**: when you confirmed a garble → real name during the summary, append a
   `- wrong => Right` line to `<vault>/Scribe/Glossary.md`. Only confirmed ones.
6. **State**: add the item to `.scribe-state.json` (`teams.<eventId>`, `hidock.<deviceFile>`, or
   `voicememos.<memo id>` →
   note path, plus `skipped.<id>` → reason). On an OpenCode Teams run,
   `claude_session_payloads.py` prints the `state teams.<eventId> -> <note path>` line to copy.
   When Alex asks to recover a previously skipped
   recording, use its existing local JSON even if it is older than the watermark. Remove its
   old `skipped` entry only after the note is successfully written. Do not backfill unrelated
   historical skips unless requested. At the end, set `last_run` to now (ISO), and move a
   source cursor only for a source that actually ran to completion: `teams_last_run` after the
   calendar search and every fetch finished, `hidock_last_run` after the device answered `list`
   and the batch finished, `voicememos_last_run` after `voicememos.py list` and every memo's
   transcription finished. A run with the device unplugged (exit 2/3/4), a Teams-only run, or a
   run on a host without M365 leaves the other cursor where it was. A shared cursor would let a missed
   day fall behind `--since` and never come back. When a source cursor is absent, use
   `last_run`.
7. **Sync the vault**: run `kb push`. Exit 0 means the working copy is uploaded. On exit 2,
   list the conflict paths and stop; do not retry or overwrite. On exit 1, report the error.
8. **Report** in one table: source, meeting, date, duration, speakers, note path or skip reason.
   Reasons you assign: `teams-covers`, `no-transcript`, `not-ready` (the meeting was still
   running or ended less than 30 min before the run, so a missing transcript proves nothing yet;
   the next run retries it). Reasons the sync script prints
   (`already present`, `already transcribed`, `shorter than --min-seconds`, `older than --since`):
   quote them as printed.
   Then one line for glossary lines added and one for the vault push status.

## State file shape

```json
{
  "last_run": "2026-09-03T16:40:12Z",
  "teams_last_run": "2026-09-03T16:40:12Z",
  "hidock_last_run": "2026-09-03T16:35:02Z",
  "voicememos_last_run": "2026-11-12T16:20:00Z",
  "teams": { "<eventId>": "<vault>/Scribe/Meetings/Transcripts/2026-09-02 1500 Weekly Design Review.md" },
  "hidock": { "2026Sep02-113150-Rec13.hda": "<vault>/Scribe/Meetings/Transcripts/2026-09-02 1131 EKSKubernetesBackstage Discussion.md" },
  "voicememos": { "6C806FB3-8905-46CA-8988-9071EB286299": "<vault>/Scribe/Meetings/Transcripts/2026-11-12 0942 Memo about the QE agent.md" },
  "skipped": { "2026Sep02-150056-Rec17.hda": "teams-covers: 2026-09-02 1500 Weekly Design Review" }
}
```

Keys are the Teams event id, the device filename, and the memo's `ZUNIQUEID`, so a re-run
recognises every source without
re-fetching. `skipped` values start with the reason, then a short why.

## Note shape (what desk lessons reads)

```markdown
---
type: transcript
title: "Weekly Design Review"
description: "One-sentence summary."
date: 2026-09-02T20:00:56Z
end: 2026-09-02T21:25:40Z
duration_min: 85
source: teams            # or hidock
meeting_type: design     # optional: 1on1 | exec | team | design | vendor | general
speakers: ["Ana Silva", "Bruno Costa"]   # who actually spoke; ["speaker 0", ...] for hidock
attendees: ["Ana Silva", "Bruno Costa", "Carla Reyes"]
tags: ["scribe", "meeting", "source/teams", "meeting/design"]
provenance:
  teams_event_id: "..."
  transcript_uri: "..."
  cue_count: 729
cleaned: true
glossary_replacements: 3
scribe_schema: scribe.transcript/1
---

# Weekly Design Review

## Summary
...

## Transcript

**[00:00:12] Ana Silva:** ...        # teams
**[00:00:12] speaker 0:** ...        # hidock (diarized; labels are arrival order, not names)
**[00:00:12] speaker 1 (likely Alexandre Castro):** ...   # hidock with text evidence + attendee name
**[00:00:12]** ...                   # hidock turn with no diarization overlap
```

## Known limits

- An inline Teams payload reaches disk only through the model writing it out, so the raw file is
  a copy, not a download. The cue count on stderr from `teams_transcript.py` is the only check;
  compare it against the payload if a note looks thin.

- HiDock diarization labels voices, not names: up to 8 speakers, anonymous, arrival order.
  Substantive turns separate reliably (88-96% vs Teams ground truth, measured 2026-09-24); short
  backchannels ("Yeah") often land on the dominant speaker's label.
- Speaker hints are text evidence only, never biometric: a hint needs a self-introduction
  ("I'm Alex") or an addressed name ("Thanks, Greg.") that matches an attendee, so most calls
  stay anonymous. Conflicting evidence gives nothing — on 2026-09-24 one label was addressed as
  both "Brock" and "Greg" and correctly got no name. A self-introduction proves the person is
  inside that label, not that the whole label is them.
- The diarizer sometimes collapses a call to one label: a 63-minute, three-person call on
  2026-09-24 came back with a single voice and 5 labelled turns. A single-label result on a
  known multi-person call is a miss, not a quiet meeting.
- Re-transcribing may not reproduce the text exactly (seen with mlx-whisper, 2026-09-24; not
  measured with Hex). Check the text before overwriting an existing note.
- Hex turn times are 30 s chunks, not word times, and a word cut at a chunk edge can be lost
  or garbled. Accuracy of the selected Hex model on long multi-speaker calls is not measured yet.
- Diarization failure degrades to the old unlabeled note and says why on stderr; provenance
  records `diarization_status` (ok / skipped / failed).
- The speech model still garbles names. The glossary fixes the known ones; the summary step catches the
  rest only when you check.
- Teams needs the M365 connector: Claude Code reads it directly, OpenCode through the
  `ask-claude` bridge ([Source A in OpenCode](references/teams-opencode.md)). A host with
  neither runs `/scribe hidock` only.
- Voice Memos: iPhone memos reach the Mac only through iCloud. Alex's work Mac blocks iCloud
  Drive by MDM; whether Voice Memos sync still works there is not verified. A memo iCloud has
  not downloaded lists as `local: false` and cannot be transcribed until it is opened in the
  app. Folder names are stored encrypted (`ZENCRYPTEDNAME`), so scribe cannot filter by folder.
- In OpenCode, look for the payload in the subagent's session artifacts, never in its
  reply: it has no write tool and a long reply can be truncated without saying so.
- `m365 calendar search` drops recurring instances, because its `$filter` on
  `start/dateTime` matches the series start. Enumerate a day with
  `m365 request /me/calendarView` instead; the connector's own calendar list is the
  other source that agrees with it.
- `FORBIDDEN 3003` means no transcript is readable for that meeting. On 2026-09-30 that
  was a meeting whose organiser sits on another domain, but its join URL carried the same
  tenant id as every other meeting, so the cause is unverified. The HiDock copy is the
  record.
- A transcript-only meeting (no recording) still yields the full transcript; its OneDrive
  artifact is a black placeholder MP4 with no captions and no audio, so OneDrive is not a
  source for Teams text.
- The state file is the only dedupe. Deleting it re-processes everything; `write_note.py` then
  refuses to overwrite existing notes, which is the safety net.

## Tests

```bash
cd ~/.agents/skills && uv run --python 3.12 --with pytest --with pyusb pytest scribe/tests -q
```

Coverage: protocol parsing on a real captured device listing, the silent-device retry and exit 4,
Teams VTT parsing, Claude Code session recovery, cleaning, note layout, transcription grouping,
diarization alignment and degradation, batch-pool concurrency, failure handling and the jobs
clamp, and one real-device listing that auto-skips when the P1 is not plugged in.
