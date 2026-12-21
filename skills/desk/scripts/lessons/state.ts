#!/usr/bin/env bun
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export class StateError extends Error {}
const DEFAULTS = { last_run: null as string | null, watermark: null as string | null, scribe_seen: [] as string[] };
const PROG = path.basename(process.argv[1] || "state.ts");

const escapeAscii = (s: string): string => s.replace(/[^\x00-\x7f]/g, (ch) => {
  const c = ch.charCodeAt(0);
  return `\\u${c.toString(16).padStart(4, "0")}`;
});
const pyJson = (v: unknown): string => escapeAscii(JSON.stringify(v, null, 2));
const eq = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => eq(x, (b as unknown[])[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
const pyRepr = (v: unknown): string => typeof v === "string" ? (v.includes("'") && !v.includes('"') ? `"${v}"` : `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`) : String(v);
const pyType = (v: unknown): string => v === null ? "NoneType" : Array.isArray(v) ? "list" : typeof v === "string" ? "str" : typeof v === "boolean" ? "bool" : typeof v === "number" ? (Number.isInteger(v) ? "int" : "float") : "dict";

export function load(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return { ...DEFAULTS, scribe_seen: [] };
  let data: unknown;
  try { data = JSON.parse(readFileSync(filePath, "utf8")); }
  catch (e) { throw new StateError(`${filePath} is not readable JSON: ${(e as Error).message}`); }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new StateError(`${filePath} must hold an object, got ${pyType(data)}`);
  const state: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  if (!Object.hasOwn(state, "last_run")) state.last_run = null;
  if (!Object.hasOwn(state, "watermark")) state.watermark = null;
  if (!Object.hasOwn(state, "scribe_seen")) state.scribe_seen = [];
  if (!Array.isArray(state.scribe_seen)) throw new StateError(`${filePath} has a non-list scribe_seen`);
  return state;
}

interface ParsedWhen { epochUs: bigint; hour: number; minute: number; second: number }
function parseWhen(value: unknown, field: string): ParsedWhen {
  if (typeof value !== "string" || !value.trim())
    throw new StateError(`${field} must be an ISO-8601 timestamp with a time, got ${pyRepr(value)}`);
  if (!value.includes("T") && !value.includes(" "))
    throw new StateError(`${field} ${pyRepr(value)} is a date without a time; use the real session start`);
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (!m) throw new StateError(`${field} is not ISO-8601: ${pyRepr(value)}`);
  const [y, mo, d, hh, mi, ss] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)];
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || hh > 23 || mi > 59 || ss > 59)
    throw new StateError(`${field} is not ISO-8601: ${pyRepr(value)}`);
  if (!m[8]) throw new StateError(`${field} needs a timezone, got ${pyRepr(value)}`);
  let off = 0;
  if (m[8] !== "Z") {
    const raw = m[8].replace(":", "");
    const oh = +raw.slice(1, 3), om = +raw.slice(3, 5);
    if (oh > 23 || om > 59) throw new StateError(`${field} is not ISO-8601: ${pyRepr(value)}`);
    off = (raw[0] === "-" ? -1 : 1) * (oh * 3600 + om * 60);
  }
  const us = BigInt((m[7] ?? "").padEnd(6, "0"));
  return { epochUs: BigInt(dt.getTime()) * 1000n + us - BigInt(off) * 1000000n, hour: hh, minute: mi, second: ss };
}

function nowLocalIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? "+" : "-";
  const abs = Math.abs(offMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function checkWatermark(next: string, old: unknown): void {
  const pn = parseWhen(next, "watermark");
  if (pn.hour === 0 && pn.minute === 0 && pn.second === 0)
    throw new StateError(`watermark ${pyRepr(next)} is a rounded day boundary; use the real session start, or the next run re-sweeps that whole day`);
  if (old) {
    const po = parseWhen(old, "stored watermark");
    if (pn.epochUs < po.epochUs)
      throw new StateError(`watermark ${pyRepr(next)} is older than the stored ${pyRepr(old)}; a run never moves it back`);
  }
  const aheadUs = pn.epochUs - BigInt(Date.now()) * 1000n;
  const dayUs = 86400000000n;
  if (aheadUs > dayUs) {
    const days = aheadUs / dayUs;
    throw new StateError(`watermark ${pyRepr(next)} is ${days} day(s) ahead of the clock; a date typo here skips every sweep until that date, so check it`);
  }
}

function writeAtomic(filePath: string, state: Record<string, unknown>): void {
  const parent = path.dirname(filePath);
  if (!existsSync(parent) || !statSync(parent).isDirectory())
    throw new StateError(`${parent} does not exist; check the vault path, or create the Bard folder first`);
  const tmp = path.join(parent, `${path.basename(filePath)}.tmp`);
  try {
    writeFileSync(tmp, pyJson(state) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw new StateError(`could not write ${filePath}: ${(e as Error).message}; the previous file is unchanged`);
  }
}

export function recordRun(filePath: string, watermark: string, seenList: string[] = [], now: string | null = null, gatherSeen: string[] = [], shippedSeq: number | null = null): Record<string, unknown> {
  const state = load(filePath);
  checkWatermark(watermark, state.watermark);
  const storedGather = Object.hasOwn(state, "gather_seen") ? state.gather_seen : [];
  if (!Array.isArray(storedGather) || !storedGather.every((x) => typeof x === "string"))
    throw new StateError(`${filePath} has a gather_seen that is not a list of strings; fix it by hand`);
  const storedSeq = Object.hasOwn(state, "shipped_seq") ? Number(state.shipped_seq) : 0;
  if (shippedSeq !== null && shippedSeq < storedSeq)
    throw new StateError(`shipped_seq ${shippedSeq} is older than the stored ${storedSeq}`);
  const merged = [...(state.scribe_seen as string[])];
  for (const n of seenList) if (!merged.includes(n)) merged.push(n);
  const stamp = now || nowLocalIso();
  parseWhen(stamp, "last_run");
  const updated: Record<string, unknown> = { ...state, last_run: stamp, watermark, scribe_seen: merged };
  if (gatherSeen.length) {
    const grown = [...storedGather];
    const known = new Set(grown);
    for (const item of gatherSeen) if (!known.has(item)) { grown.push(item); known.add(item); }
    updated.gather_seen = grown;
  }
  if (shippedSeq !== null) updated.shipped_seq = shippedSeq;
  writeAtomic(filePath, updated);
  if (!eq(load(filePath), updated)) throw new StateError(`${filePath} did not read back as written; do not trust this run`);
  return updated;
}

const TOP_USAGE = `usage: ${PROG} [-h] {show,record} ...`;
const TOP_HELP = `${TOP_USAGE}\n\nRead or update Bard's state file.\n\npositional arguments:\n  {show,record}\n    show         print the state as JSON\n    record       record one sweep\n\noptions:\n  -h, --help     show this help message and exit\n`;
const SHOW_HELP = `usage: ${PROG} show [-h] path\n\npositional arguments:\n  path\n\noptions:\n  -h, --help  show this help message and exit\n`;
const RECORD_USAGE = `usage: ${PROG} record [-h] --watermark WATERMARK [--seen SEEN] [--now NOW]\n${" ".repeat(7 + PROG.length + 8)}[--gather-seen GATHER_SEEN] [--shipped-seq SHIPPED_SEQ]\n${" ".repeat(7 + PROG.length + 8)}path`;
const RECORD_HELP = `${RECORD_USAGE}\n\npositional arguments:\n  path\n\noptions:\n  -h, --help            show this help message and exit\n  --watermark WATERMARK\n  --seen SEEN           repeat per note swept\n  --now NOW             override last_run, for a re-run\n  --gather-seen GATHER_SEEN\n                        repeat per ~/.gather raw file swept\n  --shipped-seq SHIPPED_SEQ\n                        seq of the newest harness wrap_up row read this sweep\n`;
const die = (msg: string, usage = TOP_USAGE): never => { process.stderr.write(`${usage}\n${PROG}: error: ${msg}\n`); process.exit(2); };

export function main(argv: string[] = process.argv.slice(2)): number {
  if (!argv.length) die("the following arguments are required: command");
  const cmd = argv[0]!;
  if (cmd === "-h" || cmd === "--help") { process.stdout.write(TOP_HELP); return 0; }
  if (cmd.startsWith("-")) die("the following arguments are required: command");
  if (cmd !== "show" && cmd !== "record") die(`argument command: invalid choice: '${cmd}' (choose from show, record)`);
  const rest = argv.slice(1);
  if (rest.includes("-h") || rest.includes("--help")) { process.stdout.write(cmd === "show" ? SHOW_HELP : RECORD_HELP); return 0; }
  const u = cmd === "show" ? `usage: ${PROG} show [-h] path` : RECORD_USAGE;
  const pos: string[] = [], seenList: string[] = [], gatherSeen: string[] = [];
  let watermark: string | undefined, now: string | null = null, shippedSeq: number | null = null;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === "--") { pos.push(...rest.slice(i + 1)); break; }
    const key = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
    const take = (): string => {
      if (t.includes("=")) return t.slice(t.indexOf("=") + 1);
      if (i + 1 >= rest.length) die(`argument ${key}: expected one argument`, u);
      return rest[++i]!;
    };
    if (cmd === "record" && key === "--watermark") watermark = take();
    else if (cmd === "record" && key === "--seen") seenList.push(take());
    else if (cmd === "record" && key === "--now") now = take();
    else if (cmd === "record" && key === "--gather-seen") gatherSeen.push(take());
    else if (cmd === "record" && key === "--shipped-seq") {
      const v = take();
      if (!/^[+-]?\d+$/.test(v)) die(`argument --shipped-seq: invalid int value: '${v}'`, u);
      shippedSeq = parseInt(v, 10);
    } else if (t.startsWith("-") && t !== "-") die(`unrecognized arguments: ${t}`, u);
    else pos.push(t);
  }
  const missing: string[] = [];
  if (!pos.length) missing.push("path");
  if (cmd === "record" && watermark === undefined) missing.push("--watermark");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`, u);
  if (pos.length > 1) die(`unrecognized arguments: ${pos.slice(1).join(" ")}`, u);
  try {
    const out = cmd === "show" ? load(pos[0]!) : recordRun(pos[0]!, watermark!, seenList, now, gatherSeen, shippedSeq);
    process.stdout.write(pyJson(out) + "\n");
    return 0;
  } catch (e) {
    if (e instanceof StateError) { process.stderr.write(`STATE FAILED: ${e.message}\n`); return 1; }
    throw e;
  }
}

if (import.meta.main) process.exit(main());
