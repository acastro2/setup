#!/usr/bin/env bun
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

export const NOW_CAP = 7;
export const NOW_DAYS = 7;
export const STALE_WORKING_DAYS = 3;
export const DIRECTIONS = ["mine", "waiting"] as const;
export const SOURCE_SCHEMES = ["http://", "https://", "vault://", "obsidian://"] as const;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROG = path.basename(process.argv[1] || "desk.ts");

export class DeskError extends Error {}
export interface PromiseItem {
  id: number; who: string; what: string; due: string | null; source_url: string;
  kind: string; direction?: string; created: string; status: string;
  closed_on: string | null; evidence: string | null; pinged_on: string | null;
}
export interface DeskState { cursors: Record<string, string | number>; canvas_id: string | null }

const isoDate = (s: string): number => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`Invalid isoformat string: '${s}'`);
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) throw new Error(`Invalid isoformat string: '${s}'`);
  return Math.floor(dt.getTime() / 86400000);
};
const dayStr = (dn: number): string => new Date(dn * 86400000).toISOString().slice(0, 10);
const fmtDay = (dn: number): string => { const d = new Date(dn * 86400000); return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`; };
const todayLocal = (): number => { const d = new Date(); return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000); };
const eq = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => eq(v, (b as unknown[])[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
const readJson = <T>(p: string, fallback: T): T => {
  if (!existsSync(p)) return fallback;
  try { return JSON.parse(readFileSync(p, "utf8")) as T; }
  catch (e) { throw new DeskError(`${p} is not valid JSON: ${(e as Error).message}; fix it by hand`); }
};
const writeJson = (p: string, data: unknown): void => {
  const dir = path.dirname(p);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${Math.random().toString(36).slice(2, 10)}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, JSON.stringify(data, null, 2) + "\n", undefined, "utf8");
    closeSync(fd); fd = undefined;
    renameSync(tmp, p);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  if (!eq(readJson(p, null), data)) throw new DeskError(`${p} did not read back as written; do not trust this run`);
};
const parseIsoOrder = (v: string): ["int", bigint] | ["time", bigint] => {
  if (/^\d+$/.test(v)) return ["int", BigInt(v)];
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(v);
  if (!m) throw new DeskError(`cursor '${v}' is neither an integer nor an ISO time`);
  const [y, mo, d, hh, mi, ss] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || hh > 23 || mi > 59 || ss > 59)
    throw new DeskError(`cursor '${v}' is neither an integer nor an ISO time`);
  if (!m[8]) throw new DeskError(`cursor '${v}' has no time zone; a bare local time is ambiguous`);
  const us = BigInt((m[7] ?? "").padEnd(6, "0"));
  let off = 0;
  if (m[8] !== "Z") {
    const raw = m[8].replace(":", "");
    const oh = +raw.slice(1, 3), om = +raw.slice(3, 5);
    if (oh > 23 || om > 59) throw new DeskError(`cursor '${v}' is neither an integer nor an ISO time`);
    off = (raw[0] === "-" ? -1 : 1) * (oh * 3600 + om * 60);
  }
  return ["time", BigInt(dt.getTime()) * 1000n + us - BigInt(off) * 1000000n];
};
export const setCursor = (statePath: string, source: string, value: string): DeskState => {
  const state = readJson<DeskState>(statePath, { cursors: {}, canvas_id: null });
  const old = Object.hasOwn(state.cursors, source) ? state.cursors[source] : undefined;
  if (old !== undefined) {
    const a = parseIsoOrder(String(old)), b = parseIsoOrder(value);
    if (a[0] !== b[0]) throw new DeskError(`cursor ${source}: '${value}' is a different kind than the stored '${old}'`);
    if (b[1] < a[1]) throw new DeskError(`cursor ${source}: '${value}' is older than the stored '${old}'; a cursor never moves back`);
  } else parseIsoOrder(value);
  state.cursors[source] = value;
  writeJson(statePath, state);
  return state;
};
export const setCanvas = (statePath: string, canvasId: string): DeskState => {
  const state = readJson<DeskState>(statePath, { cursors: {}, canvas_id: null });
  state.canvas_id = canvasId;
  writeJson(statePath, state);
  return state;
};
const dirOf = (item: PromiseItem): string => item.direction ?? "mine";
const workingDays = (start: number, end: number): number => {
  if (end <= start) return 0;
  let days = 0;
  for (let c = start + 1; c <= end; c++) { const wd = new Date(c * 86400000).getUTCDay(); if (wd >= 1 && wd <= 5) days++; }
  return days;
};
export const add = (p: string, who: string, what: string, sourceUrl: string, kind: string, due: string | null, today: number, direction = "mine"): PromiseItem => {
  if (!(DIRECTIONS as readonly string[]).includes(direction)) throw new DeskError(`direction must be one of ${DIRECTIONS.join(", ")}, got '${direction}'`);
  if (!SOURCE_SCHEMES.some((s) => sourceUrl.startsWith(s))) throw new DeskError("a promise needs a source link starting with http://, https://, vault://, or obsidian://");
  if (due) isoDate(due);
  const items = readJson<PromiseItem[]>(p, []);
  const existing = items.find((i) => i.source_url === sourceUrl);
  if (existing) return existing;
  const item: PromiseItem = {
    id: items.reduce((m, i) => (i.id > m ? i.id : m), 0) + 1,
    who, what, due, source_url: sourceUrl, kind, direction, created: dayStr(today),
    status: "open", closed_on: null, evidence: null, pinged_on: null,
  };
  items.push(item); writeJson(p, items); return item;
};
export const close = (p: string, pid: number, evidence: string, dropped: boolean, today: number): PromiseItem => {
  if (!evidence.trim()) throw new DeskError("closing a promise needs the evidence: the reply, PR, ticket move, or Alex's word");
  const items = readJson<PromiseItem[]>(p, []);
  const item = items.find((i) => i.id === pid);
  if (!item) throw new DeskError(`no promise ${pid}`);
  if (item.status !== "open") throw new DeskError(`promise ${pid} is already ${item.status}`);
  item.status = dropped ? "dropped" : "done"; item.closed_on = dayStr(today); item.evidence = evidence;
  writeJson(p, items); return item;
};
const sortKey = (a: PromiseItem, b: PromiseItem): number => {
  const an = a.due === null ? 1 : 0, bn = b.due === null ? 1 : 0;
  if (an !== bn) return an - bn;
  const ad = a.due ?? "", bd = b.due ?? "";
  return ad < bd ? -1 : ad > bd ? 1 : a.id - b.id;
};
export const split = (items: PromiseItem[], today: number): [PromiseItem[], PromiseItem[]] => {
  const open = items.filter((i) => i.status === "open" && dirOf(i) === "mine").sort(sortKey);
  const horizon = today + NOW_DAYS;
  const now = open.filter((i) => i.due && isoDate(i.due) <= horizon).slice(0, NOW_CAP);
  const nowSet = new Set(now);
  return [now, open.filter((i) => !nowSet.has(i))];
};
export const staleWaiting = (items: PromiseItem[], today: number): PromiseItem[] =>
  items.filter((i) => i.status === "open" && dirOf(i) === "waiting" && (
    Boolean(i.due && isoDate(i.due) < today) || workingDays(isoDate(i.created), today) >= STALE_WORKING_DAYS
  ));
const fmtLine = (item: PromiseItem, today: number, stale = false): string => {
  let due = "", overdue = false;
  if (item.due) {
    const d = isoDate(item.due); overdue = d < today;
    due = overdue ? " · **overdue**" : d === today ? " · **today**" : ` · due ${fmtDay(d)}`;
  }
  if (stale && !overdue) due += " · **stale**";
  return `- [ ] ${item.what} — *${item.who}*${due} · [source](${item.source_url})`;
};
export const canvas = (items: PromiseItem[], today: number): string => {
  const [now, later] = split(items, today);
  const waiting = items.filter((i) => i.status === "open" && dirOf(i) === "waiting").sort(sortKey);
  const staleIds = new Set(staleWaiting(items, today).map((i) => i.id));
  const weekAgo = today - 7;
  const done = items.filter((i) => i.status === "done" && i.closed_on && isoDate(i.closed_on) >= weekAgo);
  const parts = [`Updated ${fmtDay(today)}. Only promises: someone asked you, or you promised someone.`, "", `# Now (${now.length})`];
  parts.push(...(now.length ? now.map((i) => fmtLine(i, today)) : ["Nothing due this week."]));
  parts.push("", `# Later (${later.length})`);
  parts.push(...(later.length ? later.map((i) => fmtLine(i, today)) : ["Nothing."]));
  if (waiting.length) parts.push("", `# Waiting on (${waiting.length})`, ...waiting.map((i) => fmtLine(i, today, staleIds.has(i.id))));
  if (done.length) parts.push("", `# Done this week (${done.length})`, ...done.slice(-5).map((i) => `- [x] ${i.what} — *${i.who}*`));
  return parts.join("\n") + "\n";
};
export const dueNow = (p: string, today: number, mark: boolean): PromiseItem[] => {
  const items = readJson<PromiseItem[]>(p, []);
  const ts = dayStr(today);
  const hits = items.filter((i) => i.status === "open" && i.due && isoDate(i.due) <= today && i.pinged_on !== ts);
  if (mark && hits.length) { for (const i of hits) i.pinged_on = ts; writeJson(p, items); }
  return hits;
};

const TOP_USAGE = `usage: ${PROG} [-h] --dir DIR [--today TODAY]\n${" ".repeat(7 + PROG.length + 1)}{show,cursor,canvas-id,add,close,canvas,list,stale,due} ...`;
const TOP_HELP = `${TOP_USAGE}\n\ndesk state and promises\n\npositional arguments:\n  {show,cursor,canvas-id,add,close,canvas,list,stale,due}\n\noptions:\n  -h, --help            show this help message and exit\n  --dir DIR             <vault>/Desk\n  --today TODAY         YYYY-MM-DD, for a re-run\n`;
const SUBS = new Set(["show", "cursor", "canvas-id", "add", "close", "canvas", "list", "stale", "due"]);
const die = (msg: string, usage = TOP_USAGE, sub?: string): never => { process.stderr.write(`${usage}\n${PROG}${sub ? ` --dir DIR ${sub}` : ""}: error: ${msg}\n`); process.exit(2); };
const subUsage = (cmd: string): string => {
  const p = `${PROG} --dir DIR ${cmd}`, pad = " ".repeat(8 + p.length);
  const map: Record<string, string> = {
    show: `usage: ${p} [-h]`, cursor: `usage: ${p} [-h] source value`, "canvas-id": `usage: ${p} [-h] canvas_id`,
    add: `usage: ${p} [-h] --who WHO --what WHAT\n${pad}--source-url SOURCE_URL --kind KIND [--due DUE]\n${pad}[--direction {mine,waiting}]`,
    close: `usage: ${p} [-h] --evidence EVIDENCE [--dropped] id`, canvas: `usage: ${p} [-h]`,
    list: `usage: ${p} [-h] [--direction {mine,waiting}]`, stale: `usage: ${p} [-h]`, due: `usage: ${p} [-h] [--mark]`,
  };
  return map[cmd]!;
};
const subHelp = (cmd: string): string => ({
  show: `usage: ${PROG} show [-h]\n\noptions:\n  -h, --help  show this help message and exit\n`,
  cursor: `usage: ${PROG} cursor [-h] source value\n\npositional arguments:\n  source\n  value\n\noptions:\n  -h, --help  show this help message and exit\n`,
  "canvas-id": `usage: ${PROG} canvas-id [-h] canvas_id\n\npositional arguments:\n  canvas_id\n\noptions:\n  -h, --help  show this help message and exit\n`,
  add: `usage: ${PROG} add [-h] --who WHO --what WHAT --source-url SOURCE_URL --kind KIND\n${" ".repeat(12 + PROG.length)}[--due DUE] [--direction {mine,waiting}]\n\noptions:\n  -h, --help            show this help message and exit\n  --who WHO\n  --what WHAT\n  --source-url SOURCE_URL\n  --kind KIND\n  --due DUE\n  --direction {mine,waiting}\n`,
  close: `usage: ${PROG} close [-h] --evidence EVIDENCE [--dropped] id\n\npositional arguments:\n  id\n\noptions:\n  -h, --help           show this help message and exit\n  --evidence EVIDENCE\n  --dropped\n`,
  canvas: `usage: ${PROG} canvas [-h]\n\noptions:\n  -h, --help  show this help message and exit\n`,
  list: `usage: ${PROG} list [-h] [--direction {mine,waiting}]\n\noptions:\n  -h, --help            show this help message and exit\n  --direction {mine,waiting}\n`,
  stale: `usage: ${PROG} stale [-h]\n\noptions:\n  -h, --help  show this help message and exit\n`,
  due: `usage: ${PROG} due [-h] [--mark]\n\noptions:\n  -h, --help  show this help message and exit\n  --mark\n`,
}[cmd]!);

function takeVal(argv: string[], i: number, flag: string, usage: string, sub?: string): [string, number] {
  const tok = argv[i]!;
  if (tok.includes("=")) return [tok.slice(tok.indexOf("=") + 1), i];
  if (i + 1 >= argv.length) die(`argument ${flag}: expected one argument`, usage, sub);
  return [argv[i + 1]!, i + 1];
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let dir: string | undefined, todayArg: string | undefined, cmd: string | undefined, i = 0;
  const topUnknown: string[] = [];
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(TOP_HELP); return 0; }
    if (a === "--dir" || a.startsWith("--dir=")) [dir, i] = takeVal(argv, i, "--dir", TOP_USAGE);
    else if (a === "--today" || a.startsWith("--today=")) [todayArg, i] = takeVal(argv, i, "--today", TOP_USAGE);
    else if (a.startsWith("-")) topUnknown.push(a);
    else { if (!SUBS.has(a)) die(`argument cmd: invalid choice: '${a}' (choose from show, cursor, canvas-id, add, close, canvas, list, stale, due)`); cmd = a; i++; break; }
    i++;
  }
  const rest = argv.slice(i);
  if (cmd && (rest.includes("-h") || rest.includes("--help"))) { process.stdout.write(subHelp(cmd)); return 0; }
  const missing: string[] = [];
  if (dir === undefined) missing.push("--dir");
  if (!cmd) missing.push("cmd");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (topUnknown.length) die(`unrecognized arguments: ${topUnknown.join(" ")}`);
  const u = subUsage(cmd!), opts: Record<string, string | boolean> = {}, pos: string[] = [];
  const valFlags: Record<string, Set<string>> = { add: new Set(["--who", "--what", "--source-url", "--kind", "--due", "--direction"]), close: new Set(["--evidence"]), list: new Set(["--direction"]) };
  const boolFlags: Record<string, Set<string>> = { close: new Set(["--dropped"]), due: new Set(["--mark"]) };
  for (let j = 0; j < rest.length; j++) {
    const t = rest[j]!;
    if (t === "--") { pos.push(...rest.slice(j + 1)); break; }
    const key = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
    if (valFlags[cmd!]?.has(key)) { const [v, nj] = takeVal(rest, j, key, u, cmd); opts[key] = v; j = nj; }
    else if (boolFlags[cmd!]?.has(t)) opts[t] = true;
    else if (t.startsWith("-") && t !== "-") die(`unrecognized arguments: ${t}`, u, cmd);
    else pos.push(t);
  }
  if ((cmd === "list" || cmd === "add") && opts["--direction"] !== undefined && !(DIRECTIONS as readonly string[]).includes(String(opts["--direction"])))
    die(`argument --direction: invalid choice: '${opts["--direction"]}' (choose from 'mine', 'waiting')`, u, cmd);
  const statePath = path.join(dir!, "state.json"), promisesPath = path.join(dir!, "promises.json");
  const today = todayArg !== undefined ? isoDate(todayArg) : todayLocal();
  const noExtra = (n = 0) => { if (pos.length > n) die(`unrecognized arguments: ${pos.slice(n).join(" ")}`, u, cmd); };
  try {
    let out: unknown;
    if (cmd === "show") { noExtra(); out = { state: readJson<DeskState>(statePath, { cursors: {}, canvas_id: null }), open: readJson<PromiseItem[]>(promisesPath, []).filter((x) => x.status === "open").length }; }
    else if (cmd === "cursor") { if (pos.length < 2) die(`the following arguments are required: ${pos.length ? "value" : "source, value"}`, u, cmd); noExtra(2); out = setCursor(statePath, pos[0]!, pos[1]!); }
    else if (cmd === "canvas-id") { if (pos.length < 1) die("the following arguments are required: canvas_id", u, cmd); noExtra(1); out = setCanvas(statePath, pos[0]!); }
    else if (cmd === "add") {
      noExtra();
      const req = ["--who", "--what", "--source-url", "--kind"].filter((f) => opts[f] === undefined);
      if (req.length) die(`the following arguments are required: ${req.join(", ")}`, u, cmd);
      out = add(promisesPath, String(opts["--who"]), String(opts["--what"]), String(opts["--source-url"]), String(opts["--kind"]), opts["--due"] !== undefined ? String(opts["--due"]) : null, today, opts["--direction"] !== undefined ? String(opts["--direction"]) : "mine");
    } else if (cmd === "close") {
      const req = [...(pos.length < 1 ? ["id"] : []), ...(opts["--evidence"] === undefined ? ["--evidence"] : [])];
      if (req.length) die(`the following arguments are required: ${req.join(", ")}`, u, cmd);
      noExtra(1);
      if (!/^[+-]?\d+$/.test(pos[0]!)) die(`argument id: invalid int value: '${pos[0]}'`, u, cmd);
      out = close(promisesPath, parseInt(pos[0]!, 10), String(opts["--evidence"]), Boolean(opts["--dropped"]), today);
    } else if (cmd === "canvas") { noExtra(); process.stdout.write(canvas(readJson<PromiseItem[]>(promisesPath, []), today)); return 0; }
    else if (cmd === "list") { noExtra(); const d = opts["--direction"] as string | undefined; out = readJson<PromiseItem[]>(promisesPath, []).filter((x) => x.status === "open" && (d === undefined || dirOf(x) === d)); }
    else if (cmd === "stale") { noExtra(); out = staleWaiting(readJson<PromiseItem[]>(promisesPath, []), today); }
    else { noExtra(); out = dueNow(promisesPath, today, Boolean(opts["--mark"])); }
    process.stdout.write(JSON.stringify(out, null, 2) + "\n"); return 0;
  } catch (e) { if (e instanceof DeskError) { process.stderr.write(`DESK FAILED: ${e.message}\n`); return 1; } throw e; }
}

if (import.meta.main) process.exit(main());
