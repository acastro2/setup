#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as common from "./scribe_common";
import * as teamsTranscript from "./teams_transcript";
import * as writeNote from "./write_note";

const URI_RE = /meeting-transcript:\/\/\/events\/[A-Za-z0-9_\-%=]+(?:\?start=[^"\\\s&]+&end=[^"\\\s&]+)?/g;
const TOKEN_RE = /^meeting-transcript:\/\/\/events\/([A-Za-z0-9_\-%=]+)/;
const SLUG_RE = /[^a-z0-9]+/g;
const DEFAULT_VAULT = common.expandUser(process.env.KNOWLEDGE_ROOT || path.join(os.homedir(), "Knowledge"));

type Payload = teamsTranscript.RawPayload;
interface ManifestRow {
  subject?: string;
  event_id?: string | null;
  start: string;
  end: string;
}

export const defaultProjectDir = (cwd?: string): string =>
  path.join(os.homedir(), ".claude", "projects", (cwd ?? process.cwd()).replaceAll("/", "-"));

function listSorted(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(suffix))
      .sort(common.pyCmp)
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

export function resolveArtifacts(project: string | null, sessions: string[], sinceMinutes: number): string[] {
  const files: string[] = [];
  if (sessions.length > 0) {
    for (const entry of sessions) {
      const p = common.expandUser(entry);
      if (existsSync(p) && statSync(p).isDirectory()) {
        files.push(...listSorted(p, ".jsonl"));
        files.push(...listSorted(path.join(p, "tool-results"), ".txt"));
      } else {
        files.push(p);
      }
    }
    return files.filter((f) => existsSync(f));
  }
  if (project === null) {
    process.stderr.write("No project directory. Pass --project or --session.\n");
    process.exit(1);
  }
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    const projectsRoot = path.join(os.homedir(), ".claude", "projects");
    let candidates: string[] = [];
    if (existsSync(projectsRoot)) {
      candidates = readdirSync(projectsRoot)
        .filter((n) => n.startsWith("-"))
        .map((n) => path.join(projectsRoot, n))
        .filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } })
        .map((p) => {
          const maxMtime = listSorted(p, ".jsonl").reduce((acc, f) => Math.max(acc, statSync(f).mtimeMs), 0);
          return { p, maxMtime };
        })
        .sort((a, b) => b.maxMtime - a.maxMtime || common.pyCmp(a.p, b.p))
        .slice(0, 5)
        .map((x) => x.p);
    }
    const listed = candidates.length > 0 ? candidates.map((p) => `  ${p}`).join("\n") : "  (none)";
    process.stderr.write(
      `${project} does not exist, so no sessions have run for this working directory.\n` +
        `Most recent Claude Code projects:\n${listed}\nPass --project with one of those.\n`,
    );
    process.exit(1);
  }
  const cutoff = Date.now() / 1000 - sinceMinutes * 60;
  for (const p of listSorted(project, ".jsonl")) {
    if (statSync(p).mtimeMs / 1000 >= cutoff) files.push(p);
  }
  const base = [...files];
  for (const p of base) {
    const stem = p.slice(0, p.length - path.extname(p).length);
    files.push(...listSorted(path.join(stem, "tool-results"), ".txt"));
  }
  return files;
}

export function payloadsIn(text: string): Payload[] {
  const found: Payload[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.includes('"transcripts"') && node.includes("WEBVTT")) {
        try { walk(common.pyJsonParse(node)); } catch {}
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const value of node) walk(value);
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const transcripts = obj.transcripts;
      if (Array.isArray(transcripts) && transcripts.length > 0 && transcripts[0] && typeof transcripts[0] === "object" && "content" in transcripts[0]) {
        found.push(obj as Payload);
        return;
      }
      for (const value of Object.values(obj)) walk(value);
    }
  };
  if (text.trimStart().startsWith("{")) {
    try {
      walk(common.pyJsonParse(text));
      if (found.length > 0) return found;
    } catch {}
  }
  walk(text);
  return found;
}

export const urisIn = (text: string): Set<string> => new Set(text.match(URI_RE) ?? []);

export function collect(files: string[]): [Payload[], Set<string>] {
  const payloads: Payload[] = [];
  const seen = new Set<string>();
  const uris = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const filePath of files) {
    const text = decoder.decode(readFileSync(filePath));
    for (const u of urisIn(text)) uris.add(u);
    const lines = path.extname(filePath) === ".txt" ? [text] : common.pySplitlines(text);
    for (const line of lines) {
      for (const payload of payloadsIn(line)) {
        const first = payload.transcripts?.[0] ?? {};
        const key = JSON.stringify([payload.meeting?.joinWebUrl ?? null, first.createdDateTime ?? null, [...(first.content ?? "")].length]);
        if (seen.has(key)) continue;
        seen.add(key);
        payloads.push(payload);
      }
    }
  }
  return [payloads, uris];
}

export const subjectKey = (subject: string | null | undefined): string =>
  (subject ?? "").toLowerCase().replace(SLUG_RE, "-").replace(/^-+|-+$/g, "");

function parseIsoSafe(value: string | null | undefined): Date | null {
  if (!value) return null;
  try { return common.parseIsoDate(value); } catch { return null; }
}

function overlapSeconds(sa: Date | null, ea: Date | null, sb: Date | null, eb: Date | null): number {
  if (!sa || !ea || !sb || !eb) return 0;
  return Math.max(0, (Math.min(ea.getTime(), eb.getTime()) - Math.max(sa.getTime(), sb.getTime())) / 1000);
}

export function uriWindow(uri: string): [string | null, string | null] {
  const q = common.splitQueryFirst(uri);
  return [q.start ?? null, q.end ?? null];
}

export function tokenMatchesJoinUrl(uri: string, joinUrl: string | null | undefined): boolean {
  if (!joinUrl) return false;
  const match = uri.match(TOKEN_RE);
  if (!match) return false;
  const token = match[1].replaceAll("%3D", "=").replaceAll("%3d", "=").replace(/=+$/, "");
  const expected = Buffer.from(joinUrl, "utf8").toString("base64url").replace(/=+$/, "");
  return token === expected;
}

export function slotUri(joinUrl: string, start: string, end: string): string {
  const token = Buffer.from(joinUrl, "utf8").toString("base64").replaceAll("+", "-").replaceAll("/", "_");
  const fmt = (v: string) => common.formatUtcZ(common.parseIsoDate(v), true);
  return `meeting-transcript:///events/${token}?start=${encodeURIComponent(fmt(start))}&end=${encodeURIComponent(fmt(end))}`;
}

export function occurrenceKey(payload: Payload): string {
  const first = payload.transcripts?.[0] ?? {};
  return JSON.stringify([payload.meeting?.joinWebUrl ?? null, first.createdDateTime ?? null]);
}

export function choosePayload(row: ManifestRow, payloads: Payload[]): Payload | null {
  const wanted = subjectKey(row.subject);
  const candidates = payloads.filter((p) => subjectKey(p.meeting?.subject) === wanted);
  if (candidates.length <= 1) return candidates[0] ?? null;
  const slotStart = parseIsoSafe(row.start);
  const slotEnd = parseIsoSafe(row.end);
  const scored = candidates.map((payload) => {
    const t = payload.transcripts?.[0] ?? {};
    return {
      ov: overlapSeconds(slotStart, slotEnd, parseIsoSafe(t.createdDateTime), parseIsoSafe(t.endDateTime)),
      ts: t.createdDateTime ?? "",
      payload,
    };
  });
  scored.sort((a, b) => (b.ov - a.ov) || common.pyCmp(a.ts, b.ts));
  return scored[0].payload;
}

export function chooseUri(row: ManifestRow, payload: Payload, uris: Set<string>): [string, string | null] {
  const joinUrl = payload.meeting?.joinWebUrl ?? "";
  const sameMeeting = [...uris].filter((u) => tokenMatchesJoinUrl(u, joinUrl));
  const slotStart = parseIsoSafe(row.start);
  const slotEnd = parseIsoSafe(row.end);
  const windowed = sameMeeting
    .filter((u) => Boolean(uriWindow(u)[0]))
    .map((u) => {
      const [s, e] = uriWindow(u);
      return { u, s: parseIsoSafe(s), e: parseIsoSafe(e) };
    });
  if (windowed.length === 0) {
    const msg = sameMeeting.length > 0 ? "read carried no window; slot taken from the manifest" : "no URI found in the artifacts; slot taken from the manifest";
    return [slotUri(joinUrl, row.start, row.end), msg];
  }
  const minMs = Date.UTC(1, 0, 1);
  let best = windowed[0];
  let bestOv = overlapSeconds(slotStart, slotEnd, best.s, best.e);
  let bestTs = best.s ? best.s.getTime() : minMs;
  for (const item of windowed.slice(1)) {
    const ov = overlapSeconds(slotStart, slotEnd, item.s, item.e);
    const ts = item.s ? item.s.getTime() : minMs;
    if (ov > bestOv || (ov === bestOv && ts > bestTs)) { best = item; bestOv = ov; bestTs = ts; }
  }
  if (bestOv <= 0) {
    return [
      best.u,
      `window ${best.s ? common.pyDtStr(best.s) : "None"}..${best.e ? common.pyDtStr(best.e) : "None"} does not overlap the manifest slot ${row.start}..${row.end}`,
    ];
  }
  return [best.u, null];
}

export function writePayload(payload: Payload, rawDir: string, stem: string): [string, string] {
  mkdirSync(rawDir, { recursive: true });
  const payloadPath = path.join(rawDir, `${stem}.json`);
  const vttPath = path.join(rawDir, `${stem}.vtt`);
  writeFileSync(payloadPath, common.pyJsonDumps(payload, { indent: 2, ensureAscii: false }) + "\n", "utf8");
  writeFileSync(vttPath, payload.transcripts?.[0]?.content ?? "", "utf8");
  return [payloadPath, vttPath];
}

function run(args: Record<string, unknown>): number {
  const rows = JSON.parse(readFileSync(common.expandUser(args.manifest as string), "utf8")) as ManifestRow[];
  const sessions = (args.session as string[]) ?? [];
  const project = args.project ? common.expandUser(args.project as string) : sessions.length > 0 ? null : defaultProjectDir();
  const files = resolveArtifacts(project, sessions, args.since_minutes as number);
  if (files.length === 0) {
    process.stderr.write(`No Claude Code session artifacts found in ${project || "the given sessions"}.\n`);
    return 1;
  }
  const [payloads, uris] = collect(files);
  process.stdout.write(`read ${files.length} artifact(s): ${payloads.length} payload(s), ${uris.size} transcript URI(s)\n`);

  const rawDir = common.expandUser(args.raw_dir as string);
  const transcriptsDir = common.expandUser(args.transcripts_dir as string);
  const unresolved: string[] = [];
  const claimed = new Set<string>();
  let rebuilt = 0;

  for (const row of rows) {
    const payload = choosePayload(row, payloads);
    if (payload === null) {
      unresolved.push(row.subject ?? "?");
      process.stderr.write(`!! no payload recovered for ${common.pyStr(row.subject)}\n`);
      continue;
    }
    claimed.add(occurrenceKey(payload));
    const [uri, warning] = chooseUri(row, payload, uris);
    if (warning) process.stderr.write(`!! ${common.pyStr(row.subject)}: ${warning}\n`);
    const [date, hhmm] = common.localDateAndHhmm(row.start);
    void hhmm;
    const stem = `${date}-${subjectKey(row.subject)}`;
    const [payloadPath, vttPath] = writePayload(payload, rawDir, stem);
    rebuilt++;
    const content = payload.transcripts?.[0]?.content ?? "";
    const cues = (content.match(/-->/g) ?? []).length;
    process.stdout.write(`${common.pyStr(row.subject)} | ${cues} cues | slot ${row.start}..${row.end} | ${payloadPath}\n`);
    process.stdout.write(`   webvtt ${vttPath}\n`);
    if (args.normalize) {
      const normalized = teamsTranscript.normalize(payload, row.event_id ?? null, uri);
      const transcriptPath = path.join(transcriptsDir, `${stem}.json`);
      common.dumpTranscript(normalized, transcriptPath);
      const notePath = writeNote.notePathFor(args.vault as string, normalized);
      process.stdout.write(`   transcript ${transcriptPath}\n`);
      process.stdout.write(`   note ${notePath}\n`);
      process.stdout.write(`   state teams.${common.pyStr(row.event_id)} -> ${notePath}\n`);
    }
  }

  const unclaimed = payloads.filter((p) => !claimed.has(occurrenceKey(p)));
  process.stdout.write(`${rebuilt} of ${rows.length} manifest rows recovered\n`);
  for (const payload of unclaimed) {
    const subject = payload.meeting?.subject ?? null;
    const started = payload.transcripts?.[0]?.createdDateTime ?? null;
    process.stderr.write(`note: payload for '${common.pyStr(subject)}' (${common.pyStr(started)}) has no manifest row; not written\n`);
  }
  if (unresolved.length > 0) {
    process.stderr.write(`unrecovered: ${unresolved.join(", ")}\n`);
    return 1;
  }
  return 0;
}

const USAGE = `usage: claude_session_payloads.py [-h] --manifest MANIFEST [--project PROJECT]
                                  [--session SESSION]
                                  [--since-minutes SINCE_MINUTES]
                                  [--raw-dir RAW_DIR]
                                  [--transcripts-dir TRANSCRIPTS_DIR]
                                  [--normalize] [--vault VAULT]`;

const HELP = `${USAGE}

Recover Teams transcript payloads that Claude Code fetched, from its on-disk session artifacts.

This is the OpenCode half of scribe Source A. OpenCode has no Microsoft 365
connector, so the fetch is delegated to the \`ask-claude\` subagent. That subagent
cannot write files, so the payload it read is taken from the two places Claude
Code leaves it on this Mac:

  * \`<session>.jsonl\` — every tool result, as a JSON string inside the line, so
    the payload arrives double-encoded (parse once for the envelope, again for
    the payload);
  * \`<session>/tool-results/*.txt\` — the harness writes the raw payload here when
    the result is too large to return inline (~50 KB and up).

The user-facing record is the payload's \`transcripts[0].content\` (WEBVTT), so this
script writes both the payload JSON and the WEBVTT byte-for-byte, then optionally
normalizes each one through teams_transcript.py.

Pairing is exact, not guessed: the \`meeting-transcript:///events/<token>\` token is
base64url(joinWebUrl) with the padding stripped, so a payload is matched to the
occurrence by its own joinWebUrl, and the winning URI is the one whose ?start=&end=
window overlaps the calendar slot from the manifest.

Usage:
    python3 claude_session_payloads.py --manifest manifest.json [--normalize]

The manifest is what the parent agent writes from the subagent's reply — one row
per meeting you asked for. See references/teams-opencode.md.

    [{"subject": "DLP Open Questions", "event_id": "AAkALg...",
      "start": "2026-09-30T16:30:00Z", "end": "2026-09-30T17:00:00Z"}]

options:
  -h, --help            show this help message and exit
  --manifest MANIFEST   JSON rows: subject, event_id, start, end
  --project PROJECT     Claude Code project dir (default: from the working
                        directory)
  --session SESSION     A session .jsonl, session dir, or spill file
  --since-minutes SINCE_MINUTES
                        Session files modified within this window
  --raw-dir RAW_DIR     Where the payload JSON and WEBVTT go
  --transcripts-dir TRANSCRIPTS_DIR
                        Where normalized JSON goes
  --normalize           Also run teams_transcript.py's normalizer
  --vault VAULT         Vault root, for predicting the note path
`;

export function main(argv: string[] = process.argv.slice(2)): number {
  const args = common.parseCli(
    {
      prog: "claude_session_payloads.py",
      usage: USAGE,
      help: HELP,
      options: [
        { flags: ["--manifest"], dest: "manifest", required: true },
        { flags: ["--project"], dest: "project" },
        { flags: ["--session"], dest: "session", append: true },
        { flags: ["--since-minutes"], dest: "since_minutes", type: "int", default: 120 },
        { flags: ["--raw-dir"], dest: "raw_dir", default: "~/.scribe/raw" },
        { flags: ["--transcripts-dir"], dest: "transcripts_dir", default: "~/.scribe/transcripts" },
        { flags: ["--normalize"], dest: "normalize", isFlag: true },
        { flags: ["--vault"], dest: "vault", default: DEFAULT_VAULT },
      ],
    },
    argv,
  );
  return run(args);
}

if (import.meta.main) process.exit(main());
