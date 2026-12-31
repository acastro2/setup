#!/usr/bin/env bun
/**
 * Repeatable 30-day AI spend report by repository and optional monorepo workstream.
 *
 * Bun + TypeScript port of render_spend.py. Reads local OpenCode SQLite and Claude Code
 * JSONL logs, reconciles against vendor billing console totals with a single denominator,
 * and renders an Ops Console HTML report plus plain-text executive prose (`brief.txt`).
 *
 * Exit 0 on success, 2 on invalid config, dates, brand, or URLs.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "visual-design", "scenes", "assets", "page");

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob|mailto|tel|about):/i;
const TEMPLATE_KEY_RE = /\{([A-Za-z0-9_]+)\}/g;

interface PriceTable { input: number; output: number; cache_read: number; cache_write: number }
interface BrandTokens { signal: string; ink: string; on: string }
export interface BrandPalette { light: BrandTokens; dark: BrandTokens }

export const CLAUDE_PRICES: Record<string, PriceTable> = {
  opus: { input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  sonnet: { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5 },
  haiku: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
};

export const CURSOR_PRICES: Record<string, PriceTable> = {
  "gemini-4-neon": { input: 3.0, output: 15.0, cache_read: 0.15, cache_write: 0.0 },
  "gemini-4-neon-1m": { input: 3.0, output: 15.0, cache_read: 0.15, cache_write: 0.0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0.0 },
  "gemini-4-carbon": { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 0.0 },
  "gemini-4-argon": { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 0.0 },
  "claude-opus-5-5": { input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "grok-4.7": { input: 2.0, output: 6.0, cache_read: 0.5, cache_write: 0.0 },
  "deepseek-v4.1-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.0 },
};

const BRAND_PRESETS: Record<string, BrandPalette> = {
  "ops-orange": { light: { signal: "#DA4800", ink: "#A22B00", on: "#111111" }, dark: { signal: "#FF8642", ink: "#FF9960", on: "#111111" } },
  red: { light: { signal: "#D92D20", ink: "#C8140B", on: "#FFFFFF" }, dark: { signal: "#F66E5D", ink: "#FB8371", on: "#111111" } },
  amber: { light: { signal: "#BD760A", ink: "#8F5702", on: "#111111" }, dark: { signal: "#D78B2A", ink: "#E4983A", on: "#111111" } },
  green: { light: { signal: "#199A52", ink: "#05743A", on: "#111111" }, dark: { signal: "#44B86F", ink: "#53C57B", on: "#111111" } },
  teal: { light: { signal: "#0E9488", ink: "#0C7066", on: "#111111" }, dark: { signal: "#41B3A6", ink: "#50C0B3", on: "#111111" } },
  cyan: { light: { signal: "#0891B2", ink: "#056E88", on: "#111111" }, dark: { signal: "#3BAECF", ink: "#4BBADD", on: "#111111" } },
  blue: { light: { signal: "#2563EB", ink: "#1C59E0", on: "#FFFFFF" }, dark: { signal: "#6A9BFD", ink: "#7FA9FD", on: "#111111" } },
  indigo: { light: { signal: "#4F46E5", ink: "#4F46E5", on: "#FFFFFF" }, dark: { signal: "#8792FF", ink: "#96A2FE", on: "#111111" } },
  violet: { light: { signal: "#7C3AED", ink: "#7936E9", on: "#FFFFFF" }, dark: { signal: "#A486FD", ink: "#AF98FE", on: "#111111" } },
  pink: { light: { signal: "#DB2777", ink: "#C30265", on: "#FFFFFF" }, dark: { signal: "#F06A99", ink: "#F67FA6", on: "#111111" } },
  graphite: { light: { signal: "#52525B", ink: "#52525B", on: "#FFFFFF" }, dark: { signal: "#9D9DA7", ink: "#AAAAB4", on: "#111111" } },
};

export interface SpendConfig {
  monorepo: string; monorepo_default_bucket: string; monorepo_default_desc: string;
  projects: Array<{ match?: string; name?: string; desc?: string }>;
  workspace_root_suffixes: string[];
  monorepo_features: Array<{ name?: string; desc?: string; patterns?: string[] }>;
  brand: string; portfolio_label: string; related_brief_url: string; related_brief_label: string;
  non_cli_note: string; ask_status: string; recommendation: string; why_now: string;
  actions: string[]; script_command_note: string; ci_feature_names: string[];
  group_totals: Record<string, string>;
  [key: string]: unknown;
}

export const DEFAULT_CONFIG: SpendConfig = {
  monorepo: "",
  monorepo_default_bucket: "Main Branch & General Ops",
  monorepo_default_desc: "Direct main/HEAD sessions and small operational fixes without a feature branch",
  projects: [], workspace_root_suffixes: [], monorepo_features: [],
  brand: "ops-orange", portfolio_label: "Engineering Portfolio",
  related_brief_url: "", related_brief_label: "Related Executive Brief",
  non_cli_note: "non-CLI products and secondary-machine usage",
  ask_status: "For visibility (no new approval needed).",
  recommendation: "", why_now: "", actions: [],
  script_command_note: "python3 ~/.agents/skills/project-management/scripts/curator/render_spend.py --ledger ~/.agents/skills/project-management/curated.json",
  ci_feature_names: [], group_totals: {},
};

export class SpendError extends Error {
  constructor(message: string) { super(message); this.name = "SpendError"; }
}

// ---------------------------------------------------------------------------
// Python-compatible helpers (repr, exact IEEE 754 round-half-even, JSON, HTML)
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return true;
}

function pyRepr(v: unknown): string {
  if (typeof v !== "string") return v == null ? "None" : typeof v === "boolean" ? (v ? "True" : "False") : String(v);
  const q = v.includes("'") && !v.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of v) {
    const c = ch.charCodeAt(0);
    out += ch === "\\" ? "\\\\" : ch === q ? `\\${q}` : ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t"
      : (c < 0x20 || c === 0x7f) ? `\\x${c.toString(16).padStart(2, "0")}` : ch;
  }
  return out + q;
}

const escapeHtml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

function expandUser(p: string): string {
  const home = process.env.HOME || os.homedir();
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

const _f64View = new DataView(new ArrayBuffer(8));

function roundHalfEvenScaled(x: number, ndigits: number): { sign: boolean; scaled: bigint } {
  _f64View.setFloat64(0, x, false);
  const bits = _f64View.getBigUint64(0, false);
  const sign = (bits >> 63n) === 1n;
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const fracBits = bits & ((1n << 52n) - 1n);
  if (expBits === 0 && fracBits === 0n) return { sign, scaled: 0n };
  const mant = expBits === 0 ? fracBits : (1n << 52n) | fracBits;
  const exp = expBits === 0 ? -1074 : expBits - 1075;
  const tenPow = 10n ** BigInt(ndigits);
  if (exp >= 0) return { sign, scaled: mant * (1n << BigInt(exp)) * tenPow };
  const num = mant * tenPow, den = 1n << BigInt(-exp);
  let q = num / den;
  const twiceR = (num % den) << 1n;
  if (twiceR > den || (twiceR === den && (q & 1n) === 1n)) q += 1n;
  return { sign, scaled: q };
}

function formatScaled(sign: boolean, scaled: bigint, ndigits: number, comma: boolean): string {
  const d = scaled.toString();
  let intPart = ndigits === 0 ? d : d.length <= ndigits ? "0" : d.slice(0, d.length - ndigits);
  const fracPart = ndigits === 0 ? "" : d.length <= ndigits ? d.padStart(ndigits, "0") : d.slice(d.length - ndigits);
  if (comma) intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign ? "-" : ""}${intPart}${ndigits > 0 ? `.${fracPart}` : ""}`;
}

export function pyRound(x: number, ndigits = 0): number {
  if (!Number.isFinite(x)) return x;
  const { sign, scaled } = roundHalfEvenScaled(x, ndigits);
  return Number(formatScaled(sign, scaled, ndigits, false));
}

function pyFormatFixed(x: number, ndigits: number, comma: boolean): string {
  if (!Number.isFinite(x)) return String(x);
  const { sign, scaled } = roundHalfEvenScaled(x, ndigits);
  return formatScaled(sign, scaled, ndigits, comma);
}

const fmtIntComma = (n: number): string => Math.trunc(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const FLOAT_KEYS = new Set(["claude", "cursor", "other", "total", "local_claude_total", "local_cursor_total", "local_other_total"]);
const pyJsonStr = (s: string): string => JSON.stringify(s).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function pyJsonDumps(val: unknown, indent: number, level = 0, forceFloat = false, hasProjects = false): string {
  if (val == null) return "null";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return forceFloat && Number.isInteger(val) ? `${Object.is(val, -0) ? "-0" : val}.0` : String(val);
  if (typeof val === "string") return pyJsonStr(val);
  const pad = " ".repeat(indent * (level + 1)), close = " ".repeat(indent * level);
  if (Array.isArray(val)) {
    return val.length === 0 ? "[]" : `[\n${val.map((x) => `${pad}${pyJsonDumps(x, indent, level + 1, false, hasProjects)}`).join(",\n")}\n${close}]`;
  }
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return `{\n${entries.map(([k, v]) => {
      const isLoc = k === "local_claude_total" || k === "local_cursor_total" || k === "local_other_total";
      return `${pad}${pyJsonStr(k)}: ${pyJsonDumps(v, indent, level + 1, isLoc ? hasProjects : FLOAT_KEYS.has(k), hasProjects)}`;
    }).join(",\n")}\n${close}}`;
  }
  return "null";
}

// ---------------------------------------------------------------------------
// Brand OKLCH derivation (matches visual-design)
// ---------------------------------------------------------------------------

function hex2rgb(h: string): [number, number, number] {
  const s = h.startsWith("#") ? h.slice(1) : h;
  return [parseInt(s.slice(0, 2), 16) / 255.0, parseInt(s.slice(2, 4), 16) / 255.0, parseInt(s.slice(4, 6), 16) / 255.0];
}
const lin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (x: number): number => (x <= 0.0031308 ? 12.92 * x : 1.055 * (x ** (1.0 / 2.4)) - 0.055);
const lum = (h: string): number => { const [r, g, b] = hex2rgb(h).map(lin) as [number, number, number]; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a: string, b: string): number => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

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
  const a = C * Math.cos(h), b = C * Math.sin(h);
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
  let c = C, rgb: [number, number, number];
  while (true) {
    rgb = lchRgb(L, c, h);
    if (c <= 0 || rgb.every((x) => x >= -0.0005 && x <= 1.0005)) break;
    c -= 0.004;
  }
  return "#" + rgb.map((x) => Math.max(0, Math.min(255, Math.floor(gam(Math.max(0.0, Math.min(1.0, x))) * 255.0 + 0.5))).toString(16).toUpperCase().padStart(2, "0")).join("");
}

export function deriveBrand(hexColor: string): BrandPalette {
  if (typeof hexColor !== "string" || !HEX_RE.test(hexColor.trim())) {
    throw new SpendError(`Invalid hex color ${pyRepr(hexColor)}; expected #RRGGBB.`);
  }
  const [L, C, h] = toLch(hexColor.trim().toUpperCase());
  const lb = "#EAEAE7", db = "#151719";
  let lVal = L; while (lVal > 0.2 && contrast(toHex(lVal, C, h), lb) < 3.0) lVal -= 0.01;
  const sigL = toHex(lVal, C, h);
  let li = Math.min(lVal, 0.55); while (li > 0.15 && contrast(toHex(li, C, h), lb) < 4.8) li -= 0.01;
  const inkL = toHex(li, C, h);
  let dVal = Math.max(L, 0.7); const cd = Math.min(C, 0.17);
  while (dVal < 0.92 && contrast(toHex(dVal, cd, h), db) < 6.0) dVal += 0.01;
  const sigD = toHex(dVal, cd, h), inkD = toHex(Math.min(0.93, dVal + 0.04), Math.min(cd, 0.15), h);
  const on = (c: string): string => (contrast(c, "#111111") >= contrast(c, "#FFFFFF") ? "#111111" : "#FFFFFF");
  return { light: { signal: sigL, ink: inkL, on: on(sigL) }, dark: { signal: sigD, ink: inkD, on: on(sigD) } };
}

export function resolveBrand(brand: unknown): [string, BrandPalette] {
  let raw: string;
  if (brand === null || brand === undefined) raw = "ops-orange";
  else if (typeof brand === "string") raw = brand.trim() || "ops-orange";
  else {
    const pyType = Array.isArray(brand) ? "list" : typeof brand === "boolean" ? "bool" : typeof brand === "number" ? (Number.isInteger(brand) ? "int" : "float") : "dict";
    throw new SpendError(`Brand must be a string, got ${pyType}.`);
  }
  const key = raw.toLowerCase();
  const preset = BRAND_PRESETS[key];
  if (preset) return [key, { light: { ...preset.light }, dark: { ...preset.dark } }];
  if (HEX_RE.test(raw)) { const norm = raw.toUpperCase(); return [norm, deriveBrand(norm)]; }
  throw new SpendError(`Unknown brand ${pyRepr(brand)}. Use a preset (${Object.keys(BRAND_PRESETS).join(", ")}) or a #RRGGBB hex.`);
}

// ---------------------------------------------------------------------------
// Validation & config loading
// ---------------------------------------------------------------------------

export function validateUrl(value: unknown, field: string): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value !== "string") throw new SpendError(`Field ${pyRepr(field)} must be a string.`);
  const text = value.trim();
  if (!text) return "";
  if (UNSAFE_SCHEME_RE.test(text.replace(/[\x00-\x20]+/g, ""))) {
    throw new SpendError(`Unsafe URL scheme in ${pyRepr(field)}: ${pyRepr(text)}. Only http:// and https:// are allowed.`);
  }
  let scheme = "", netloc = "";
  try { const u = new URL(text); scheme = u.protocol.replace(/:$/, "").toLowerCase(); netloc = u.host; } catch {}
  if ((scheme !== "http" && scheme !== "https") || !netloc) {
    throw new SpendError(`Invalid URL in ${pyRepr(field)}: ${pyRepr(text)}. Only http:// and https:// URLs with a host are allowed.`);
  }
  return text;
}

export interface IsoDate { year: number; month: number; day: number; iso: string; utcMs: number }

export function parseIsoDate(value: string, field: string): IsoDate {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value.trim())) {
    throw new SpendError(`Invalid date ${pyRepr(value)} for ${pyRepr(field)}; expected YYYY-MM-DD.`);
  }
  const trimmed = value.trim();
  const [y, m, d] = trimmed.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new SpendError(`Invalid calendar date ${pyRepr(value)} for ${pyRepr(field)}.`);
  }
  return { year: y, month: m, day: d, iso: trimmed, utcMs: dt.getTime() };
}

export function loadConfig(opts: { ledgerPath?: string | null; configPath?: string | null; brandOverride?: string | null; relatedBriefUrlOverride?: string | null } = {}): SpendConfig {
  const cfg: SpendConfig = { ...DEFAULT_CONFIG, projects: [], workspace_root_suffixes: [], monorepo_features: [], actions: [], ci_feature_names: [], group_totals: {} };
  let ledgerBrand: string | null = null;
  if (opts.ledgerPath) {
    const p = path.normalize(opts.ledgerPath);
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(p, "utf8")); }
    catch (exc) { throw new SpendError(`Failed to read ledger ${p}: ${errMsg(exc)}`); }
    if (!isObj(raw)) throw new SpendError(`Ledger ${p} must contain a JSON object.`);
    const rootCfg = pyTruthy(raw.config) ? raw.config : {};
    if (!isObj(rootCfg)) throw new SpendError(`Ledger ${p} 'config' must be an object.`);
    if (typeof rootCfg.brand === "string" && rootCfg.brand.trim()) ledgerBrand = rootCfg.brand.trim();
    const spendCfg = pyTruthy(rootCfg.spend) ? rootCfg.spend : {};
    if (!isObj(spendCfg)) throw new SpendError(`Ledger ${p} 'config.spend' must be an object.`);
    Object.assign(cfg, spendCfg);
    if (!spendCfg.brand && ledgerBrand) cfg.brand = ledgerBrand;
  }
  if (opts.configPath) {
    const p = path.normalize(opts.configPath);
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(p, "utf8")); }
    catch (exc) { throw new SpendError(`Failed to read config ${p}: ${errMsg(exc)}`); }
    if (!isObj(raw)) throw new SpendError(`Config ${p} must contain a JSON object.`);
    if (isObj(raw.config) && isObj(raw.config.spend)) {
      const spendCfg = raw.config.spend;
      if (!spendCfg.brand && typeof raw.config.brand === "string") cfg.brand = raw.config.brand.trim();
      Object.assign(cfg, spendCfg);
    } else if (isObj(raw.spend)) Object.assign(cfg, raw.spend);
    else Object.assign(cfg, raw);
  }
  if (opts.brandOverride) cfg.brand = opts.brandOverride;
  if (opts.relatedBriefUrlOverride !== undefined && opts.relatedBriefUrlOverride !== null && opts.relatedBriefUrlOverride !== "") {
    cfg.related_brief_url = opts.relatedBriefUrlOverride;
  }
  resolveBrand(cfg.brand);
  cfg.related_brief_url = validateUrl(cfg.related_brief_url, "related_brief_url");
  for (const k of ["projects", "monorepo_features", "workspace_root_suffixes", "actions", "ci_feature_names"] as const) {
    if (!Array.isArray(cfg[k])) throw new SpendError(`config.spend.${k} must be a list.`);
  }
  if (!isObj(cfg.group_totals)) throw new SpendError("config.spend.group_totals must be an object.");
  return cfg;
}

// ---------------------------------------------------------------------------
// Pricing & classification
// ---------------------------------------------------------------------------

export function priceClaude(modelId: string, inp: number, out: number, cr: number, cw: number): number {
  const m = (modelId || "").toLowerCase();
  for (const fam of ["opus", "sonnet", "haiku"] as const) {
    if (m.includes(fam)) {
      const p = CLAUDE_PRICES[fam]!;
      return (inp * p.input + out * p.output + cr * p.cache_read + cw * p.cache_write) / 1e6;
    }
  }
  return 0.0;
}

export function priceCursor(modelId: string, inp: number, out: number, cr: number, cw: number): number {
  const m = (modelId || "").toLowerCase();
  let p: PriceTable | undefined = CURSOR_PRICES[m];
  if (!p) for (const [k, v] of Object.entries(CURSOR_PRICES)) if (m.includes(k)) { p = v; break; }
  return p ? (inp * p.input + out * p.output + cr * p.cache_read + cw * p.cache_write) / 1e6 : 0.0;
}

export function normalizeProject(pathStr: string, config: SpendConfig): string {
  if (!pathStr) return "Other / Scratchpad";
  for (const rule of config.projects || []) {
    const needle = rule.match || "";
    if (needle && pathStr.includes(needle)) return rule.name || needle;
  }
  for (const suffix of config.workspace_root_suffixes || []) {
    if (suffix && pathStr.endsWith(suffix)) return "Workspace Root / Cross-Repo";
  }
  return "Other / Scratchpad";
}

export function classifyMonorepoFeature(label: string, config: SpendConfig): string {
  const text = (label || "").toLowerCase();
  for (const rule of config.monorepo_features || []) {
    for (const pat of rule.patterns || []) if (pat && new RegExp(pat).test(text)) return rule.name || "";
  }
  return config.monorepo_default_bucket || DEFAULT_CONFIG.monorepo_default_bucket;
}

// ---------------------------------------------------------------------------
// Data collection
// ---------------------------------------------------------------------------

export interface ProjectRow { project: string; desc: string; claude: number; cursor: number; other: number; total: number; sessions: number; calls: number }
export interface FeatureRow { feature: string; desc: string; claude: number; cursor: number; other: number; total: number; sessions: number }
export interface SpendSummary {
  window_start: string; window_end: string; monorepo: string;
  local_oc_range: [string, string]; local_cc_range: [string, string];
  projects: ProjectRow[]; monorepo_features: FeatureRow[];
  local_claude_total: number; local_cursor_total: number; local_other_total: number;
  hub_features?: FeatureRow[];
}

const addMap = (m: Map<string, number>, k: string, v: number): void => { m.set(k, (m.get(k) ?? 0.0) + v); };
const addSet = (m: Map<string, Set<string>>, k: string, v: string): void => {
  let s = m.get(k); if (!s) { s = new Set(); m.set(k, s); } s.add(v);
};

function walkTopDown(rootDir: string, visit: (dir: string, files: string[]) => void): void {
  let entries;
  try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
  const dirs: string[] = [], files: string[] = [];
  for (const ent of entries) (ent.isDirectory() ? dirs : files).push(ent.name);
  visit(rootDir, files);
  for (const d of dirs) walkTopDown(path.join(rootDir, d), visit);
}

const pad2 = (n: number): string => n.toString().padStart(2, "0");
const fmtUtcIsoDate = (ms: number): string => { const d = new Date(ms); return `${d.getUTCFullYear().toString().padStart(4, "0")}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };
const fmtUtcTs = (ms: number | null): string => { if (!ms) return "n/a"; const d = new Date(ms); return `${fmtUtcIsoDate(ms)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`; };

export function collectData(sinceMs: number, untilMs: number, config: SpendConfig, opts: { opencodeDb?: string | null; claudeDir?: string | null } = {}): SpendSummary {
  const monorepo = (config.monorepo || "").trim();
  const defaultBucket = config.monorepo_default_bucket || DEFAULT_CONFIG.monorepo_default_bucket;
  const defaultDesc = config.monorepo_default_desc || DEFAULT_CONFIG.monorepo_default_desc;

  const projDesc = new Map<string, string>([
    ["Workspace Root / Cross-Repo", "Cross-repo orchestration, planning, and ad-hoc tasks"],
    ["Other / Scratchpad", "Temporary scratchpads and uncategorized directories"],
  ]);
  for (const rule of config.projects || []) { const n = rule.name || rule.match || ""; if (n && rule.desc) projDesc.set(n, rule.desc); }
  const featDesc = new Map<string, string>([[defaultBucket, defaultDesc]]);
  for (const rule of config.monorepo_features || []) if (rule.name) featDesc.set(rule.name, rule.desc || "");

  const projClaude = new Map<string, number>(), projCursor = new Map<string, number>(), projOther = new Map<string, number>();
  const projSessions = new Map<string, Set<string>>(), projCalls = new Map<string, number>();
  const hubFeatClaude = new Map<string, number>(), hubFeatCursor = new Map<string, number>(), hubFeatOther = new Map<string, number>();
  const hubFeatSessions = new Map<string, Set<string>>();
  let minOcMs: number | null = null, maxOcMs: number | null = null, minCcMs: number | null = null, maxCcMs: number | null = null;

  // 1. OpenCode SQLite DB (read-only)
  const dbPath = expandUser(opts.opencodeDb || "~/.local/share/opencode/opencode.db");
  if (existsSync(dbPath)) {
    const conn = new Database(dbPath, { readonly: true });
    try {
      const sessions = new Map<string, [string, string, string | null]>();
      for (const row of conn.query("SELECT id, directory, title, parent_id FROM session_v2").all() as Array<{ id: string; directory: string | null; title: string | null; parent_id: string | null }>) {
        sessions.set(row.id, [row.directory || "", row.title || "", row.parent_id ?? null]);
      }
      const rootSession = (sid: string): string => {
        const seen = new Set<string>(); let cur = sid;
        while (sessions.has(cur) && sessions.get(cur)![2] && !seen.has(cur)) { seen.add(cur); cur = sessions.get(cur)![2]!; }
        return cur;
      };
      const msgRows = conn.query("SELECT session_id, time_created, data FROM session_message WHERE type = 'assistant' AND time_created >= ? AND time_created < ?").all(sinceMs, untilMs) as Array<{ session_id: string; time_created: number; data: string }>;
      for (const row of msgRows) {
        const { session_id: sid, time_created: ts } = row;
        if (minOcMs === null || ts < minOcMs) minOcMs = ts;
        if (maxOcMs === null || ts > maxOcMs) maxOcMs = ts;
        let d: Record<string, unknown>;
        try { const parsed = JSON.parse(row.data); if (!isObj(parsed)) continue; d = parsed; } catch { continue; }
        const toks = isObj(d.tokens) ? d.tokens : {};
        const cache = isObj(toks.cache) ? toks.cache : {};
        const inp = Math.max(0, Number(toks.input) || 0), out = Math.max(0, Number(toks.output) || 0);
        const cr = Math.max(0, Number(cache.read) || 0), cw = Math.max(0, Number(cache.write) || 0);
        const modelObj = isObj(d.model) ? d.model : {};
        const prov = String(modelObj.providerID || d.providerID || ""), mid = String(modelObj.id || d.modelID || "");
        const cost = Number(d.cost || (isObj(d.billing) ? d.billing.stepUsd : 0) || 0.0) || 0.0;
        const proj = normalizeProject((sessions.get(sid) ?? ["", "", null])[0], config);
        const rsid = rootSession(sid), rootTitle = (sessions.get(rsid) ?? ["", "", null])[1];
        projCalls.set(proj, (projCalls.get(proj) ?? 0) + 1);
        addSet(projSessions, proj, `oc:${rsid}`);
        const [pMap, hMap, u] = prov === "claude-agent"
          ? [projClaude, hubFeatClaude, priceClaude(mid, inp, out, cr, cw)]
          : prov === "cursor"
            ? [projCursor, hubFeatCursor, cost > 0 ? cost : priceCursor(mid, inp, out, cr, cw)]
            : [projOther, hubFeatOther, cost > 0 ? cost : priceCursor(mid, inp, out, cr, cw)];
        addMap(pMap, proj, u);
        if (monorepo && proj === monorepo) {
          const feat = classifyMonorepoFeature(rootTitle, config);
          addMap(hMap, feat, u);
          addSet(hubFeatSessions, feat, `oc:${rsid}`);
        }
      }
    } finally { conn.close(); }
  }

  // 2. Claude Code JSONL transcripts
  const ccRoot = expandUser(opts.claudeDir || "~/.claude/projects");
  const dedup = new Map<string, [string, number, number, string, string]>();
  const ccSessionHints = new Map<string, string[]>();
  let seq = 0;

  if (existsSync(ccRoot)) {
    walkTopDown(ccRoot, (root, files) => {
      const isSub = root.includes(path.sep + "subagents") || root.includes("/subagents");
      for (const fn of files) {
        if (!fn.endsWith(".jsonl")) continue;
        const fp = path.join(root, fn);
        try { if (statSync(fp).mtimeMs < sinceMs) continue; } catch { continue; }
        const proj = normalizeProject(path.relative(ccRoot, fp).split(path.sep)[0] ?? "", config);
        let content: string;
        try { content = readFileSync(fp, "utf8"); } catch { continue; }
        for (const line of content.split("\n")) {
          if (!line) continue;
          const wantHint = Boolean(monorepo && proj === monorepo && !isSub && (line.includes('"type":"user"') || line.includes('"type": "user"')));
          if (!line.includes('"usage"') && !wantHint) continue;
          let obj: Record<string, unknown>;
          try { const parsed = JSON.parse(line); if (!isObj(parsed)) continue; obj = parsed; } catch { continue; }
          if (obj.entrypoint === "opencode") continue;
          const sid = String(obj.sessionId || fn);
          const hints = ccSessionHints.get(sid) ?? [];
          if (monorepo && proj === monorepo && !isSub && obj.type === "user" && hints.length < 3) {
            const mc = isObj(obj.message) ? obj.message.content : undefined;
            let txt = typeof mc === "string" ? mc : Array.isArray(mc)
              ? mc.filter((it): it is Record<string, unknown> => isObj(it) && it.type === "text" && typeof it.text === "string").map((it) => it.text as string).join("")
              : "";
            if (txt) {
              txt = txt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").trim().split(/\s+/).filter(Boolean).join(" ").slice(0, 800);
              if (txt && !txt.startsWith("<bash-") && !txt.startsWith("<local-command-") && !txt.startsWith("<command-") && txt.toLowerCase() !== "continue") {
                hints.push(txt); ccSessionHints.set(sid, hints);
              }
            }
          }
          const msg = obj.message; if (!isObj(msg)) continue;
          const usage = msg.usage; if (!isObj(usage)) continue;
          const mid = String(msg.model || ""); if (mid === "<synthetic>") continue;
          const tsRaw = obj.timestamp;
          let tsMs: number | null = null;
          if (typeof tsRaw === "number" && Number.isFinite(tsRaw)) tsMs = Math.trunc(tsRaw);
          else if (typeof tsRaw === "string") { const p = Date.parse(tsRaw); if (!Number.isNaN(p)) tsMs = Math.trunc(p); }
          if (tsMs === null || tsMs < sinceMs || tsMs >= untilMs) continue;
          if (minCcMs === null || tsMs < minCcMs) minCcMs = tsMs;
          if (maxCcMs === null || tsMs > maxCcMs) maxCcMs = tsMs;
          const key = String(obj.requestId || msg.id || obj.uuid || `${fp}:${seq}`); seq += 1;
          const out = Math.max(0, Number(usage.output_tokens) || 0);
          const usdVal = priceClaude(mid, Math.max(0, Number(usage.input_tokens) || 0), out, Math.max(0, Number(usage.cache_read_input_tokens) || 0), Math.max(0, Number(usage.cache_creation_input_tokens) || 0));
          const prev = dedup.get(key);
          if (!prev || out >= prev[1]) dedup.set(key, [proj, out, usdVal, sid, String(obj.gitBranch || "")]);
        }
      }
    });
  }

  for (const [proj, _out, usdVal, sid, branch] of dedup.values()) {
    addMap(projClaude, proj, usdVal);
    projCalls.set(proj, (projCalls.get(proj) ?? 0) + 1);
    addSet(projSessions, proj, `cc:${sid}`);
    if (monorepo && proj === monorepo) {
      const hintText = (ccSessionHints.get(sid) ?? []).join(" ");
      let feat = hintText ? classifyMonorepoFeature(hintText, config) : defaultBucket;
      if (feat === defaultBucket) feat = classifyMonorepoFeature(branch, config);
      addMap(hubFeatClaude, feat, usdVal);
      addSet(hubFeatSessions, feat, `cc:${sid}`);
    }
  }

  const featureRows: FeatureRow[] = [];
  if (monorepo) {
    for (const f of new Set([...hubFeatClaude.keys(), ...hubFeatCursor.keys(), ...hubFeatOther.keys()])) {
      const cl = pyRound(hubFeatClaude.get(f) ?? 0.0, 2), cu = pyRound(hubFeatCursor.get(f) ?? 0.0, 2), ot = pyRound(hubFeatOther.get(f) ?? 0.0, 2);
      featureRows.push({ feature: f, desc: featDesc.get(f) ?? "", claude: cl, cursor: cu, other: ot, total: pyRound(cl + cu + ot, 2), sessions: hubFeatSessions.get(f)?.size ?? 0 });
    }
    featureRows.sort((a, b) => (b.total - a.total) || (a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0));
  }

  const projectRows: ProjectRow[] = [];
  for (const p of new Set([...projClaude.keys(), ...projCursor.keys(), ...projOther.keys()])) {
    const useFeats = Boolean(monorepo && p === monorepo && featureRows.length > 0);
    const cl = pyRound(useFeats ? featureRows.reduce((s, r) => s + r.claude, 0.0) : (projClaude.get(p) ?? 0.0), 2);
    const cu = pyRound(useFeats ? featureRows.reduce((s, r) => s + r.cursor, 0.0) : (projCursor.get(p) ?? 0.0), 2);
    const ot = pyRound(useFeats ? featureRows.reduce((s, r) => s + r.other, 0.0) : (projOther.get(p) ?? 0.0), 2);
    const sessCount = useFeats ? featureRows.reduce((s, r) => s + r.sessions, 0) : (projSessions.get(p)?.size ?? 0);
    projectRows.push({ project: p, desc: projDesc.get(p) ?? "", claude: cl, cursor: cu, other: ot, total: pyRound(cl + cu + ot, 2), sessions: sessCount, calls: projCalls.get(p) ?? 0 });
  }
  projectRows.sort((a, b) => (b.total - a.total) || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));

  return {
    window_start: fmtUtcIsoDate(sinceMs), window_end: fmtUtcIsoDate(untilMs - 1000), monorepo,
    local_oc_range: [fmtUtcTs(minOcMs), fmtUtcTs(maxOcMs)], local_cc_range: [fmtUtcTs(minCcMs), fmtUtcTs(maxCcMs)],
    projects: projectRows, monorepo_features: featureRows,
    local_claude_total: pyRound(projectRows.reduce((s, r) => s + r.claude, 0.0), 2),
    local_cursor_total: pyRound(projectRows.reduce((s, r) => s + r.cursor, 0.0), 2),
    local_other_total: pyRound(projectRows.reduce((s, r) => s + r.other, 0.0), 2),
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export const usd = (v: number): string => `$${pyFormatFixed(v, 0, true)}`;
export const usd2 = (v: number): string => `$${pyFormatFixed(v, 2, true)}`;
export const pct = (part: number, whole: number): string => (whole <= 0 ? "0.0%" : `${pyFormatFixed((part / whole) * 100, 1, false)}%`);

export function fmtHumanDate(isoDate: string): string {
  try { const d = parseIsoDate(isoDate, "date"); return `${MONTHS[d.month - 1]} ${d.day}, ${d.year}`; }
  catch { return isoDate; }
}

export function fmtWindowShort(startIso: string, endIso: string): string {
  try {
    const s = parseIsoDate(startIso, "start"), e = parseIsoDate(endIso, "end");
    return s.year === e.year
      ? `${MONTHS[s.month - 1]} ${s.day} to ${MONTHS[e.month - 1]} ${e.day}, ${e.year}`
      : `${MONTHS[s.month - 1]} ${s.day}, ${s.year} to ${MONTHS[e.month - 1]} ${e.day}, ${e.year}`;
  } catch { return `${startIso} to ${endIso}`; }
}

export const safeTemplate = (template: string, ctx: Record<string, unknown>): string =>
  template.replace(TEMPLATE_KEY_RE, (full, key: string) => (Object.prototype.hasOwnProperty.call(ctx, key) ? String(ctx[key]) : full));

// ---------------------------------------------------------------------------
// HTML & prose rendering
// ---------------------------------------------------------------------------

interface PortfolioRow { name: string; short: string; is_hub: boolean; desc: string; sessions: number; claude: number; cursor: number; other: number; total: number }

export function renderHtml(summary: SpendSummary, claudeConsoleIn: number, cursorConsoleIn: number, config: SpendConfig): [string, string] {
  const baseCss = readFileSync(path.join(ASSETS_DIR, "base.css"), "utf8");
  const toggleCss = readFileSync(path.join(ASSETS_DIR, "toggle.css"), "utf8");
  const toggleHtml = readFileSync(path.join(ASSETS_DIR, "toggle.html"), "utf8");
  const toggleJs = readFileSync(path.join(ASSETS_DIR, "toggle.js"), "utf8");

  const [, brandPalette] = resolveBrand(config.brand);
  const relatedBriefUrl = validateUrl(config.related_brief_url, "related_brief_url");
  const relatedBriefLabel = String(config.related_brief_label || DEFAULT_CONFIG.related_brief_label);
  const portfolioLabel = String(config.portfolio_label || DEFAULT_CONFIG.portfolio_label);
  const nonCliNote = String(config.non_cli_note || DEFAULT_CONFIG.non_cli_note);
  const askStatus = String(config.ask_status || DEFAULT_CONFIG.ask_status).trim();
  const scriptCommandNote = String(config.script_command_note || DEFAULT_CONFIG.script_command_note);

  const monorepo = (config.monorepo || summary.monorepo || "").trim();
  const features: FeatureRow[] = summary.monorepo_features?.length ? [...summary.monorepo_features] : summary.hub_features?.length ? [...summary.hub_features] : [];
  const projects: ProjectRow[] = [...(summary.projects || [])];

  const localClaude = pyRound(Number(summary.local_claude_total || 0.0), 2);
  const localCursor = pyRound(Number(summary.local_cursor_total || 0.0), 2);
  const localOther = pyRound(Number(summary.local_other_total || 0.0), 2);
  const claudeConsole = pyRound(Number(claudeConsoleIn), 2);
  const cursorConsole = pyRound(Number(cursorConsoleIn), 2);
  const consoleCombined = pyRound(claudeConsole + cursorConsole, 2);
  const totalSpend = pyRound(claudeConsole + cursorConsole + localOther, 2);
  const localAttributed = pyRound(localClaude + localCursor + localOther, 2);
  const gapClaude = pyRound(claudeConsole - localClaude, 2);
  const gapCursor = pyRound(cursorConsole - localCursor, 2);
  const gapTotal = pyRound(totalSpend - localAttributed, 2);

  const windowStart = String(summary.window_start || ""), windowEnd = String(summary.window_end || "");
  const windowStartHuman = fmtHumanDate(windowStart), windowEndHuman = fmtHumanDate(windowEnd);
  const windowShort = fmtWindowShort(windowStart, windowEnd);

  const hubRow = projects.find((r) => Boolean(monorepo) && r.project === monorepo) ?? null;
  const hasMonorepo = Boolean(monorepo && features.length > 0 && hubRow !== null);
  const hubTotal = hubRow ? Number(hubRow.total) : 0.0;

  const ciNames = [...(config.ci_feature_names || [])];
  const ciMap = new Map<string, number>(features.map((r) => [r.feature, Number(r.total)]));
  const ciTotal = pyRound(ciNames.reduce((s, name) => s + (ciMap.get(name) ?? 0.0), 0.0), 2);
  const ciOutageTotal = ciNames.length >= 1 ? pyRound(ciMap.get(ciNames[0]!) ?? 0.0, 2) : 0.0;
  const pruneTotal = ciNames.length >= 2 ? pyRound(ciMap.get(ciNames[1]!) ?? 0.0, 2) : 0.0;

  const groupCtx: Record<string, string> = {};
  for (const [gKey, substr] of Object.entries(config.group_totals || {})) {
    if (typeof gKey === "string" && typeof substr === "string") {
      const sub = substr.toLowerCase();
      groupCtx[gKey] = usd(pyRound(features.reduce((s, r) => (r.feature.toLowerCase().includes(sub) ? s + Number(r.total) : s), 0.0), 2));
    }
  }

  const toPortRow = (name: string, short: string, isHub: boolean, r: { desc?: string; sessions?: number; claude?: number; cursor?: number; other?: number; total?: number }): PortfolioRow => ({
    name, short, is_hub: isHub, desc: r.desc || "", sessions: Math.trunc(Number(r.sessions || 0)),
    claude: Number(r.claude || 0.0), cursor: Number(r.cursor || 0.0), other: Number(r.other || 0.0), total: Number(r.total || 0.0),
  });
  const portfolioRows: PortfolioRow[] = hasMonorepo
    ? [...features.map((f) => toPortRow(`${monorepo} · ${f.feature}`, f.feature, true, f)),
       ...projects.filter((r) => r.project !== monorepo).map((r) => toPortRow(r.project, r.project, false, r))]
    : projects.map((r) => toPortRow(r.project, r.project, false, r));
  portfolioRows.sort((a, b) => (b.total - a.total) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const topItem = portfolioRows[0] ?? { name: "None", short: "None", total: 0.0 };
  const topFeat = features[0] ?? { feature: topItem.short, total: topItem.total };
  const fmtCtx: Record<string, unknown> = {
    monorepo: monorepo || "monorepo", hub_total: usd(hubTotal), feature_count: features.length,
    top_feature: topFeat.feature, top_feature_total: usd(Number(topFeat.total)),
    ci_total: usd(ciTotal), ci_outage_total: usd(ciOutageTotal), prune_total: usd(pruneTotal),
    total_spend: usd2(totalSpend), window_start_human: windowStartHuman, window_end_human: windowEndHuman,
    claude_console: usd2(claudeConsole), cursor_console: usd2(cursorConsole), local_other: usd2(localOther),
    gap_pct: pct(gapTotal, totalSpend), ...groupCtx,
  };

  const topPort = portfolioRows.slice(0, 12), restPort = portfolioRows.slice(12);
  const restCl = pyRound(restPort.reduce((s, r) => s + r.claude, 0.0), 2);
  const restCu = pyRound(restPort.reduce((s, r) => s + r.cursor, 0.0), 2);
  const restTot = pyRound(restPort.reduce((s, r) => s + r.total, 0.0), 2);
  const barItemsProj: Array<[string, number, number, number, string]> = topPort.map((r) => [r.name, r.total, r.claude, r.cursor, r.is_hub ? "var(--c1)" : "var(--c2)"]);
  if (restTot > 0) barItemsProj.push([`Other ${restPort.length} smaller workstreams and repos`, restTot, restCl, restCu, "var(--info)"]);
  if (gapTotal > 0) barItemsProj.push(["Unattributed / Console gap", gapTotal, gapClaude, gapCursor, "var(--warn)"]);

  const maxProjBar = (barItemsProj.length > 0 ? Math.max(...barItemsProj.map((x) => x[1])) : 1.0) || 1.0;
  const projBarsHtml = barItemsProj.map(([name, tot, _cl, _cu, color]) => {
    const w = Math.max(1.5, (tot / maxProjBar) * 100);
    return `<div class="brow"><div class="bmeta"><span class="bname">${escapeHtml(name)}</span><span class="bval">${usd(tot)} <span class="bsub">(${pct(tot, totalSpend)})</span></span></div><div class="btrack"><div class="bfill" style="width:${pyFormatFixed(w, 1, false)}%;background:${color}"></div></div></div>`;
  });

  const standaloneCount = hasMonorepo ? projects.length - 1 : projects.length;
  const subtotalScope = hasMonorepo
    ? `Direct local log attribution across ${features.length} ${monorepo} workstreams and ${standaloneCount} other repos.`
    : `Direct local log attribution across ${projects.length} repositories.`;
  const projTableRows = portfolioRows.map((r) =>
    `<tr><td>${r.is_hub ? '<span class="tag">hub</span> ' : ""}<strong>${escapeHtml(r.name)}</strong><div class="sub">${escapeHtml(r.desc)}</div></td>` +
    `<td class="n">${fmtIntComma(r.sessions)}</td><td class="n">${usd2(r.claude)}</td><td class="n">${usd2(r.cursor)}</td><td class="n">${usd2(r.other)}</td><td class="n"><strong>${usd2(r.total)}</strong></td><td class="n">${pct(r.total, totalSpend)}</td></tr>`,
  );
  projTableRows.push(
    `<tr class="subtotal"><td><strong>Locally attributed subtotal</strong><div class="sub">${escapeHtml(subtotalScope)}</div></td><td class="n">${fmtIntComma(portfolioRows.reduce((s, r) => s + r.sessions, 0))}</td><td class="n">${usd2(localClaude)}</td><td class="n">${usd2(localCursor)}</td><td class="n">${usd2(localOther)}</td><td class="n"><strong>${usd2(localAttributed)}</strong></td><td class="n">${pct(localAttributed, totalSpend)}</td></tr>`,
    `<tr class="gaprow"><td><strong>Unattributed / Console gap</strong><div class="sub">Window activity outside local log capture, plus ${escapeHtml(nonCliNote)}.</div></td><td class="n">-</td><td class="n">${usd2(gapClaude)}</td><td class="n">${usd2(gapCursor)}</td><td class="n">$0.00</td><td class="n"><strong>${usd2(gapTotal)}</strong></td><td class="n">${pct(gapTotal, totalSpend)}</td></tr>`,
    `<tr class="totalrow"><td><strong>Reconciled 30-day total (${escapeHtml(windowShort)})</strong><div class="sub">Vendor consoles: ${usd2(claudeConsole)} Claude + ${usd2(cursorConsole)} Cursor = ${usd2(consoleCombined)}, plus ${usd2(localOther)} other local spend.</div></td><td class="n">-</td><td class="n"><strong>${usd2(claudeConsole)}</strong></td><td class="n"><strong>${usd2(cursorConsole)}</strong></td><td class="n"><strong>${usd2(localOther)}</strong></td><td class="n"><strong>${usd2(totalSpend)}</strong></td><td class="n"><strong>100.0%</strong></td></tr>`,
  );

  let monorepoSectionHtml = "", pHubSummary = "", pHubMeaning = "";
  if (hasMonorepo && hubRow !== null) {
    const maxFeatBar = (features.length > 0 ? Math.max(...features.map((r) => Number(r.total))) : 1.0) || 1.0;
    const hubRootSessions = features.reduce((s, r) => s + Math.trunc(Number(r.sessions)), 0);
    const featColors = ["var(--c1)", "var(--crit)", "var(--c2)", "var(--c3)", "var(--warn)", "var(--c4)", "var(--muted)", "var(--c5)", "var(--info)"];
    const featBarsHtml: string[] = [], featTableRows: string[] = [];
    features.forEach((r, idx) => {
      const rTot = Number(r.total), w = Math.max(1.5, (rTot / maxFeatBar) * 100), color = featColors[Math.min(idx, featColors.length - 1)]!;
      featBarsHtml.push(`<div class="brow"><div class="bmeta"><span class="bname">${escapeHtml(r.feature)}</span><span class="bval">${usd(rTot)} <span class="bsub">(${pct(rTot, hubTotal)} of ${escapeHtml(monorepo)})</span></span></div><div class="btrack"><div class="bfill" style="width:${pyFormatFixed(w, 1, false)}%;background:${color}"></div></div></div>`);
      featTableRows.push(`<tr><td><strong>${escapeHtml(r.feature)}</strong><div class="sub">${escapeHtml(r.desc || "")}</div></td><td class="n">${fmtIntComma(Math.trunc(Number(r.sessions)))}</td><td class="n">${usd2(Number(r.claude))}</td><td class="n">${usd2(Number(r.cursor))}</td><td class="n">${usd2(Number(r.other))}</td><td class="n"><strong>${usd2(rTot)}</strong></td><td class="n">${pct(rTot, hubTotal)}</td></tr>`);
    });
    featTableRows.push(`<tr class="totalrow"><td><strong>${escapeHtml(monorepo)} monorepo subtotal (${features.length} workstreams)</strong></td><td class="n">${fmtIntComma(hubRootSessions)}</td><td class="n"><strong>${usd2(Number(hubRow.claude))}</strong></td><td class="n"><strong>${usd2(Number(hubRow.cursor))}</strong></td><td class="n"><strong>${usd2(Number(hubRow.other))}</strong></td><td class="n"><strong>${usd2(hubTotal)}</strong></td><td class="n"><strong>100.0%</strong></td></tr>`);
    const top3 = features.slice(0, 3), top3Total = pyRound(top3.reduce((s, r) => s + Number(r.total), 0.0), 2);
    pHubSummary = top3.length >= 3
      ? `Inside the ${usd(hubTotal)} ${monorepo} monorepo, the top three workstreams drive ${usd(top3Total)}, or ${pct(top3Total, hubTotal)} of monorepo spend. ${top3[0]!.feature} leads at ${usd(Number(top3[0]!.total))}, followed by ${top3[1]!.feature} at ${usd(Number(top3[1]!.total))} and ${top3[2]!.feature} at ${usd(Number(top3[2]!.total))}.`
      : `Inside the ${usd(hubTotal)} ${monorepo} monorepo, ${top3[0]!.feature} leads at ${usd(Number(top3[0]!.total))}, or ${pct(Number(top3[0]!.total), hubTotal)} of monorepo spend.`;
    pHubMeaning = "Session-topic attribution corrects shared-checkout branch bleed in Claude Code logs. Each workstream counts root OpenCode sessions and Claude Code sessions on the same unit." + (ciTotal > 0 ? ` Configured CI workstreams total ${usd(ciTotal)}.` : "");
    monorepoSectionHtml = `
  <section class="panel">
    <div class="strip"><span>2. ${escapeHtml(monorepo)} Monorepo Rollup</span><i>${usd2(hubTotal)} across ${features.length} Workstreams</i></div>
    <div class="pb stack">
      <div class="prose">
        <p>${escapeHtml(pHubSummary)}</p>
        <p>${escapeHtml(pHubMeaning)}</p>
      </div>
      <div class="bars">
        ${featBarsHtml.join("")}
      </div>
      <div class="tbox">
        <table>
          <thead>
            <tr>
              <th>Feature / Workstream</th>
              <th class="n">Workstreams</th>
              <th class="n">Claude</th>
              <th class="n">Cursor</th>
              <th class="n">Other</th>
              <th class="n">Total</th>
              <th class="n">% of ${escapeHtml(monorepo)}</th>
            </tr>
          </thead>
          <tbody>
            ${featTableRows.join("")}
          </tbody>
        </table>
      </div>
    </div>
  </section>
`;
  }

  const recTemplate = String(config.recommendation || "").trim();
  const recBody = recTemplate ? safeTemplate(recTemplate, fmtCtx)
    : hasMonorepo ? `Recommendation: focus engineering budget on the highest-value workstreams in ${monorepo}. Breaking the ${usd(hubTotal)} monorepo into ${features.length} workstreams shows ${topFeat.feature} leads at ${usd(Number(topFeat.total))}.${ciTotal > 0 ? ` Configured CI workstreams total ${usd(ciTotal)}.` : ""}`
    : `Recommendation: track repository-level AI spend monthly against vendor consoles. ${topItem.name} leads local spend at ${usd(Number(topItem.total))}.`;
  const pDecision = askStatus ? `${askStatus} ${recBody}`.trim() : recBody;
  const whyTemplate = String(config.why_now || "").trim();
  const pWhyNow = whyTemplate ? safeTemplate(whyTemplate, fmtCtx)
    : `Total 30-day spend reached ${usd2(totalSpend)} from ${windowStartHuman} to ${windowEndHuman}: ${usd2(claudeConsole)} on Claude, ${usd2(cursorConsole)} on Cursor, and ${usd2(localOther)} on other local providers. Leaving ${pct(gapTotal, totalSpend)} unattributed hides where engineering budget goes.`;
  const pProjSummary = hasMonorepo
    ? `Local logs attribute ${usd2(localAttributed)} of the ${usd2(totalSpend)} total spend, or ${pct(localAttributed, totalSpend)}. Spend splits across ${features.length} ${monorepo} workstreams and ${standaloneCount} standalone repos. Exploding ${monorepo} removes the single ${usd(hubTotal)} blob so every product and ops stream ranks on one scale.`
    : `Local logs attribute ${usd2(localAttributed)} of the ${usd2(totalSpend)} total spend, or ${pct(localAttributed, totalSpend)}. Spend splits across ${projects.length} repositories.`;
  const pProjGap = `The remaining ${usd2(gapTotal)}, or ${pct(gapTotal, totalSpend)}, sits in the Unattributed / Console gap row. Window activity outside local log capture and ${nonCliNote} account for that gap.`;
  const pMethod = `Every figure comes from local session logs reconciled to vendor consoles for ${windowStartHuman} to ${windowEndHuman} UTC. OpenCode child sessions roll up to root workstreams, and Claude Code sessions match on prompts before falling back to git branch. Re-run command: ${scriptCommandNote}.`;

  const cfgActions = (config.actions || []).map(String).filter((a) => a.trim());
  const actions = cfgActions.length > 0 ? cfgActions.map((a) => safeTemplate(a, fmtCtx)) : [
    "Platform Lead will enforce repository and workstream tags in local agent configs by the next monthly close, targeting under 10% unattributed spend.",
    "Platform Lead will review top CI and operations workstreams for cheaper model routing on the next sprint boundary.",
    `Platform Lead will re-run \`${scriptCommandNote}\` on the first Monday of each month to refresh this report.`,
  ];

  const ocRange = summary.local_oc_range || ["n/a", "n/a"], ccRange = summary.local_cc_range || ["n/a", "n/a"];
  let sourceLine = `Source for all figures: Claude usage console at ${usd2(claudeConsole)}, Cursor usage console at ${usd2(cursorConsole)}, other local providers at ${usd2(localOther)}, OpenCode SQLite ledger from ${ocRange[0]} to ${ocRange[1]}, and Claude Code transcripts from ${ccRange[0]} to ${ccRange[1]}.`;
  if (relatedBriefUrl) sourceLine += ` Related executive brief: ${relatedBriefUrl}.`;
  const unverifiedLine = `Unverified: per-project split for days outside local log capture on this host and ${nonCliNote}. Both stay in the Unattributed / Console gap row rather than prorated.`;

  const lTok = brandPalette.light, dTok = brandPalette.dark;
  const extraCss = `
:root{--sig-l:${lTok.signal};--ink-l:${lTok.ink};--on-l:${lTok.on};--sig-d:${dTok.signal};--ink-d:${dTok.ink};--on-d:${dTok.on}}
main{gap:2rem}
main a{color:var(--signal-ink);text-decoration:underline;text-underline-offset:.18em;text-decoration-thickness:1px}
main a:hover{color:var(--fg)}
.hero{padding:1.4rem 1.3rem}
.kicker{font:600 .72rem var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--signal-ink);margin-bottom:.4rem}
h1{font:600 clamp(1.35rem,2.4vw,1.9rem)/1.2 var(--sans);margin:0 0 .7rem;letter-spacing:-.015em}
.prose p{font:400 .98rem/1.6 var(--sans);color:var(--fg);margin:0 0 .75rem;max-width:none}
.prose p:last-child{margin-bottom:0}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:.9rem}
.kpi{background:var(--surface);border:1px var(--bstyle) var(--line);border-radius:3px;padding:.95rem 1rem}
.kpi .val{font:700 1.55rem/1.15 var(--mono);font-variant-numeric:tabular-nums;margin:.25rem 0 .2rem}
.kpi .cap{font:400 .84rem/1.45 var(--sans);color:var(--muted)}
.bars{display:grid;gap:.7rem}
.brow{display:grid;gap:.25rem}
.bmeta{display:flex;justify-content:space-between;gap:.8rem;align-items:baseline;font-size:.82rem}
.bname{font-family:var(--sans);font-weight:500}
.bval{font-family:var(--mono);font-variant-numeric:tabular-nums;white-space:nowrap}
.bsub{color:var(--muted);font-size:.76rem}
.btrack{height:10px;background:var(--sunken);border-radius:2px;overflow:hidden}
.bfill{height:100%;border-radius:2px}
td .sub{font:400 .76rem/1.4 var(--sans);color:var(--muted);margin-top:.15rem}
.tag{display:inline-block;font:600 .66rem var(--mono);text-transform:uppercase;letter-spacing:.06em;padding:.08rem .32rem;border-radius:2px;background:color-mix(in oklch,var(--c1) 14%,var(--surface));color:var(--c1);vertical-align:middle;margin-right:.25rem}
tr.subtotal td{background:color-mix(in oklch,var(--signal) 6%,var(--surface));border-top:1px solid var(--line)}
tr.gaprow td{background:color-mix(in oklch,var(--warn) 8%,var(--surface))}
tr.totalrow td{background:var(--sunken);border-top:2px solid var(--line)}
.act-list{margin:0;padding-left:1.3rem;display:grid;gap:.65rem;font:400 .95rem/1.55 var(--sans)}
.foot{font:400 .84rem/1.55 var(--sans);color:var(--muted);display:grid;gap:.45rem}
`;

  const briefBtnHtml = relatedBriefUrl ? `<a class="btn sm" href="${escapeHtml(relatedBriefUrl)}">${escapeHtml(relatedBriefLabel)}</a>` : "";
  const briefFootLink = relatedBriefUrl ? ` <a href="${escapeHtml(relatedBriefUrl)}">Open ${escapeHtml(relatedBriefLabel)}</a>.` : "";
  const headline = `${usd(totalSpend)} 30-day AI spend: ${topItem.short} leads at ${usd(Number(topItem.total))}${ciTotal > 0 ? `, with ${usd(ciTotal)} in CI workstreams` : ""}`;
  const section1Sub = hasMonorepo ? `${monorepo} Exploded · Reconciled to Consoles` : "By Repository · Reconciled to Consoles";
  const topKpiCap = hasMonorepo
    ? `${escapeHtml(topItem.short)} (${pct(Number(topItem.total), totalSpend)} of total; ${escapeHtml(monorepo)} total ${usd(hubTotal)})`
    : `${escapeHtml(topItem.name)} (${pct(Number(topItem.total), totalSpend)} of total)`;

  const htmlDoc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>30-Day AI Spend by Workstream and Repository (${escapeHtml(windowShort)})</title>
<style>
${baseCss}
${toggleCss}
${extraCss}
</style>
</head>
<body class="dots">
<header class="bar">
  <div class="wrap">
    <b>AI SPEND BY WORKSTREAM &amp; REPO <i>// ${escapeHtml(windowShort.toUpperCase())}</i></b>
    ${briefBtnHtml}
    ${toggleHtml}
  </div>
</header>

<main class="wrap">
  <section class="panel">
    <div class="strip"><span>Executive Summary</span><i>30-Day Reconciled View</i></div>
    <div class="hero prose">
      <div class="kicker">${escapeHtml(portfolioLabel)} · ${escapeHtml(windowShort)} (UTC)</div>
      <h1>${escapeHtml(headline)}</h1>
      <p>${escapeHtml(pDecision)}</p>
      <p>${escapeHtml(pWhyNow)}</p>
    </div>
  </section>

  <section class="kpis">
    <div class="kpi">
      <div class="lab">30-Day Total Spend</div>
      <div class="val">${usd2(totalSpend)}</div>
      <div class="cap">Claude ${usd2(claudeConsole)} + Cursor ${usd2(cursorConsole)} + Other ${usd2(localOther)} (${escapeHtml(windowShort)} UTC)</div>
    </div>
    <div class="kpi">
      <div class="lab">Locally Attributed</div>
      <div class="val">${usd2(localAttributed)}</div>
      <div class="cap">${pct(localAttributed, totalSpend)} of total spend (${portfolioRows.length} rows)</div>
    </div>
    <div class="kpi">
      <div class="lab">Top Workstream</div>
      <div class="val">${usd(Number(topItem.total))}</div>
      <div class="cap">${topKpiCap}</div>
    </div>
    <div class="kpi">
      <div class="lab">Unattributed Gap</div>
      <div class="val">${usd2(gapTotal)}</div>
      <div class="cap">${pct(gapTotal, totalSpend)} of total spend (${escapeHtml(nonCliNote)})</div>
    </div>
  </section>

  <section class="panel">
    <div class="strip"><span>1. Portfolio Spend by Workstream &amp; Repository</span><i>${escapeHtml(section1Sub)}</i></div>
    <div class="pb stack">
      <div class="prose">
        <p>${escapeHtml(pProjSummary)}</p>
        <p>${escapeHtml(pProjGap)}</p>
      </div>
      <div class="bars">
        ${projBarsHtml.join("")}
      </div>
      <div class="tbox">
        <table>
          <thead>
            <tr>
              <th>Workstream / Repository</th>
              <th class="n">Workstreams</th>
              <th class="n">Claude</th>
              <th class="n">Cursor</th>
              <th class="n">Other</th>
              <th class="n">Total</th>
              <th class="n">% of Total</th>
            </tr>
          </thead>
          <tbody>
            ${projTableRows.join("")}
          </tbody>
        </table>
      </div>
    </div>
  </section>
${monorepoSectionHtml}
  <section class="panel">
    <div class="strip"><span>${hasMonorepo ? "3" : "2"}. Next Actions</span><i>Owner &amp; Date</i></div>
    <div class="pb stack">
      <ol class="act-list">
        ${actions.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}
      </ol>
    </div>
  </section>

  <section class="panel">
    <div class="strip"><span>Methodology, Sources &amp; Gaps</span><i>Verification Basis</i></div>
    <div class="pb foot">
      <p style="margin:0;color:var(--fg)">${escapeHtml(pMethod)}</p>
      <p style="margin:0">${escapeHtml(sourceLine)}${briefFootLink}</p>
      <p style="margin:0">${escapeHtml(unverifiedLine)}</p>
    </div>
  </section>
</main>

<script>
${toggleJs}
</script>
</body>
</html>
`;

  const proseParts = [pDecision, pWhyNow, pProjSummary, pProjGap, ...(pHubSummary ? [pHubSummary, pHubMeaning] : []), pMethod, "Actions:\n" + actions.map((a, i) => `${i + 1}. ${a}`).join("\n"), sourceLine, unverifiedLine];
  return [htmlDoc, proseParts.join("\n\n")];
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface CliArgs {
  ledger: string; config: string; opencodeDb: string; claudeDir: string; fromJson: string;
  since: string; until: string; claudeConsole: number; cursorConsole: number;
  relatedBriefUrl: string; brand: string; outDir: string; out: string;
}

const STR_FLAGS: Record<string, keyof CliArgs> = {
  "--ledger": "ledger", "--config": "config", "--opencode-db": "opencodeDb", "--claude-dir": "claudeDir",
  "--from-json": "fromJson", "--since": "since", "--until": "until", "--related-brief-url": "relatedBriefUrl",
  "--brand": "brand", "--out-dir": "outDir", "--out": "out",
};
const FLT_FLAGS: Record<string, "claudeConsole" | "cursorConsole"> = { "--claude-console": "claudeConsole", "--cursor-console": "cursorConsole" };

function parseArgs(argv: string[], defaultSince: string, defaultUntil: string): CliArgs | number {
  const args: CliArgs = { ledger: "", config: "", opencodeDb: "", claudeDir: "", fromJson: "", since: defaultSince, until: defaultUntil, claudeConsole: 0.0, cursorConsole: 0.0, relatedBriefUrl: "", brand: "", outDir: ".", out: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === "-h" || raw === "--help") {
      process.stdout.write("usage: render_spend.ts [-h] [--ledger LEDGER] [--config CONFIG] [--opencode-db OPENCODE_DB] [--claude-dir CLAUDE_DIR] [--from-json FROM_JSON] [--since SINCE] [--until UNTIL] [--claude-console CLAUDE_CONSOLE] [--cursor-console CURSOR_CONSOLE] [--related-brief-url RELATED_BRIEF_URL] [--brand BRAND] [--out-dir OUT_DIR] [--out OUT]\n");
      return 0;
    }
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq !== -1 ? raw.slice(0, eq) : raw;
    const strKey = STR_FLAGS[flag], fltKey = FLT_FLAGS[flag];
    if (!strKey && !fltKey) { process.stderr.write(`error: unrecognized arguments: ${raw}\n`); return 2; }
    let val: string;
    if (eq !== -1) val = raw.slice(eq + 1);
    else if (i + 1 < argv.length) { i += 1; val = argv[i]!; }
    else { process.stderr.write(`error: argument ${flag}: expected one argument\n`); return 2; }
    if (strKey) (args as unknown as Record<string, string>)[strKey] = val;
    else if (fltKey) {
      const n = Number(val);
      if (val.trim() === "" || Number.isNaN(n)) { process.stderr.write(`error: argument ${flag}: invalid float value: ${pyRepr(val)}\n`); return 2; }
      args[fltKey] = n;
    }
  }
  return args;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const now = new Date();
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const parsed = parseArgs(argv, fmtUtcIsoDate(todayUtcMs - 29 * 86_400_000), fmtUtcIsoDate(todayUtcMs));
  if (typeof parsed === "number") return parsed;
  try {
    const cfg = loadConfig({ ledgerPath: parsed.ledger || null, configPath: parsed.config || null, brandOverride: parsed.brand || null, relatedBriefUrlOverride: parsed.relatedBriefUrl || null });
    const outDir = path.normalize(parsed.outDir);
    mkdirSync(outDir, { recursive: true });
    let summary: SpendSummary;
    if (parsed.fromJson) {
      try { summary = JSON.parse(readFileSync(parsed.fromJson, "utf8")) as SpendSummary; }
      catch (exc) { throw new SpendError(`Failed to read summary JSON ${parsed.fromJson}: ${errMsg(exc)}`); }
    } else {
      const sinceD = parseIsoDate(parsed.since, "--since"), untilD = parseIsoDate(parsed.until, "--until");
      if (untilD.utcMs < sinceD.utcMs) throw new SpendError(`--until (${untilD.iso}) must be on or after --since (${sinceD.iso}).`);
      summary = collectData(sinceD.utcMs, untilD.utcMs + 86_400_000, cfg, { opencodeDb: parsed.opencodeDb || null, claudeDir: parsed.claudeDir || null });
      writeFileSync(path.join(outDir, "summary.json"), pyJsonDumps(summary, 2, 0, false, summary.projects.length > 0), "utf8");
    }
    const [htmlDoc, proseTxt] = renderHtml(summary, parsed.claudeConsole, parsed.cursorConsole, cfg);
    const htmlPath = parsed.out ? path.normalize(parsed.out) : path.join(outDir, "ai-spend-by-project.html");
    mkdirSync(path.dirname(htmlPath), { recursive: true });
    const txtPath = path.join(outDir, "brief.txt");
    writeFileSync(htmlPath, htmlDoc, "utf8");
    writeFileSync(txtPath, proseTxt, "utf8");
    console.log(`Wrote ${htmlPath} (${fmtIntComma(Array.from(htmlDoc).length)} bytes)`);
    console.log(`Wrote ${txtPath} (${proseTxt.trim() ? proseTxt.trim().split(/\s+/).length : 0} words)`);
    console.log(`Local Claude: ${usd2(summary.local_claude_total)} | Local Cursor: ${usd2(summary.local_cursor_total)} | Other: ${usd2(summary.local_other_total)}`);
    return 0;
  } catch (exc) {
    if (exc instanceof SpendError) { console.error(`error: ${exc.message}`); return 2; }
    throw exc;
  }
}

if (import.meta.main) { process.exit(main()); }
