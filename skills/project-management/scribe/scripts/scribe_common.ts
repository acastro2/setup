import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCHEMA_VERSION = "scribe.transcript/1";
export const UNTITLED = "Untitled meeting";

const FILLER_RE = /(?<![\p{L}\p{N}_])(?:um|uh|uhm|hmm|erm)(?![\p{L}\p{N}_])/giu;
const DUP_WORD_RE = /(?<![\p{L}\p{N}_])([\p{L}\p{N}_]+)(?:\s+\1(?![\p{L}\p{N}_]))+/giu;
const WS_RE = /\s+/gu;
const FORBIDDEN_FILE_RE = /[\/\\:\*\?"<>\|]/g;
const LINE_SPLIT_RE = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const WORD_START_RE = /^[\p{L}\p{N}_]/u;
const WORD_END_RE = /[\p{L}\p{N}_]$/u;
const FLOAT_SRC_RE = /[.eE]/;
const INT_STR_RE = /^[+-]?\d+$/;

export class PyFloat {
  constructor(public readonly value: number) {}
}

export const pyFloat = (n: number): PyFloat => new PyFloat(n);
export const numVal = (v: unknown): number => (v instanceof PyFloat ? v.value : Number(v));

export function pyFloatStr(n: number): string {
  if (Number.isNaN(n)) return "NaN";
  if (!Number.isFinite(n)) return n < 0 ? "-Infinity" : "Infinity";
  if (Object.is(n, -0)) return "-0.0";
  if (n === 0) return "0.0";
  const abs = Math.abs(n);
  if (abs >= 1e16 || (abs > 0 && abs < 1e-4)) {
    return n.toExponential().replace(/e([+-])(\d)$/, "e$10$2");
  }
  return Number.isInteger(n) ? `${n}.0` : String(n);
}

export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v instanceof PyFloat) return pyFloatStr(v.value);
  return String(v);
}

function roundExact(n: number, digits: number): number {
  if (!Number.isFinite(n) || n === 0) return n;
  const neg = n < 0;
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setFloat64(0, Math.abs(n), false);
  const bits = dv.getBigUint64(0, false);
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  let mant = rawExp === 0 ? frac : (1n << 52n) | frac;
  let exp2 = rawExp === 0 ? -1074 : rawExp - 1023 - 52;
  let num = mant;
  let den = 1n;
  if (exp2 >= 0) num <<= BigInt(exp2);
  else den <<= BigInt(-exp2);
  const scale = 10n ** BigInt(Math.abs(digits));
  if (digits >= 0) num *= scale;
  else den *= scale;
  let q = num / den;
  const rem = num % den;
  const twice = rem * 2n;
  if (twice > den || (twice === den && (q & 1n) === 1n)) q += 1n;
  const out = digits >= 0 ? Number(q) / Number(scale) : Number(q * scale);
  return neg ? (out === 0 ? -0 : -out) : out;
}

export const pyRound = (n: number): number => roundExact(n, 0);
export const pyRoundTo = (n: number, digits: number): number => roundExact(n, digits);

export const pyDivMod = (a: number, b: number): [number, number] => {
  const q = Math.floor(a / b);
  return [q, a - q * b];
};

export function pySplitlines(text: string): string[] {
  if (!text) return [];
  const parts = text.split(LINE_SPLIT_RE);
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export function expandUser(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function pyCmp(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  while (true) {
    const an = ai.next();
    const bn = bi.next();
    if (an.done && bn.done) return 0;
    if (an.done) return -1;
    if (bn.done) return 1;
    const ac = an.value.codePointAt(0)!;
    const bc = bn.value.codePointAt(0)!;
    if (ac !== bc) return ac - bc;
  }
}

export function pyJsonParse(text: string): unknown {
  return JSON.parse(text, (_k, v, ctx?: { source?: string }) => {
    if (typeof v === "number" && ctx?.source && FLOAT_SRC_RE.test(ctx.source)) return new PyFloat(v);
    return v;
  });
}

function escapeJsonStr(s: string, ensureAscii: boolean): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20 || (ensureAscii && c > 0x7f)) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += s[i];
  }
  return out + '"';
}

export function pyJsonDumps(val: unknown, opts: { indent?: number | null; ensureAscii?: boolean } = {}): string {
  const indent = opts.indent === undefined ? null : opts.indent;
  const ensureAscii = opts.ensureAscii ?? true;
  const itemSep = indent !== null ? "," : ", ";
  const pad = (lvl: number) => (indent !== null ? " ".repeat(indent * lvl) : "");
  const ser = (v: unknown, lvl: number): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (v instanceof PyFloat) return pyFloatStr(v.value);
    if (typeof v === "number") return Number.isNaN(v) ? "NaN" : !Number.isFinite(v) ? (v < 0 ? "-Infinity" : "Infinity") : String(v);
    if (typeof v === "string") return escapeJsonStr(v, ensureAscii);
    if (Array.isArray(v)) {
      if (v.length === 0) return "[]";
      if (indent === null) return "[" + v.map((x) => ser(x, lvl)).join(itemSep) + "]";
      return "[\n" + v.map((x) => pad(lvl + 1) + ser(x, lvl + 1)).join(itemSep + "\n") + "\n" + pad(lvl) + "]";
    }
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    if (indent === null) return "{" + entries.map(([k, x]) => `${escapeJsonStr(k, ensureAscii)}: ${ser(x, lvl)}`).join(itemSep) + "}";
    return "{\n" + entries.map(([k, x]) => `${pad(lvl + 1)}${escapeJsonStr(k, ensureAscii)}: ${ser(x, lvl + 1)}`).join(itemSep + "\n") + "\n" + pad(lvl) + "}";
  };
  return ser(val, 0);
}

export interface Turn {
  start: number | PyFloat;
  speaker: string | null;
  text: string;
}

export interface Transcript {
  schema: string;
  source: string;
  title?: string | null;
  start: string;
  end?: string | null;
  speakers?: string[];
  turns: Turn[];
  provenance?: Record<string, unknown>;
}

export const loadTranscript = (filePath: string): Transcript =>
  pyJsonParse(readFileSync(filePath, "utf8")) as Transcript;

export function dumpTranscript(transcript: unknown, filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, pyJsonDumps(transcript, { indent: 2, ensureAscii: false }) + "\n", "utf8");
}

export function mergeConsecutiveTurns(turns: Turn[]): Turn[] {
  const merged: Turn[] = [];
  for (const turn of turns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker !== null && prev.speaker === turn.speaker) {
      prev.text = `${prev.text} ${turn.text}`.trim();
    } else {
      merged.push({ start: turn.start, speaker: turn.speaker, text: turn.text });
    }
  }
  return merged;
}

export function loadGlossary(filePath: string | null | undefined): Array<[string, string]> {
  if (!filePath || !existsSync(filePath)) return [];
  const pairs: Array<[string, string]> = [];
  for (const line of pySplitlines(readFileSync(filePath, "utf8"))) {
    const m = line.match(/^\s*-\s*(.+?)\s*=>\s*(.+?)\s*$/);
    if (m) pairs.push([m[1], m[2]]);
  }
  return pairs;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function applyGlossary(text: string, glossary: Array<[string, string]>): [string, number] {
  let count = 0;
  for (const [wrong, right] of glossary) {
    const sb = WORD_START_RE.test(wrong) ? "(?<![\\p{L}\\p{N}_])" : "(?<=[\\p{L}\\p{N}_])";
    const eb = WORD_END_RE.test(wrong) ? "(?![\\p{L}\\p{N}_])" : "(?=[\\p{L}\\p{N}_])";
    const re = new RegExp(sb + escapeRe(wrong) + eb, "giu");
    text = text.replace(re, () => { count++; return right; });
  }
  return [text, count];
}

export const dropFillers = (text: string): string => text.replace(FILLER_RE, "");
export const collapseDuplicateWords = (text: string): string => text.replace(DUP_WORD_RE, "$1");
export const collapseWhitespace = (text: string): string => text.replace(WS_RE, " ").trim();

export function cleanText(text: string, glossary: Array<[string, string]>): [string, number] {
  let count: number;
  [text, count] = applyGlossary(text, glossary);
  return [collapseWhitespace(collapseDuplicateWords(dropFillers(text))), count];
}

export function cleanTurns(turns: Turn[], glossary: Array<[string, string]>): [Turn[], number] {
  const nonEmpty: Turn[] = [];
  let total = 0;
  for (const turn of turns) {
    const [text, count] = cleanText(turn.text, glossary);
    total += count;
    if (text) nonEmpty.push({ start: turn.start, speaker: turn.speaker, text });
  }
  return [mergeConsecutiveTurns(nonEmpty), total];
}

export function sanitizeTitleForFilename(title: string | null | undefined): string {
  if (!title) return UNTITLED;
  const cleaned = title.replace(FORBIDDEN_FILE_RE, "").replace(WS_RE, " ").trim();
  return cleaned ? cleaned.slice(0, 80).trim() : UNTITLED;
}

export function formatSecondsAsHms(seconds: number | PyFloat): string {
  const total = pyRound(numVal(seconds));
  const [hours, rem] = pyDivMod(total, 3600);
  const [minutes, secs] = pyDivMod(rem, 60);
  const pad = (n: number) => (n < 0 ? `-${String(-n).padStart(1, "0")}` : String(n).padStart(2, "0"));
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
}

export function parseIsoDate(iso: string): Date {
  const norm = iso.replace("Z", "+00:00").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?)?$/);
  if (!m) throw new Error(`Invalid isoformat string: '${iso}'`);
  const [, yr, mo, dy, hh = "00", mm = "00", ss = "00", frac = "0", tz] = m;
  const ms = Number(frac.slice(0, 3).padEnd(3, "0"));
  const y = Number(yr), moN = Number(mo), d = Number(dy), h = Number(hh), mi = Number(mm), s = Number(ss);
  const check = new Date(Date.UTC(y, moN - 1, d, h, mi, s, ms));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== moN - 1 || check.getUTCDate() !== d) {
    throw new Error(`Invalid isoformat string: '${iso}'`);
  }
  if (!tz) return new Date(y, moN - 1, d, h, mi, s, ms);
  return new Date(`${yr}-${mo}-${dy}T${hh}:${mm}:${ss}.${String(ms).padStart(3, "0")}${tz}`);
}

export function localDateAndHhmm(startIsoUtc: string, tzName = "America/Chicago"): [string, string] {
  const dt = parseIsoDate(startIsoUtc);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tzName, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(dt);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return [`${get("year")}-${get("month")}-${get("day")}`, `${get("hour")}${get("minute")}`];
}

export function formatUtcZ(dt: Date, millis = false): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const base = `${p(dt.getUTCFullYear(), 4)}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}T${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}`;
  return millis ? `${base}.${p(dt.getUTCMilliseconds(), 3)}Z` : `${base}Z`;
}

export function pyDtStr(dt: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const base = `${p(dt.getUTCFullYear(), 4)}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}:${p(dt.getUTCSeconds())}`;
  const ms = dt.getUTCMilliseconds();
  return (ms ? `${base}.${p(ms, 3)}000` : base) + "+00:00";
}

export const yamlDquote = (value: string): string => `"${pyStr(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
export const yamlFlowList = (items: string[]): string => "[" + items.map((i) => yamlDquote(i)).join(", ") + "]";

export function splitQueryFirst(uri: string): Record<string, string> {
  const qIdx = uri.indexOf("?");
  if (qIdx === -1) return {};
  const hIdx = uri.indexOf("#", qIdx);
  const raw = uri.slice(qIdx + 1, hIdx === -1 ? undefined : hIdx);
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(raw)) if (!(k in out)) out[k] = v;
  return out;
}

export interface ArgSpec {
  flags: string[];
  dest: string;
  required?: boolean;
  isFlag?: boolean;
  append?: boolean;
  choices?: readonly string[];
  type?: "int" | "float" | "date";
  default?: unknown;
}

export interface CliSpec {
  prog: string;
  usage: string;
  help: string;
  positionals?: Array<{ name: string; dest: string }>;
  options: ArgSpec[];
}

function failArg(spec: CliSpec, msg: string): never {
  process.stderr.write(`${spec.usage}\n${spec.prog}: error: ${msg}\n`);
  process.exit(2);
}

export function parseCli(spec: CliSpec, argv: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const o of spec.options) out[o.dest] = o.append ? [] : o.isFlag ? false : (o.default ?? null);
  const posSpec = spec.positionals ?? [];
  const positionals: string[] = [];
  const extras: string[] = [];
  const byFlag = new Map<string, ArgSpec>();
  for (const o of spec.options) for (const f of o.flags) byFlag.set(f, o);
  const label = (o: ArgSpec) => o.flags.join("/");

  const convert = (o: ArgSpec, raw: string): unknown => {
    if (o.choices && !o.choices.includes(raw)) {
      failArg(spec, `argument ${label(o)}: invalid choice: '${raw}' (choose from ${o.choices.map((c) => `'${c}'`).join(", ")})`);
    }
    if (o.type === "int") {
      if (!INT_STR_RE.test(raw.trim())) failArg(spec, `argument ${label(o)}: invalid int value: '${raw}'`);
      return Number.parseInt(raw.trim(), 10);
    }
    if (o.type === "float") {
      const n = Number(raw.trim());
      if (!raw.trim() || Number.isNaN(n)) failArg(spec, `argument ${label(o)}: invalid float value: '${raw}'`);
      return n;
    }
    if (o.type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) failArg(spec, `argument ${label(o)}: invalid fromisoformat value: '${raw}'`);
      const [y, m, d] = raw.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
        failArg(spec, `argument ${label(o)}: invalid fromisoformat value: '${raw}'`);
      }
      return raw;
    }
    return raw;
  };

  let afterDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!afterDashDash && a === "--") { afterDashDash = true; continue; }
    if (!afterDashDash && (a === "-h" || a === "--help")) {
      process.stdout.write(spec.help);
      process.exit(0);
    }
    if (!afterDashDash && a.startsWith("-") && a.length > 1) {
      const eqIdx = a.indexOf("=");
      const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a;
      let opt = byFlag.get(flag);
      let inlineVal: string | undefined = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined;
      if (!opt && flag.length > 2 && !flag.startsWith("--") && eqIdx === -1) {
        const shortOpt = byFlag.get(flag.slice(0, 2));
        if (shortOpt && !shortOpt.isFlag) { opt = shortOpt; inlineVal = flag.slice(2); }
      }
      if (!opt) { extras.push(a); continue; }
      if (opt.isFlag) { out[opt.dest] = true; continue; }
      let raw: string;
      if (inlineVal !== undefined) raw = inlineVal;
      else if (i + 1 < argv.length && !(argv[i + 1].startsWith("-") && argv[i + 1].length > 1 && byFlag.has(argv[i + 1].split("=")[0]))) raw = argv[++i];
      else failArg(spec, `argument ${label(opt)}: expected one argument`);
      const val = convert(opt, raw);
      if (opt.append) (out[opt.dest] as unknown[]).push(val);
      else out[opt.dest] = val;
      continue;
    }
    if (positionals.length < posSpec.length) positionals.push(a);
    else extras.push(a);
  }

  const missing: string[] = [];
  for (let i = positionals.length; i < posSpec.length; i++) missing.push(posSpec[i].name);
  for (const o of spec.options) if (o.required && out[o.dest] === null) missing.push(label(o));
  if (missing.length > 0) failArg(spec, `the following arguments are required: ${missing.join(", ")}`);
  if (extras.length > 0) failArg(spec, `unrecognized arguments: ${extras.join(" ")}`);
  for (let i = 0; i < posSpec.length; i++) out[posSpec[i].dest] = positionals[i];
  return out;
}
