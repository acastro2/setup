#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as common from "./scribe_common";

const CONTAINERS = new Set(["moov", "trak", "udta", "mdia", "minf", "stbl"]);
export const EXIT_NO_TRANSCRIPT = 4;

interface Word {
  start: number;
  end: number;
  text: string;
}

interface Tsrp {
  locale?: { identifier?: string | null } | null;
  attributedString?: {
    runs?: unknown[];
    attributeTable?: Array<{ timeRange?: [number, number] }>;
  };
}

function* boxes(data: Buffer, start: number, end: number): Generator<[string, number, number]> {
  let pos = start;
  while (pos + 8 <= end) {
    let size = data.readUInt32BE(pos);
    const kind = data.subarray(pos + 4, pos + 8).toString("latin1");
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      const big = data.readBigUInt64BE(pos + 8);
      if (big < 16n || big > BigInt(end - pos)) return;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) return;
    yield [kind, pos + header, pos + size];
    pos += size;
  }
}

function find(data: Buffer, start: number, end: number, boxPath: string[]): [number, number] | null {
  for (const [kind, lo, hi] of boxes(data, start, end)) {
    if (kind === boxPath[0]) {
      if (boxPath.length === 1) return [lo, hi];
      if (CONTAINERS.has(kind)) {
        const found = find(data, lo, hi, boxPath.slice(1));
        if (found) return found;
      }
    }
  }
  return null;
}

function findAnywhere(data: Buffer, start: number, end: number, name: string): [number, number] | null {
  for (const [kind, lo, hi] of boxes(data, start, end)) {
    if (kind === name) return [lo, hi];
    if (CONTAINERS.has(kind)) {
      const found = findAnywhere(data, lo, hi, name);
      if (found) return found;
    }
  }
  return null;
}

export function readTsrp(filePath: string): Tsrp | null {
  const data = readFileSync(filePath);
  const span = findAnywhere(data, 0, data.length, "tsrp");
  if (!span) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(span[0], span[1]));
    return JSON.parse(text) as Tsrp;
  } catch {
    return null;
  }
}

export function readDuration(filePath: string): number | null {
  const data = readFileSync(filePath);
  const span = find(data, 0, data.length, ["moov", "mvhd"]);
  if (!span) return null;
  const [lo, hi] = span;
  const version = data[lo];
  let timescale: number, duration: number;
  if (version === 1 && hi - lo >= 32) {
    timescale = data.readUInt32BE(lo + 20);
    duration = Number(data.readBigUInt64BE(lo + 24));
  } else if (version === 0 && hi - lo >= 20) {
    timescale = data.readUInt32BE(lo + 12);
    duration = data.readUInt32BE(lo + 16);
  } else {
    return null;
  }
  return timescale ? duration / timescale : null;
}

export function words(tsrp: Tsrp): Word[] {
  const attributed = tsrp.attributedString ?? {};
  const runs = attributed.runs ?? [];
  const table = attributed.attributeTable ?? [];
  const out: Word[] = [];
  for (let i = 0; i + 1 < runs.length; i += 2) {
    const timeRange = table[runs[i + 1] as number]?.timeRange;
    if (!timeRange) continue;
    out.push({ start: Number(timeRange[0]), end: Number(timeRange[1]), text: common.pyStr(runs[i]).trim() });
  }
  return out;
}

function groupIntoTurnsViaPython(segments: Array<Word & { speaker: null }>, paragraphGap: number): common.Turn[] {
  const res = Bun.spawnSync(
    [
      "python3",
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); import transcribe; payload = json.load(sys.stdin); json.dump(transcribe._group_into_turns(payload['segments'], payload['gap']), sys.stdout)",
      import.meta.dir,
    ],
    {
      stdin: new Blob([JSON.stringify({ segments, gap: paragraphGap })]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (res.exitCode !== 0) {
    const err = res.stderr.toString("utf8").trim() || `python3 exited ${res.exitCode}`;
    throw new Error(`transcribe._group_into_turns failed: ${err}`);
  }
  return common.pyJsonParse(res.stdout.toString("utf8")) as common.Turn[];
}

const USAGE = `usage: voicememo_transcript.py [-h] -o OUTPUT --voicememo-id VOICEMEMO_ID
                               --start START [--title TITLE]
                               [--paragraph-gap PARAGRAPH_GAP]
                               m4a`;

const HELP = `${USAGE}

Turn an Apple Voice Memos transcript into scribe JSON.

positional arguments:
  m4a

options:
  -h, --help            show this help message and exit
  -o, --output OUTPUT
  --voicememo-id VOICEMEMO_ID
  --start START         ISO UTC start time
  --title TITLE
  --paragraph-gap PARAGRAPH_GAP
`;

export function main(argv: string[] = process.argv.slice(2)): number {
  const args = common.parseCli(
    {
      prog: "voicememo_transcript.py",
      usage: USAGE,
      help: HELP,
      positionals: [{ name: "m4a", dest: "m4a" }],
      options: [
        { flags: ["-o", "--output"], dest: "output", required: true },
        { flags: ["--voicememo-id"], dest: "voicememo_id", required: true },
        { flags: ["--start"], dest: "start", required: true },
        { flags: ["--title"], dest: "title" },
        { flags: ["--paragraph-gap"], dest: "paragraph_gap", type: "float", default: 2.0 },
      ],
    },
    argv,
  );
  const m4a = args.m4a as string;
  const tsrp = readTsrp(m4a);
  if (tsrp === null) {
    process.stderr.write(`no Apple transcript in ${m4a}; fall back to whisper\n`);
    return EXIT_NO_TRANSCRIPT;
  }
  const wordList = words(tsrp);
  if (wordList.length === 0) {
    process.stderr.write(`no Apple transcript text in ${m4a} yet; fall back to whisper\n`);
    return EXIT_NO_TRANSCRIPT;
  }
  const duration = readDuration(m4a);
  const start = common.parseIsoDate(args.start as string);
  const end = new Date(start.getTime() + (duration ?? 0) * 1000);
  const transcriptEnd = wordList[wordList.length - 1].end;
  const segments = wordList.map((w) => ({ ...w, speaker: null as null }));
  const turns = groupIntoTurnsViaPython(segments, args.paragraph_gap as number);
  const sha = createHash("sha256").update(readFileSync(m4a)).digest("hex");

  common.dumpTranscript(
    {
      schema: common.SCHEMA_VERSION,
      source: "voicememo",
      title: args.title ?? null,
      start: common.formatUtcZ(start),
      end: common.formatUtcZ(end),
      speakers: [],
      turns,
      provenance: {
        transcript_source: "apple",
        voicememo_id: args.voicememo_id,
        audio_sha256: sha,
        locale: tsrp.locale?.identifier ?? null,
        word_count: wordList.length,
        duration_s: duration ? common.pyFloat(common.pyRoundTo(duration, 1)) : null,
        transcript_end_s: common.pyFloat(transcriptEnd),
        coverage: duration ? common.pyFloat(common.pyRoundTo(transcriptEnd / duration, 2)) : null,
        diarization_status: "skipped",
      },
    },
    args.output as string,
  );
  return 0;
}

if (import.meta.main) process.exit(main());
