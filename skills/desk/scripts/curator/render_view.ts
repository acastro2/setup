#!/usr/bin/env bun
/**
 * Render a standalone Ops Console v2.3 executive portfolio HTML view.
 *
 * Bun + TypeScript port of render_view.py. Stdlib/built-ins only.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const STAGES = [
  "1. Exploring",
  "2. Committed",
  "3. Delivering",
  "4. Delivered",
  "5. Stopped",
] as const;

export const ROLES = ["Builds", "Influences", "Runs"] as const;

const CLOSED_STAGES = new Set<string>(["4. Delivered", "5. Stopped"]);
const SPONSOR_REQUIRED_STAGES = new Set<string>(["2. Committed", "3. Delivering", "4. Delivered"]);
const SCOPES = new Set<string>(["", "personal", "team"]);
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const ISO_DATE_RE = /^\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}$/u;
const ASCII_ISO_DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob|mailto|tel|about):/i;

export interface BrandTokens {
  signal: string;
  ink: string;
  on: string;
}

export interface BrandPalette {
  light: BrandTokens;
  dark: BrandTokens;
}

const BRAND_PRESETS: Record<string, [BrandPalette, boolean]> = {
  "ops-orange": [
    {
      light: { signal: "#DA4800", ink: "#A22B00", on: "#111111" },
      dark: { signal: "#FF8642", ink: "#FF9960", on: "#111111" },
    },
    false,
  ],
  red: [
    {
      light: { signal: "#D92D20", ink: "#C8140B", on: "#FFFFFF" },
      dark: { signal: "#F66E5D", ink: "#FB8371", on: "#111111" },
    },
    false,
  ],
  amber: [
    {
      light: { signal: "#BD760A", ink: "#8F5702", on: "#111111" },
      dark: { signal: "#D78B2A", ink: "#E4983A", on: "#111111" },
    },
    false,
  ],
  green: [
    {
      light: { signal: "#199A52", ink: "#05743A", on: "#111111" },
      dark: { signal: "#44B86F", ink: "#53C57B", on: "#111111" },
    },
    false,
  ],
  teal: [
    {
      light: { signal: "#0E9488", ink: "#0C7066", on: "#111111" },
      dark: { signal: "#41B3A6", ink: "#50C0B3", on: "#111111" },
    },
    false,
  ],
  cyan: [
    {
      light: { signal: "#0891B2", ink: "#056E88", on: "#111111" },
      dark: { signal: "#3BAECF", ink: "#4BBADD", on: "#111111" },
    },
    false,
  ],
  blue: [
    {
      light: { signal: "#2563EB", ink: "#1C59E0", on: "#FFFFFF" },
      dark: { signal: "#6A9BFD", ink: "#7FA9FD", on: "#111111" },
    },
    false,
  ],
  indigo: [
    {
      light: { signal: "#4F46E5", ink: "#4F46E5", on: "#FFFFFF" },
      dark: { signal: "#8792FF", ink: "#96A2FE", on: "#111111" },
    },
    false,
  ],
  violet: [
    {
      light: { signal: "#7C3AED", ink: "#7936E9", on: "#FFFFFF" },
      dark: { signal: "#A486FD", ink: "#AF98FE", on: "#111111" },
    },
    false,
  ],
  pink: [
    {
      light: { signal: "#DB2777", ink: "#C30265", on: "#FFFFFF" },
      dark: { signal: "#F06A99", ink: "#F67FA6", on: "#111111" },
    },
    false,
  ],
  graphite: [
    {
      light: { signal: "#52525B", ink: "#52525B", on: "#FFFFFF" },
      dark: { signal: "#9D9DA7", ink: "#AAAAB4", on: "#111111" },
    },
    false,
  ],
};

const CSV_FIELD_MAP: Array<[string, string]> = [
  ["row id", "row_id"],
  ["title", "title"],
  ["theme", "theme"],
  ["stage", "stage"],
  ["role", "role"],
  ["sponsor", "sponsor"],
  ["impact", "impact"],
  ["milestone", "milestone"],
  ["milestone date", "milestone_date"],
  ["start date", "start_date"],
  ["key artifact", "key_artifact"],
  ["execution link", "execution_link"],
  ["decisions", "decisions"],
  ["comment", "comment"],
];
const CSV_REQUIRED_HEADERS = ["title", "stage"] as const;

export class ViewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ViewError";
  }
}

// ---------------------------------------------------------------------------
// Python compatibility helpers
// ---------------------------------------------------------------------------

// Sentinel class to distinguish JSON floats like 1.0 from ints like 1.
class JsonFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

function unwrapFloat(v: unknown): unknown {
  return v instanceof JsonFloat ? v.value : v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof JsonFloat) && !(v instanceof PyDate);
}

function isPyInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (v instanceof JsonFloat) return "float";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  if (v instanceof PyDate) return "date";
  return "dict";
}

function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v instanceof JsonFloat) {
    const n = v.value;
    if (Number.isNaN(n)) return "nan";
    if (!Number.isFinite(n)) return n < 0 ? "-inf" : "inf";
    return Number.isInteger(n) ? `${n}.0` : String(n);
  }
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v < 0 ? "-inf" : "inf";
    return String(v);
  }
  if (typeof v === "string") {
    const hasSingle = v.includes("'");
    const hasDouble = v.includes('"');
    const quote = hasSingle && !hasDouble ? '"' : "'";
    let out = quote;
    for (const ch of v) {
      const cp = ch.codePointAt(0)!;
      if (ch === "\\") out += "\\\\";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (ch === quote) out += `\\${quote}`;
      else if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0xa0) || cp === 0xad || cp === 0x2028 || cp === 0x2029) {
        if (cp <= 0xff) out += `\\x${cp.toString(16).padStart(2, "0")}`;
        else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, "0")}`;
        else out += `\\U${cp.toString(16).padStart(8, "0")}`;
      } else {
        out += ch;
      }
    }
    return out + quote;
  }
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (isPlainObject(v)) {
    return `{${Object.entries(v)
      .map(([k, val]) => `${pyRepr(k)}: ${pyRepr(val)}`)
      .join(", ")}}`;
  }
  return String(v);
}

// Python str.isspace() includes ASCII C0 0x1c-0x1f and Unicode whitespace, excludes U+FEFF.
const PY_WS_CHARS =
  /^[\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/;

function isPySpace(ch: string): boolean {
  return PY_WS_CHARS.test(ch);
}

function pyStrip(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isPySpace(s[start]!)) start++;
  while (end > start && isPySpace(s[end - 1]!)) end--;
  return s.slice(start, end);
}

function hasSpaceOrCtrl(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (isPySpace(ch) || cp < 32 || cp === 127) return true;
  }
  return false;
}

function pyStrCmp(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  while (true) {
    const ar = ai.next();
    const br = bi.next();
    if (ar.done && br.done) return 0;
    if (ar.done) return -1;
    if (br.done) return 1;
    const ac = ar.value.codePointAt(0)!;
    const bc = br.value.codePointAt(0)!;
    if (ac !== bc) return ac < bc ? -1 : 1;
  }
}

function pyFormatPct0(value: number): string {
  // Python banker's rounding (round half to even) for f"{value:.0f}%"
  const floorVal = Math.floor(value);
  const diff = value - floorVal;
  let rounded: number;
  if (diff < 0.5) rounded = floorVal;
  else if (diff > 0.5) rounded = floorVal + 1;
  else rounded = floorVal % 2 === 0 ? floorVal : floorVal + 1;
  return `${Object.is(rounded, -0) ? 0 : rounded}%`;
}

function xmlCharRefReplace(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    out += cp < 128 ? ch : `&#${cp};`;
  }
  return out;
}

function pyDateTitle(s: string): string {
  return s.length ? s[0]!.toUpperCase() + s.slice(1).toLowerCase() : s;
}

const PY_SPLIT_RE =
  /[\n;]+|,[\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;

// Exact minimal calendar date class matching Python datetime.date (years 1..9999).
class PyDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  constructor(year: number, month: number, day: number) {
    this.year = year;
    this.month = month;
    this.day = day;
  }
  static isLeap(y: number): boolean {
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  }
  static daysInMonth(y: number, m: number): number {
    const dim = [0, 31, PyDate.isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return dim[m] ?? 0;
  }
  static fromIso(text: string): PyDate | null {
    if (!ASCII_ISO_DATE_RE.test(text)) return null;
    const y = Number(text.slice(0, 4));
    const m = Number(text.slice(5, 7));
    const d = Number(text.slice(8, 10));
    if (y < 1 || y > 9999 || m < 1 || m > 12 || d < 1 || d > PyDate.daysInMonth(y, m)) {
      return null;
    }
    return new PyDate(y, m, d);
  }
  toOrdinal(): number {
    const y = this.year;
    const m = this.month;
    const d = this.day;
    const daysBeforeYear =
      (y - 1) * 365 + Math.floor((y - 1) / 4) - Math.floor((y - 1) / 100) + Math.floor((y - 1) / 400);
    let daysBeforeMonth = 0;
    for (let i = 1; i < m; i++) daysBeforeMonth += PyDate.daysInMonth(y, i);
    return daysBeforeYear + daysBeforeMonth + d;
  }
  isoformat(): string {
    return `${String(this.year).padStart(4, "0")}-${String(this.month).padStart(2, "0")}-${String(this.day).padStart(2, "0")}`;
  }
}

// ---------------------------------------------------------------------------
// Brand OKLCH derivation (exact port of derive() from ops-console-design)
// ---------------------------------------------------------------------------

function hex2rgb(h: string): [number, number, number] {
  const s = h.startsWith("#") ? h.slice(1) : h;
  return [
    parseInt(s.slice(0, 2), 16) / 255.0,
    parseInt(s.slice(2, 4), 16) / 255.0,
    parseInt(s.slice(4, 6), 16) / 255.0,
  ];
}

function lin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function gam(x: number): number {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1.0 / 2.4) - 0.055;
}

function lum(h: string): number {
  const [r, g, b] = hex2rgb(h).map(lin) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function toLch(hexColor: string): [number, number, number] {
  const [r, g, b] = hex2rgb(hexColor).map(lin) as [number, number, number];
  const lC = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mC = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const sC = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * lC + 0.793617785 * mC - 0.0040720468 * sC;
  const a = 1.9779984951 * lC - 2.428592205 * mC + 0.4505937099 * sC;
  const bVal = 0.0259040371 * lC + 0.7827717662 * mC - 0.808675766 * sC;
  return [L, Math.hypot(a, bVal), Math.atan2(bVal, a)];
}

function lchRgb(L: number, C: number, h: number): [number, number, number] {
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const lC = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mC = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sC = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * lC - 3.3077115913 * mC + 0.2309699292 * sC,
    -1.2684380046 * lC + 2.6097574011 * mC - 0.3413193965 * sC,
    -0.0041960863 * lC - 0.7034186147 * mC + 1.707614701 * sC,
  ];
}

function toHex(L: number, C: number, h: number): string {
  let cCur = C;
  let rgb: [number, number, number];
  while (true) {
    rgb = lchRgb(L, cCur, h);
    if (cCur <= 0 || rgb.every((x) => -0.0005 <= x && x <= 1.0005)) break;
    cCur -= 0.004;
  }
  const parts = rgb.map((x) => {
    const v = Math.floor(gam(Math.max(0.0, Math.min(1.0, x))) * 255.0 + 0.5);
    return Math.max(0, Math.min(255, v)).toString(16).toUpperCase().padStart(2, "0");
  });
  return `#${parts.join("")}`;
}

export function derive_brand(hexColor: string): BrandPalette {
  if (typeof hexColor !== "string" || !HEX_RE.test(pyStrip(hexColor))) {
    throw new ViewError(`Invalid hex color ${pyRepr(hexColor)}; expected #RRGGBB.`);
  }
  const [L, C, h] = toLch(pyStrip(hexColor).toUpperCase());
  const lb = "#EAEAE7";
  const db = "#151719";

  let lVal = L;
  while (lVal > 0.2 && contrast(toHex(lVal, C, h), lb) < 3.0) {
    lVal -= 0.01;
  }
  const sigL = toHex(lVal, C, h);

  let li = Math.min(lVal, 0.55);
  while (li > 0.15 && contrast(toHex(li, C, h), lb) < 4.8) {
    li -= 0.01;
  }
  const inkL = toHex(li, C, h);

  let dVal = Math.max(L, 0.7);
  const cd = Math.min(C, 0.17);
  while (dVal < 0.92 && contrast(toHex(dVal, cd, h), db) < 6.0) {
    dVal += 0.01;
  }
  const sigD = toHex(dVal, cd, h);
  const inkD = toHex(Math.min(0.93, dVal + 0.04), Math.min(cd, 0.15), h);

  const onColor = (c: string): string =>
    contrast(c, "#111111") >= contrast(c, "#FFFFFF") ? "#111111" : "#FFFFFF";

  return {
    light: { signal: sigL, ink: inkL, on: onColor(sigL) },
    dark: { signal: sigD, ink: inkD, on: onColor(sigD) },
  };
}

export function resolve_brand(brand: unknown): [string, BrandPalette, boolean] {
  let raw: string;
  if (brand === null || brand === undefined) {
    raw = "ops-orange";
  } else if (typeof brand === "string") {
    raw = pyStrip(brand) || "ops-orange";
  } else {
    throw new ViewError(`Brand must be a string, got ${pyTypeName(brand)}.`);
  }

  const key = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BRAND_PRESETS, key)) {
    const [palette, isPlaceholder] = BRAND_PRESETS[key]!;
    return [key, { light: { ...palette.light }, dark: { ...palette.dark } }, isPlaceholder];
  }

  if (HEX_RE.test(raw)) {
    const norm = raw.toUpperCase();
    return [norm, derive_brand(norm), false];
  }

  const presets = Object.keys(BRAND_PRESETS).join(", ");
  throw new ViewError(`Unknown brand ${pyRepr(brand)}. Use a preset (${presets}) or a #RRGGBB hex.`);
}

// ---------------------------------------------------------------------------
// Validation & metrics
// ---------------------------------------------------------------------------

function parseIsoDate(value: unknown, field: string, required = false): PyDate | null {
  if (value === null || value === undefined || value === "") {
    if (required) throw new ViewError(`Missing required ISO date field ${pyRepr(field)}.`);
    return null;
  }
  if (value instanceof PyDate) return value;
  if (typeof value !== "string") {
    throw new ViewError(`Field ${pyRepr(field)} must be an ISO YYYY-MM-DD date string.`);
  }
  const text = pyStrip(value);
  if (!text) {
    if (required) throw new ViewError(`Missing required ISO date field ${pyRepr(field)}.`);
    return null;
  }
  if (!ISO_DATE_RE.test(text)) {
    throw new ViewError(`Invalid date ${pyRepr(value)} for ${pyRepr(field)}; expected YYYY-MM-DD.`);
  }
  const parsed = PyDate.fromIso(text);
  if (!parsed) {
    throw new ViewError(`Invalid calendar date ${pyRepr(value)} for ${pyRepr(field)}.`);
  }
  return parsed;
}

// Minimal Python urllib.parse.urlsplit equivalent for scheme + netloc checks.
function pyUrlSplit(url: string): { scheme: string; netloc: string } {
  const colonIdx = url.indexOf(":");
  let scheme = "";
  let rest = url;
  if (colonIdx > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, colonIdx))) {
    scheme = url.slice(0, colonIdx).toLowerCase();
    rest = url.slice(colonIdx + 1);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const afterSlashes = rest.slice(2);
    let end = afterSlashes.length;
    for (const delim of ["/", "?", "#"]) {
      const idx = afterSlashes.indexOf(delim);
      if (idx !== -1 && idx < end) end = idx;
    }
    netloc = afterSlashes.slice(0, end);
    const hasOpen = netloc.includes("[");
    const hasClose = netloc.includes("]");
    if (hasOpen !== hasClose || (hasOpen && netloc.indexOf("]") < netloc.indexOf("["))) {
      throw new Error("Invalid IPv6 URL");
    }
  }
  return { scheme, netloc };
}

function validateUrl(value: unknown, field: string, allowPlainText = false): [string, boolean] {
  if (value === null || value === undefined || value === "") {
    return ["", false];
  }
  if (typeof value !== "string") {
    throw new ViewError(`Field ${pyRepr(field)} must be a string.`);
  }
  const text = pyStrip(value);
  if (!text) return ["", false];

  const collapsed = text.replace(/[\x00-\x20]+/g, "");
  if (UNSAFE_SCHEME_RE.test(collapsed)) {
    throw new ViewError(
      `Unsafe URL scheme in ${pyRepr(field)}: ${pyRepr(text)}. Only http:// and https:// are allowed.`,
    );
  }

  const looksLikeUrl = URL_SCHEME_RE.test(collapsed);
  if (allowPlainText && !looksLikeUrl) {
    return [text, false];
  }

  if (hasSpaceOrCtrl(text)) {
    throw new ViewError(`URL in ${pyRepr(field)} contains whitespace or control characters: ${pyRepr(text)}.`);
  }
  const parsed = pyUrlSplit(text);
  if ((parsed.scheme !== "http" && parsed.scheme !== "https") || !parsed.netloc) {
    throw new ViewError(
      `Invalid URL in ${pyRepr(field)}: ${pyRepr(text)}. Only http:// and https:// URLs are allowed.`,
    );
  }
  return [text, true];
}

function asOptStr(value: unknown, field: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new ViewError(`Field ${pyRepr(field)} must be a string.`);
  return pyStrip(value);
}

interface DecisionItem {
  text: string;
  url?: string;
  is_url: boolean;
}

interface CleanedRow {
  row_id: string;
  title: string;
  theme: string;
  stage: string;
  role: string;
  sponsor: string;
  impact: string;
  milestone: string;
  start_date: string;
  milestone_date: string;
  key_artifact: string;
  execution_link: string;
  execution_is_url: boolean;
  decisions: DecisionItem[];
  comment: string;
}

interface StageMove {
  row_id: string;
  title: string;
  from_stage: string;
  to_stage: string;
  why: string;
}

interface ShippedRef {
  label: string;
  url: string;
}

interface ShippedItem {
  title: string;
  outcome: string;
  refs: ShippedRef[];
}

interface WeeklyItem {
  week: string;
  shipped: number;
  stage_moves: number;
}

interface CleanedView {
  title: string;
  as_of: string;
  week: string;
  audience: string;
  scope: string;
  brand: string;
  brand_placeholder: boolean;
  artifact_url: string;
  outlook_draft_url: string;
  summary: string[];
  stage_moves: StageMove[];
  shipped: ShippedItem[];
  weekly_movement: WeeklyItem[];
  rows: CleanedRow[];
}

export interface PortfolioMetrics {
  stage_counts: Record<string, number>;
  active_count: number;
  overdue_ids: string[];
  blank_sponsor_ids: string[];
  theme_counts: Array<[string, number]>;
  role_counts: Record<string, number>;
}

function validateRow(raw: unknown, index: number): CleanedRow {
  if (!isPlainObject(raw)) {
    throw new ViewError(`Row at index ${index} must be an object.`);
  }
  const stage = asOptStr(raw.stage, `rows[${index}].stage`);
  if (!(STAGES as readonly string[]).includes(stage)) {
    throw new ViewError(
      `Invalid stage ${pyRepr(stage)} on row ${index}; expected one of ${STAGES.join(", ")}.`,
    );
  }
  const role = asOptStr(raw.role, `rows[${index}].role`);
  if (role && !(ROLES as readonly string[]).includes(role)) {
    throw new ViewError(
      `Invalid role ${pyRepr(role)} on row ${index}; expected one of ${ROLES.join(", ")} or blank.`,
    );
  }

  const startD = parseIsoDate(raw.start_date, `rows[${index}].start_date`, false);
  const milestoneD = parseIsoDate(raw.milestone_date, `rows[${index}].milestone_date`, false);

  const [keyArtifact] = validateUrl(raw.key_artifact, `rows[${index}].key_artifact`, false);
  const [executionLink, execIsUrl] = validateUrl(
    raw.execution_link,
    `rows[${index}].execution_link`,
    true,
  );

  const decisionsRaw = raw.decisions;
  const decisions: DecisionItem[] = [];
  if (decisionsRaw === null || decisionsRaw === undefined || decisionsRaw === "") {
    // empty
  } else if (typeof decisionsRaw === "string") {
    const rawStr = pyStrip(decisionsRaw);
    if (rawStr) {
      if (UNSAFE_SCHEME_RE.test(rawStr.replace(/[\x00-\x20]+/g, ""))) {
        throw new ViewError(
          `Unsafe URL scheme in 'rows[${index}].decisions': ${pyRepr(rawStr)}. Only http:// and https:// are allowed.`,
        );
      }
      const parts = rawStr
        .split(PY_SPLIT_RE)
        .map((p) => pyStrip(p))
        .filter((p) => p.length > 0);
      for (const part of parts) {
        const [cleaned, isUrl] = validateUrl(part, `rows[${index}].decisions`, true);
        decisions.push({ text: cleaned, is_url: isUrl });
      }
    }
  } else if (Array.isArray(decisionsRaw)) {
    for (let j = 0; j < decisionsRaw.length; j++) {
      const item = decisionsRaw[j];
      if (isPlainObject(item)) {
        const label = asOptStr(item.label || item.text, `rows[${index}].decisions[${j}].label`);
        const [urlVal, isUrl] = validateUrl(item.url, `rows[${index}].decisions[${j}].url`, false);
        if (urlVal || label) {
          decisions.push({ text: label || urlVal, url: urlVal, is_url: isUrl });
        }
      } else {
        const [cleaned, isUrl] = validateUrl(item, `rows[${index}].decisions[${j}]`, true);
        if (cleaned) {
          decisions.push({ text: cleaned, is_url: isUrl });
        }
      }
    }
  } else {
    throw new ViewError(`Field 'rows[${index}].decisions' must be a string or list.`);
  }

  return {
    row_id: asOptStr(raw.row_id, `rows[${index}].row_id`),
    title: asOptStr(raw.title, `rows[${index}].title`),
    theme: asOptStr(raw.theme, `rows[${index}].theme`),
    stage,
    role,
    sponsor: asOptStr(raw.sponsor, `rows[${index}].sponsor`),
    impact: asOptStr(raw.impact, `rows[${index}].impact`),
    milestone: asOptStr(raw.milestone, `rows[${index}].milestone`),
    start_date: startD ? startD.isoformat() : "",
    milestone_date: milestoneD ? milestoneD.isoformat() : "",
    key_artifact: keyArtifact,
    execution_link: executionLink,
    execution_is_url: execIsUrl,
    decisions,
    comment: asOptStr(raw.comment, `rows[${index}].comment`),
  };
}

export function compute_metrics(rows: unknown, asOf: unknown): PortfolioMetrics {
  if (!Array.isArray(rows)) {
    throw new ViewError("rows must be a list.");
  }
  const asOfDate =
    asOf instanceof PyDate
      ? asOf
      : typeof asOf === "string"
        ? PyDate.fromIso(asOf)
        : null;
  if (!asOfDate) {
    throw new ViewError("as_of must be a datetime.date.");
  }

  const stageCounts: Record<string, number> = {};
  for (const s of STAGES) stageCounts[s] = 0;
  const roleCounts: Record<string, number> = {};
  for (const r of ROLES) roleCounts[r] = 0;
  const themeMap = new Map<string, number>();
  const overdueIds: string[] = [];
  const blankSponsorIds: string[] = [];
  let activeCount = 0;
  const asOfOrd = asOfDate.toOrdinal();

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (!isPlainObject(row)) {
      throw new ViewError(`Row at index ${idx} must be an object.`);
    }
    const stage = asOptStr(row.stage, `rows[${idx}].stage`);
    if (!(STAGES as readonly string[]).includes(stage)) {
      throw new ViewError(`Invalid stage ${pyRepr(stage)} on row ${idx}.`);
    }
    stageCounts[stage] = (stageCounts[stage] ?? 0) + 1;

    const role = asOptStr(row.role, `rows[${idx}].role`);
    if (role) {
      if (!(ROLES as readonly string[]).includes(role)) {
        throw new ViewError(`Invalid role ${pyRepr(role)} on row ${idx}.`);
      }
      roleCounts[role] = (roleCounts[role] ?? 0) + 1;
    }

    const theme = asOptStr(row.theme, `rows[${idx}].theme`);
    if (theme) {
      themeMap.set(theme, (themeMap.get(theme) ?? 0) + 1);
    }

    const rowId = asOptStr(row.row_id, `rows[${idx}].row_id`) || `R-${idx + 1}`;
    const mDate = parseIsoDate(row.milestone_date, `rows[${idx}].milestone_date`, false);

    if (!CLOSED_STAGES.has(stage)) {
      activeCount += 1;
      if (mDate !== null && asOfOrd - mDate.toOrdinal() > 7) {
        overdueIds.push(rowId);
      }
    }

    const sponsor = asOptStr(row.sponsor, `rows[${idx}].sponsor`);
    if (SPONSOR_REQUIRED_STAGES.has(stage) && !sponsor) {
      blankSponsorIds.push(rowId);
    }
  }

  const themeCounts = Array.from(themeMap.entries()).sort((a, b) => {
    if (a[1] !== b[1]) return b[1] - a[1];
    return pyStrCmp(a[0], b[0]);
  });

  return {
    stage_counts: stageCounts,
    active_count: activeCount,
    overdue_ids: overdueIds,
    blank_sponsor_ids: blankSponsorIds,
    theme_counts: themeCounts,
    role_counts: roleCounts,
  };
}

function validateView(view: unknown): [CleanedView, PyDate, string, BrandPalette, boolean] {
  if (!isPlainObject(view)) {
    throw new ViewError("View payload must be a JSON object.");
  }

  const title = asOptStr(view.title, "title");
  if (!title) {
    throw new ViewError("Field 'title' is required and must be a non-empty string.");
  }

  const asOfDate = parseIsoDate(view.as_of, "as_of", true)!;

  let summaryRaw = view.summary === undefined ? [] : view.summary;
  if (summaryRaw === null) summaryRaw = [];
  if (!Array.isArray(summaryRaw)) {
    throw new ViewError("Field 'summary' must be a list of strings (0 to 6 items).");
  }
  if (summaryRaw.length > 6) {
    throw new ViewError(`Field 'summary' has ${summaryRaw.length} items; maximum is 6.`);
  }
  const summary: string[] = [];
  for (let idx = 0; idx < summaryRaw.length; idx++) {
    const item = summaryRaw[idx];
    if (typeof item !== "string") {
      throw new ViewError(`summary[${idx}] must be a string.`);
    }
    const stripped = pyStrip(item);
    if (stripped) summary.push(stripped);
  }

  const brandPlaceholderRaw = view.brand_placeholder === undefined ? false : view.brand_placeholder;
  let brandPlaceholderFlag: boolean;
  if (brandPlaceholderRaw === null) brandPlaceholderFlag = false;
  else if (typeof brandPlaceholderRaw === "boolean") brandPlaceholderFlag = brandPlaceholderRaw;
  else throw new ViewError("Field 'brand_placeholder' must be a boolean.");

  const [brandName, palette, presetPlaceholder] = resolve_brand(view.brand);
  const isPlaceholder = presetPlaceholder || brandPlaceholderFlag;

  const scope = asOptStr(view.scope, "scope");
  if (!SCOPES.has(scope)) {
    throw new ViewError(`Invalid scope ${pyRepr(scope)}; expected 'personal', 'team', or blank.`);
  }

  let rowsRaw = view.rows === undefined ? [] : view.rows;
  if (rowsRaw === null) rowsRaw = [];
  if (!Array.isArray(rowsRaw)) {
    throw new ViewError("Field 'rows' must be a list of row objects.");
  }
  const rows = rowsRaw.map((r, i) => validateRow(r, i));
  const seenIds = new Set<string>();
  for (let idx = 0; idx < rows.length; idx++) {
    const rid = rows[idx]!.row_id;
    if (rid) {
      if (seenIds.has(rid)) {
        throw new ViewError(`Duplicate row_id ${pyRepr(rid)} on row ${idx}.`);
      }
      seenIds.add(rid);
    }
  }
  for (let idx = 0; idx < rows.length; idx++) {
    if (!rows[idx]!.row_id) {
      let num = idx + 1;
      while (seenIds.has(`R-${num}`)) num += 1;
      const rid = `R-${num}`;
      rows[idx]!.row_id = rid;
      seenIds.add(rid);
    }
  }

  let movesRaw = view.stage_moves === undefined ? [] : view.stage_moves;
  if (movesRaw === null) movesRaw = [];
  if (!Array.isArray(movesRaw)) {
    throw new ViewError("Field 'stage_moves' must be a list.");
  }
  const stageMoves: StageMove[] = [];
  for (let idx = 0; idx < movesRaw.length; idx++) {
    const mv = movesRaw[idx];
    if (!isPlainObject(mv)) {
      throw new ViewError(`stage_moves[${idx}] must be an object.`);
    }
    const fromStage = asOptStr(mv.from_stage, `stage_moves[${idx}].from_stage`);
    if (fromStage && !(STAGES as readonly string[]).includes(fromStage)) {
      throw new ViewError(
        `Invalid from_stage ${pyRepr(fromStage)} on stage_moves[${idx}]; expected one of ${STAGES.join(", ")} or blank.`,
      );
    }
    const toStage = asOptStr(mv.to_stage, `stage_moves[${idx}].to_stage`);
    if (toStage && !(STAGES as readonly string[]).includes(toStage)) {
      throw new ViewError(
        `Invalid to_stage ${pyRepr(toStage)} on stage_moves[${idx}]; expected one of ${STAGES.join(", ")} or blank.`,
      );
    }
    stageMoves.push({
      row_id: asOptStr(mv.row_id, `stage_moves[${idx}].row_id`),
      title: asOptStr(mv.title, `stage_moves[${idx}].title`),
      from_stage: fromStage,
      to_stage: toStage,
      why: asOptStr(mv.why, `stage_moves[${idx}].why`),
    });
  }

  let shippedRaw = view.shipped === undefined ? [] : view.shipped;
  if (shippedRaw === null) shippedRaw = [];
  if (!Array.isArray(shippedRaw)) {
    throw new ViewError("Field 'shipped' must be a list.");
  }
  const shipped: ShippedItem[] = [];
  for (let idx = 0; idx < shippedRaw.length; idx++) {
    const item = shippedRaw[idx];
    if (!isPlainObject(item)) {
      throw new ViewError(`shipped[${idx}] must be an object.`);
    }
    let refsRaw = item.refs === undefined ? [] : item.refs;
    if (refsRaw === null) refsRaw = [];
    if (!Array.isArray(refsRaw)) {
      throw new ViewError(`shipped[${idx}].refs must be a list.`);
    }
    const refs: ShippedRef[] = [];
    for (let j = 0; j < refsRaw.length; j++) {
      const ref = refsRaw[j];
      if (!isPlainObject(ref)) {
        throw new ViewError(`shipped[${idx}].refs[${j}] must be an object.`);
      }
      const [urlVal] = validateUrl(ref.url, `shipped[${idx}].refs[${j}].url`, false);
      const label = asOptStr(ref.label, `shipped[${idx}].refs[${j}].label`) || urlVal;
      if (urlVal || label) {
        refs.push({ label, url: urlVal });
      }
    }
    shipped.push({
      title: asOptStr(item.title, `shipped[${idx}].title`),
      outcome: asOptStr(item.outcome, `shipped[${idx}].outcome`),
      refs,
    });
  }

  let weeklyRaw = view.weekly_movement === undefined ? [] : view.weekly_movement;
  if (weeklyRaw === null) weeklyRaw = [];
  if (!Array.isArray(weeklyRaw)) {
    throw new ViewError("Field 'weekly_movement' must be a list.");
  }
  const weeklyMovement: WeeklyItem[] = [];
  for (let idx = 0; idx < weeklyRaw.length; idx++) {
    const wk = weeklyRaw[idx];
    if (!isPlainObject(wk)) {
      throw new ViewError(`weekly_movement[${idx}] must be an object.`);
    }
    const label = asOptStr(wk.week, `weekly_movement[${idx}].week`);
    if (!label) {
      throw new ViewError(`weekly_movement[${idx}].week must be a non-empty string.`);
    }
    const shCnt = wk.shipped === undefined ? 0 : wk.shipped;
    const mvCnt = wk.stage_moves === undefined ? 0 : wk.stage_moves;
    if (!isPyInt(shCnt) || shCnt < 0) {
      throw new ViewError(`weekly_movement[${idx}].shipped must be a non-negative integer.`);
    }
    if (!isPyInt(mvCnt) || mvCnt < 0) {
      throw new ViewError(`weekly_movement[${idx}].stage_moves must be a non-negative integer.`);
    }
    weeklyMovement.push({ week: label, shipped: shCnt, stage_moves: mvCnt });
  }

  const [artifactUrl] = validateUrl(view.artifact_url, "artifact_url", false);
  const [outlookDraftUrl] = validateUrl(view.outlook_draft_url, "outlook_draft_url", false);

  const cleaned: CleanedView = {
    title,
    as_of: asOfDate.isoformat(),
    week: asOptStr(view.week, "week"),
    audience: asOptStr(view.audience, "audience"),
    scope,
    brand: brandName,
    brand_placeholder: isPlaceholder,
    artifact_url: artifactUrl,
    outlook_draft_url: outlookDraftUrl,
    summary,
    stage_moves: stageMoves,
    shipped,
    weekly_movement: weeklyMovement,
    rows,
  };

  return [cleaned, asOfDate, brandName, palette, isPlaceholder];
}

// ---------------------------------------------------------------------------
// HTML rendering helpers
// ---------------------------------------------------------------------------

function e(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function stagePillHtml(stage: string): string {
  const meta: Record<string, [string, string, string]> = {
    "1. Exploring": ["pill-muted", "○", "Exploring"],
    "2. Committed": ["pill-info", "○", "Committed"],
    "3. Delivering": ["pill-signal", "●", "Delivering"],
    "4. Delivered": ["pill-ok", "✓", "Delivered"],
    "5. Stopped": ["pill-crit", "✕", "Stopped"],
  };
  const [cls, sym, label] = meta[stage]!;
  return `<span class="pill ${cls}"><span aria-hidden="true">${sym}</span> ${e(label)}</span>`;
}

function renderAlerts(overdueIds: string[], blankSponsorIds: string[]): string {
  const parts: string[] = [];
  if (overdueIds.length) {
    const n = overdueIds.length;
    const noun = n === 1 ? "initiative is" : "initiatives are";
    const ids = overdueIds.join(", ");
    parts.push(
      '<div class="alert alert-warn" role="status">' +
        '<span class="alert-tag">▲ WARN //</span> ' +
        `<span>${n} open ${noun} more than 7 days past milestone (${e(ids)}). ` +
        "Update milestone dates or record a stage move.</span>" +
        "</div>",
    );
  }
  if (blankSponsorIds.length) {
    const n = blankSponsorIds.length;
    const noun = n === 1 ? "initiative has" : "initiatives have";
    const ids = blankSponsorIds.join(", ");
    parts.push(
      '<div class="alert alert-warn" role="status">' +
        '<span class="alert-tag">▲ WARN //</span> ' +
        `<span>${n} committed or later ${noun} a blank sponsor (${e(ids)}). ` +
        "Confirm the accountable executive sponsor.</span>" +
        "</div>",
    );
  }
  return parts.join("\n");
}

function renderSummaryBlock(view: CleanedView): string {
  const note = view.week || view.as_of;
  const summaryBody = view.summary.length
    ? `<ul class="summary-list">${view.summary
        .map((line) => `<li><span class="arrow" aria-hidden="true">→</span><span>${e(line)}</span></li>`)
        .join("")}</ul>`
    : '<p class="muted-note">No executive summary points recorded for this view.</p>';

  const summaryPanel =
    '<div class="panel reveal">' +
    `<div class="strip"><span>Executive summary // <em class="strip-note">${e(note)}</em></span>` +
    `<span class="strip-meta">${view.summary.length} pts</span></div>` +
    `<div class="panel-body">${summaryBody}</div>` +
    "</div>";

  const subPanels: string[] = [];
  if (view.stage_moves.length) {
    const moveItems = view.stage_moves.map((mv) => {
      const badge = mv.row_id ? `<span class="code-tag" translate="no">${e(mv.row_id)}</span> ` : "";
      const fromS = mv.from_stage ? e(mv.from_stage) : "New";
      const toS = mv.to_stage ? e(mv.to_stage) : "—";
      const whyHtml = mv.why ? `<p class="prose-line">${e(mv.why)}</p>` : "";
      return (
        '<li class="move-item">' +
        `<div class="move-head">${badge}<strong class="item-title">${e(mv.title)}</strong></div>` +
        `<div class="move-transition"><span class="muted">${fromS}</span> ` +
        `<span class="sig-ink" aria-hidden="true">→</span> <span>${toS}</span></div>` +
        whyHtml +
        "</li>"
      );
    });
    const nMv = view.stage_moves.length;
    subPanels.push(
      '<div class="panel reveal">' +
        `<div class="strip"><span>Stage moves // <em class="strip-note">${nMv} recorded</em></span>` +
        '<span class="strip-meta">lifecycle</span></div>' +
        `<div class="panel-body"><ul class="stack-list">${moveItems.join("")}</ul></div>` +
        "</div>",
    );
  }

  if (view.shipped.length) {
    const shipItems = view.shipped.map((item) => {
      const refsParts = item.refs.map((ref) =>
        ref.url
          ? `<a class="ext-link" href="${e(ref.url)}" target="_blank" rel="noopener noreferrer">${e(ref.label)}</a>`
          : `<span class="code-tag">${e(ref.label)}</span>`,
      );
      const refsHtml = refsParts.length ? `<div class="ref-row">${refsParts.join(" ")}</div>` : "";
      const outcomeHtml = item.outcome ? `<p class="prose-line">${e(item.outcome)}</p>` : "";
      return (
        '<li class="ship-item">' +
        `<div class="item-title">${e(item.title)}</div>` +
        `${outcomeHtml}${refsHtml}` +
        "</li>"
      );
    });
    const nSh = view.shipped.length;
    subPanels.push(
      '<div class="panel reveal">' +
        `<div class="strip"><span>What shipped // <em class="strip-note">${nSh} outcomes</em></span>` +
        '<span class="strip-meta">verified</span></div>' +
        `<div class="panel-body"><ul class="stack-list">${shipItems.join("")}</ul></div>` +
        "</div>",
    );
  }

  let subGrid = "";
  if (subPanels.length) {
    const gridCls = subPanels.length === 2 ? "two-col" : "one-col";
    subGrid = `<div class="${gridCls} sub-gap">${subPanels.join("")}</div>`;
  }

  return `<section aria-labelledby="sec-summary"><h2 id="sec-summary" class="sec-head">Executive briefing</h2>${summaryPanel}${subGrid}</section>`;
}

function renderStageSplitTable(metrics: PortfolioMetrics, total: number): string {
  const rowsHtml = STAGES.map((stage) => {
    const cnt = metrics.stage_counts[stage] ?? 0;
    const pct = total ? pyFormatPct0((cnt / total) * 100.0) : "0%";
    return `<tr><td>${e(stage)}</td><td class="num">${cnt}</td><td class="num">${pct}</td></tr>`;
  });
  return (
    '<details class="chart-table-wrap"><summary>Table view — stage split</summary>' +
    '<div class="table-scroll"><table class="mini-table">' +
    '<thead><tr><th scope="col">Stage</th><th scope="col" class="num">Count</th>' +
    '<th scope="col" class="num">Share</th></tr></thead>' +
    `<tbody>${rowsHtml.join("")}</tbody></table></div></details>`
  );
}

function renderRoadmapTable(rows: CleanedRow[], overdueSet: Set<string>): string {
  if (!rows.length) return "";
  const body = rows.map((row) => {
    const status = overdueSet.has(row.row_id) ? "▲ Overdue" : row.stage;
    return (
      "<tr>" +
      `<td translate="no">${e(row.row_id)}</td>` +
      `<td>${e(row.title)}</td>` +
      `<td>${e(status)}</td>` +
      `<td class="num">${e(row.start_date || "—")}</td>` +
      `<td class="num">${e(row.milestone_date || "—")}</td>` +
      `<td>${e(row.milestone || "—")}</td>` +
      "</tr>"
    );
  });
  return (
    '<details class="chart-table-wrap"><summary>Table view — roadmap milestones</summary>' +
    '<div class="table-scroll"><table class="mini-table">' +
    '<thead><tr><th scope="col">ID</th><th scope="col">Initiative</th>' +
    '<th scope="col">State</th><th scope="col" class="num">Start</th>' +
    '<th scope="col" class="num">Milestone date</th><th scope="col">Milestone</th></tr></thead>' +
    `<tbody>${body.join("")}</tbody></table></div></details>`
  );
}

function renderMixTable(metrics: PortfolioMetrics): string {
  const themeRows =
    metrics.theme_counts.map(([theme, cnt]) => `<tr><td>${e(theme)}</td><td class="num">${cnt}</td></tr>`).join("") ||
    '<tr><td colspan="2" class="muted">No themes recorded</td></tr>';
  const roleTotal = ROLES.reduce((acc, r) => acc + (metrics.role_counts[r] ?? 0), 0);
  const roleRows = ROLES.map((role) => {
    const cnt = metrics.role_counts[role] ?? 0;
    const pct = roleTotal ? pyFormatPct0((cnt / roleTotal) * 100.0) : "0%";
    return `<tr><td>${e(role)}</td><td class="num">${cnt}</td><td class="num">${pct}</td></tr>`;
  }).join("");
  return (
    '<details class="chart-table-wrap"><summary>Table view — themes &amp; roles</summary>' +
    '<div class="table-scroll"><table class="mini-table">' +
    '<thead><tr><th scope="col">Theme</th><th scope="col" class="num">Initiatives</th></tr></thead>' +
    `<tbody>${themeRows}</tbody></table>` +
    '<table class="mini-table" style="margin-top:12px">' +
    '<thead><tr><th scope="col">Role</th><th scope="col" class="num">Count</th>' +
    '<th scope="col" class="num">Share</th></tr></thead>' +
    `<tbody>${roleRows}</tbody></table></div></details>`
  );
}

function renderWeeklyTable(weekly: WeeklyItem[]): string {
  if (!weekly.length) return "";
  const rows = weekly
    .map(
      (w) =>
        `<tr><td translate="no">${e(w.week)}</td><td class="num">${w.shipped}</td><td class="num">${w.stage_moves}</td></tr>`,
    )
    .join("");
  return (
    '<details class="chart-table-wrap"><summary>Table view — weekly movement</summary>' +
    '<div class="table-scroll"><table class="mini-table">' +
    '<thead><tr><th scope="col">Week</th><th scope="col" class="num">Shipped</th>' +
    '<th scope="col" class="num">Stage moves</th></tr></thead>' +
    `<tbody>${rows}</tbody></table></div></details>`
  );
}

function renderBoardSection(rows: CleanedRow[], metrics: PortfolioMetrics): string {
  const overdueSet = new Set(metrics.overdue_ids);
  const blankSponsorSet = new Set(metrics.blank_sponsor_ids);
  const total = rows.length;

  const filters: Array<[string, string, boolean]> = [
    ["all", `All (${total})`, true],
    ["active", `Active (${metrics.active_count})`, false],
  ];
  for (const stage of STAGES) {
    const short = stage.split(". ")[1]!;
    filters.push([stage, `${short} (${metrics.stage_counts[stage] ?? 0})`, false]);
  }
  const filterBtns = filters
    .map(
      ([val, label, pressed]) =>
        `<button type="button" class="filter-btn" data-filter="${e(val)}" aria-pressed="${pressed ? "true" : "false"}">${e(label)}</button>`,
    )
    .join("");

  const bodyRows = rows.map((row) => {
    const isOverdue = overdueSet.has(row.row_id);
    const isBlankSponsor = blankSponsorSet.has(row.row_id);
    const isActive = !CLOSED_STAGES.has(row.stage);

    let titleCell = `<div class="cell-title">${e(row.title || "—")}</div>`;
    if (row.comment) titleCell += `<div class="cell-comment">${e(row.comment)}</div>`;

    const statusParts = [stagePillHtml(row.stage)];
    if (isOverdue) {
      statusParts.push('<span class="pill pill-warn"><span aria-hidden="true">▲</span> Overdue</span>');
    }
    const statusCell = `<div class="pill-stack">${statusParts.join("")}</div>`;

    const sponsorCell = isBlankSponsor
      ? '<span class="pill pill-warn"><span aria-hidden="true">▲</span> Blank</span>'
      : e(row.sponsor || "—");

    const msParts: string[] = [];
    if (row.milestone) msParts.push(`<div>${e(row.milestone)}</div>`);
    if (row.milestone_date) {
      const dateCls = isOverdue ? "date-warn" : "muted";
      msParts.push(`<div class="cell-date ${dateCls}" translate="no">${e(row.milestone_date)}</div>`);
    }
    const milestoneCell = msParts.join("") || "—";

    const links: string[] = [];
    if (row.key_artifact) {
      links.push(
        `<a class="ext-link" href="${e(row.key_artifact)}" target="_blank" rel="noopener noreferrer">Artifact</a>`,
      );
    }
    if (row.execution_link) {
      if (row.execution_is_url) {
        links.push(
          `<a class="ext-link" href="${e(row.execution_link)}" target="_blank" rel="noopener noreferrer">Tracker</a>`,
        );
      } else {
        links.push(`<span class="code-tag" translate="no">${e(row.execution_link)}</span>`);
      }
    }
    for (const dec of row.decisions) {
      if (dec.is_url) {
        const href = dec.url || dec.text;
        links.push(
          `<a class="ext-link" href="${e(href)}" target="_blank" rel="noopener noreferrer">${e(dec.text)}</a>`,
        );
      } else {
        links.push(`<span class="code-tag">${e(dec.text)}</span>`);
      }
    }
    const linksCell = links.length ? `<div class="link-stack">${links.join(" ")}</div>` : '<span class="muted">—</span>';

    return (
      `<tr data-stage="${e(row.stage)}" data-active="${isActive ? "1" : "0"}">` +
      `<td class="col-id" translate="no">${e(row.row_id)}</td>` +
      `<td class="col-title">${titleCell}</td>` +
      `<td translate="no">${e(row.theme || "—")}</td>` +
      `<td>${statusCell}</td>` +
      `<td>${e(row.role || "—")}</td>` +
      `<td>${sponsorCell}</td>` +
      `<td>${milestoneCell}</td>` +
      `<td class="col-impact">${e(row.impact || "—")}</td>` +
      `<td>${linksCell}</td>` +
      "</tr>"
    );
  });

  const tableHtml = bodyRows.length
    ? '<div class="table-scroll">' +
      '<table class="board-table" id="board-table">' +
      "<thead><tr>" +
      '<th scope="col">ID</th>' +
      '<th scope="col">Initiative</th>' +
      '<th scope="col">Theme</th>' +
      '<th scope="col">Stage / Status</th>' +
      '<th scope="col">Role</th>' +
      '<th scope="col">Sponsor</th>' +
      '<th scope="col">Milestone</th>' +
      '<th scope="col">Impact</th>' +
      '<th scope="col">Links</th>' +
      "</tr></thead>" +
      `<tbody>${bodyRows.join("")}</tbody>` +
      "</table></div>"
    : '<div class="empty-state">' +
      '<div class="empty-glyph" aria-hidden="true">[ ]</div>' +
      '<div class="empty-title">No initiatives on the board</div>' +
      '<p class="prose-line">Pass a board CSV via --board or include rows in the view JSON.</p>' +
      "</div>";

  return (
    '<section aria-labelledby="sec-board">' +
    '<h2 id="sec-board" class="sec-head">Portfolio board</h2>' +
    '<div class="filter-bar" role="group" aria-label="Filter initiatives by stage">' +
    filterBtns +
    `<span class="filter-status" id="filter-status" aria-live="polite">Showing ${total} of ${total}</span>` +
    "</div>" +
    '<div class="panel reveal">' +
    `<div class="strip"><span>Initiatives // <em class="strip-note">${total} rows</em></span>` +
    '<span class="strip-meta">board</span></div>' +
    `<div class="panel-body panel-body-tight">${tableHtml}</div>` +
    "</div>" +
    "</section>"
  );
}

const CSS_TEMPLATE = `
:root {
  color-scheme: light;
  --mono: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --sig-l: __SIG_L__; --ink-l: __INK_L__; --on-l: __ON_L__;
  --sig-d: __SIG_D__; --ink-d: __INK_D__; --on-d: __ON_D__;
  --bg: light-dark(#EAEAE7, #0D0E0F);
  --dot: light-dark(#C9C9C5, #25272A);
  --surface: light-dark(#F5F5F2, #151719);
  --sunken: light-dark(#E0E0DC, #090A0B);
  --fg: light-dark(#141414, #E3E5E8);
  --muted: light-dark(#575757, #8D939B);
  --line: light-dark(#141414, #454A52);
  --soft: light-dark(#C4C4BF, #2A2D32);
  --signal: light-dark(var(--sig-l), var(--sig-d));
  --signal-ink: light-dark(var(--ink-l), var(--ink-d));
  --on-signal: light-dark(var(--on-l), var(--on-d));
  --strip-signal: light-dark(var(--sig-d), var(--sig-l));
  --info: light-dark(#4A5568, #9AA4B2);
  --ok: light-dark(#1A7F37, #3FB950);
  --warn: light-dark(#8A5A00, #D29922);
  --crit: light-dark(#C62531, #F85149);
  --cat-1: light-dark(#0961BB, #1467C2);
  --cat-2: light-dark(#17B6A8, #00B0A2);
  --cat-3: light-dark(#7347AF, #794DB6);
  --cat-4: light-dark(#EB7C33, #E4762C);
  --cat-5: light-dark(#A43068, #AB366E);
  --t-instant: 80ms; --t-fast: 150ms; --t-base: 220ms; --t-slow: 360ms; --t-data: 600ms;
  --e-out: cubic-bezier(.2, .8, .2, 1);
  --e-in: cubic-bezier(.4, 0, 1, 1);
  --e-move: cubic-bezier(.6, 0, .2, 1);
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; } }
:root[data-theme="dark"] { color-scheme: dark; }
:root[data-mode="light"] { color-scheme: light; }
:root[data-mode="dark"] { color-scheme: dark; }

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
@media (pointer: fine) { html { overscroll-behavior: none; } }

body {
  margin: 0;
  background-color: var(--bg);
  color: var(--fg);
  font: 400 0.86rem/1.65 var(--mono);
  min-height: 100vh;
}

.skip-link {
  position: absolute;
  left: -9999px;
  top: 8px;
  z-index: 100;
  background: var(--fg);
  color: var(--bg);
  padding: 8px 14px;
  border-radius: 999px;
  font: 500 0.75rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  text-decoration: none;
}
.skip-link:focus-visible { left: 16px; }

:focus-visible {
  outline: 2px solid var(--signal);
  outline-offset: 2px;
}

button, a, summary { touch-action: manipulation; -webkit-tap-highlight-color: transparent; }

/* Sticky top bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 10px max(16px, env(safe-area-inset-right, 0px)) 10px max(16px, env(safe-area-inset-left, 0px));
}
.topbar-inner {
  max-width: 1120px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.topbar-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.topbar-title {
  font-weight: 500;
  font-size: 0.86rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 34ch;
}
.meta-chip {
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  border: 1px solid var(--soft);
  border-radius: 999px;
  padding: 4px 9px;
  white-space: nowrap;
}
.meta-chip-brand {
  border-color: var(--signal);
  color: var(--signal-ink);
  background: color-mix(in srgb, var(--signal) 12%, var(--surface));
}
.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  transition: transform var(--t-instant) var(--e-out), background-color var(--t-fast) var(--e-out), color var(--t-fast) var(--e-out);
}
.btn:hover { background: var(--sunken); }
.btn:active { transform: translateY(1px); }
@media (pointer: coarse) { .btn { min-height: 44px; padding: 0 16px; } }

/* Ops Console v2.3 Theme Toggle */
.theme-btn {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  cursor: pointer;
  flex: none;
  transition: transform 80ms cubic-bezier(.2, .8, .2, 1);
}
.theme-btn:hover { background: var(--sunken); }
.theme-btn:active { transform: translateY(1px) scale(.96); }
@media (pointer: coarse) { .theme-btn { width: 44px; height: 44px; } }
.theme-btn svg {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
  overflow: visible;
}
.theme-btn .core, .theme-btn .rays line {
  transform-box: view-box;
  transform-origin: 12px 12px;
  transition: transform 220ms cubic-bezier(.6, 0, .2, 1), opacity 150ms;
}
.theme-btn .rays line { transition-delay: calc(var(--i) * 18ms + 120ms); }
.theme-btn .core { transition-delay: 120ms; }
.theme-btn .moon {
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
  transition: stroke-dashoffset 220ms cubic-bezier(.4, 0, 1, 1);
}
.theme-btn[aria-pressed="true"] .core { transform: scale(.4); opacity: 0; transition-delay: 0ms; }
.theme-btn[aria-pressed="true"] .rays line { transform: scale(.45); opacity: 0; transition-delay: calc(var(--i) * 18ms); }
.theme-btn[aria-pressed="true"] .moon {
  stroke-dashoffset: 0;
  transition: stroke-dashoffset 360ms cubic-bezier(.6, 0, .2, 1) 140ms;
}
::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
::view-transition-new(root) { animation: theme-reveal 360ms cubic-bezier(.6, 0, .2, 1); }
@keyframes theme-reveal {
  from { clip-path: circle(0 at var(--vx, 100%) var(--vy, 0)); }
  to { clip-path: circle(150vmax at var(--vx, 100%) var(--vy, 0)); }
}

/* Main shell */
.shell {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 16px 48px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

section { display: flex; flex-direction: column; gap: 16px; }

.sec-head {
  margin: 0;
  font: 500 1rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  scroll-margin-top: 72px;
  text-wrap: balance;
}
.sec-head::before { content: "## "; color: var(--signal); }

/* Console header */
.panel {
  background: var(--surface);
  border: 1px dashed var(--line);
  border-radius: 3px;
  min-width: 0;
}
.console-header { padding: 20px 18px; display: flex; flex-direction: column; gap: 12px; }
.eyebrow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.led {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--signal);
  animation: pulse 2s ease-in-out infinite;
  flex: none;
}
h1.display-title {
  margin: 0;
  font: 500 clamp(1.6rem, 3.2vw, 2.5rem)/1.15 var(--mono);
  letter-spacing: -0.03em;
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.prompt { color: var(--signal); }
.cursor {
  display: inline-block;
  color: var(--signal);
  margin-left: 2px;
  animation: blink 1s steps(1) infinite;
}

.alert-stack { display: flex; flex-direction: column; gap: 8px; }
.alert {
  border: 1px solid var(--warn);
  background: color-mix(in srgb, var(--warn) 9%, var(--surface));
  border-radius: 3px;
  padding: 10px 14px;
  font: 400 0.86rem/1.5 var(--mono);
  color: var(--fg);
}
.alert-tag {
  font: 500 0.75rem/1 var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--warn);
  margin-right: 4px;
}

/* Strip header */
.strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--fg);
  color: var(--bg);
  padding: 7px 14px;
  border-radius: 3px 3px 0 0;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
}
.strip-note { font-style: normal; color: var(--strip-signal); }
.strip-meta { color: var(--bg); opacity: 0.8; white-space: nowrap; }
.panel-body { padding: 18px; }
.panel-body-tight { padding: 0; }

/* Summary, moves, shipped */
.summary-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font: 400 1rem/1.7 var(--sans);
  max-width: 68ch;
}
.summary-list li { display: flex; gap: 10px; align-items: baseline; }
.arrow { color: var(--signal-ink); font-family: var(--mono); font-weight: 500; flex: none; }
.muted-note { margin: 0; color: var(--muted); font: 400 0.95rem/1.6 var(--sans); }

.two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.one-col { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.sub-gap { margin-top: 0; }
@media (max-width: 860px) { .two-col { grid-template-columns: minmax(0, 1fr); } }

.stack-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 14px; }
.move-item, .ship-item { padding-bottom: 12px; border-bottom: 1px dashed var(--soft); }
.move-item:last-child, .ship-item:last-child { padding-bottom: 0; border-bottom: none; }
.move-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.item-title { font: 500 0.88rem/1.45 var(--mono); color: var(--fg); }
.move-transition { margin-top: 4px; font: 400 0.78rem/1.4 var(--mono); }
.sig-ink { color: var(--signal-ink); }
.prose-line { margin: 6px 0 0; font: 400 0.96rem/1.65 var(--sans); color: var(--fg); max-width: 68ch; }
.ref-row { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 10px; }

/* Stat tiles */
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 16px;
}
.stat-tile { padding: 16px 18px; display: flex; flex-direction: column; gap: 6px; }
.stat-label {
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.stat-value-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.stat-value {
  font: 500 2rem/1.1 var(--mono);
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  color: var(--fg);
}
.stat-unit { font: 400 0.78rem/1.2 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.stat-context { font: 400 0.75rem/1.4 var(--mono); color: var(--muted); }

/* Charts */
.chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 16px;
  margin-bottom: 12px;
  font: 400 0.75rem/1.3 var(--mono);
  color: var(--fg);
}
.legend-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; flex: none; }
.swatch-dashed { background: transparent; border: 1.5px dashed var(--line); }
.swatch-warn { background: color-mix(in srgb, var(--warn) 16%, var(--surface)); border: 1.5px solid var(--warn); }
.swatch-line { width: 12px; height: 2px; background: var(--signal); border-radius: 0; }
.swatch-diamond { width: 8px; height: 8px; transform: rotate(45deg); background: var(--fg); border-radius: 0; }

.chart-host { position: relative; width: 100%; min-height: 44px; }
.chart-host svg { display: block; width: 100%; height: auto; overflow: visible; }
.chart-subhead {
  margin: 18px 0 10px;
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.chart-subhead:first-child { margin-top: 0; }

.chart-tooltip {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  background: var(--fg);
  color: var(--bg);
  border: 1px solid var(--line);
  border-radius: 3px;
  box-shadow: 0 0 0 3px var(--bg);
  padding: 5px 9px;
  font: 500 0.7rem/1.35 var(--mono);
  white-space: nowrap;
  max-width: calc(100% - 8px);
  overflow: hidden;
  text-overflow: ellipsis;
  left: 0;
  top: 0;
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--t-instant) var(--e-out);
}
.chart-tooltip[data-visible="1"] { opacity: 1; visibility: visible; }

.chart-table-wrap {
  margin-top: 14px;
  border-top: 1px dashed var(--soft);
  padding-top: 10px;
}
.chart-table-wrap summary {
  cursor: pointer;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.chart-table-wrap summary::-webkit-details-marker { display: none; }
.chart-table-wrap summary::before {
  content: "▸";
  display: inline-block;
  transition: transform var(--t-base) var(--e-move);
}
.chart-table-wrap[open] summary::before { transform: rotate(90deg); }
.chart-table-wrap summary:hover { color: var(--fg); }

.empty-state {
  border: 1px dashed var(--soft);
  border-radius: 3px;
  padding: 24px 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.empty-glyph { font: 500 1.2rem/1 var(--mono); color: var(--muted); }
.empty-title { font: 500 0.88rem/1.4 var(--mono); color: var(--fg); }

/* Filters & Board Table */
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.filter-btn {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
  transition: background-color var(--t-fast) var(--e-out), color var(--t-fast) var(--e-out), transform var(--t-instant) var(--e-out);
}
.filter-btn:hover { background: var(--sunken); }
.filter-btn:active { transform: translateY(1px); }
.filter-btn[aria-pressed="true"] {
  background: var(--fg);
  color: var(--bg);
}
@media (pointer: coarse) { .filter-btn { min-height: 44px; padding: 6px 14px; } }
.filter-status {
  margin-left: auto;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
table.board-table, table.mini-table {
  width: 100%;
  border-collapse: collapse;
  font: 400 0.84rem/1.55 var(--mono);
  font-variant-numeric: tabular-nums;
}
table.mini-table { margin-top: 10px; font-size: 0.78rem; }
table.board-table th, table.mini-table th {
  text-align: left;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
table.board-table td, table.mini-table td {
  padding: 11px 12px;
  border-bottom: 1px dashed var(--soft);
  vertical-align: top;
}
table.board-table tbody tr:last-child td, table.mini-table tbody tr:last-child td { border-bottom: none; }
table.board-table th.num, table.board-table td.num,
table.mini-table th.num, table.mini-table td.num { text-align: right; white-space: nowrap; }
.col-id { white-space: nowrap; font-weight: 500; }
.col-title { min-width: 190px; }
.col-impact { min-width: 210px; max-width: 320px; font-family: var(--sans); font-size: 0.9rem; line-height: 1.5; }
.cell-title { font-weight: 500; color: var(--fg); }
.cell-comment { margin-top: 4px; font: 400 0.8rem/1.45 var(--sans); color: var(--muted); }
.cell-date { font-size: 0.76rem; margin-top: 2px; font-variant-numeric: tabular-nums; }
.date-warn { color: var(--warn); font-weight: 500; }
.muted { color: var(--muted); }

/* Status pills (symbol + word) */
.pill-stack { display: flex; flex-wrap: wrap; gap: 6px; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid currentColor;
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  white-space: nowrap;
}
.pill-signal { color: var(--signal-ink); background: color-mix(in srgb, var(--signal) 16%, var(--surface)); }
.pill-ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, var(--surface)); }
.pill-warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, var(--surface)); }
.pill-crit { color: var(--crit); background: color-mix(in srgb, var(--crit) 10%, var(--surface)); }
.pill-info { color: var(--info); background: color-mix(in srgb, var(--info) 10%, var(--surface)); }
.pill-muted { color: var(--muted); background: var(--surface); }

.code-tag {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 3px;
  background: var(--sunken);
  border: 1px solid var(--soft);
  font: 400 0.76rem/1.3 var(--mono);
  color: var(--fg);
  white-space: nowrap;
}
.ext-link {
  color: var(--signal-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  font-size: 0.78rem;
  white-space: nowrap;
}
.ext-link:hover { color: var(--fg); }
.link-stack { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }

.page-footer {
  max-width: 1120px;
  margin: 0 auto;
  padding: 12px 16px 32px;
  border-top: 1px dashed var(--soft);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
}

/* Visually hidden live status + Ops Console flat toast */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.ops-toast {
  position: fixed;
  right: max(16px, env(safe-area-inset-right, 0px));
  bottom: max(16px, env(safe-area-inset-bottom, 0px));
  z-index: 90;
  max-width: min(440px, calc(100vw - 32px));
  background: var(--surface);
  color: var(--fg);
  border: 1px solid var(--ok);
  border-radius: 3px;
  box-shadow: 0 0 0 3px var(--bg);
  padding: 10px 14px;
  font: 400 0.8rem/1.45 var(--mono);
  opacity: 0;
  visibility: hidden;
  transform: translateY(12px);
  pointer-events: none;
  transition: opacity var(--t-fast) var(--e-in), transform var(--t-fast) var(--e-in), visibility 0s linear var(--t-fast);
}
.ops-toast[data-visible="1"] {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
  pointer-events: auto;
  transition: opacity var(--t-base) var(--e-out), transform var(--t-base) var(--e-out), visibility 0s;
}
.ops-toast-warn { border-color: var(--warn); }
.ops-toast-tag { font-weight: 500; color: var(--ok); }
.ops-toast-warn .ops-toast-tag { color: var(--warn); }
.ops-toast-link {
  display: inline-block;
  margin-left: 8px;
  color: var(--signal-ink);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
  white-space: nowrap;
}

/* Motion (Ops Console v2.3) */
@keyframes rise { from { opacity: 0; transform: translateY(6px); } }
@keyframes blink { 50% { opacity: 0; } }
@keyframes pulse { 50% { opacity: 0.35; } }
@keyframes fillx { from { transform: scaleX(0); } }
@keyframes growy { from { transform: scaleY(0); } }

.reveal { animation: rise var(--t-base) var(--e-out) both; }
.svg-fillx { transform-box: fill-box; transform-origin: left center; animation: fillx var(--t-data) var(--e-out) both; }
.svg-growy { transform-box: fill-box; transform-origin: center bottom; animation: growy var(--t-data) var(--e-out) both; }

/* Reduced motion */
@media (prefers-reduced-motion: reduce) {
  .reveal, .led, .cursor, .svg-fillx, .svg-growy { animation: none !important; }
  .theme-btn *, .btn, .filter-btn, .chart-tooltip, .chart-table-wrap summary::before { transition: none !important; }
  .ops-toast { transform: none !important; transition: opacity 100ms linear !important; }
  ::view-transition-new(root) { animation: none !important; }
}

/* More contrast */
@media (prefers-contrast: more) {
  :root { --muted: var(--fg); --soft: var(--line); }
  body { background-image: none; }
  .panel, .empty-state, .chart-table-wrap,
  table.board-table td, table.mini-table td, .move-item, .ship-item, .page-footer {
    border-style: solid;
  }
}

/* Print layout */
@media print {
  :root, :root[data-mode="dark"], :root[data-theme="dark"] {
    color-scheme: light !important;
    --bg: #FFFFFF !important;
    --surface: #FFFFFF !important;
    --sunken: #F0F0ED !important;
    --fg: #141414 !important;
    --muted: #575757 !important;
    --line: #141414 !important;
    --soft: #C4C4BF !important;
    --signal: var(--sig-l) !important;
    --signal-ink: var(--ink-l) !important;
    --on-signal: var(--on-l) !important;
    --strip-signal: var(--sig-d) !important;
    --info: #4A5568 !important;
    --ok: #1A7F37 !important;
    --warn: #8A5A00 !important;
    --crit: #C62531 !important;
  }
  body {
    background: #FFFFFF !important;
    background-image: none !important;
    color: #141414 !important;
    font-size: 9pt;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
  }
  .topbar { position: static; background: #FFFFFF; }
  .topbar-actions, .filter-bar, [data-theme-toggle], .skip-link, .chart-tooltip, .ops-toast { display: none !important; }
  .cursor, .led, .reveal, .svg-fillx, .svg-growy { animation: none !important; opacity: 1 !important; }
  .panel, .stat-tile, .alert, tr { break-inside: avoid; }
  .chart-host svg { max-width: 100%; width: 100%; height: auto; }
  .table-scroll { overflow: visible; }
  table.board-table tr[hidden] { display: table-row !important; }
}
`;

const JS_TEMPLATE = `
(function () {
  "use strict";

  /* 1. Ops Console v2.3 Theme Toggle */
  (function () {
    var root = document.documentElement, KEY = "ops-theme", mq = window.matchMedia("(prefers-color-scheme: dark)");
    var btns = [].slice.call(document.querySelectorAll("[data-theme-toggle]"));
    function sys() { var t = root.getAttribute("data-theme"); return t ? t === "dark" : mq.matches; }
    function isDark() { var m = root.getAttribute("data-mode"); return m ? m === "dark" : sys(); }
    function paint() {
      var d = isDark();
      btns.forEach(function (b) {
        b.setAttribute("aria-pressed", String(d));
        b.setAttribute("aria-label", d ? "Switch to light theme" : "Switch to dark theme");
        b.title = b.getAttribute("aria-label");
      });
    }
    function set(dark) {
      if (dark === sys()) {
        root.removeAttribute("data-mode");
        try { localStorage.removeItem(KEY); } catch (e) {}
      } else {
        root.setAttribute("data-mode", dark ? "dark" : "light");
        try { localStorage.setItem(KEY, dark ? "dark" : "light"); } catch (e) {}
      }
      paint();
    }
    try {
      var saved = localStorage.getItem(KEY);
      if (saved === "dark" || saved === "light") root.setAttribute("data-mode", saved);
    } catch (e) {}
    paint();
    btns.forEach(function (b) {
      b.addEventListener("click", function () {
        var next = !isDark(), r = b.getBoundingClientRect();
        var still = root.getAttribute("data-motion") === "off" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!document.startViewTransition || still) { set(next); return; }
        root.style.setProperty("--vx", (r.left + r.width / 2) + "px");
        root.style.setProperty("--vy", (r.top + r.height / 2) + "px");
        document.startViewTransition(function () { set(next); });
      });
    });
    if (mq.addEventListener) mq.addEventListener("change", paint);
    new MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ["data-theme", "data-mode"] });
  })();

  /* Print button */
  var printBtn = document.getElementById("print-btn");
  if (printBtn) {
    printBtn.addEventListener("click", function () { window.print(); });
  }

  /* 2. Board stage filters */
  (function () {
    var btns = [].slice.call(document.querySelectorAll("[data-filter]"));
    var rows = [].slice.call(document.querySelectorAll("#board-table tbody tr"));
    var status = document.getElementById("filter-status");
    if (!btns.length) return;

    function applyFilter(val, syncUrl) {
      var shown = 0;
      rows.forEach(function (tr) {
        var stage = tr.getAttribute("data-stage") || "";
        var active = tr.getAttribute("data-active") === "1";
        var match = val === "all" || (val === "active" ? active : stage === val);
        tr.hidden = !match;
        if (match) shown += 1;
      });
      btns.forEach(function (b) {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-filter") === val));
      });
      if (status) status.textContent = "Showing " + shown + " of " + rows.length;
      if (syncUrl && window.history && window.history.replaceState) {
        try {
          var url = new URL(window.location.href);
          if (val === "all") url.searchParams.delete("stage");
          else url.searchParams.set("stage", val);
          window.history.replaceState(null, "", url.toString());
        } catch (e) {}
      }
    }

    btns.forEach(function (b) {
      b.addEventListener("click", function () {
        applyFilter(b.getAttribute("data-filter") || "all", true);
      });
    });

    try {
      var initStage = new URLSearchParams(window.location.search).get("stage");
      if (initStage && btns.some(function (b) { return b.getAttribute("data-filter") === initStage; })) {
        applyFilter(initStage, false);
      }
    } catch (e) {}
  })();

  /* 3. Embedded data + Open in Outlook clipboard fallback */
  var dataEl = document.getElementById("portfolio-data");
  if (!dataEl) return;
  var DATA;
  try { DATA = JSON.parse(dataEl.textContent || "{}"); } catch (e) { return; }

  (function () {
    var btn = document.querySelector("[data-open-outlook]");
    if (!btn) return;
    var toastEl = document.getElementById("ops-toast");
    var liveEl = document.getElementById("outlook-live-status");
    var toastTimer = null;
    var liveTimer = null;
    var busy = false;

    function showToast(tag, message, isWarn, actionUrl, actionLabel) {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = null;
      }
      if (toastEl) {
        toastEl.className = isWarn ? "ops-toast ops-toast-warn" : "ops-toast";
        toastEl.textContent = "";
        var tagNode = document.createElement("span");
        tagNode.className = "ops-toast-tag";
        tagNode.textContent = tag + " ";
        var msgNode = document.createElement("span");
        msgNode.textContent = message;
        toastEl.appendChild(tagNode);
        toastEl.appendChild(msgNode);
        if (actionUrl) {
          var linkNode = document.createElement("a");
          linkNode.className = "ops-toast-link";
          linkNode.href = actionUrl;
          linkNode.target = "_blank";
          linkNode.rel = "noopener noreferrer";
          linkNode.textContent = actionLabel || "Open Outlook \\u2192";
          toastEl.appendChild(linkNode);
        }
        toastEl.setAttribute("data-visible", "1");
        toastEl.setAttribute("aria-hidden", "false");
        toastTimer = setTimeout(function () {
          toastEl.setAttribute("data-visible", "0");
          toastEl.setAttribute("aria-hidden", "true");
          toastTimer = null;
        }, 8000);
      }
      if (liveEl) {
        liveEl.textContent = "";
        liveTimer = setTimeout(function () {
          liveEl.textContent = tag + " " + message;
          liveTimer = null;
        }, 20);
      }
    }

    function copyRichFallback(htmlStr, plainStr) {
      try {
        var box = document.createElement("div");
        box.setAttribute("aria-hidden", "true");
        box.style.position = "fixed";
        box.style.left = "-9999px";
        box.style.top = "0";
        box.style.opacity = "0";
        box.style.pointerEvents = "none";
        box.textContent = plainStr || " ";
        document.body.appendChild(box);
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(box);
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        var handled = false;
        var onCopy = function (ev) {
          if (ev.clipboardData) {
            ev.preventDefault();
            ev.clipboardData.setData("text/html", htmlStr);
            ev.clipboardData.setData("text/plain", plainStr);
            handled = true;
          }
        };
        document.addEventListener("copy", onCopy, true);
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } finally {
          document.removeEventListener("copy", onCopy, true);
          if (sel) sel.removeAllRanges();
          if (box.parentNode) box.parentNode.removeChild(box);
        }
        return Boolean(ok && handled);
      } catch (e) {
        return false;
      }
    }

    function copyRichAsync(htmlStr, plainStr) {
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.write === "function" &&
        typeof window.ClipboardItem === "function"
      ) {
        try {
          var item = new window.ClipboardItem({
            "text/html": new Blob([htmlStr], { type: "text/html" }),
            "text/plain": new Blob([plainStr], { type: "text/plain" })
          });
          return navigator.clipboard.write([item]).then(
            function () { return true; },
            function () { return false; }
          );
        } catch (e) {
          return Promise.resolve(false);
        }
      }
      return Promise.resolve(false);
    }

    function finishCopy(copied, isSandboxed, composeUrl) {
      if (isSandboxed) {
        if (copied) {
          showToast("\\u2713 OK //", "Email HTML copied \\u2014 switch to Outlook and press Cmd/Ctrl+V", false);
        } else {
          showToast("\\u25B2 WARN //", "Clipboard blocked \\u2014 allow clipboard access and try again, or copy the summary above", true);
        }
        return;
      }
      window.open(composeUrl, "_blank", "noopener,noreferrer");
      if (copied) {
        showToast("\\u2713 OK //", "Email HTML copied \\u2014 press Cmd/Ctrl+V in Outlook", false, composeUrl, "Open Outlook \\u2192");
      } else {
        showToast("\\u25B2 WARN //", "Clipboard blocked \\u2014 allow clipboard access and try again, or copy the summary above", true, composeUrl, "Open Outlook \\u2192");
      }
    }

    btn.addEventListener("click", function () {
      if (busy) return;
      var email = (DATA && DATA.outlook_email) || {};
      var subject = String(email.subject || document.title || "");
      var htmlBody = String(email.html || "");
      var plainBody = String(email.plain || "");
      var composeUrl = "https://outlook.cloud.microsoft/mail/deeplink/compose?subject=" + encodeURIComponent(subject);
      var isSandboxed = (window.origin === "null");
      if (isSandboxed) {
        var copied = copyRichFallback(htmlBody, plainBody);
        finishCopy(copied, true, composeUrl);
        return;
      }
      busy = true;
      copyRichAsync(htmlBody, plainBody).then(function (copied) {
        if (!copied) copied = copyRichFallback(htmlBody, plainBody);
        busy = false;
        finishCopy(copied, false, composeUrl);
      }, function () {
        var copied = copyRichFallback(htmlBody, plainBody);
        busy = false;
        finishCopy(copied, false, composeUrl);
      });
    });
  })();

  /* 4. ResizeObserver SVG charts */

  var SVG_NS = "http://www.w3.org/2000/svg";
  var STAGES = ["1. Exploring", "2. Committed", "3. Delivering", "4. Delivered", "5. Stopped"];
  var CAT_VARS = ["var(--cat-1)", "var(--cat-2)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)"];
  var CAT_TEXT = ["#FFFFFF", "#111111", "#FFFFFF", "#111111", "#FFFFFF"];
  var REDUCED = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { node.setAttribute(k, String(attrs[k])); });
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function truncate(str, maxChars) {
    if (!str || str.length <= maxChars) return str || "";
    return str.slice(0, Math.max(1, maxChars - 1)) + "\\u2026";
  }

  function fmtTick(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
    if (n >= 10000) return (n / 1000).toFixed(n % 1000 === 0 ? 0 : 1) + "K";
    return String(n);
  }

  function parseIso(s) {
    if (!s) return null;
    var p = s.split("-");
    if (p.length !== 3) return null;
    return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }

  function isoWeekLabel(ms) {
    var d = new Date(ms);
    var day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    var yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
    var wk = Math.ceil((((d.getTime() - yearStart) / 86400000) + 1) / 7);
    return "W" + (wk < 10 ? "0" + wk : String(wk));
  }

  function topRoundedRectPath(x, y, w, h, r) {
    if (h <= 0 || w <= 0) return "";
    var rr = Math.min(r, w / 2, h);
    return (
      "M" + x + "," + (y + h) +
      "V" + (y + rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + rr) + "," + y +
      "H" + (x + w - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w) + "," + (y + rr) +
      "V" + (y + h) + "Z"
    );
  }

  function rightRoundedRectPath(x, y, w, h, r) {
    if (h <= 0 || w <= 0) return "";
    var rr = Math.min(r, h / 2, w);
    return (
      "M" + x + "," + y +
      "H" + (x + w - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w) + "," + (y + rr) +
      "V" + (y + h - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w - rr) + "," + (y + h) +
      "H" + x + "Z"
    );
  }

  function ensureTooltip(host) {
    var tip = host.querySelector(".chart-tooltip");
    if (!tip) {
      tip = document.createElement("div");
      tip.className = "chart-tooltip";
      tip.setAttribute("data-visible", "0");
      host.appendChild(tip);
    }
    return tip;
  }

  function bindTooltip(host, target, text, anchorX, anchorY) {
    var tip = ensureTooltip(host);
    function show() {
      tip.textContent = text;
      tip.setAttribute("data-visible", "1");
      var hw = host.clientWidth || 300;
      var hh = host.clientHeight || 120;
      var tw = tip.offsetWidth || 120;
      var th = tip.offsetHeight || 28;
      var left = Math.max(4, Math.min(hw - tw - 4, anchorX - tw / 2));
      var top = anchorY - th - 10;
      if (top < 4) top = Math.min(hh - th - 4, anchorY + 14);
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.round(Math.max(4, top)) + "px";
    }
    function hide() {
      tip.setAttribute("data-visible", "0");
      tip.style.left = "0px";
      tip.style.top = "0px";
    }
    target.addEventListener("mouseenter", show);
    target.addEventListener("mouseleave", hide);
    target.addEventListener("focus", show);
    target.addEventListener("blur", hide);
  }

  function clearSvg(host) {
    var old = host.querySelector("svg");
    if (old) old.remove();
    var tip = host.querySelector(".chart-tooltip");
    if (tip) {
      tip.setAttribute("data-visible", "0");
      tip.style.left = "0px";
      tip.style.top = "0px";
    }
  }

  function renderSegmentedBar(host, items, ariaLabel) {
    var width = Math.max(220, Math.floor(host.clientWidth || 600));
    clearSvg(host);
    var total = items.reduce(function (acc, it) { return acc + it.value; }, 0);
    if (total <= 0) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";
    var nonZero = items.filter(function (it) { return it.value > 0; });
    var gap = 2;
    var barH = 28;
    var usable = Math.max(40, width - gap * Math.max(0, nonZero.length - 1));
    var svg = el("svg", {
      width: width,
      height: barH,
      viewBox: "0 0 " + width + " " + barH,
      role: "img",
      "aria-label": ariaLabel
    });

    var cursor = 0;
    var acc = 0;
    var prevPx = 0;
    nonZero.forEach(function (it, idx) {
      acc += it.value;
      var targetPx = idx === nonZero.length - 1 ? usable : Math.round((acc / total) * usable);
      var segW = idx === nonZero.length - 1
        ? Math.max(2, width - cursor)
        : Math.max(2, targetPx - prevPx);
      prevPx += segW;
      var g = el("g", {
        role: "group",
        tabindex: "0",
        "aria-label": it.label + ": " + it.value + " (" + Math.round((it.value / total) * 100) + "%)"
      });
      var rect = el("rect", {
        x: cursor,
        y: 0,
        width: segW,
        height: barH,
        rx: 4,
        ry: 4,
        fill: it.color
      });
      if (animate) rect.setAttribute("class", "svg-fillx");
      g.appendChild(rect);
      var pct = Math.round((it.value / total) * 100);
      if (segW >= 42) {
        g.appendChild(el("text", {
          x: cursor + segW / 2,
          y: barH / 2 + 4,
          "text-anchor": "middle",
          fill: it.textColor,
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, pct + "%"));
      }
      bindTooltip(host, g, it.label + ": " + it.value + " (" + pct + "%)", cursor + segW / 2, 2);
      svg.appendChild(g);
      cursor += segW + gap;
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderStageSplit(host) {
    var counts = (DATA.metrics && DATA.metrics.stage_counts) || {};
    var items = STAGES.map(function (st, idx) {
      return {
        label: st,
        value: Number(counts[st] || 0),
        color: CAT_VARS[idx],
        textColor: CAT_TEXT[idx]
      };
    });
    var total = items.reduce(function (a, b) { return a + b.value; }, 0);
    var summary = items.filter(function (i) { return i.value > 0; })
      .map(function (i) { return i.label + " " + i.value; }).join(", ");
    renderSegmentedBar(host, items, "Stage split across " + total + " initiatives: " + summary + ".");
  }

  function renderRoleSplit(host) {
    var counts = (DATA.metrics && DATA.metrics.role_counts) || {};
    var roles = ["Builds", "Influences", "Runs"];
    var items = roles.map(function (r, idx) {
      return {
        label: r,
        value: Number(counts[r] || 0),
        color: CAT_VARS[idx],
        textColor: CAT_TEXT[idx]
      };
    });
    var total = items.reduce(function (a, b) { return a + b.value; }, 0);
    var summary = items.map(function (i) { return i.label + " " + i.value; }).join(", ");
    renderSegmentedBar(host, items, "Role split across " + total + " initiatives: " + summary + ".");
  }

  function renderThemeBars(host) {
    var width = Math.max(220, Math.floor(host.clientWidth || 460));
    clearSvg(host);
    var themes = (DATA.metrics && DATA.metrics.theme_counts) || [];
    if (!themes.length) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";
    var rowH = 30;
    var barH = 16;
    var maxVal = themes.reduce(function (m, t) { return Math.max(m, Number(t[1] || 0)); }, 1);
    var labelW = Math.min(150, Math.max(96, Math.floor(width * 0.34)));
    var rightPad = 34;
    var plotW = Math.max(60, width - labelW - rightPad - 8);
    var height = themes.length * rowH + 8;
    var maxChars = Math.max(8, Math.floor((labelW - 10) / 7));

    var desc = themes.map(function (t) { return t[0] + " (" + t[1] + ")"; }).join(", ");
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": "Initiatives by theme, ranked largest first: " + desc + "."
    });

    svg.appendChild(el("line", {
      x1: labelW,
      y1: 2,
      x2: labelW,
      y2: height - 4,
      stroke: "var(--line)",
      "stroke-width": 1
    }));

    themes.forEach(function (pair, idx) {
      var name = String(pair[0]);
      var val = Number(pair[1] || 0);
      var y = idx * rowH + 6;
      var bw = Math.max(4, Math.round((val / maxVal) * plotW));
      var g = el("g", { role: "group", tabindex: "0", "aria-label": name + ": " + val + " initiatives" });

      g.appendChild(el("text", {
        x: labelW - 10,
        y: y + 12,
        "text-anchor": "end",
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, truncate(name, maxChars)));

      var bar = el("path", {
        d: rightRoundedRectPath(labelW, y, bw, barH, 4),
        fill: "var(--signal)"
      });
      if (animate) {
        bar.setAttribute("class", "svg-fillx");
        bar.style.animationDelay = (idx * 20) + "ms";
      }
      g.appendChild(bar);

      g.appendChild(el("text", {
        x: labelW + bw + 7,
        y: y + 12,
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11",
        "font-weight": "500"
      }, String(val)));

      bindTooltip(host, g, name + ": " + val + " initiative" + (val === 1 ? "" : "s"), labelW + bw / 2, y);
      svg.appendChild(g);
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderWeeklyMovement(host) {
    var width = Math.max(240, Math.floor(host.clientWidth || 480));
    clearSvg(host);
    var data = DATA.weekly_movement || [];
    if (!data.length) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";

    var rawMax = 1;
    data.forEach(function (d) {
      rawMax = Math.max(rawMax, Number(d.shipped || 0), Number(d.stage_moves || 0));
    });
    var step = rawMax <= 4 ? 1 : Math.ceil(rawMax / 4);
    var yMax = Math.ceil(rawMax / step) * step;

    var height = 210;
    var marginL = yMax >= 1000 ? 40 : 32;
    var marginR = 14;
    var marginT = 20;
    var marginB = 26;
    var plotW = Math.max(100, width - marginL - marginR);
    var plotH = height - marginT - marginB;

    var latest = data[data.length - 1];
    var aria = "Weekly movement across " + data.length + " weeks. Latest (" + latest.week + "): " +
      latest.shipped + " shipped, " + latest.stage_moves + " stage moves.";
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": aria
    });

    for (var tick = 0; tick <= yMax; tick += step) {
      var ty = marginT + plotH - (tick / yMax) * plotH;
      svg.appendChild(el("line", {
        x1: marginL,
        y1: ty,
        x2: width - marginR,
        y2: ty,
        stroke: tick === 0 ? "var(--line)" : "var(--soft)",
        "stroke-width": 1
      }));
      svg.appendChild(el("text", {
        x: marginL - 8,
        y: ty + 4,
        "text-anchor": "end",
        fill: "var(--muted)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, fmtTick(tick)));
    }

    var slotW = plotW / data.length;
    var gap = slotW < 10 ? 1 : 2;
    var barW = slotW < 14
      ? Math.max(1, Math.floor((slotW - gap - 2) / 2))
      : Math.max(6, Math.min(24, Math.floor((slotW - 14) / 2)));
    var labelStride = Math.max(1, Math.ceil(44 / slotW));
    var lastIdx = data.length - 1;

    data.forEach(function (d, idx) {
      var cx = marginL + slotW * idx + slotW / 2;
      var x1 = cx - barW - gap / 2;
      var x2 = cx + gap / 2;
      var sVal = Number(d.shipped || 0);
      var mVal = Number(d.stage_moves || 0);
      var h1 = (sVal / yMax) * plotH;
      var h2 = (mVal / yMax) * plotH;
      var y1 = marginT + plotH - h1;
      var y2 = marginT + plotH - h2;

      var g = el("g", {
        role: "group",
        tabindex: "0",
        "aria-label": d.week + ": " + sVal + " shipped, " + mVal + " stage moves"
      });

      if (h1 > 0) {
        var p1 = el("path", { d: topRoundedRectPath(x1, y1, barW, h1, 4), fill: "var(--cat-1)" });
        if (animate) {
          p1.setAttribute("class", "svg-growy");
          p1.style.animationDelay = (idx * 20) + "ms";
        }
        g.appendChild(p1);
      }
      if (h2 > 0) {
        var p2 = el("path", { d: topRoundedRectPath(x2, y2, barW, h2, 4), fill: "var(--cat-2)" });
        if (animate) {
          p2.setAttribute("class", "svg-growy");
          p2.style.animationDelay = (idx * 20 + 20) + "ms";
        }
        g.appendChild(p2);
      }

      /* Direct labels on latest week bars */
      if (idx === lastIdx && barW >= 5) {
        g.appendChild(el("text", {
          x: x1 + barW / 2,
          y: Math.max(12, y1 - 5),
          "text-anchor": "middle",
          fill: "var(--fg)",
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, String(sVal)));
        g.appendChild(el("text", {
          x: x2 + barW / 2,
          y: Math.max(12, y2 - 5),
          "text-anchor": "middle",
          fill: "var(--fg)",
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, String(mVal)));
      }

      if (idx === lastIdx || (idx % labelStride === 0 && (lastIdx - idx) >= labelStride)) {
        g.appendChild(el("text", {
          x: cx,
          y: height - 6,
          "text-anchor": "middle",
          fill: "var(--muted)",
          "font-family": "var(--mono)",
          "font-size": "11"
        }, truncate(d.week, 8)));
      }

      g.appendChild(el("rect", {
        x: marginL + slotW * idx,
        y: marginT,
        width: slotW,
        height: plotH,
        fill: "transparent"
      }));
      bindTooltip(host, g, d.week + " — " + sVal + " shipped, " + mVal + " stage moves", cx, Math.min(y1, y2));
      svg.appendChild(g);
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderRoadmap(host) {
    var width = Math.max(260, Math.floor(host.clientWidth || 880));
    clearSvg(host);
    var rows = DATA.rows || [];
    var asOfMs = parseIso(DATA.as_of);
    var DAY = 86400000;
    var WEEK = 7 * DAY;
    var overdueSet = {};
    ((DATA.metrics && DATA.metrics.overdue_ids) || []).forEach(function (id) { overdueSet[id] = true; });

    var dated = [];
    rows.forEach(function (r) {
      var sMs = parseIso(r.start_date);
      var mMs = parseIso(r.milestone_date);
      if (sMs === null && mMs === null) return;
      var endMs = mMs !== null ? mMs : (sMs + 28 * DAY);
      var startMs = sMs !== null ? sMs : Math.min(endMs - 21 * DAY, asOfMs ? asOfMs - 14 * DAY : endMs - 21 * DAY);
      if (startMs > endMs) startMs = endMs - 7 * DAY;
      dated.push({ row: r, startMs: startMs, endMs: endMs, milestoneMs: mMs });
    });

    if (!dated.length || asOfMs === null) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";

    var minMs = asOfMs - 7 * DAY;
    var maxMs = asOfMs + 14 * DAY;
    dated.forEach(function (d) {
      minMs = Math.min(minMs, d.startMs);
      maxMs = Math.max(maxMs, d.endMs);
    });
    /* Snap domain to Mondays */
    var minD = new Date(minMs);
    var dayOfWeek = minD.getUTCDay() || 7;
    minMs = Date.UTC(minD.getUTCFullYear(), minD.getUTCMonth(), minD.getUTCDate() - (dayOfWeek - 1));
    maxMs = maxMs + 7 * DAY;
    var totalSpan = Math.max(WEEK, maxMs - minMs);

    var labelW = width < 520 ? 120 : 210;
    var marginR = 24;
    var marginT = 26;
    var marginB = 26;
    var rowH = 34;
    var barH = 16;
    var plotW = Math.max(120, width - labelW - marginR);
    var plotH = dated.length * rowH;
    var height = marginT + plotH + marginB;
    var maxChars = Math.max(10, Math.floor((labelW - 14) / 7));

    function xOf(ms) { return labelW + ((ms - minMs) / totalSpan) * plotW; }

    var aria = "Portfolio roadmap across " + dated.length + " dated initiatives as of " + DATA.as_of +
      ": " + ((DATA.metrics && DATA.metrics.overdue_ids && DATA.metrics.overdue_ids.length) || 0) + " overdue.";
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": aria
    });

    /* Weekly solid gridlines (gated on stride to keep 3-6 clean lines on long spans) */
    var weekCount = Math.ceil(totalSpan / WEEK);
    var pxPerWeek = plotW / Math.max(1, weekCount);
    var minStride = pxPerWeek < 44 ? Math.ceil(44 / Math.max(1, pxPerWeek)) : 1;
    var stride = Math.max(minStride, Math.ceil(weekCount / 6));
    for (var w = 0; w <= weekCount; w++) {
      if (w % stride !== 0) continue;
      var tMs = minMs + w * WEEK;
      var gx = xOf(tMs);
      if (gx > width - marginR + 1) break;
      svg.appendChild(el("line", {
        x1: gx,
        y1: marginT,
        x2: gx,
        y2: marginT + plotH,
        stroke: w === 0 ? "var(--line)" : "var(--soft)",
        "stroke-width": 1
      }));
      svg.appendChild(el("text", {
        x: gx,
        y: height - 6,
        "text-anchor": "middle",
        fill: "var(--muted)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, isoWeekLabel(tMs)));
    }

    /* Solid bottom baseline */
    svg.appendChild(el("line", {
      x1: labelW,
      y1: marginT + plotH,
      x2: width - marginR,
      y2: marginT + plotH,
      stroke: "var(--line)",
      "stroke-width": 1
    }));

    var tx = xOf(asOfMs);

    /* Rows */
    dated.forEach(function (d, idx) {
      var r = d.row;
      var yCenter = marginT + idx * rowH + rowH / 2;
      var barY = yCenter - barH / 2;
      var xStart = xOf(d.startMs);
      var xEnd = xOf(d.endMs);
      var barW = Math.max(10, xEnd - xStart);
      var barX = xEnd - xStart < 10 ? Math.max(labelW, xEnd - barW) : xStart;
      var isOverdue = Boolean(overdueSet[r.row_id]);
      var isClosed = r.stage === "4. Delivered" || r.stage === "5. Stopped";
      var isDelivering = r.stage === "3. Delivering";

      var labelText = r.row_id + " " + (r.title || "");
      var tipText = r.row_id + " " + (r.title || "") + " — " + (isOverdue ? "▲ Overdue" : r.stage) +
        (r.milestone_date ? " · milestone " + r.milestone_date : "");
      var g = el("g", { role: "group", tabindex: "0", "aria-label": tipText });

      if (idx > 0) {
        svg.appendChild(el("line", {
          x1: 0,
          y1: marginT + idx * rowH,
          x2: width - marginR,
          y2: marginT + idx * rowH,
          stroke: "var(--soft)",
          "stroke-width": 1,
          opacity: "0.45"
        }));
      }

      g.appendChild(el("text", {
        x: labelW - 10,
        y: yCenter + 4,
        "text-anchor": "end",
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, truncate(labelText, maxChars)));

      var barAttrs = { x: barX, y: barY, width: barW, height: barH, rx: 3, ry: 3 };
      if (isOverdue) {
        barAttrs.fill = "color-mix(in srgb, var(--warn) 16%, var(--surface))";
        barAttrs.stroke = "var(--warn)";
        barAttrs["stroke-width"] = 1.5;
      } else if (isClosed) {
        barAttrs.fill = "var(--muted)";
      } else if (isDelivering) {
        barAttrs.fill = "var(--signal)";
      } else {
        barAttrs.fill = "none";
        barAttrs.stroke = "var(--line)";
        barAttrs["stroke-width"] = 1.25;
        barAttrs["stroke-dasharray"] = "4 3";
      }
      var rect = el("rect", barAttrs);
      if (animate) {
        rect.setAttribute("class", "svg-fillx");
        rect.style.animationDelay = (idx * 25) + "ms";
      }
      g.appendChild(rect);

      if (d.milestoneMs !== null) {
        var mx = xOf(d.milestoneMs);
        var sz = 5;
        var pts = mx + "," + (yCenter - sz) + " " + (mx + sz) + "," + yCenter + " " +
          mx + "," + (yCenter + sz) + " " + (mx - sz) + "," + yCenter;
        g.appendChild(el("polygon", {
          points: pts,
          fill: isOverdue ? "var(--warn)" : "var(--fg)",
          stroke: "var(--surface)",
          "stroke-width": 1.5
        }));
        if (isOverdue) {
          var overdueEstW = 66;
          var plotRight = width - marginR;
          var rightLimit = tx > mx ? Math.min(plotRight, tx - 4) : plotRight;
          var lblX;
          var lblAnchor;
          if (mx + 9 + overdueEstW <= rightLimit) {
            lblX = mx + 9;
            lblAnchor = "start";
          } else if (mx - 9 - overdueEstW >= labelW + 2) {
            lblX = mx - 9;
            lblAnchor = "end";
          } else {
            lblX = Math.max(labelW + 2, Math.min(plotRight - overdueEstW, mx - overdueEstW / 2));
            lblAnchor = "start";
          }
          g.appendChild(el("text", {
            x: lblX,
            y: yCenter + 4,
            "text-anchor": lblAnchor,
            fill: "var(--warn)",
            "font-family": "var(--mono)",
            "font-size": "11",
            "font-weight": "500",
            "paint-order": "stroke",
            stroke: "var(--surface)",
            "stroke-width": "3",
            "stroke-linejoin": "round"
          }, "\\u25B2 overdue"));
        }
      }

      bindTooltip(host, g, tipText, Math.min(width - marginR - 10, barX + barW / 2), barY);
      svg.appendChild(g);
    });

    /* Today 1.5px signal line + chip */
    svg.appendChild(el("line", {
      x1: tx,
      y1: marginT - 4,
      x2: tx,
      y2: marginT + plotH,
      stroke: "var(--signal)",
      "stroke-width": 1.5
    }));
    var chipW = 52;
    var chipX = Math.max(labelW, Math.min(width - marginR - chipW, tx - chipW / 2));
    svg.appendChild(el("rect", {
      x: chipX,
      y: 2,
      width: chipW,
      height: 18,
      rx: 3,
      ry: 3,
      fill: "var(--surface)",
      stroke: "var(--signal)",
      "stroke-width": 1
    }));
    svg.appendChild(el("text", {
      x: chipX + chipW / 2,
      y: 15,
      "text-anchor": "middle",
      fill: "var(--signal-ink)",
      "font-family": "var(--mono)",
      "font-size": "11",
      "font-weight": "500"
    }, "TODAY"));

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  var RENDERERS = {
    "stage-split": renderStageSplit,
    "roadmap": renderRoadmap,
    "theme-bars": renderThemeBars,
    "role-split": renderRoleSplit,
    "weekly-movement": renderWeeklyMovement
  };

  var hosts = [].slice.call(document.querySelectorAll("[data-chart]"));
  function drawHost(host) {
    var kind = host.getAttribute("data-chart");
    if (kind && RENDERERS[kind]) RENDERERS[kind](host);
  }
  hosts.forEach(drawHost);

  if (typeof ResizeObserver === "function") {
    var ro = new ResizeObserver(function (entries) {
      entries.forEach(function (entry) { drawHost(entry.target); });
    });
    hosts.forEach(function (h) { ro.observe(h); });
  } else {
    window.addEventListener("resize", function () { hosts.forEach(drawHost); });
  }
  window.addEventListener("beforeprint", function () { hosts.forEach(drawHost); });
  window.addEventListener("afterprint", function () { hosts.forEach(drawHost); });
})();
`;

// ---------------------------------------------------------------------------
// Email & standalone HTML rendering
// ---------------------------------------------------------------------------

function emailSubject(cleaned: CleanedView): string {
  if (cleaned.week) return `${cleaned.title} \u2014 ${cleaned.week}`;
  return `${cleaned.title} (${cleaned.as_of})`;
}

function emailHex(color: string): string {
  return color.toUpperCase() === "#FFFFFF" ? "#FFFFFE" : color;
}

function eyebrowText(cleaned: CleanedView): string {
  const parts: string[] = [];
  if (cleaned.scope) parts.push(`${cleaned.scope} portfolio`);
  else parts.push("Portfolio view");
  if (cleaned.audience) parts.push(`Audience: ${cleaned.audience}`);
  parts.push(`As of ${cleaned.as_of}`);
  if (cleaned.week) parts.push(cleaned.week);
  return parts.join(" // ");
}

function alertMessages(overdueIds: string[], blankSponsorIds: string[]): string[] {
  const messages: string[] = [];
  if (overdueIds.length) {
    const n = overdueIds.length;
    const noun = n === 1 ? "initiative is" : "initiatives are";
    messages.push(
      `${n} open ${noun} more than 7 days past milestone (${overdueIds.join(", ")}). ` +
        "Update milestone dates or record a stage move.",
    );
  }
  if (blankSponsorIds.length) {
    const n = blankSponsorIds.length;
    const noun = n === 1 ? "initiative has" : "initiatives have";
    messages.push(
      `${n} committed or later ${noun} a blank sponsor (${blankSponsorIds.join(", ")}). ` +
        "Confirm the accountable executive sponsor.",
    );
  }
  return messages;
}

function renderEmailPlain(cleaned: CleanedView, metrics: PortfolioMetrics): string {
  const total = cleaned.rows.length;
  const deliveringCnt = metrics.stage_counts["3. Delivering"] ?? 0;
  const deliveredCnt = metrics.stage_counts["4. Delivered"] ?? 0;
  const overdueCnt = metrics.overdue_ids.length;
  const lines: string[] = [`> ${cleaned.title}`, eyebrowText(cleaned)];
  if (cleaned.artifact_url) lines.push(`Interactive portfolio: ${cleaned.artifact_url}`);
  lines.push("");
  lines.push(
    `Snapshot: Active ${metrics.active_count}/${total} | Delivering ${deliveringCnt} | Overdue (>7d) ${overdueCnt} | Delivered ${deliveredCnt}`,
  );

  const alerts = alertMessages(metrics.overdue_ids, metrics.blank_sponsor_ids);
  if (alerts.length) {
    lines.push("");
    for (const msg of alerts) lines.push(`\u25b2 WARN // ${msg}`);
  }

  if (cleaned.summary.length) {
    lines.push("");
    lines.push("EXECUTIVE SUMMARY");
    for (const pt of cleaned.summary) lines.push(`- ${pt}`);
  }

  if (cleaned.stage_moves.length) {
    lines.push("");
    lines.push("STAGE MOVES");
    for (const mv of cleaned.stage_moves) {
      const prefix = mv.row_id ? `[${mv.row_id}] ` : "";
      const fromS = mv.from_stage || "New";
      const toS = mv.to_stage || "-";
      const whyS = mv.why ? ` \u2014 ${mv.why}` : "";
      lines.push(`- ${prefix}${mv.title}: ${fromS} -> ${toS}${whyS}`);
    }
  }

  if (cleaned.shipped.length) {
    lines.push("");
    lines.push("WHAT SHIPPED");
    for (const item of cleaned.shipped) {
      const outcome = item.outcome ? `: ${item.outcome}` : "";
      const refs = item.refs.map((r) => (r.url ? `${r.label} (${r.url})` : r.label)).join(", ");
      const refTail = refs ? ` [${refs}]` : "";
      lines.push(`- ${item.title}${outcome}${refTail}`);
    }
  }

  lines.push("");
  lines.push(`${cleaned.title} // as of ${cleaned.as_of}`);
  return lines.join("\n");
}

function renderEmailParts(
  cleaned: CleanedView,
  metrics: PortfolioMetrics,
  brandName: string,
  palette: BrandPalette,
  isPlaceholder: boolean,
): [string, string] {
  const mono = "'JetBrains Mono',Consolas,Menlo,'Courier New',monospace";
  const sans = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif";

  const sigL = emailHex(palette.light.signal);
  const inkL = emailHex(palette.light.ink);
  const sigD = emailHex(palette.dark.signal);
  const inkD = emailHex(palette.dark.ink);

  const total = cleaned.rows.length;
  const deliveringCnt = metrics.stage_counts["3. Delivering"] ?? 0;
  const deliveredCnt = metrics.stage_counts["4. Delivered"] ?? 0;
  const stoppedCnt = metrics.stage_counts["5. Stopped"] ?? 0;
  const overdueCnt = metrics.overdue_ids.length;
  const eyebrow = eyebrowText(cleaned).toUpperCase();
  const brandBadge = isPlaceholder ? `${brandName} (placeholder)` : brandName;
  const note = cleaned.week || cleaned.as_of;
  const artifactUrl = cleaned.artifact_url;

  const styleBlock =
    "<style>" +
    ":root{color-scheme:light dark;supported-color-schemes:light dark;}" +
    "@media only screen and (max-width:600px){" +
    '[class~="ev-card"],.ev-card{width:100% !important;}' +
    '[class~="ev-stack"],.ev-stack{display:block !important;width:100% !important;box-sizing:border-box !important;padding-right:0 !important;text-align:left !important;}' +
    "}" +
    "@media (prefers-color-scheme: dark){" +
    '[class~="ev-page"]{background-color:transparent !important;background-image:none !important;}' +
    '[class~="ev-card"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[class~="ev-panel"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[class~="ev-strip"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}' +
    '[class~="ev-bar"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    `[class~="ev-btn"]{background-color:#050505 !important;background-image:none !important;border-color:${sigD} !important;color:${inkD} !important;}` +
    '[class~="ev-alert"]{background-color:transparent !important;background-image:none !important;border-color:#D29922 !important;}' +
    '[class~="ev-fg"]{color:#E3E5E8 !important;}' +
    '[class~="ev-muted"]{color:#8D939B !important;}' +
    `[class~="ev-sig"]{color:${sigD} !important;}` +
    `[class~="ev-ink"]{color:${inkD} !important;}` +
    '[class~="ev-ok"]{color:#3FB950 !important;}' +
    '[class~="ev-warn"]{color:#D29922 !important;}' +
    '[class~="ev-crit"]{color:#F85149 !important;}' +
    '[class~="ev-border"]{border-color:#454A52 !important;}' +
    '[class~="ev-soft"]{border-color:#2A2D32 !important;}' +
    '[class~="ev-tag"]{background-color:transparent !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}' +
    "}" +
    "</style>";

  const sections: string[] = [];

  if (artifactUrl) {
    sections.push(
      '<tr><td class="ev-bar ev-border" bgcolor="#F5F5F2" ' +
        'style="background-color:#F5F5F2;border-bottom:1px solid #141414;padding:10px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        `<td class="ev-stack ev-muted" style="font-family:${mono};font-size:11px;line-height:16px;` +
        'color:#575757;text-transform:uppercase;letter-spacing:0.06em;">' +
        "INTERACTIVE PORTFOLIO WITH ROADMAP &amp; CHARTS</td>" +
        `<td align="right" class="ev-stack" style="font-family:${mono};font-size:11px;line-height:16px;` +
        'text-transform:uppercase;letter-spacing:0.06em;">' +
        `<a href="${e(artifactUrl)}" class="ev-ink" style="color:${inkL};font-weight:600;` +
        'text-decoration:underline;">OPEN WEB VIEW &rarr;</a></td>' +
        "</tr></table></td></tr>",
    );
  }

  sections.push(
    '<tr><td class="ev-panel ev-border" bgcolor="#F5F5F2" ' +
      'style="background-color:#F5F5F2;border-bottom:1px solid #141414;padding:22px 24px;">' +
      `<div class="ev-muted" style="font-family:${mono};font-size:11px;line-height:16px;` +
      'color:#575757;text-transform:uppercase;letter-spacing:0.08em;margin:0 0 8px 0;">' +
      `<span class="ev-sig" style="color:${sigL};">&#9679;</span> ${e(eyebrow)}</div>` +
      `<h1 class="ev-fg" style="margin:0;font-family:${mono};font-size:24px;line-height:30px;` +
      'font-weight:600;color:#141414;letter-spacing:-0.02em;">' +
      `<span class="ev-sig" style="color:${sigL};">&gt; </span>${e(cleaned.title)}</h1>` +
      "</td></tr>",
  );

  const overdueColor = overdueCnt ? "#8A5A00" : "#1A7F37";
  const overdueCls = overdueCnt ? "ev-warn" : "ev-ok";
  const overdueSub = overdueCnt ? "&#9650; action needed" : "&#10003; within 7d";
  const deliveredSub = stoppedCnt ? `+ ${stoppedCnt} stopped` : "outcomes live";

  const statCells: Array<[string, string, string, string, string, string, string]> = [
    ["ACTIVE", `${metrics.active_count}`, `/ ${total}`, "ev-fg", "#141414", "ev-muted", "#575757"],
    ["DELIVERING", `${deliveringCnt}`, "in flight", "ev-fg", "#141414", "ev-muted", "#575757"],
    ["OVERDUE (&gt;7D)", `${overdueCnt}`, overdueSub, overdueCls, overdueColor, overdueCls, overdueColor],
    ["DELIVERED", `${deliveredCnt}`, deliveredSub, "ev-fg", "#141414", "ev-muted", "#575757"],
  ];
  const statTds = statCells.map(([label, val, sub, valCls, valColor, subCls, subColor], idx) => {
    const padRight = idx < 3 ? "8px" : "0";
    return (
      `<td width="25%" valign="top" class="ev-stack" style="padding:0 ${padRight} 8px 0;">` +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
      'class="ev-panel ev-border" bgcolor="#F5F5F2" ' +
      'style="background-color:#F5F5F2;border:1px dashed #141414;">' +
      '<tr><td style="padding:12px 12px 10px 12px;">' +
      `<div class="ev-muted" style="font-family:${mono};font-size:10px;line-height:14px;` +
      `text-transform:uppercase;letter-spacing:0.08em;color:#575757;">${label}</div>` +
      `<div class="${valCls}" style="font-family:${mono};font-size:24px;line-height:30px;` +
      `font-weight:600;color:${valColor};margin:4px 0 2px 0;">${val}</div>` +
      `<div class="${subCls}" style="font-family:${mono};font-size:11px;line-height:15px;` +
      `color:${subColor};">${sub}</div>` +
      "</td></tr></table></td>"
    );
  });

  sections.push(
    '<tr><td style="padding:20px 24px 8px 24px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
      `<tr>${statTds.join("")}</tr>` +
      "</table></td></tr>",
  );

  const alerts = alertMessages(metrics.overdue_ids, metrics.blank_sponsor_ids);
  if (alerts.length) {
    const alertRows = alerts
      .map(
        (msg) =>
          '<tr><td class="ev-alert" bgcolor="#F8F2E6" ' +
          'style="background-color:#F8F2E6;border:1px solid #8A5A00;padding:10px 14px;' +
          `font-family:${mono};font-size:12px;line-height:18px;color:#141414;">` +
          '<span class="ev-warn" style="color:#8A5A00;font-weight:600;">&#9650; WARN //</span> ' +
          `<span class="ev-fg" style="color:#141414;">${e(msg)}</span></td></tr>` +
          '<tr><td height="8" style="font-size:1px;line-height:8px;">&nbsp;</td></tr>',
      )
      .join("");
    sections.push(
      '<tr><td style="padding:4px 24px 8px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
        `${alertRows}</table></td></tr>`,
    );
  }

  if (cleaned.summary.length) {
    const sumRows = cleaned.summary
      .map(
        (pt) =>
          "<tr>" +
          `<td width="18" valign="top" class="ev-ink" style="font-family:${mono};font-size:13px;` +
          `line-height:22px;color:${inkL};font-weight:600;padding:0 6px 8px 0;">&rarr;</td>` +
          `<td valign="top" class="ev-fg" style="font-family:${sans};font-size:14px;line-height:22px;` +
          `color:#141414;padding:0 0 8px 0;">${e(pt)}</td>` +
          "</tr>",
      )
      .join("");
    sections.push(
      '<tr><td style="padding:10px 24px 8px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
        'class="ev-panel ev-border" bgcolor="#F5F5F2" ' +
        'style="background-color:#F5F5F2;border:1px dashed #141414;">' +
        '<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;' +
        `border-left:3px solid ${sigL};border-bottom:1px solid #141414;padding:8px 14px;font-family:${mono};font-size:11px;line-height:15px;font-weight:600;` +
        'text-transform:uppercase;letter-spacing:0.08em;">' +
        `<h2 style="margin:0;font:inherit;">EXECUTIVE SUMMARY // <span class="ev-ink" style="color:${inkL};">${e(note.toUpperCase())}</span></h2></td></tr>` +
        '<tr><td style="padding:14px 14px 6px 14px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
        `${sumRows}</table></td></tr></table></td></tr>`,
    );
  }

  if (cleaned.stage_moves.length) {
    const mvRows = cleaned.stage_moves.map((mv, idx) => {
      const borderCss = idx > 0 ? "border-top:1px dashed #C4C4BF;padding-top:10px;" : "";
      const badge = mv.row_id
        ? `<span class="ev-tag" style="display:inline-block;padding:1px 6px;margin-right:6px;border:1px solid #C4C4BF;background-color:#EAEAE7;font-family:${mono};font-size:11px;color:#141414;">${e(mv.row_id)}</span>`
        : "";
      const fromS = mv.from_stage ? e(mv.from_stage) : "New";
      const toS = mv.to_stage ? e(mv.to_stage) : "&mdash;";
      const fromChip =
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">' +
        `<tr><td class="ev-tag" style="border:1px solid #C4C4BF;padding:1px 6px;font-family:${mono};font-size:11px;line-height:16px;color:#141414;">${fromS}</td></tr></table>`;
      const toChip =
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0">' +
        `<tr><td class="ev-ink" style="border:1px solid ${sigL};padding:1px 6px;font-family:${mono};font-size:11px;line-height:16px;color:${inkL};">${toS}</td></tr></table>`;
      const transitionHtml =
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:4px;">' +
        `<tr><td valign="middle">${fromChip}</td>` +
        `<td valign="middle" class="ev-ink" style="padding:0 6px;font-family:${mono};font-size:12px;line-height:18px;color:${inkL};">&rarr;</td>` +
        `<td valign="middle">${toChip}</td></tr></table>`;
      const whyHtml = mv.why
        ? `<div class="ev-fg" style="font-family:${sans};font-size:13px;line-height:20px;color:#141414;margin:4px 0 0 0;">${e(mv.why)}</div>`
        : "";
      return (
        `<tr><td class="ev-soft" style="padding:0 0 10px 0;${borderCss}">` +
        `<div class="ev-fg" style="font-family:${mono};font-size:13px;line-height:19px;font-weight:600;color:#141414;">${badge}${e(mv.title)}</div>` +
        `${transitionHtml}${whyHtml}</td></tr>`
      );
    });
    const nMv = cleaned.stage_moves.length;
    sections.push(
      '<tr><td style="padding:10px 24px 8px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
        'class="ev-panel ev-border" bgcolor="#F5F5F2" ' +
        'style="background-color:#F5F5F2;border:1px dashed #141414;">' +
        '<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;' +
        `border-left:3px solid ${sigL};border-bottom:1px solid #141414;padding:8px 14px;font-family:${mono};font-size:11px;line-height:15px;font-weight:600;` +
        'text-transform:uppercase;letter-spacing:0.08em;">' +
        `<h2 style="margin:0;font:inherit;">STAGE MOVES // <span class="ev-ink" style="color:${inkL};">${nMv} RECORDED</span></h2></td></tr>` +
        '<tr><td style="padding:14px 14px 4px 14px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
        `${mvRows.join("")}</table></td></tr></table></td></tr>`,
    );
  }

  if (cleaned.shipped.length) {
    const shRows = cleaned.shipped.map((item, idx) => {
      const borderCss = idx > 0 ? "border-top:1px dashed #C4C4BF;padding-top:10px;" : "";
      const outcomeHtml = item.outcome
        ? `<div class="ev-fg" style="font-family:${sans};font-size:13px;line-height:20px;color:#141414;margin:4px 0 0 0;">${e(item.outcome)}</div>`
        : "";
      const refParts = item.refs.map((ref) =>
        ref.url
          ? `<a href="${e(ref.url)}" class="ev-ink" style="font-family:${mono};font-size:11px;color:${inkL};text-decoration:underline;">${e(ref.label)}</a>`
          : `<span class="ev-tag" style="font-family:${mono};font-size:11px;color:#141414;">${e(ref.label)}</span>`,
      );
      const refsHtml = refParts.length ? `<div style="margin-top:6px;">${refParts.join(" &middot; ")}</div>` : "";
      return (
        `<tr><td class="ev-soft" style="padding:0 0 10px 0;${borderCss}">` +
        `<div class="ev-fg" style="font-family:${mono};font-size:13px;line-height:19px;font-weight:600;color:#141414;">${e(item.title)}</div>` +
        `${outcomeHtml}${refsHtml}</td></tr>`
      );
    });
    const nSh = cleaned.shipped.length;
    sections.push(
      '<tr><td style="padding:10px 24px 8px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
        'class="ev-panel ev-border" bgcolor="#F5F5F2" ' +
        'style="background-color:#F5F5F2;border:1px dashed #141414;">' +
        '<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;' +
        `border-left:3px solid ${sigL};border-bottom:1px solid #141414;padding:8px 14px;font-family:${mono};font-size:11px;line-height:15px;font-weight:600;` +
        'text-transform:uppercase;letter-spacing:0.08em;">' +
        `<h2 style="margin:0;font:inherit;">WHAT SHIPPED // <span class="ev-ink" style="color:${inkL};">${nSh} OUTCOMES</span></h2></td></tr>` +
        '<tr><td style="padding:14px 14px 4px 14px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
        `${shRows.join("")}</table></td></tr></table></td></tr>`,
    );
  }

  if (artifactUrl) {
    sections.push(
      '<tr><td style="padding:16px 24px 20px 24px;" align="left">' +
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td class="ev-btn" bgcolor="#F5F5F2" ' +
        `style="background-color:#F5F5F2;border:2px solid ${sigL};padding:10px 18px;">` +
        `<a href="${e(artifactUrl)}" class="ev-ink" ` +
        `style="display:inline-block;color:${inkL};font-family:${mono};font-size:12px;` +
        'line-height:16px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;' +
        'text-decoration:none;">' +
        `<span class="ev-sig" style="color:${sigL};">$ </span>OPEN FULL INTERACTIVE PORTFOLIO</a>` +
        "</td></tr></table></td></tr>",
    );
  }

  sections.push(
    '<tr><td class="ev-panel ev-soft" bgcolor="#F5F5F2" ' +
      `style="background-color:#F5F5F2;border-top:1px dashed #C4C4BF;padding:14px 24px;font-family:${mono};font-size:11px;line-height:17px;color:#575757;text-transform:uppercase;letter-spacing:0.06em;">` +
      `<div class="ev-muted" style="color:#575757;">${e(cleaned.title.toUpperCase())} // AS OF ${e(cleaned.as_of.toUpperCase())}</div>` +
      `<div class="ev-muted" style="color:#575757;margin-top:2px;">OPS CONSOLE // BRAND: ${e(brandBadge.toUpperCase())}</div>` +
      "</td></tr>",
  );

  const preview = `${cleaned.title}: ${metrics.active_count} active, ${deliveringCnt} delivering, ${overdueCnt} overdue, ${deliveredCnt} delivered.`;
  const cardTable =
    '<table role="presentation" width="880" cellpadding="0" cellspacing="0" border="0" align="center" ' +
    'class="ev-card ev-border" bgcolor="#FFFFFE" ' +
    'style="width:880px;max-width:100%;background-color:#FFFFFE;border:1px solid #141414;">' +
    `${sections.join("")}` +
    "</table>";
  const rawDoc =
    `<html><head><meta charset="utf-8">${styleBlock}</head>` +
    '<body class="ev-page" bgcolor="#EAEAE7" style="margin:0;padding:0;background-color:#EAEAE7;">' +
    `<div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#EAEAE7;">${e(preview)}</div>` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
    'class="ev-page" bgcolor="#EAEAE7" style="background-color:#EAEAE7;">' +
    '<tr><td align="center" class="ev-page" bgcolor="#EAEAE7" style="padding:20px 12px;background-color:#EAEAE7;">' +
    cardTable +
    "</td></tr></table></body></html>";
  return [xmlCharRefReplace(rawDoc), xmlCharRefReplace(cardTable)];
}

export function render_email(view: unknown): string {
  const [cleaned, asOfDate, brandName, palette, isPlaceholder] = validateView(view);
  const metrics = compute_metrics(cleaned.rows, asOfDate);
  return renderEmailParts(cleaned, metrics, brandName, palette, isPlaceholder)[0];
}

function renderWithMeta(
  view: unknown,
): [string, PortfolioMetrics, string, boolean, string, string] {
  const [cleaned, asOfDate, brandName, palette, isPlaceholder] = validateView(view);
  const metrics = compute_metrics(cleaned.rows, asOfDate);
  const subj = emailSubject(cleaned);
  const [emailHtml, emailClipHtml] = renderEmailParts(cleaned, metrics, brandName, palette, isPlaceholder);
  const emailPlain = renderEmailPlain(cleaned, metrics);

  const total = cleaned.rows.length;
  const deliveringCnt = metrics.stage_counts["3. Delivering"] ?? 0;
  const deliveredCnt = metrics.stage_counts["4. Delivered"] ?? 0;
  const stoppedCnt = metrics.stage_counts["5. Stopped"] ?? 0;
  const overdueCnt = metrics.overdue_ids.length;
  const overdueSet = new Set(metrics.overdue_ids);

  const eyebrow = eyebrowText(cleaned);
  const brandBadge = isPlaceholder ? `${brandName} (placeholder)` : brandName;
  const alertsHtml = renderAlerts(metrics.overdue_ids, metrics.blank_sponsor_ids);
  const alertsWrap = alertsHtml ? `<div class="alert-stack">${alertsHtml}</div>` : "";

  const summarySection = renderSummaryBlock(cleaned);

  const stageLegendItems = STAGES.map((stage, idx) => {
    const cnt = metrics.stage_counts[stage] ?? 0;
    return `<span class="legend-item"><span class="swatch" style="background:var(--cat-${idx + 1})" aria-hidden="true"></span><span>${e(stage)} (${cnt})</span></span>`;
  });
  const stageSplitBody = total
    ? `<div class="chart-legend">${stageLegendItems.join("")}</div>` +
      '<div class="chart-host" data-chart="stage-split"></div>' +
      renderStageSplitTable(metrics, total)
    : '<div class="empty-state">' +
      '<div class="empty-glyph" aria-hidden="true">[ ]</div>' +
      '<div class="empty-title">No initiatives to split</div>' +
      '<p class="prose-line">Add rows to the board to view stage distribution.</p>' +
      "</div>";

  const overdueContext = overdueCnt
    ? '<span class="pill pill-warn"><span aria-hidden="true">▲</span> Action needed</span>'
    : "All open bets within 7d";
  const deliveredContext = stoppedCnt ? `+ ${stoppedCnt} stopped` : "Outcomes live";

  const statsSection =
    '<section aria-labelledby="sec-stats">' +
    '<h2 id="sec-stats" class="sec-head">Portfolio snapshot</h2>' +
    '<div class="stat-grid">' +
    '<div class="panel stat-tile reveal">' +
    '<div class="stat-label">Active bets</div>' +
    `<div class="stat-value-row"><span class="stat-value">${metrics.active_count}</span>` +
    `<span class="stat-unit">/ ${total}</span></div>` +
    '<div class="stat-context">Exploring, committed, delivering</div>' +
    "</div>" +
    '<div class="panel stat-tile reveal">' +
    '<div class="stat-label">Delivering</div>' +
    `<div class="stat-value-row"><span class="stat-value">${deliveringCnt}</span>` +
    '<span class="stat-unit">in flight</span></div>' +
    '<div class="stat-context">Active build or rollout</div>' +
    "</div>" +
    '<div class="panel stat-tile reveal">' +
    '<div class="stat-label">Overdue (&gt;7d)</div>' +
    `<div class="stat-value-row"><span class="stat-value">${overdueCnt}</span>` +
    '<span class="stat-unit">open</span></div>' +
    `<div class="stat-context">${overdueContext}</div>` +
    "</div>" +
    '<div class="panel stat-tile reveal">' +
    '<div class="stat-label">Delivered</div>' +
    `<div class="stat-value-row"><span class="stat-value">${deliveredCnt}</span>` +
    '<span class="stat-unit">closed</span></div>' +
    `<div class="stat-context">${deliveredContext}</div>` +
    "</div>" +
    "</div>" +
    '<div class="panel reveal">' +
    `<div class="strip"><span>Stage split // <em class="strip-note">${total} initiatives</em></span>` +
    '<span class="strip-meta">share</span></div>' +
    `<div class="panel-body">${stageSplitBody}</div>` +
    "</div>" +
    "</section>";

  const hasDatedRows = cleaned.rows.some((r) => Boolean(r.start_date || r.milestone_date));
  const roadmapBody = hasDatedRows
    ? '<div class="chart-legend">' +
      '<span class="legend-item"><span class="swatch" style="background:var(--signal)" aria-hidden="true"></span>Delivering</span>' +
      '<span class="legend-item"><span class="swatch swatch-dashed" aria-hidden="true"></span>Exploring / Committed</span>' +
      '<span class="legend-item"><span class="swatch swatch-warn" aria-hidden="true"></span>▲ Overdue</span>' +
      '<span class="legend-item"><span class="swatch" style="background:var(--muted)" aria-hidden="true"></span>Delivered / Stopped</span>' +
      '<span class="legend-item"><span class="swatch swatch-diamond" aria-hidden="true"></span>Milestone</span>' +
      `<span class="legend-item"><span class="swatch swatch-line" aria-hidden="true"></span>Today (${e(cleaned.as_of)})</span>` +
      "</div>" +
      '<div class="chart-host" data-chart="roadmap"></div>' +
      '<noscript><p class="muted-note">Enable JavaScript to render the SVG roadmap timeline. ' +
      "Milestone dates are listed in the table below.</p></noscript>" +
      renderRoadmapTable(cleaned.rows, overdueSet)
    : '<div class="empty-state">' +
      '<div class="empty-glyph" aria-hidden="true">[ ]</div>' +
      '<div class="empty-title">No dated milestones to plot</div>' +
      '<p class="prose-line">Add ISO milestone_date values to rows to render the roadmap bars.</p>' +
      "</div>";

  const roadmapSection =
    '<section aria-labelledby="sec-roadmap">' +
    '<h2 id="sec-roadmap" class="sec-head">Roadmap</h2>' +
    '<div class="panel reveal">' +
    `<div class="strip"><span>Milestone timeline // <em class="strip-note">as of ${e(cleaned.as_of)}</em></span>` +
    '<span class="strip-meta">weeks</span></div>' +
    `<div class="panel-body">${roadmapBody}</div>` +
    "</div>" +
    "</section>";

  const roleTotal = ROLES.reduce((acc, r) => acc + (metrics.role_counts[r] ?? 0), 0);
  const roleLegend = ROLES.map(
    (role, idx) =>
      `<span class="legend-item"><span class="swatch" style="background:var(--cat-${idx + 1})" aria-hidden="true"></span><span>${e(role)} (${metrics.role_counts[role] ?? 0})</span></span>`,
  ).join("");
  const themeBlock = metrics.theme_counts.length
    ? '<div class="chart-subhead">By theme</div><div class="chart-host" data-chart="theme-bars"></div>'
    : '<div class="chart-subhead">By theme</div><div class="empty-state"><div class="empty-glyph" aria-hidden="true">[ ]</div><div class="empty-title">No themes recorded</div></div>';
  const roleBlock = roleTotal
    ? `<div class="chart-subhead">By role</div><div class="chart-legend">${roleLegend}</div><div class="chart-host" data-chart="role-split"></div>`
    : '<div class="chart-subhead">By role</div><div class="empty-state"><div class="empty-glyph" aria-hidden="true">[ ]</div><div class="empty-title">No roles recorded</div></div>';

  const mixPanel =
    '<div class="panel reveal">' +
    '<div class="strip"><span>Theme &amp; role mix // <em class="strip-note">distribution</em></span>' +
    '<span class="strip-meta">rows</span></div>' +
    `<div class="panel-body">${themeBlock}${roleBlock}${renderMixTable(metrics)}</div>` +
    "</div>";

  let wkBody: string;
  let wkNote: string;
  if (cleaned.weekly_movement.length) {
    wkBody =
      '<div class="chart-legend">' +
      '<span class="legend-item"><span class="swatch" style="background:var(--cat-1)" aria-hidden="true"></span>Shipped</span>' +
      '<span class="legend-item"><span class="swatch" style="background:var(--cat-2)" aria-hidden="true"></span>Stage moves</span>' +
      "</div>" +
      '<div class="chart-host" data-chart="weekly-movement"></div>' +
      renderWeeklyTable(cleaned.weekly_movement);
    wkNote = `${cleaned.weekly_movement.length} weeks`;
  } else {
    wkBody =
      '<div class="empty-state">' +
      '<div class="empty-glyph" aria-hidden="true">[ ]</div>' +
      '<div class="empty-title">No weekly movement recorded</div>' +
      '<p class="prose-line">Include a weekly_movement array in the view JSON to plot shipped outcomes and stage moves over time.</p>' +
      "</div>";
    wkNote = "no data";
  }

  const weeklyPanel =
    '<div class="panel reveal">' +
    `<div class="strip"><span>Weekly movement // <em class="strip-note">${e(wkNote)}</em></span>` +
    '<span class="strip-meta">count</span></div>' +
    `<div class="panel-body">${wkBody}</div>` +
    "</div>";

  const breakdownSection =
    '<section aria-labelledby="sec-breakdown">' +
    '<h2 id="sec-breakdown" class="sec-head">Breakdown &amp; movement</h2>' +
    `<div class="two-col">${mixPanel}${weeklyPanel}</div>` +
    "</section>";

  const boardSection = renderBoardSection(cleaned.rows, metrics);

  const css = CSS_TEMPLATE.replace("__SIG_L__", palette.light.signal)
    .replace("__INK_L__", palette.light.ink)
    .replace("__ON_L__", palette.light.on)
    .replace("__SIG_D__", palette.dark.signal)
    .replace("__INK_D__", palette.dark.ink)
    .replace("__ON_D__", palette.dark.on);

  const embeddedPayload = {
    as_of: cleaned.as_of,
    weekly_movement: cleaned.weekly_movement,
    metrics: {
      stage_counts: metrics.stage_counts,
      active_count: metrics.active_count,
      overdue_ids: metrics.overdue_ids,
      blank_sponsor_ids: metrics.blank_sponsor_ids,
      theme_counts: metrics.theme_counts.map(([t, c]) => [t, c]),
      role_counts: metrics.role_counts,
    },
    rows: cleaned.rows.map((r) => ({
      row_id: r.row_id,
      title: r.title,
      stage: r.stage,
      start_date: r.start_date,
      milestone_date: r.milestone_date,
    })),
    outlook_email: {
      subject: subj,
      html: emailClipHtml,
      plain: emailPlain,
    },
  };
  const jsonBlob = safeJsonForScript(embeddedPayload);

  const weekChip = cleaned.week ? `<span class="meta-chip" translate="no">${e(cleaned.week)}</span>` : "";
  const outlookActionHtml = cleaned.outlook_draft_url
    ? `<a class="btn btn-outlook" href="${e(cleaned.outlook_draft_url)}" target="_blank" rel="noopener noreferrer" data-outlook-mode="direct">Open in Outlook</a>`
    : '<button class="btn btn-outlook" type="button" data-open-outlook data-outlook-mode="clipboard">Copy for Outlook</button>';

  const htmlDoc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#EAEAE7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0D0E0F" media="(prefers-color-scheme: dark)">
<title>${e(cleaned.title)} — Ops Console</title>
<style>${css}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>

<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-meta">
      <span class="topbar-title">${e(cleaned.title)}</span>
      <span class="meta-chip" translate="no">${e(cleaned.as_of)}</span>
      ${weekChip}
      <span class="meta-chip meta-chip-brand" translate="no">${e(brandBadge)}</span>
    </div>
    <div class="topbar-actions">
      <button class="btn" type="button" id="print-btn">Print</button>
      ${outlookActionHtml}
      <button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
    </div>
  </div>
</header>

<main id="main" class="shell">
  <section class="panel console-header reveal" aria-labelledby="page-title">
    <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>${e(eyebrow)}</span></div>
    <h1 id="page-title" class="display-title" aria-label="${e(cleaned.title)}"><span class="prompt" aria-hidden="true">&gt; </span><span class="title-text">${e(cleaned.title)}</span><span class="cursor" aria-hidden="true">█</span></h1>
    ${alertsWrap}
  </section>

  ${summarySection}
  ${statsSection}
  ${roadmapSection}
  ${breakdownSection}
  ${boardSection}
</main>

<footer class="page-footer">
  <span>Ops Console v2.3 // brand: ${e(brandBadge)}</span>
  <span>Theme: light + dark + print // as of ${e(cleaned.as_of)}</span>
</footer>

<div class="ops-toast" id="ops-toast" aria-hidden="true"></div>
<div class="sr-only" id="outlook-live-status" role="status" aria-live="polite"></div>
<script id="portfolio-data" type="application/json">${jsonBlob}</script>
<script>${JS_TEMPLATE}</script>
</body>
</html>
`;
  return [htmlDoc, metrics, brandName, isPlaceholder, emailHtml, subj];
}

export function render(view: unknown): [string, PortfolioMetrics] {
  const [htmlDoc, metrics] = renderWithMeta(view);
  return [htmlDoc, metrics];
}

// ---------------------------------------------------------------------------
// File loaders (strict UTF-8, Python JSON float/int fidelity, Python csv)
// ---------------------------------------------------------------------------

function readTextUtf8(filePath: string): string {
  const buf = readFileSync(filePath);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return decoder.decode(buf);
}

function formatFsError(err: unknown, filePath: string): string {
  const eObj = err as { code?: string; message?: string };
  switch (eObj.code) {
    case "ENOENT":
      return `[Errno 2] No such file or directory: ${pyRepr(filePath)}`;
    case "EACCES":
      return `[Errno 13] Permission denied: ${pyRepr(filePath)}`;
    case "EISDIR":
      return `[Errno 21] Is a directory: ${pyRepr(filePath)}`;
    case "ENOTDIR":
      return `[Errno 20] Not a directory: ${pyRepr(filePath)}`;
    default:
      return eObj.message ?? String(err);
  }
}

function loadJson(filePath: string, label: string): unknown {
  const text = readTextUtf8(filePath);
  try {
    return JSON.parse(text, (_k, v: unknown, ctx?: { source?: string }) => {
      if (typeof v === "number" && ctx?.source !== undefined) {
        if (ctx.source.includes(".") || ctx.source.includes("e") || ctx.source.includes("E")) {
          return new JsonFloat(v);
        }
      }
      return v;
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lineMatch = msg.match(/line\s+(\d+)/i);
    const lineno = lineMatch ? lineMatch[1] : "1";
    throw new ViewError(`Invalid JSON in ${label} (${filePath}): ${msg} at line ${lineno}.`);
  }
}

// Exact CPython _csv.c state machine for excel dialect (delimiter=',', quotechar='"', doublequote=True, strict=False).
function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let state: "START_RECORD" | "START_FIELD" | "IN_FIELD" | "IN_QUOTED" | "QUOTE_IN_QUOTED" = "START_RECORD";
  let i = 0;
  const n = text.length;

  const endRecord = () => {
    records.push(row);
    row = [];
    field = "";
    state = "START_RECORD";
  };

  while (i < n) {
    const ch = text[i]!;
    if (state === "START_RECORD") {
      if (ch === "\n") {
        endRecord();
        i++;
        continue;
      }
      if (ch === "\r") {
        endRecord();
        i += i + 1 < n && text[i + 1] === "\n" ? 2 : 1;
        continue;
      }
      state = "START_FIELD";
    }

    if (state === "START_FIELD") {
      if (ch === "\n") {
        row.push("");
        endRecord();
        i++;
      } else if (ch === "\r") {
        row.push("");
        endRecord();
        i += i + 1 < n && text[i + 1] === "\n" ? 2 : 1;
      } else if (ch === '"') {
        state = "IN_QUOTED";
        i++;
      } else if (ch === ",") {
        row.push("");
        i++;
      } else {
        field = ch;
        state = "IN_FIELD";
        i++;
      }
    } else if (state === "IN_FIELD") {
      if (ch === "\n") {
        row.push(field);
        endRecord();
        i++;
      } else if (ch === "\r") {
        row.push(field);
        endRecord();
        i += i + 1 < n && text[i + 1] === "\n" ? 2 : 1;
      } else if (ch === ",") {
        row.push(field);
        field = "";
        state = "START_FIELD";
        i++;
      } else {
        field += ch;
        i++;
      }
    } else if (state === "IN_QUOTED") {
      if (ch === '"') {
        state = "QUOTE_IN_QUOTED";
      } else {
        field += ch;
      }
      i++;
    } else if (state === "QUOTE_IN_QUOTED") {
      if (ch === '"') {
        field += '"';
        state = "IN_QUOTED";
        i++;
      } else if (ch === ",") {
        row.push(field);
        field = "";
        state = "START_FIELD";
        i++;
      } else if (ch === "\n") {
        row.push(field);
        endRecord();
        i++;
      } else if (ch === "\r") {
        row.push(field);
        endRecord();
        i += i + 1 < n && text[i + 1] === "\n" ? 2 : 1;
      } else {
        field += ch;
        state = "IN_FIELD";
        i++;
      }
    }
  }

  if (state === "IN_FIELD" || state === "IN_QUOTED" || state === "QUOTE_IN_QUOTED" || (state === "START_FIELD" && row.length > 0)) {
    row.push(field);
    records.push(row);
  }
  return records;
}

function loadBoardCsv(filePath: string): Array<Record<string, string>> {
  let text = readTextUtf8(filePath);
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  const records = parseCsvRecords(text);
  const fieldnames = records[0];
  if (!fieldnames || fieldnames.length === 0) {
    throw new ViewError(`Board CSV ${filePath} has no header row.`);
  }
  const headers = new Set<string>();
  for (const h of fieldnames) {
    const clean = pyStrip(h).toLowerCase();
    if (clean) headers.add(clean);
  }
  const missing = CSV_REQUIRED_HEADERS.filter((req) => !headers.has(req)).map(pyDateTitle);
  if (missing.length) {
    throw new ViewError(`Board CSV ${filePath} is missing required column(s): ${missing.join(", ")}.`);
  }

  const rows: Array<Record<string, string>> = [];
  for (let r = 1; r < records.length; r++) {
    const vals = records[r]!;
    if (vals.length === 0) continue; // DictReader skips empty lines
    const cleanedRow: Record<string, string> = {};
    let hasValue = false;
    const lim = Math.min(fieldnames.length, vals.length);
    for (let c = 0; c < lim; c++) {
      const k = pyStrip(fieldnames[c]!).toLowerCase();
      const v = pyStrip(vals[c]!);
      cleanedRow[k] = v;
      if (v) hasValue = true;
    }
    if (!hasValue) continue;
    const mapped: Record<string, string> = {};
    for (const [csvCol, targetKey] of CSV_FIELD_MAP) {
      if (Object.prototype.hasOwnProperty.call(cleanedRow, csvCol)) {
        mapped[targetKey] = cleanedRow[csvCol]!;
      }
    }
    rows.push(mapped);
  }
  return rows;
}

function splitEmails(values: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    for (const part of raw.split(",")) {
      const addr = pyStrip(part);
      if (addr) out.push(addr);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI (matches Python argparse output verbatim)
// ---------------------------------------------------------------------------

const USAGE = `usage: render_view.py [-h] --view VIEW [--board BOARD] [--ledger LEDGER]
                      [--brand BRAND] --out OUT [--out-email OUT_EMAIL]
                      [--artifact-url ARTIFACT_URL]
                      [--outlook-draft-url OUTLOOK_DRAFT_URL]
                      [--no-outlook-draft] [--create-outlook-draft] [--to TO]
                      [--cc CC] [--tenant TENANT]`;

const HELP_TEXT = `${USAGE}

Render a standalone Ops Console v2.3 executive portfolio HTML page.

options:
  -h, --help            show this help message and exit
  --view VIEW           Path to portfolio view JSON.
  --board BOARD         Optional board CSV path used when view has no rows.
  --ledger LEDGER       Optional curated.json ledger path for config defaults.
  --brand BRAND         Optional brand preset name or #RRGGBB hex override.
  --out OUT             Output HTML file path.
  --out-email OUT_EMAIL
                        Optional output path for Outlook-safe summary email
                        HTML.
  --artifact-url ARTIFACT_URL
                        Optional published web artifact URL (http/https).
  --outlook-draft-url OUTLOOK_DRAFT_URL
                        Optional direct Outlook draft URL (http/https).
  --no-outlook-draft, --shared
                        Clear any outlook_draft_url before rendering (use when
                        publishing a shared artifact).
  --create-outlook-draft
                        Create an Outlook draft via outlook_draft.py
                        (Mail.ReadWrite draft-only) and embed its direct link.
  --to TO               Optional recipient email(s) for --create-outlook-draft
                        (repeatable or comma-separated).
  --cc CC               Optional CC email(s) for --create-outlook-draft
                        (repeatable or comma-separated).
  --tenant TENANT       Optional Entra tenant ID override for --create-
                        outlook-draft.
`;

interface ParsedArgs {
  view: string;
  board?: string;
  ledger?: string;
  brand?: string;
  out: string;
  outEmail?: string;
  artifactUrl?: string;
  outlookDraftUrl?: string;
  noOutlookDraft: boolean;
  createOutlookDraft: boolean;
  to: string[];
  cc: string[];
  tenant?: string;
}

interface OptSpec {
  names: string[];
  dest: keyof ParsedArgs;
  kind: "str" | "flag" | "append" | "help";
}

const OPT_SPECS: OptSpec[] = [
  { names: ["-h", "--help"], dest: "noOutlookDraft", kind: "help" },
  { names: ["--view"], dest: "view", kind: "str" },
  { names: ["--board"], dest: "board", kind: "str" },
  { names: ["--ledger"], dest: "ledger", kind: "str" },
  { names: ["--brand"], dest: "brand", kind: "str" },
  { names: ["--out"], dest: "out", kind: "str" },
  { names: ["--out-email"], dest: "outEmail", kind: "str" },
  { names: ["--artifact-url"], dest: "artifactUrl", kind: "str" },
  { names: ["--outlook-draft-url"], dest: "outlookDraftUrl", kind: "str" },
  { names: ["--no-outlook-draft", "--shared"], dest: "noOutlookDraft", kind: "flag" },
  { names: ["--create-outlook-draft"], dest: "createOutlookDraft", kind: "flag" },
  { names: ["--to"], dest: "to", kind: "append" },
  { names: ["--cc"], dest: "cc", kind: "append" },
  { names: ["--tenant"], dest: "tenant", kind: "str" },
];

const NEG_NUM_RE = /^-\d+$|^-\d*\.\d+$/;

function argError(msg: string): number {
  process.stderr.write(`${USAGE}\nrender_view.py: error: ${msg}\n`);
  return 2;
}

function matchLongOption(opt: string): { spec?: OptSpec; optName?: string; error?: string } {
  for (const spec of OPT_SPECS) {
    if (spec.names.includes(opt)) return { spec, optName: opt };
  }
  const matches: Array<{ spec: OptSpec; name: string }> = [];
  for (const spec of OPT_SPECS) {
    for (const name of spec.names) {
      if (name.startsWith("--") && name.startsWith(opt)) {
        matches.push({ spec, name });
      }
    }
  }
  if (matches.length === 1) return { spec: matches[0]!.spec, optName: matches[0]!.name };
  if (matches.length > 1) {
    return { error: `ambiguous option: ${opt} could match ${matches.map((m) => m.name).join(", ")}` };
  }
  return {};
}

function parseCliArgs(argv: string[]): { help?: true; args?: ParsedArgs; exitCode?: number } {
  const result: Partial<ParsedArgs> = {
    noOutlookDraft: false,
    createOutlookDraft: false,
    to: [],
    cc: [],
  };
  const extras: string[] = [];
  let i = 0;
  let stopOpts = false;

  while (i < argv.length) {
    const token = argv[i]!;
    if (stopOpts) {
      extras.push(token);
      i++;
      continue;
    }
    if (token === "--") {
      stopOpts = true;
      extras.push(token);
      i++;
      continue;
    }
    if (token === "-h") {
      return { help: true };
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const optPart = eq !== -1 ? token.slice(0, eq) : token;
      const explicitVal = eq !== -1 ? token.slice(eq + 1) : undefined;
      const m = matchLongOption(optPart);
      if (m.error) return { exitCode: argError(m.error) };
      if (!m.spec) {
        extras.push(token);
        i++;
        continue;
      }
      const spec = m.spec;
      const displayNames = spec.names.join("/");
      if (spec.kind === "help") {
        if (explicitVal !== undefined) {
          return { exitCode: argError(`argument ${displayNames}: ignored explicit argument ${pyRepr(explicitVal)}`) };
        }
        return { help: true };
      }
      if (spec.kind === "flag") {
        if (explicitVal !== undefined) {
          return { exitCode: argError(`argument ${displayNames}: ignored explicit argument ${pyRepr(explicitVal)}`) };
        }
        (result as Record<string, unknown>)[spec.dest] = true;
        i++;
        continue;
      }
      let val: string;
      if (explicitVal !== undefined) {
        val = explicitVal;
        i++;
      } else {
        const next = argv[i + 1];
        if (next === undefined || (next.startsWith("-") && next !== "-" && !NEG_NUM_RE.test(next))) {
          return { exitCode: argError(`argument ${m.optName}: expected one argument`) };
        }
        val = next;
        i += 2;
      }
      if (spec.kind === "append") {
        (result[spec.dest] as string[]).push(val);
      } else {
        (result as Record<string, unknown>)[spec.dest] = val;
      }
      continue;
    }
    extras.push(token);
    i++;
  }

  const missing: string[] = [];
  if (result.view === undefined) missing.push("--view");
  if (result.out === undefined) missing.push("--out");
  if (missing.length) {
    return { exitCode: argError(`the following arguments are required: ${missing.join(", ")}`) };
  }
  if (extras.length) {
    return { exitCode: argError(`unrecognized arguments: ${extras.join(" ")}`) };
  }
  return { args: result as ParsedArgs };
}

interface OutlookDraftModule {
  OutlookDraftError: new (...args: unknown[]) => Error;
  resolveTenant: (opts: { tenant?: string | null; ledgerPath?: string | null }) => string;
  splitAddrs: (value?: string | null) => string[];
  createDraft: (
    subject: string,
    html: string,
    opts: { to: string[]; cc: string[]; tenant: string },
  ) => Promise<{ web_link?: string }>;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (parsed.exitCode !== undefined || !parsed.args) {
    return parsed.exitCode ?? 2;
  }
  const args = parsed.args;

  let currentPath = "";
  try {
    currentPath = args.view;
    const viewRaw = loadJson(args.view, "--view");
    if (!isPlainObject(viewRaw)) {
      throw new ViewError("--view must contain a JSON object.");
    }
    const view: Record<string, unknown> = { ...viewRaw };

    if (args.ledger !== undefined) {
      currentPath = args.ledger;
      const ledger = loadJson(args.ledger, "--ledger");
      if (!isPlainObject(ledger)) {
        throw new ViewError("--ledger must contain a JSON object.");
      }
      const cfg = ledger.config;
      if (isPlainObject(cfg)) {
        if (!view.brand && args.brand === undefined) {
          if (cfg.brand) view.brand = cfg.brand;
          if (!Object.prototype.hasOwnProperty.call(view, "brand_placeholder") && cfg.brand_placeholder !== null && cfg.brand_placeholder !== undefined) {
            view.brand_placeholder = cfg.brand_placeholder;
          }
        }
        if (!view.scope && typeof cfg.scope === "string" && pyStrip(cfg.scope)) {
          view.scope = cfg.scope;
        }
        if (!view.audience) {
          const rawAud = cfg.audience;
          if (typeof rawAud === "string" && pyStrip(rawAud)) {
            view.audience = rawAud;
          } else if (isPlainObject(rawAud)) {
            const execAud = rawAud.executive;
            if (typeof execAud === "string" && pyStrip(execAud)) {
              view.audience = execAud;
            }
          }
        }
      }
    }

    if (args.board !== undefined && (!view.rows || (Array.isArray(view.rows) && view.rows.length === 0))) {
      currentPath = args.board;
      view.rows = loadBoardCsv(args.board);
    }

    if (args.brand !== undefined) view.brand = args.brand;
    if (args.artifactUrl !== undefined) view.artifact_url = args.artifactUrl;
    if (args.noOutlookDraft) {
      if (args.outlookDraftUrl !== undefined || args.createOutlookDraft) {
        throw new ViewError(
          "--no-outlook-draft / --shared cannot be combined with --outlook-draft-url or --create-outlook-draft.",
        );
      }
      delete view.outlook_draft_url;
    } else if (args.outlookDraftUrl !== undefined) {
      view.outlook_draft_url = args.outlookDraftUrl;
    }

    let [htmlOut, , brandName, isPlaceholder, emailHtml, subj] = renderWithMeta(view);

    if (args.createOutlookDraft) {
      const helperPath = path.join(import.meta.dir, "outlook_draft.ts");
      let outlookDraft: OutlookDraftModule;
      try {
        outlookDraft = (await import(helperPath)) as OutlookDraftModule;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`error: outlook_draft helper is not installed: ${msg}\n`);
        return 1;
      }
      let webLink: string | undefined;
      try {
        const tenant = outlookDraft.resolveTenant({
          tenant: args.tenant ?? null,
          ledgerPath: args.ledger ?? null,
        });
        const draft = await outlookDraft.createDraft(subj, emailHtml, {
          to: splitEmails(args.to),
          cc: splitEmails(args.cc),
          tenant,
        });
        webLink = isPlainObject(draft) ? (draft.web_link as string | undefined) : undefined;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`error: failed to create Outlook draft: ${msg}\n`);
        return 1;
      }
      if (!webLink) {
        process.stderr.write("error: Outlook draft response did not include web_link.\n");
        return 1;
      }
      view.outlook_draft_url = webLink;
      [htmlOut, , brandName, isPlaceholder, emailHtml, subj] = renderWithMeta(view);
      process.stdout.write(`Created Outlook draft: ${webLink}\n`);
    }

    currentPath = args.out;
    const outParent = path.dirname(args.out);
    if (outParent && outParent !== ".") mkdirSync(outParent, { recursive: true });
    writeFileSync(args.out, htmlOut, "utf8");

    if (args.outEmail !== undefined) {
      currentPath = args.outEmail;
      const emailParent = path.dirname(args.outEmail);
      if (emailParent && emailParent !== ".") mkdirSync(emailParent, { recursive: true });
      writeFileSync(args.outEmail, emailHtml, "utf8");
    }

    const brandDesc = isPlaceholder ? `${brandName} (placeholder hex)` : brandName;
    const emailNote = args.outEmail !== undefined ? `, email: ${args.outEmail}` : "";
    process.stdout.write(`Wrote ${args.out}${emailNote} — brand: ${brandDesc}, theme: light + dark + print\n`);
    return 0;
  } catch (err) {
    if (err instanceof ViewError) {
      process.stderr.write(`error: ${err.message}\n`);
      return 2;
    }
    if (err && typeof err === "object" && "code" in err) {
      process.stderr.write(`error: ${formatFsError(err, currentPath)}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${msg}\n`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
