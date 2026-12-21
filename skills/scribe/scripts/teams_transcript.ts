#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import * as common from "./scribe_common";

const CUE_TAG_RE = /^<v ([^>]+)>(.*?)<\/v>/s;
const STRAY_V_TAG_RE = /<\/?v[^>]*>/g;
const VTT_TS_RE = /^(\d+):(\d+):(\d+)\.(\d+)$/;

interface RawSegment {
  createdDateTime?: string | null;
  endDateTime?: string | null;
  content?: string;
  segments?: number;
}

export interface RawPayload {
  meeting?: { subject?: string | null; startDateTime?: string | null; joinWebUrl?: string | null };
  transcripts?: RawSegment[];
}

function parseVttTimestamp(ts: string): number {
  const m = ts.trim().match(VTT_TS_RE);
  if (!m) throw new Error(`unrecognized VTT timestamp: '${ts}'`);
  const [, hours, minutes, seconds, millis] = m;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds) + Number(millis) / 10 ** millis.length;
}

export function parseCues(content: string): common.Turn[] {
  const normalized = content.replaceAll("\r\n", "\n");
  const rawCues: Array<[number, string, string]> = [];
  for (const rawBlock of normalized.split("\n\n")) {
    const block = rawBlock.trim();
    if (!block || block.startsWith("WEBVTT")) continue;
    const lines = block.split("\n").filter((ln) => ln.trim().length > 0);
    const tsLine = lines.find((ln) => ln.includes("-->"));
    if (!tsLine) continue;
    const startText = tsLine.split("-->")[0].trim();
    const text = lines.filter((ln) => !ln.includes("-->")).join(" ");
    const m = text.match(CUE_TAG_RE);
    const speaker = m ? m[1].trim() : "UNKNOWN";
    const utterance = m ? m[2].trim() : text.replace(STRAY_V_TAG_RE, "").trim();
    if (utterance) rawCues.push([parseVttTimestamp(startText), speaker, utterance]);
  }
  if (rawCues.length === 0) return [];
  const firstStart = rawCues[0][0];
  return rawCues.map(([start, speaker, text]) => ({
    start: common.pyFloat(start - firstStart),
    speaker,
    text,
  }));
}

export function occurrenceWindow(transcriptUri: string | null | undefined): [string | null, string | null] {
  if (!transcriptUri) return [null, null];
  const params = common.splitQueryFirst(transcriptUri);
  return [params.start ?? null, params.end ?? null];
}

function mergeTranscripts(transcripts: RawSegment[]): [RawSegment, common.Turn[]] {
  const ordered = [...transcripts].sort((a, b) => common.pyCmp(a.createdDateTime ?? "", b.createdDateTime ?? ""));
  const firstStart = common.parseIsoDate(ordered[0].createdDateTime ?? "").getTime();
  const cues: common.Turn[] = [];
  for (const seg of ordered) {
    const offset = (common.parseIsoDate(seg.createdDateTime ?? "").getTime() - firstStart) / 1000;
    for (const cue of parseCues(seg.content ?? "")) {
      cues.push({ ...cue, start: common.pyFloat(common.numVal(cue.start) + offset) });
    }
  }
  return [
    {
      createdDateTime: ordered[0].createdDateTime ?? null,
      endDateTime: ordered[ordered.length - 1].endDateTime ?? null,
      segments: ordered.length,
    },
    cues,
  ];
}

export function normalize(
  raw: RawPayload,
  eventId: string | null | undefined,
  transcriptUri: string | null | undefined,
  merge = false,
): common.Transcript {
  const transcripts = raw.transcripts ?? [];
  if (transcripts.length === 0) {
    process.stderr.write("No transcript in payload; meeting was probably not recorded.\n");
    process.exit(1);
  }
  if (transcripts.length > 1 && !merge) {
    process.stderr.write(
      `${transcripts.length} transcripts present in payload — either the caller omitted ` +
        "the ?start=&end= window on the meeting-transcript:/// URI and got the whole " +
        "recurring series, or the recording was stopped and restarted. Re-fetch with the " +
        "occurrence window, or pass --merge if all segments belong to this one meeting.\n",
    );
    process.exit(1);
  }

  const [transcript, cues] =
    transcripts.length > 1 ? mergeTranscripts(transcripts) : [transcripts[0], parseCues(transcripts[0].content ?? "")];
  const turns = common.mergeConsecutiveTurns(cues);
  const speakers = [...new Set(turns.map((t) => t.speaker ?? ""))].sort(common.pyCmp);

  const provenance: Record<string, unknown> = { cue_count: cues.length };
  if (transcript.segments) provenance.merged_segments = transcript.segments;
  if (eventId) provenance.teams_event_id = eventId;
  if (transcriptUri) provenance.transcript_uri = transcriptUri;
  provenance.transcript_start = transcript.createdDateTime ?? null;
  provenance.transcript_end = transcript.endDateTime ?? null;
  const [slotStart, slotEnd] = occurrenceWindow(transcriptUri);

  process.stderr.write(
    `occurrence ${common.pyStr(transcript.createdDateTime)} -> ${common.pyStr(transcript.endDateTime)}: ` +
      `${cues.length} cues, ${turns.length} turns, ${speakers.length} speakers\n`,
  );
  process.stderr.write(`speakers: ${speakers.join(", ")}\n`);

  return {
    schema: common.SCHEMA_VERSION,
    source: "teams",
    title: raw.meeting?.subject ?? null,
    start: slotStart ?? transcript.createdDateTime ?? "",
    end: transcript.endDateTime ?? slotEnd ?? null,
    speakers,
    turns: turns.map((t) => ({ start: t.start, speaker: t.speaker, text: t.text })),
    provenance,
  };
}

const USAGE = `usage: teams_transcript.py [-h] -o OUT [--event-id EVENT_ID]
                           [--transcript-uri TRANSCRIPT_URI] [--merge]
                           raw_json`;

const HELP = `${USAGE}

Normalize a Microsoft Teams meeting-transcript payload into
scribe.transcript/1 JSON. Input is the JSON the M365 MCP \`read_resource\`
returns for a \`meeting-transcript:///events/...\` URI. Shape: {"meeting":
{"subject": ...}, "transcripts": [{"createdDateTime", "endDateTime",
"content"}]} \`content\` is WEBVTT with \`<v Speaker Name>text</v>\` cues, one cue
per breath, blocks separated by \`\\r\\n\\r\\n\` (also accepts \`\\n\\n\`). Usage:
python3 teams_transcript.py <raw.json> -o <out.json> [--event-id ID]
[--transcript-uri URI] [--merge] --merge joins several transcripts that all
fall inside the occurrence window (the recording was stopped and restarted)
into one, in createdDateTime order, with the cue clock kept continuous across
the gap. NEVER trust \`meeting.startDateTime\` for the occurrence window: on a
recurring series it reports the SERIES start, not this occurrence's start. Use
transcripts[0].createdDateTime/endDateTime instead.

positional arguments:
  raw_json              Path to the raw M365 meeting-transcript payload

options:
  -h, --help            show this help message and exit
  -o, --out OUT         Path to write the normalized transcript JSON
  --event-id EVENT_ID   Teams calendar event id, recorded in provenance
  --transcript-uri TRANSCRIPT_URI
                        meeting-transcript:/// URI, recorded in provenance
  --merge               Join restarted transcript segments of one meeting
`;

export function main(argv: string[] = process.argv.slice(2)): number {
  const args = common.parseCli(
    {
      prog: "teams_transcript.py",
      usage: USAGE,
      help: HELP,
      positionals: [{ name: "raw_json", dest: "raw_json" }],
      options: [
        { flags: ["-o", "--out"], dest: "out", required: true },
        { flags: ["--event-id"], dest: "event_id" },
        { flags: ["--transcript-uri"], dest: "transcript_uri" },
        { flags: ["--merge"], dest: "merge", isFlag: true },
      ],
    },
    argv,
  );
  const raw = common.pyJsonParse(readFileSync(args.raw_json as string, "utf8")) as RawPayload;
  const normalized = normalize(raw, args.event_id as string | null, args.transcript_uri as string | null, Boolean(args.merge));
  common.dumpTranscript(normalized, args.out as string);
  return 0;
}

if (import.meta.main) process.exit(main());
