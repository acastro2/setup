#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as common from "./scribe_common";

export const MEETING_TYPES = ["1on1", "exec", "team", "design", "vendor", "general"] as const;
export const DEFAULT_DIR = "Scribe/Meetings/Transcripts";

function splitCsv(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function stripLineMarkers(line: string): string {
  let text = line.trim();
  if (text.startsWith("- ") || text.startsWith("* ")) text = text.slice(2).trim();
  return text.replace(/^\*+|\*+$/g, "").trim();
}

function descriptionFrom(summaryText: string | null, source: string): string {
  if (summaryText) {
    for (const rawLine of common.pySplitlines(summaryText)) {
      const stripped = rawLine.trim();
      if (!stripped || stripped.startsWith("#")) continue;
      const candidate = stripLineMarkers(rawLine);
      if (candidate) return candidate;
    }
  }
  return `Meeting transcript (${source})`;
}

export function buildFrontmatter(
  transcript: common.Transcript,
  title: string,
  description: string,
  attendees: string[],
  tags: string[],
  glossaryReplacements: number,
  meetingType: string | null = null,
): string {
  const lines = [
    "---",
    "type: transcript",
    `title: ${common.yamlDquote(title)}`,
    `description: ${common.yamlDquote(description)}`,
    `date: ${transcript.start}`,
  ];
  const end = transcript.end;
  if (end) {
    lines.push(`end: ${end}`);
    const durationMin = common.pyRound((common.parseIsoDate(end).getTime() - common.parseIsoDate(transcript.start).getTime()) / 60000);
    lines.push(`duration_min: ${durationMin}`);
  }
  lines.push(`source: ${transcript.source}`);
  if (meetingType !== null) lines.push(`meeting_type: ${meetingType}`);
  lines.push(`speakers: ${common.yamlFlowList(transcript.speakers ?? [])}`);
  if (attendees.length > 0) lines.push(`attendees: ${common.yamlFlowList(attendees)}`);

  const baseTags = ["scribe", "meeting", `source/${transcript.source}`];
  if (meetingType !== null) baseTags.push(`meeting/${meetingType}`);
  const allTags = [...new Set([...baseTags, ...tags])];
  lines.push(`tags: ${common.yamlFlowList(allTags)}`);

  const provenance = transcript.provenance ?? {};
  const provEntries = Object.entries(provenance);
  if (provEntries.length > 0) {
    lines.push("provenance:");
    for (const [key, value] of provEntries) {
      let rendered: string;
      if (typeof value === "boolean") rendered = value ? "true" : "false";
      else if (value instanceof common.PyFloat) rendered = common.pyFloatStr(value.value);
      else if (typeof value === "number") rendered = String(value);
      else rendered = common.yamlDquote(common.pyStr(value));
      lines.push(`  ${key}: ${rendered}`);
    }
  } else {
    lines.push("provenance: {}");
  }

  lines.push("cleaned: true", `glossary_replacements: ${glossaryReplacements}`, `scribe_schema: ${transcript.schema}`, "---");
  return lines.join("\n");
}

export function buildBody(title: string, summaryText: string | null, turns: common.Turn[]): string {
  const parts = [`# ${title}`];
  if (summaryText !== null) parts.push(summaryText.trimEnd());
  const transcriptLines = ["## Transcript"];
  for (const turn of turns) {
    const timestamp = common.formatSecondsAsHms(turn.start);
    if (turn.speaker === null) transcriptLines.push(`**[${timestamp}]** ${turn.text}`);
    else transcriptLines.push(`**[${timestamp}] ${turn.speaker}:** ${turn.text}`);
  }
  parts.push(transcriptLines.join("\n\n"));
  return parts.join("\n\n");
}

export function buildNote(
  transcript: common.Transcript,
  glossary: Array<[string, string]>,
  summaryFile: string | null,
  attendees: string[],
  tags: string[],
  descriptionOverride: string | null = null,
  titleOverride: string | null = null,
  meetingType: string | null = null,
): [string, common.Turn[], number] {
  const [cleanedTurns, glossaryReplacements] = common.cleanTurns(transcript.turns, glossary);
  const rawTitle = titleOverride || transcript.title;
  const title = rawTitle ? rawTitle : common.UNTITLED;
  const summaryText = summaryFile ? readFileSync(summaryFile, "utf8") : null;
  const description = descriptionOverride || descriptionFrom(summaryText, transcript.source);
  const frontmatter = buildFrontmatter(transcript, title, description, attendees, tags, glossaryReplacements, meetingType);
  const body = buildBody(title, summaryText, cleanedTurns);
  return [`${frontmatter}\n\n${body}\n`, cleanedTurns, glossaryReplacements];
}

export function notePathFor(
  vault: string,
  transcript: common.Transcript,
  titleOverride: string | null = null,
  directory: string = DEFAULT_DIR,
): string {
  const [dateStr, hhmm] = common.localDateAndHhmm(transcript.start);
  const sanitizedTitle = common.sanitizeTitleForFilename(titleOverride || transcript.title);
  const filename = `${dateStr} ${hhmm} ${sanitizedTitle}.md`;
  return path.isAbsolute(directory) ? path.join(directory, filename) : path.join(vault, directory, filename);
}

const USAGE = `usage: write_note.py [-h] --vault VAULT [--summary-file SUMMARY_FILE]
                     [--description DESCRIPTION] [--title TITLE] [--dir DIR]
                     [--glossary GLOSSARY] [--attendees ATTENDEES]
                     [--tags TAGS]
                     [--meeting-type {1on1,exec,team,design,vendor,general}]
                     [--force] [--dry-run]
                     transcript_json`;

const HELP = `${USAGE}

Turn a normalized scribe transcript (scribe.transcript/1) into a cleaned
knowledge vault note. Usage: python3 write_note.py <transcript.json> --vault
<vault_root> \\ [--summary-file summary.md] [--description "text"] [--title
"text"] \\ [--glossary <vault>/Scribe/Glossary.md] \\ [--attendees "A,B"]
[--tags a,b] [--meeting-type 1on1|exec|team|design|vendor|general] \\ [--dir
Scribe/Personal] [--force] [--dry-run] Cleaning (deterministic, see
scribe_common.clean_turns): glossary replacement, filler-word removal,
duplicate-word collapse, whitespace collapse, then consecutive same-speaker
turns are re-merged and empty turns dropped. Note path:
<vault>/Scribe/Meetings/Transcripts/<YYYY-MM-DD HHMM> <title>.md, where HHMM
is the local time (America/Chicago) of the transcript start. --dir puts the
note in another vault-relative folder instead, for recordings that Alex says
are personal rather than work (Scribe/Personal, for example). On success
prints only the written path to stdout; stats go to stderr. --dry-run prints
the note body to stdout and writes nothing.

positional arguments:
  transcript_json       Path to a scribe.transcript/1 JSON file

options:
  -h, --help            show this help message and exit
  --vault VAULT         Knowledge vault root
  --summary-file SUMMARY_FILE
                        Markdown file with the model's summary
  --description DESCRIPTION
                        Override the frontmatter description; wins over the
                        summary-derived one
  --title TITLE         Override the transcript title (note heading and
                        filename)
  --dir DIR             Vault-relative folder for the note (default:
                        Scribe/Meetings/Transcripts)
  --glossary GLOSSARY   Markdown glossary file (- wrong => Right per line)
  --attendees ATTENDEES
                        Comma-separated attendee names
  --tags TAGS           Comma-separated extra tags
  --meeting-type {1on1,exec,team,design,vendor,general}
                        Optional meeting type classification
  --force               Overwrite the note if it already exists
  --dry-run             Print the note to stdout; write nothing
`;

export function main(argv: string[] = process.argv.slice(2)): number {
  const args = common.parseCli(
    {
      prog: "write_note.py",
      usage: USAGE,
      help: HELP,
      positionals: [{ name: "transcript_json", dest: "transcript_json" }],
      options: [
        { flags: ["--vault"], dest: "vault", required: true },
        { flags: ["--summary-file"], dest: "summary_file" },
        { flags: ["--description"], dest: "description" },
        { flags: ["--title"], dest: "title" },
        { flags: ["--dir"], dest: "dir", default: DEFAULT_DIR },
        { flags: ["--glossary"], dest: "glossary" },
        { flags: ["--attendees"], dest: "attendees" },
        { flags: ["--tags"], dest: "tags" },
        { flags: ["--meeting-type"], dest: "meeting_type", choices: MEETING_TYPES },
        { flags: ["--force"], dest: "force", isFlag: true },
        { flags: ["--dry-run"], dest: "dry_run", isFlag: true },
      ],
    },
    argv,
  );
  const transcript = common.loadTranscript(args.transcript_json as string);
  const glossary = common.loadGlossary(args.glossary as string | null);
  const attendees = splitCsv(args.attendees as string | null);
  const tags = splitCsv(args.tags as string | null);
  const [note, cleanedTurns, glossaryReplacements] = buildNote(
    transcript, glossary, args.summary_file as string | null, attendees, tags,
    args.description as string | null, args.title as string | null, args.meeting_type as string | null,
  );
  const notePath = notePathFor(args.vault as string, transcript, args.title as string | null, args.dir as string);
  if (args.dry_run) {
    process.stdout.write(note);
    return 0;
  }
  if (existsSync(notePath) && !args.force) {
    process.stderr.write(`Note already exists: ${notePath} (pass --force to overwrite)\n`);
    return 1;
  }
  mkdirSync(path.dirname(notePath), { recursive: true });
  writeFileSync(notePath, note, "utf8");
  process.stdout.write(`${notePath}\n`);
  process.stderr.write(
    `turns=${cleanedTurns.length} speakers=${(transcript.speakers ?? []).length} glossary_replacements=${glossaryReplacements}\n`,
  );
  return 0;
}

if (import.meta.main) process.exit(main());
