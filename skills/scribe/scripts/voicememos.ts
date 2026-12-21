#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as common from "./scribe_common";

export const STORE = path.join(os.homedir(), "Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings");
export const CORE_DATA_EPOCH = 978307200;
const GENERIC_TITLE_RE = /^New Recording( \d+)?$/i;

interface RawRow {
  id: string | null;
  date: number | null;
  duration: number | null;
  label: string | null;
  path: string | null;
  evicted: boolean;
}

export interface Memo {
  id: string | null;
  start: string | null;
  duration_s: common.PyFloat;
  title: string | null;
  audio: string | null;
  local: boolean;
  evicted: boolean;
}

export const coreDataToIso = (seconds: number): string =>
  common.formatUtcZ(new Date(Math.floor((seconds + CORE_DATA_EPOCH) * 1000)));

export function readRows(db: string): RawRow[] {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "scribe-vm-"));
  const dbName = path.basename(db);
  const copy = path.join(tmp, dbName);
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = db + suffix;
      if (existsSync(src)) copyFileSync(src, copy + suffix);
    }
    const con = new Database(copy, { readonly: true });
    try {
      const rows = con
        .query("SELECT ZUNIQUEID, ZDATE, ZDURATION, ZCUSTOMLABEL, ZPATH, ZEVICTIONDATE FROM ZCLOUDRECORDING ORDER BY ZDATE")
        .all() as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        id: (r.ZUNIQUEID as string | null) ?? null,
        date: typeof r.ZDATE === "number" ? r.ZDATE : null,
        duration: typeof r.ZDURATION === "number" ? r.ZDURATION : null,
        label: (r.ZCUSTOMLABEL as string | null) ?? null,
        path: (r.ZPATH as string | null) ?? null,
        evicted: r.ZEVICTIONDATE !== null && r.ZEVICTIONDATE !== undefined,
      }));
    } finally {
      con.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function toMemo(row: RawRow, store: string): Memo {
  const audio = row.path ? path.join(store, row.path) : null;
  const label = (row.label ?? "").trim();
  return {
    id: row.id,
    start: row.date !== null && row.date !== undefined ? coreDataToIso(row.date) : null,
    duration_s: common.pyFloat(common.pyRoundTo(row.duration || 0, 1)),
    title: !label || GENERIC_TITLE_RE.test(label) ? null : label,
    audio,
    local: Boolean(audio && existsSync(audio)),
    evicted: row.evicted,
  };
}

export function select(memos: Memo[], since: string | null, minSeconds: number): Memo[] {
  return memos.filter((memo) => {
    if (!memo.id || !memo.start) return false;
    if (since && memo.start.slice(0, 10) < since) return false;
    return memo.duration_s.value >= minSeconds;
  });
}

const ROOT_USAGE = "usage: voicememos.py [-h] {list} ...";
const ROOT_HELP = `${ROOT_USAGE}

List Apple Voice Memos recordings on this Mac, read-only.

Voice Memos keeps its index in a Core Data SQLite file in WAL mode, open while the app runs.
This script copies the database and its -wal/-shm sidecars to a temp folder and reads the
copy, so it never takes a lock on, or writes to, the live store. Audio files are read in
place by the caller; nothing here copies, moves, or deletes a recording.

Usage:
  voicememos.py list [--since YYYY-MM-DD] [--min-seconds N] [--json]
Exit codes: 0 ok, 3 the store is missing or unreadable (Voice Memos never opened, or the
terminal lacks Full Disk Access).

positional arguments:
  {list}

options:
  -h, --help  show this help message and exit
`;

const LIST_USAGE = `usage: voicememos.py list [-h] [--since SINCE] [--min-seconds MIN_SECONDS]
                          [--json]`;
const LIST_HELP = `${LIST_USAGE}

options:
  -h, --help            show this help message and exit
  --since SINCE
  --min-seconds MIN_SECONDS
  --json
`;

export function main(argv: string[] = process.argv.slice(2), store: string = STORE): number {
  const first = argv[0];
  if (!first) {
    process.stderr.write(`${ROOT_USAGE}\nvoicememos.py: error: the following arguments are required: cmd\n`);
    return 2;
  }
  if (first === "-h" || first === "--help") {
    process.stdout.write(ROOT_HELP);
    return 0;
  }
  if (first !== "list") {
    process.stderr.write(`${ROOT_USAGE}\nvoicememos.py: error: argument cmd: invalid choice: '${first}' (choose from 'list')\n`);
    return 2;
  }
  const args = common.parseCli(
    {
      prog: "voicememos.py list",
      usage: LIST_USAGE,
      help: LIST_HELP,
      options: [
        { flags: ["--since"], dest: "since", type: "date" },
        { flags: ["--min-seconds"], dest: "min_seconds", type: "float", default: 30 },
        { flags: ["--json"], dest: "json", isFlag: true },
      ],
    },
    argv.slice(1),
  );
  const db = path.join(store, "CloudRecordings.db");
  let memos: Memo[];
  try {
    memos = readRows(db).map((r) => toMemo(r, store));
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    process.stderr.write(
      `Voice Memos store unreadable at ${db}: ${msg}. Open Voice Memos once, and give the terminal Full Disk Access if macOS blocks it.\n`,
    );
    return 3;
  }
  memos = select(memos, args.since as string | null, args.min_seconds as number);
  if (args.json) {
    process.stdout.write(common.pyJsonDumps(memos, { indent: 2, ensureAscii: true }) + "\n");
  } else {
    for (const m of memos) {
      const flag = m.local ? "" : "  (not on this Mac yet: open it in Voice Memos to download)";
      const dur = String(common.pyRound(m.duration_s.value)).padStart(7, " ");
      process.stdout.write(`${m.start}  ${dur}s  ${m.title ?? "-"}  ${m.id}${flag}\n`);
    }
  }
  return 0;
}

if (import.meta.main) process.exit(main());
