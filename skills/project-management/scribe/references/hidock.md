# Source B — HiDock P1

Device facts (verified 2026-09-03): HiDock P1, USB 0x10D6:0xB00E, vendor protocol over bulk
endpoints, not a USB drive. Recordings are `YYYYMonDD-HHMMSS-RecNN.hda`, which are plain MP3
(mono, 48 kHz, 96 kbps) on old firmware. Since about 2026-11-05 the firmware records Ogg Opus
(mono, 16 kb/s, starts with `OggS`); sync writes those as `.ogg`. `list` `est_duration_s` is
size-based and assumes MP3, so it under-reports Opus about 6x. `sync` judges `--min-seconds`
on the real duration after download (Ogg: last page granule minus OpusHead pre_skip, over 48000). The filename timestamp is the device clock in Central time. The device
keeps every recording until HiNotes removes it; scribe never deletes.

1. Device check and inventory:

   ```bash
   cd ~/.agents/skills/project-management/scribe/scripts
   uv run --with pyusb python hidock_pull.py list
   ```

   Exit 2 = not plugged in. Exit 3 = USB claim error: another process holds the device. Tell
   Alex to close the HiNotes tab in Edge and any other scribe/pytest run, then retry once.
   Exit 4 = the device is connected but never answered the list request, even after the script's
   own retry: unplug, replug, retry. `No recordings found.` (exit 0) means the device answered
   with an empty list; if state shows recordings from yesterday, that is still suspicious, since
   HiNotes is the only thing that deletes. Run `list` again before believing it. On 2026-09-04
   a silent first request was reported as an empty device and nearly cost a day of calls.
2. Pull and transcribe in one go:

   ```bash
   ./hidock_batch.sh <YYYY-MM-DD of hidock_last_run> [min-seconds] [jobs]
   ```

   It runs `hidock_pull.py sync` (skips files already present with the same size, already
   transcribed in `--done-dir`, older than the date, or shorter than 120 s of real duration, checked after download), then
   `transcribe.py` on each new MP3 or OGG (default 1 at a time, because Hex is one app; Hex
   transcription plus local speaker diarization in one run), and deletes each MP3 once its
   JSON exists. One JSON line per file from the sync (`downloaded` or `skipped` + reason),
   then one `=== transcribing <stem> ===` per file on stderr, plus a
   `=== done|failed <stem> rc=N wall=Ns ===` line per file. A failed file keeps its MP3 and the
   script exits 1; the next run retries it. ~7 MB/s download; a 40-minute call downloads in a few seconds.
   Every download is size- and magic-byte-checked. `--done-dir` is what stops re-downloads once
   the local audio is gone: a recording is done when `<stem>.json` exists there.
3. If you need the steps apart (one file, a re-run), the pieces are:

   ```bash
   uv run --with pyusb python hidock_pull.py sync -o ~/.scribe/audio \
     --done-dir ~/.scribe/transcripts --since <YYYY-MM-DD> --min-seconds 120
   uv run --with mlx-audio python transcribe.py ~/.scribe/audio/<stem>.mp3 \
     -o ~/.scribe/transcripts/<stem>.json
   ```

   Runs offline through the model Hex has selected (see **ASR is Hex** in `../SKILL.md`; 60 s of audio
   took about 1 s on 2026-11-13). Start time comes from the filename. Speaker labels come from
   `mlx-community/Nemotron-3-Diarization` via mlx-audio: each ASR segment takes the label of the
   span it overlaps most, turns split on 2 s pauses, on speaker change, and at 90 s, and spans
   with no overlap stay unlabeled. The diarizer adds seconds, not minutes (72-minute call: 1.96 s,
   1.08 GB peak, 2026-09-24). If diarization cannot run, the note is still written unlabeled and
   provenance says `diarization_status: skipped` or `failed`. First download needs
   `--allow-download` once (diarizer only); `transcribe.py` sets `HF_HUB_DISABLE_XET=1` itself.
   The script still drops repeated-line hallucinations on silence. **Then delete the MP3**
   (`rm ~/.scribe/audio/<stem>.mp3`)
   once the JSON exists: Alex wants no local audio copies, the device keeps the recording. The
   JSON carries the file's sha256 in provenance, so the source stays verifiable.
4. Apply [Teams-first dedupe](../SKILL.md#teams-first-dedupe) before transcribing,
   as required in the core flow.
5. Title and attendees for what is left: one calendar match → its subject as `--title` and its
   attendee names as `--attendees`. No match, or no M365 on this host: read the transcript and pick a
   short factual title from content (`Call about <topic>`); if the content does not say what it
   is, `Untitled call`. Then name the speaker labels before summarizing. Work out who each one is
   from the transcript text — a self-introduction ("I'm Alex"), someone being addressed ("Thanks,
   Greg."), or an exchange that settles it (a name is called and that person answers). Rewrite the
   label everywhere in the JSON (`turns[].speaker` and the `speakers` list) to
   `speaker 1 (likely Alexandre Castro)` and record the quote plus its timestamp in
   provenance. Use only a name from the attendee list or one the transcript states; when the text
   does not settle a label, leave it as `speaker N`. A one-word acknowledgement ("Yeah.",
   "Okay.") is not proof that the person was addressed — the reply must be substantive. A bare
   first name shared by several attendees ("Chris") names nobody; use the full name when the
   transcript supports it, otherwise leave the label alone. On 2026-09-24 this named 16 of 22
   recordings — most calls give no usable evidence, and an unnamed label is the normal outcome.
   In a batch, hand the naming and the summary to one subagent per recording (the batch rule in
   [Summary and write](../SKILL.md#summary-and-write-every-source)); this session does the
   calendar match, the notes, the glossary, and the state.
6. Continue at [Summary and write](../SKILL.md#summary-and-write-every-source).
