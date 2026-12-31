#!/usr/bin/env bun
/**
 * Render an engineering newsletter as an Ops Console v2.3 web artifact,
 * an Outlook-safe inline-style email draft, an optional .eml file, and plain text.
 *
 *   render_newsletter.ts --input issue.json --out-artifact issue.artifact.html \
 *       --out-email issue.email.html [--out-eml issue.eml] [--ledger curated.json] \
 *       [--brand ops-orange] [--icons-dir icons/] [--icon-manifest icons.json] \
 *       [--artifact-url https://...] [--outlook-draft-url https://... | --shared] \
 *       [--create-outlook-draft [--to a@b.com] [--cc c@d.com] [--tenant ...]] [--draft]
 *
 * Exit 0 on success, 2 on invalid input or JSON, 1 when creating/opening the Outlook draft fails.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { spawnSync } from "node:child_process";

export const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const FULL_MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
] as const;

const ABBR_MONTHS = MONTHS.map((m) => m.toLowerCase());

export const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const INLINE_CODE_RE = /`([^`\n]+)`/g;
export const PROSE_TOKEN_RE = /`([^`\n]+)`|(https?:\/\/[^\s<>"'`]+)|((?:(?<=^)|(?<=[\s(]))\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]*)*))/g;

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
};
export const IMAGE_EXTS: readonly string[] = Object.keys(IMAGE_MIME);

const SCRIPT_DIR = path.resolve(import.meta.dir);
export const GLYPHS_PATH = path.resolve(SCRIPT_DIR, "../../..", "visual-design/scenes/assets/glyphs.json");
let _GLYPHS_CACHE: Record<string, string> | null = null;

export interface BrandTokens {
  signal: string;
  ink: string;
  on: string;
}

export interface BrandPalette {
  light: BrandTokens;
  dark: BrandTokens;
}

// Hand-tuned ops-orange and standard hue primaries from the visual-design guide v2.3.
export const BRAND_PRESETS: Record<string, BrandPalette> = {
  "ops-orange": {
    light: { signal: "#DA4800", ink: "#A22B00", on: "#111111" },
    dark: { signal: "#FF8642", ink: "#FF9960", on: "#111111" },
  },
  red: {
    light: { signal: "#D92D20", ink: "#C8140B", on: "#FFFFFF" },
    dark: { signal: "#F66E5D", ink: "#FB8371", on: "#111111" },
  },
  amber: {
    light: { signal: "#BD760A", ink: "#8F5702", on: "#111111" },
    dark: { signal: "#D78B2A", ink: "#E4983A", on: "#111111" },
  },
  green: {
    light: { signal: "#199A52", ink: "#05743A", on: "#111111" },
    dark: { signal: "#44B86F", ink: "#53C57B", on: "#111111" },
  },
  teal: {
    light: { signal: "#0E9488", ink: "#0C7066", on: "#111111" },
    dark: { signal: "#41B3A6", ink: "#50C0B3", on: "#111111" },
  },
  cyan: {
    light: { signal: "#0891B2", ink: "#056E88", on: "#111111" },
    dark: { signal: "#3BAECF", ink: "#4BBADD", on: "#111111" },
  },
  blue: {
    light: { signal: "#2563EB", ink: "#1C59E0", on: "#FFFFFF" },
    dark: { signal: "#6A9BFD", ink: "#7FA9FD", on: "#111111" },
  },
  indigo: {
    light: { signal: "#4F46E5", ink: "#4F46E5", on: "#FFFFFF" },
    dark: { signal: "#8792FF", ink: "#96A2FE", on: "#111111" },
  },
  violet: {
    light: { signal: "#7C3AED", ink: "#7936E9", on: "#FFFFFF" },
    dark: { signal: "#A486FD", ink: "#AF98FE", on: "#111111" },
  },
  pink: {
    light: { signal: "#DB2777", ink: "#C30265", on: "#FFFFFF" },
    dark: { signal: "#F06A99", ink: "#F67FA6", on: "#111111" },
  },
  graphite: {
    light: { signal: "#52525B", ink: "#52525B", on: "#FFFFFF" },
    dark: { signal: "#9D9DA7", ink: "#AAAAB4", on: "#111111" },
  },
};

export const DRAFT_SCRIPT = `on run argv
  set h to read POSIX file (item 1 of argv) as «class utf8»
  tell application "Microsoft Outlook"
    set m to make new outgoing message with properties {subject:(item 2 of argv), content:h}
    open m
  end tell
end run
`;

export class NewsletterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NewsletterError";
  }
}

function _isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function _pyRepr(val: unknown): string {
  if (typeof val === "string") {
    const hasSingle = val.includes("'");
    const hasDouble = val.includes('"');
    const quote = hasSingle && !hasDouble ? '"' : "'";
    let out = quote;
    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      const code = val.charCodeAt(i);
      if (ch === "\\") out += "\\\\";
      else if (ch === quote) out += "\\" + quote;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20 || code === 0x7f) {
        out += "\\x" + code.toString(16).padStart(2, "0");
      } else {
        out += ch;
      }
    }
    return out + quote;
  }
  if (val === null || val === undefined) return "None";
  if (val === true) return "True";
  if (val === false) return "False";
  if (typeof val === "number") return String(val);
  return JSON.stringify(val);
}

interface ParsedUrl {
  scheme: string;
  netloc: string;
  path: string;
}

function _urlparse(url: string): ParsedUrl {
  const s = url;
  let scheme = "";
  let rest = s;
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0) {
    const cand = s.slice(0, colonIdx);
    if (/^[A-Za-z][A-Za-z0-9+.-]*$/.test(cand)) {
      scheme = cand.toLowerCase();
      rest = s.slice(colonIdx + 1);
    }
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const afterSlashes = rest.slice(2);
    let end = afterSlashes.length;
    for (const sep of ["/", "?", "#"]) {
      const idx = afterSlashes.indexOf(sep);
      if (idx >= 0 && idx < end) end = idx;
    }
    netloc = afterSlashes.slice(0, end);
    rest = afterSlashes.slice(end);
  }
  let pathEnd = rest.length;
  for (const sep of ["?", "#"]) {
    const idx = rest.indexOf(sep);
    if (idx >= 0 && idx < pathEnd) pathEnd = idx;
  }
  return { scheme, netloc, path: rest.slice(0, pathEnd) };
}

function _pathSuffix(p: string): string {
  const base = path.basename(p);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot);
}

function _resolvePath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const real = fs.realpathSync(cur);
        return path.join(real, ...parts);
      } catch {
        // continue walking up
      }
    }
  }
}

function _isRelativeTo(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function _cbrt(x: number): number {
  const r = Math.pow(Math.abs(x), 1.0 / 3.0);
  return x < 0 || Object.is(x, -0) ? -r : r;
}

function _js_round(x: number): number {
  // Match JS Math.round (half toward +inf) for exact parity with the visual-design derive().
  return Math.floor(x + 0.5);
}

function _hex2rgb(h: string): [number, number, number] {
  const raw = h.replace(/^#+/, "");
  return [
    parseInt(raw.slice(0, 2), 16) / 255.0,
    parseInt(raw.slice(2, 4), 16) / 255.0,
    parseInt(raw.slice(4, 6), 16) / 255.0,
  ];
}

function _lin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function _gam(x: number): number {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1.0 / 2.4) - 0.055;
}

function _lum(h: string): number {
  const r = _hex2rgb(h).map(_lin);
  return 0.2126 * r[0] + 0.7152 * r[1] + 0.0722 * r[2];
}

function _contrast(a: string, b: string): number {
  const x = _lum(a);
  const y = _lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function _to_lch(hexColor: string): [number, number, number] {
  const r = _hex2rgb(hexColor).map(_lin);
  const l_val = _cbrt(0.4122214708 * r[0] + 0.5363325363 * r[1] + 0.0514459929 * r[2]);
  const m_val = _cbrt(0.2119034982 * r[0] + 0.6806995451 * r[1] + 0.1073969566 * r[2]);
  const s_val = _cbrt(0.0883024619 * r[0] + 0.2817188376 * r[1] + 0.6299787005 * r[2]);
  const L = 0.2104542553 * l_val + 0.793617785 * m_val - 0.0040720468 * s_val;
  const a = 1.9779984951 * l_val - 2.428592205 * m_val + 0.4505937099 * s_val;
  const b = 0.0259040371 * l_val + 0.7827717662 * m_val - 0.808675766 * s_val;
  return [L, Math.hypot(a, b), Math.atan2(b, a)];
}

function _lch_rgb(L: number, C: number, h: number): [number, number, number] {
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_val = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m_val = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s_val = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
  return [
    4.0767416621 * l_val - 3.3077115913 * m_val + 0.2309699292 * s_val,
    -1.2684380046 * l_val + 2.6097574011 * m_val - 0.3413193965 * s_val,
    -0.0041960863 * l_val - 0.7034186147 * m_val + 1.707614701 * s_val,
  ];
}

function _to_hex(L: number, C: number, h: number): string {
  let rgb: [number, number, number];
  let c = C;
  while (true) {
    rgb = _lch_rgb(L, c, h);
    if (c <= 0 || rgb.every((x) => x >= -0.0005 && x <= 1.0005)) {
      break;
    }
    c -= 0.004;
  }
  const parts = rgb.map((x) =>
    _js_round(_gam(Math.max(0.0, Math.min(1.0, x))) * 255)
      .toString(16)
      .toUpperCase()
      .padStart(2, "0")
  );
  return "#" + parts.join("");
}

export function derive_brand(hexColor: string): BrandPalette {
  if (typeof hexColor !== "string" || !HEX_RE.test(hexColor.trim())) {
    throw new NewsletterError(`brand: invalid hex color ${_pyRepr(hexColor)} (expected #RRGGBB)`);
  }
  const clean = hexColor.trim().toUpperCase();
  const [L, C, h] = _to_lch(clean);
  const lightBg = "#EAEAE7";
  const darkBg = "#151719";

  let l_val = L;
  while (l_val > 0.2 && _contrast(_to_hex(l_val, C, h), lightBg) < 3.0) {
    l_val -= 0.01;
  }
  const sig_l = _to_hex(l_val, C, h);

  let li_val = Math.min(l_val, 0.55);
  while (li_val > 0.15 && _contrast(_to_hex(li_val, C, h), lightBg) < 4.8) {
    li_val -= 0.01;
  }
  const ink_l = _to_hex(li_val, C, h);

  let d_val = Math.max(L, 0.7);
  const cd_val = Math.min(C, 0.17);
  while (d_val < 0.92 && _contrast(_to_hex(d_val, cd_val, h), darkBg) < 6.0) {
    d_val += 0.01;
  }
  const sig_d = _to_hex(d_val, cd_val, h);
  const ink_d = _to_hex(Math.min(0.93, d_val + 0.04), Math.min(cd_val, 0.15), h);

  const onColor = (bgHex: string): string =>
    _contrast(bgHex, "#111111") >= _contrast(bgHex, "#FFFFFF") ? "#111111" : "#FFFFFF";

  return {
    light: { signal: sig_l, ink: ink_l, on: onColor(sig_l) },
    dark: { signal: sig_d, ink: ink_d, on: onColor(sig_d) },
  };
}

export function resolve_brand(brand: unknown): [string, BrandPalette] {
  if (typeof brand !== "string" || !brand.trim()) {
    throw new NewsletterError("brand: must be a preset name or #RRGGBB hex");
  }
  const raw = brand.trim();
  const key = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BRAND_PRESETS, key)) {
    const preset = BRAND_PRESETS[key];
    return [key, { light: { ...preset.light }, dark: { ...preset.dark } }];
  }
  if (HEX_RE.test(raw)) {
    const clean = raw.toUpperCase();
    return [clean, derive_brand(clean)];
  }
  const allowed = Object.keys(BRAND_PRESETS).join(", ");
  throw new NewsletterError(`brand: unknown brand ${_pyRepr(brand)} (use #RRGGBB or one of: ${allowed})`);
}

export function _esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function _load_glyphs(): Record<string, string> {
  if (_GLYPHS_CACHE !== null) {
    return _GLYPHS_CACHE;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(GLYPHS_PATH, "utf-8"));
    if (_isPlainObject(raw)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof k === "string" && typeof v === "string") {
          out[k] = v;
        }
      }
      _GLYPHS_CACHE = out;
    } else {
      _GLYPHS_CACHE = {};
    }
  } catch {
    _GLYPHS_CACHE = {};
  }
  return _GLYPHS_CACHE;
}

export function _svg_icon(name: string | null | undefined, cls = "ico"): string {
  if (!name) return "";
  const inner = _load_glyphs()[name];
  if (!inner) return "";
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
}

export function _origin_of(url: string | null | undefined): string | null {
  if (!url) return null;
  const parsed = _urlparse(url);
  if ((parsed.scheme === "http" || parsed.scheme === "https") && parsed.netloc) {
    return `${parsed.scheme}://${parsed.netloc}`;
  }
  return null;
}

function _data_uri(filePath: string): string {
  const mime = IMAGE_MIME[_pathSuffix(filePath).toLowerCase()];
  return `data:${mime};base64,` + fs.readFileSync(filePath).toString("base64");
}

export interface ProseHtmlOpts {
  code_style?: string;
  code_class?: string;
  link_base_url?: string | null;
  link_style?: string;
  link_class?: string;
  link_target?: boolean;
  code_links?: boolean;
}

export function _prose_html(text: string, opts: ProseHtmlOpts = {}): string {
  const {
    code_style = "",
    code_class = "",
    link_base_url = null,
    link_style = "",
    link_class = "",
    link_target = false,
    code_links = false,
  } = opts;
  const cls_attr = code_class ? ` class="${code_class}"` : "";
  const style_attr = code_style ? ` style="${code_style}"` : "";
  const a_cls = link_class ? ` class="${link_class}"` : "";
  const a_style = link_style ? ` style="${link_style}"` : "";
  const a_tgt = link_target ? ' target="_blank" rel="noopener"' : "";

  const out: string[] = [];
  let last = 0;
  PROSE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROSE_TOKEN_RE.exec(text)) !== null) {
    out.push(_esc(text.slice(last, m.index)));
    const g_code = m[1];
    const g_url = m[2];
    const g_path = m[3];
    if (g_code !== undefined) {
      out.push(`<code${cls_attr}${style_attr}>${_esc(g_code)}</code>`);
    } else if (g_url !== undefined) {
      let w = g_url;
      let tail = "";
      while (w.length > 0 && ".,:;)".includes(w[w.length - 1])) {
        tail = w[w.length - 1] + tail;
        w = w.slice(0, -1);
      }
      const parsed = _urlparse(w);
      if ((parsed.scheme === "http" || parsed.scheme === "https") && parsed.netloc) {
        const inner = code_links ? `<code${cls_attr}${style_attr}>${_esc(w)}</code>` : _esc(w);
        out.push(`<a href="${_esc(w)}"${a_cls}${a_style}${a_tgt}>${inner}</a>${_esc(tail)}`);
      } else {
        out.push(_esc(g_url));
      }
    } else if (g_path !== undefined) {
      if (link_base_url) {
        let w = g_path;
        let tail = "";
        while (w.length > 0 && ".,:;)".includes(w[w.length - 1])) {
          tail = w[w.length - 1] + tail;
          w = w.slice(0, -1);
        }
        const full = `${link_base_url}${w}`;
        const parsed = _urlparse(full);
        if ((parsed.scheme === "http" || parsed.scheme === "https") && parsed.netloc) {
          const inner = code_links ? `<code${cls_attr}${style_attr}>${_esc(w)}</code>` : _esc(w);
          out.push(`<a href="${_esc(full)}"${a_cls}${a_style}${a_tgt}>${inner}</a>${_esc(tail)}`);
        } else {
          out.push(_esc(g_path));
        }
      } else {
        out.push(_esc(g_path));
      }
    }
    last = m.index + m[0].length;
  }
  out.push(_esc(text.slice(last)));
  return out.join("");
}

function _safe_json_for_script(obj: unknown): string {
  const dumped = JSON.stringify(obj, null, 2);
  return dumped
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function _req_str(owner: Record<string, unknown>, key: string, where: string): string {
  const val = owner[key];
  if (typeof val !== "string" || !val.trim()) {
    throw new NewsletterError(`${where}: missing or empty '${key}'`);
  }
  return val.trim();
}

export function _opt_str(owner: Record<string, unknown>, key: string, where: string): string | null {
  const val = owner[key];
  if (val === undefined || val === null) return null;
  if (typeof val !== "string") {
    throw new NewsletterError(`${where}: '${key}' must be a string`);
  }
  const stripped = val.trim();
  return stripped ? stripped : null;
}

export function _opt_url(owner: Record<string, unknown>, key: string, where: string): string | null {
  const val = owner[key];
  if (val === undefined || val === null) return null;
  if (typeof val !== "string") {
    throw new NewsletterError(`${where}: '${key}' must be a string URL`);
  }
  const stripped = val.trim();
  if (!stripped) return null;
  if (!stripped.startsWith("http://") && !stripped.startsWith("https://")) {
    throw new NewsletterError(`${where}: '${key}' must start with http:// or https://`);
  }
  const parsed = _urlparse(stripped);
  if ((parsed.scheme !== "http" && parsed.scheme !== "https") || !parsed.netloc) {
    throw new NewsletterError(`${where}: '${key}' is not a valid http(s) URL`);
  }
  return stripped;
}

export function _req_url(owner: Record<string, unknown>, key: string, where: string): string {
  const url = _opt_url(owner, key, where);
  if (url === null) {
    throw new NewsletterError(`${where}: missing or empty '${key}'`);
  }
  return url;
}

function _isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCFullYear(year);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function _format_date(isoDate: string): string {
  const [yStr, mStr, dStr] = isoDate.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!_isValidCalendarDate(y, m, d)) {
    throw new Error(`Invalid isoformat string: ${_pyRepr(isoDate)}`);
  }
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

export function _parse_date(dateStr: string): [string, string] {
  if (ISO_DATE_RE.test(dateStr)) {
    const [yStr, mStr, dStr] = dateStr.split("-");
    if (!_isValidCalendarDate(Number(yStr), Number(mStr), Number(dStr))) {
      throw new NewsletterError(`newsletter: invalid calendar date ${_pyRepr(dateStr)}`);
    }
    return [dateStr, _format_date(dateStr)];
  }
  const m = /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})$/.exec(dateStr);
  if (m) {
    const monthToken = m[1].toLowerCase();
    const day = Number(m[2]);
    const year = Number(m[3]);
    let monthIdx = FULL_MONTHS.indexOf(monthToken as (typeof FULL_MONTHS)[number]);
    if (monthIdx === -1) {
      monthIdx = ABBR_MONTHS.indexOf(monthToken);
    }
    if (monthIdx !== -1 && _isValidCalendarDate(year, monthIdx + 1, day)) {
      const iso = `${String(year).padStart(4, "0")}-${String(monthIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      return [iso, dateStr];
    }
  }
  throw new NewsletterError(
    `newsletter: 'date' must be YYYY-MM-DD or 'Month D, YYYY', got ${_pyRepr(dateStr)}`
  );
}

export function _resolve_local_file(
  raw: unknown,
  baseDir: string | null | undefined,
  allowedExts: readonly string[],
  where: string,
): [string, string] {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new NewsletterError(`${where}: missing or empty local file path`);
  }
  const rel = raw.trim();
  if (rel.includes("://") || rel.startsWith("/") || rel.startsWith("\\") || path.isAbsolute(rel)) {
    throw new NewsletterError(`${where}: local relative path required, got ${_pyRepr(rel)}`);
  }
  const ext = _pathSuffix(rel).toLowerCase();
  if (!allowedExts.includes(ext)) {
    throw new NewsletterError(
      `${where}: disallowed file extension ${_pyRepr(ext)} for ${_pyRepr(rel)} (allowed: ${allowedExts.join(", ")})`
    );
  }
  if (baseDir === null || baseDir === undefined) {
    throw new NewsletterError(`${where}: base_dir is required to load local file ${_pyRepr(rel)}`);
  }
  const root = _resolvePath(baseDir);
  const resolved = _resolvePath(path.join(root, rel));
  if (!_isRelativeTo(resolved, root)) {
    throw new NewsletterError(`${where}: path ${_pyRepr(rel)} resolves outside issue directory`);
  }
  const targetExt = _pathSuffix(resolved).toLowerCase();
  if (!allowedExts.includes(targetExt)) {
    throw new NewsletterError(
      `${where}: disallowed target extension ${_pyRepr(targetExt)} for ${_pyRepr(rel)}`
    );
  }
  let isFile = false;
  try {
    isFile = fs.statSync(resolved).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new NewsletterError(`${where}: local file not found: ${_pyRepr(rel)}`);
  }
  return [rel, resolved];
}

export interface SourceEntry {
  label: string;
  url: string;
}

export function _validate_sources(raw: unknown, where: string): SourceEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: 'sources' must be a list`);
  }
  const out: SourceEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `${where}.sources[${i}]`;
    if (!_isPlainObject(entry)) {
      throw new NewsletterError(`${loc}: must be an object`);
    }
    out.push({ label: _req_str(entry, "label", loc), url: _req_url(entry, "url", loc) });
  }
  return out;
}

function _validate_body(raw: unknown, where: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: 'body' must be a list of strings`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const para = raw[i];
    if (typeof para !== "string" || !para.trim()) {
      throw new NewsletterError(`${where}.body[${i}]: must be a non-empty string`);
    }
    out.push(para.trim());
  }
  return out;
}

interface MediaEntry {
  src: string;
  alt: string;
  caption: string | null;
}

function _validate_media(
  raw: unknown,
  baseDir: string | null | undefined,
  mediaPaths: Record<string, string>,
  where: string,
): MediaEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: 'media' must be a list`);
  }
  const out: MediaEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `${where}.media[${i}]`;
    if (!_isPlainObject(entry)) {
      throw new NewsletterError(`${loc}: must be an object`);
    }
    const [rel, resolved] = _resolve_local_file(entry["src"], baseDir, IMAGE_EXTS, `${loc}.src`);
    mediaPaths[rel] = resolved;
    const alt = _opt_str(entry, "alt", loc) || "";
    const caption = _opt_str(entry, "caption", loc);
    out.push({ src: rel, alt, caption });
  }
  return out;
}

interface NoticeFact {
  icon: string | null;
  title: string;
  text: string;
}

interface NoticeData {
  kind: string;
  date: string | null;
  icon: string | null;
  lead: string;
  facts: NoticeFact[];
  ask: string | null;
  action_label: string | null;
  action_url: string | null;
  sources: SourceEntry[];
}

function _validate_notice(raw: unknown, where: string): NoticeData | null {
  if (raw === undefined || raw === null) return null;
  if (!_isPlainObject(raw)) {
    throw new NewsletterError(`${where}: must be an object`);
  }
  const factsRaw = raw["facts"];
  const facts: NoticeFact[] = [];
  if (factsRaw !== undefined && factsRaw !== null) {
    if (!Array.isArray(factsRaw)) {
      throw new NewsletterError(`${where}: 'facts' must be a list`);
    }
    for (let i = 0; i < factsRaw.length; i++) {
      const f = factsRaw[i];
      const floc = `${where}.facts[${i}]`;
      if (!_isPlainObject(f)) {
        throw new NewsletterError(`${floc}: must be an object`);
      }
      facts.push({
        icon: _opt_str(f, "icon", floc),
        title: _req_str(f, "title", floc),
        text: _req_str(f, "text", floc),
      });
    }
  }
  return {
    kind: _req_str(raw, "kind", where),
    date: _opt_str(raw, "date", where),
    icon: _opt_str(raw, "icon", where),
    lead: _req_str(raw, "lead", where),
    facts,
    ask: _opt_str(raw, "ask", where),
    action_label: _opt_str(raw, "action_label", where),
    action_url: _opt_url(raw, "action_url", where),
    sources: _validate_sources(raw["sources"], where),
  };
}

interface StatEntry {
  value: string;
  unit: string;
  caption: string;
  icon: string | null;
  url: string;
}

function _validate_stats(raw: unknown, where: string): StatEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: must be a list`);
  }
  const out: StatEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const st = raw[i];
    const sloc = `${where}[${i}]`;
    if (!_isPlainObject(st)) {
      throw new NewsletterError(`${sloc}: must be an object`);
    }
    const valRaw = st["value"];
    let val: string;
    if (typeof valRaw === "number" && Number.isFinite(valRaw)) {
      val = String(valRaw);
    } else if (typeof valRaw === "string" && valRaw.trim()) {
      val = valRaw.trim();
    } else {
      throw new NewsletterError(`${sloc}: missing or empty 'value'`);
    }
    out.push({
      value: val,
      unit: _opt_str(st, "unit", sloc) || "",
      caption: _opt_str(st, "caption", sloc) || "",
      icon: _opt_str(st, "icon", sloc),
      url: _req_url(st, "url", sloc),
    });
  }
  return out;
}

interface ActionEntry {
  title: string;
  text: string;
  action_label: string | null;
  action_url: string | null;
}

function _validate_actions(raw: unknown, where: string): ActionEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: must be a list`);
  }
  const out: ActionEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const act = raw[i];
    const aloc = `${where}[${i}]`;
    if (!_isPlainObject(act)) {
      throw new NewsletterError(`${aloc}: must be an object`);
    }
    out.push({
      title: _req_str(act, "title", aloc),
      text: _req_str(act, "text", aloc),
      action_label: _opt_str(act, "action_label", aloc),
      action_url: _opt_url(act, "action_url", aloc),
    });
  }
  return out;
}

function _validate_icons(raw: unknown, where: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!_isPlainObject(raw)) {
    throw new NewsletterError(`${where}: must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== "string" || !k.trim() || typeof v !== "string" || !v.trim()) {
      throw new NewsletterError(`${where}: icon entries must map non-empty strings to strings`);
    }
    out[k.trim()] = v.trim();
  }
  return out;
}

interface ScenesMeta {
  fragment: string | null;
  png: Record<string, string>;
}

function _validate_scenes(
  raw: unknown,
  baseDir: string | null | undefined,
  where: string,
): [ScenesMeta | null, string | null, Record<string, string>] {
  if (raw === undefined || raw === null) return [null, null, {}];
  if (!_isPlainObject(raw)) {
    throw new NewsletterError(`${where}: must be an object`);
  }
  let fragRel: string | null = null;
  let fragHtml: string | null = null;
  if (raw["fragment"] !== undefined && raw["fragment"] !== null) {
    const [rel, fragPath] = _resolve_local_file(raw["fragment"], baseDir, [".html"], `${where}.fragment`);
    fragRel = rel;
    fragHtml = fs.readFileSync(fragPath, "utf-8");
  }
  const pngRelMap: Record<string, string> = {};
  const pngPaths: Record<string, string> = {};
  const rawPng = raw["png"];
  if (rawPng !== undefined && rawPng !== null) {
    if (!_isPlainObject(rawPng)) {
      throw new NewsletterError(`${where}.png: must be an object`);
    }
    for (const [sid, relVal] of Object.entries(rawPng)) {
      if (typeof sid !== "string" || !sid.trim()) {
        throw new NewsletterError(`${where}.png: scene id must be a non-empty string`);
      }
      const [rel, resolved] = _resolve_local_file(relVal, baseDir, IMAGE_EXTS, `${where}.png.${sid}`);
      pngRelMap[sid.trim()] = rel;
      pngPaths[sid.trim()] = resolved;
    }
  }
  return [{ fragment: fragRel, png: pngRelMap }, fragHtml, pngPaths];
}

interface TableLink {
  text: string;
  url: string;
}

type TableCell = string | TableLink[];

interface TableSection {
  heading: string;
  kind: "table";
  columns: string[];
  rows: TableCell[][];
}

interface PanelItem {
  text: string;
  label: string | null;
  url: string | null;
}

interface PanelEntry {
  title: string;
  note: string | null;
  icon: string | null;
  items: PanelItem[];
}

interface PanelsSection {
  heading: string;
  kind: "panels";
  panels: PanelEntry[];
}

type SectionEntry = TableSection | PanelsSection;

function _validate_sections(raw: unknown, where: string): SectionEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new NewsletterError(`${where}: must be a list`);
  }
  const out: SectionEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const sec = raw[i];
    const sloc = `${where}[${i}]`;
    if (!_isPlainObject(sec)) {
      throw new NewsletterError(`${sloc}: must be an object`);
    }
    const heading = _req_str(sec, "heading", sloc);
    const kind = _req_str(sec, "kind", sloc);
    if (kind === "table") {
      const rawCols = sec["columns"];
      if (!Array.isArray(rawCols) || rawCols.length === 0) {
        throw new NewsletterError(`${sloc}: 'columns' must be a non-empty list`);
      }
      const columns: string[] = [];
      for (let ci = 0; ci < rawCols.length; ci++) {
        const c = rawCols[ci];
        if (typeof c !== "string" || !c.trim()) {
          throw new NewsletterError(`${sloc}.columns[${ci}]: must be a non-empty string`);
        }
        columns.push(c.trim());
      }
      const rawRows = sec["rows"];
      if (!Array.isArray(rawRows)) {
        throw new NewsletterError(`${sloc}: 'rows' must be a list`);
      }
      const rows: TableCell[][] = [];
      for (let ri = 0; ri < rawRows.length; ri++) {
        const row = rawRows[ri];
        const rloc = `${sloc}.rows[${ri}]`;
        if (!Array.isArray(row)) {
          throw new NewsletterError(`${rloc}: must be a list`);
        }
        const cleanRow: TableCell[] = [];
        for (let ci = 0; ci < row.length; ci++) {
          const cell = row[ci];
          const cloc = `${rloc}[${ci}]`;
          if (typeof cell === "string") {
            cleanRow.push(cell.trim());
          } else if (Array.isArray(cell)) {
            const links: TableLink[] = [];
            for (let li = 0; li < cell.length; li++) {
              const item = cell[li];
              const lloc = `${cloc}[${li}]`;
              if (!_isPlainObject(item)) {
                throw new NewsletterError(`${lloc}: must be an object`);
              }
              links.push({
                text: _req_str(item, "text", lloc),
                url: _req_url(item, "url", lloc),
              });
            }
            cleanRow.push(links);
          } else {
            throw new NewsletterError(`${cloc}: cell must be a string or list of links`);
          }
        }
        rows.push(cleanRow);
      }
      out.push({ heading, kind: "table", columns, rows });
    } else if (kind === "panels") {
      const rawPanels = sec["panels"];
      if (!Array.isArray(rawPanels)) {
        throw new NewsletterError(`${sloc}: 'panels' must be a list`);
      }
      const panels: PanelEntry[] = [];
      for (let pi = 0; pi < rawPanels.length; pi++) {
        const p = rawPanels[pi];
        const ploc = `${sloc}.panels[${pi}]`;
        if (!_isPlainObject(p)) {
          throw new NewsletterError(`${ploc}: must be an object`);
        }
        const rawItems = p["items"];
        if (!Array.isArray(rawItems)) {
          throw new NewsletterError(`${ploc}: 'items' must be a list`);
        }
        const items: PanelItem[] = [];
        for (let ii = 0; ii < rawItems.length; ii++) {
          const it = rawItems[ii];
          const iloc = `${ploc}.items[${ii}]`;
          if (!_isPlainObject(it)) {
            throw new NewsletterError(`${iloc}: must be an object`);
          }
          items.push({
            text: _req_str(it, "text", iloc),
            label: _opt_str(it, "label", iloc),
            url: _opt_url(it, "url", iloc),
          });
        }
        panels.push({
          title: _req_str(p, "title", ploc),
          note: _opt_str(p, "note", ploc),
          icon: _opt_str(p, "icon", ploc),
          items,
        });
      }
      out.push({ heading, kind: "panels", panels });
    } else {
      throw new NewsletterError(`${sloc}: unsupported section kind ${_pyRepr(kind)}`);
    }
  }
  return out;
}

interface NewsletterItem {
  title: string;
  summary: string;
  action_label: string | null;
  action_url: string | null;
  tag?: string | null;
  why_it_matters?: string | null;
  proof?: string | null;
  body?: string[];
  media?: MediaEntry[];
  scene?: string | null;
  sources?: SourceEntry[];
  code?: string | null;
  code_label?: string | null;
  eta?: string | null;
  [key: string]: unknown;
}

function _validate_item(
  item: unknown,
  where: string,
  extraKeys: readonly string[] = [],
  baseDir: string | null | undefined = null,
  mediaPaths: Record<string, string> | null = null,
): NewsletterItem {
  if (!_isPlainObject(item)) {
    throw new NewsletterError(`${where}: must be an object`);
  }
  const clean: NewsletterItem = {
    title: _req_str(item, "title", where),
    summary: _req_str(item, "summary", where),
    action_label: _opt_str(item, "action_label", where),
    action_url: _opt_url(item, "action_url", where),
  };
  for (const key of extraKeys) {
    if (key === "code") {
      const raw = item["code"];
      if (raw === undefined || raw === null) {
        clean.code = null;
      } else if (typeof raw === "string") {
        clean.code = raw.trim() ? raw.replace(/^\n+|\n+$/g, "") : null;
      } else {
        throw new NewsletterError(`${where}: 'code' must be a string`);
      }
    } else if (key === "body") {
      clean.body = _validate_body(item["body"], where);
    } else if (key === "media") {
      clean.media = _validate_media(item["media"], baseDir, mediaPaths ?? {}, where);
    } else if (key === "sources") {
      clean.sources = _validate_sources(item["sources"], where);
    } else if (key === "scene") {
      clean.scene = _opt_str(item, "scene", where);
    } else {
      clean[key] = _opt_str(item, key, where);
    }
  }
  return clean;
}

interface NormalizedNewsletter {
  publication: string;
  issue: string;
  number: number | string | null;
  date: string;
  date_human: string;
  title: string | null;
  subject: string | null;
  preview: string;
  intro: string | null;
  brand: string;
  masthead_icon: string | null;
  icons: Record<string, string>;
  artifact_url: string | null;
  outlook_draft_url: string | null;
  feedback_url: string | null;
  feedback_label: string | null;
  notice: NoticeData | null;
  stats: StatEntry[];
  actions: ActionEntry[];
  scenes: ScenesMeta | null;
  headline: NewsletterItem | null;
  shipped: NewsletterItem[];
  sections: SectionEntry[];
  tips: NewsletterItem[];
  coming_soon: NewsletterItem[];
}

interface NewsletterCounts {
  headline: number;
  shipped: number;
  tips: number;
  coming_soon: number;
}

interface NewsletterAssets {
  media: Record<string, string>;
  fragment_html: string | null;
  scene_pngs: Record<string, string>;
}

function _validate_data(
  data: unknown,
  baseDir: string | null | undefined = null,
): [NormalizedNewsletter, string, BrandPalette, NewsletterCounts, NewsletterAssets] {
  if (!_isPlainObject(data)) {
    throw new NewsletterError("input must be a JSON object");
  }

  const publication = _req_str(data, "publication", "newsletter");
  const issue = _req_str(data, "issue", "newsletter");
  const dateRaw = _req_str(data, "date", "newsletter");
  const [dateIso, dateHuman] = _parse_date(dateRaw);

  const rawBrand = data["brand"];
  let brandInput: string;
  if (rawBrand === undefined || rawBrand === null || (typeof rawBrand === "string" && !rawBrand.trim())) {
    brandInput = "ops-orange";
  } else if (typeof rawBrand === "string") {
    brandInput = rawBrand;
  } else {
    throw new NewsletterError("newsletter: 'brand' must be a string");
  }
  const [brandName, palette] = resolve_brand(brandInput);

  const title = _opt_str(data, "title", "newsletter");
  const subject = _opt_str(data, "subject", "newsletter");
  if (subject && (subject.includes("\r") || subject.includes("\n"))) {
    throw new NewsletterError("newsletter: 'subject' cannot contain newlines");
  }
  const rawNumber = data["number"];
  let number: number | string | null = null;
  if (rawNumber !== undefined && rawNumber !== null) {
    if (typeof rawNumber === "boolean") {
      throw new NewsletterError("newsletter: 'number' must be a positive integer or string");
    }
    if (typeof rawNumber === "number" && Number.isInteger(rawNumber)) {
      if (rawNumber < 1) {
        throw new NewsletterError("newsletter: 'number' must be >= 1");
      }
      number = rawNumber;
    } else if (typeof rawNumber === "string" && rawNumber.trim()) {
      number = rawNumber.trim();
    } else {
      throw new NewsletterError("newsletter: 'number' must be a positive integer or string");
    }
  }
  const mastheadIcon = _opt_str(data, "masthead_icon", "newsletter");
  const icons = _validate_icons(data["icons"], "newsletter.icons");

  let preview = _opt_str(data, "preview", "newsletter");
  const intro = _opt_str(data, "intro", "newsletter");
  const artifactUrl = _opt_url(data, "artifact_url", "newsletter");
  const outlookDraftUrl = _opt_url(data, "outlook_draft_url", "newsletter");
  const feedbackUrl = _opt_url(data, "feedback_url", "newsletter");
  const feedbackLabel = _opt_str(data, "feedback_label", "newsletter");

  const notice = _validate_notice(data["notice"], "notice");
  const stats = _validate_stats(data["stats"], "stats");
  const actions = _validate_actions(data["actions"], "actions");
  const [scenesMeta, fragmentHtml, scenePngs] = _validate_scenes(data["scenes"], baseDir, "scenes");
  const sections = _validate_sections(data["sections"], "sections");

  const mediaPaths: Record<string, string> = {};

  const rawHeadline = data["headline"];
  let headline: NewsletterItem | null = null;
  if (rawHeadline !== undefined && rawHeadline !== null) {
    headline = _validate_item(
      rawHeadline,
      "headline",
      ["tag", "why_it_matters", "proof", "body", "media", "scene", "sources"],
      baseDir,
      mediaPaths,
    );
  }

  const validateList = (field: string, extra: readonly string[] = []): NewsletterItem[] => {
    const raw = data[field];
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      throw new NewsletterError(`newsletter: '${field}' must be a list`);
    }
    return raw.map((entry, i) => _validate_item(entry, `${field}[${i}]`, extra, baseDir, mediaPaths));
  };

  const shipped = validateList("shipped", ["tag", "proof", "body", "media", "scene", "sources"]);
  const tips = validateList("tips", ["code", "code_label", "sources"]);
  const comingSoon = validateList("coming_soon", ["eta", "sources"]);

  const counts: NewsletterCounts = {
    headline: headline ? 1 : 0,
    shipped: shipped.length,
    tips: tips.length,
    coming_soon: comingSoon.length,
  };
  if (
    counts.headline + counts.shipped + counts.tips + counts.coming_soon === 0 &&
    !notice &&
    actions.length === 0 &&
    sections.length === 0
  ) {
    throw new NewsletterError(
      "newsletter: must contain at least one item in headline, shipped, tips, coming_soon, notice, actions, or sections"
    );
  }

  if (!preview) {
    if (headline) preview = headline.title;
    else if (title) preview = title;
    else if (intro) preview = intro;
    else if (shipped.length > 0) preview = shipped[0].title;
    else if (tips.length > 0) preview = tips[0].title;
    else if (comingSoon.length > 0) preview = comingSoon[0].title;
    else if (notice) preview = notice.lead;
    else preview = issue;
  }

  const normalized: NormalizedNewsletter = {
    publication,
    issue,
    number,
    date: dateIso,
    date_human: dateHuman,
    title,
    subject,
    preview,
    intro,
    brand: brandName,
    masthead_icon: mastheadIcon,
    icons,
    artifact_url: artifactUrl,
    outlook_draft_url: outlookDraftUrl,
    feedback_url: feedbackUrl,
    feedback_label: feedbackLabel,
    notice,
    stats,
    actions,
    scenes: scenesMeta,
    headline,
    shipped,
    sections,
    tips,
    coming_soon: comingSoon,
  };
  const assets: NewsletterAssets = {
    media: mediaPaths,
    fragment_html: fragmentHtml,
    scene_pngs: scenePngs,
  };
  return [normalized, brandName, palette, counts, assets];
}

function _fmt_sources_plain(sources: SourceEntry[]): string {
  return sources.map((s) => `${s.label} (${s.url})`).join(", ");
}

function _render_plain_text(data: NormalizedNewsletter): string {
  const numSuffix = data.number !== null && data.number !== undefined ? ` #${data.number}` : "";
  const lines: string[] = [
    `${data.publication}${numSuffix} — ${data.issue} (${data.date_human || data.date})`,
  ];
  if (data.title) lines.push(data.title);
  lines.push("");
  if (data.artifact_url) {
    lines.push(`Read full web edition: ${data.artifact_url}`);
    lines.push("");
  }
  if (data.intro) {
    lines.push(data.intro);
    lines.push("");
  }

  if (data.notice) {
    const nt = data.notice;
    const dateBit = nt.date ? ` (${nt.date})` : "";
    lines.push(`## ${nt.kind.toUpperCase()}${dateBit}`);
    lines.push(nt.lead);
    for (const fact of nt.facts) {
      lines.push(`- ${fact.title}: ${fact.text}`);
    }
    if (nt.ask) lines.push(nt.ask);
    if (nt.action_url) {
      lines.push(`${nt.action_label || "Details"}: ${nt.action_url}`);
    }
    if (nt.sources.length > 0) {
      lines.push(`Source: ${_fmt_sources_plain(nt.sources)}`);
    }
    lines.push("");
  }

  if (data.stats.length > 0) {
    lines.push("## AT A GLANCE");
    for (const st of data.stats) {
      const unit = st.unit ? ` ${st.unit}` : "";
      const cap = st.caption ? ` — ${st.caption}` : "";
      lines.push(`- ${st.value}${unit}${cap} (${st.url})`);
    }
    lines.push("");
  }

  if (data.actions.length > 0) {
    const nAct = data.actions.length;
    lines.push(`## DO THIS TODAY (${nAct} ${nAct === 1 ? "change" : "changes"})`);
    for (let idx = 0; idx < data.actions.length; idx++) {
      const act = data.actions[idx];
      let tail = "";
      if (act.action_url) {
        const lbl = act.action_label || "Open";
        tail = ` [${lbl}: ${act.action_url}]`;
      }
      lines.push(`${idx + 1}. ${act.title} ${act.text}${tail}`);
    }
    lines.push("");
  }

  if (data.headline) {
    const hl = data.headline;
    lines.push("## SPOTLIGHT");
    lines.push(hl.title);
    lines.push(hl.summary);
    for (const para of hl.body ?? []) {
      lines.push(para);
    }
    if (hl.why_it_matters) lines.push(`Why it matters: ${hl.why_it_matters}`);
    if (hl.proof) lines.push(`Proof: ${hl.proof}`);
    if (hl.action_url) {
      lines.push(`${hl.action_label || "Try it"}: ${hl.action_url}`);
    }
    for (const m of hl.media ?? []) {
      if (m.caption) lines.push(`[Image: ${m.caption}]`);
    }
    if (hl.sources && hl.sources.length > 0) {
      lines.push(`Source: ${_fmt_sources_plain(hl.sources)}`);
    }
    lines.push("");
  }

  if (data.shipped.length > 0) {
    lines.push("## SHIPPED");
    for (const item of data.shipped) {
      const prefix = item.tag ? `[${item.tag}] ` : "";
      lines.push(`- ${prefix}${item.title}: ${item.summary}`);
      for (const para of item.body ?? []) {
        lines.push(`  ${para}`);
      }
      if (item.proof) lines.push(`  Proof: ${item.proof}`);
      if (item.action_url) {
        lines.push(`  ${item.action_label || "Learn more"}: ${item.action_url}`);
      }
      for (const m of item.media ?? []) {
        if (m.caption) lines.push(`  [Image: ${m.caption}]`);
      }
      if (item.sources && item.sources.length > 0) {
        lines.push(`  Source: ${_fmt_sources_plain(item.sources)}`);
      }
    }
    lines.push("");
  }

  for (const sec of data.sections) {
    lines.push(`## ${sec.heading.toUpperCase()}`);
    if (sec.kind === "table") {
      for (const row of sec.rows) {
        const parts: string[] = [];
        for (const cell of row) {
          if (Array.isArray(cell)) {
            parts.push(cell.map((lk) => `${lk.text} (${lk.url})`).join(", "));
          } else {
            parts.push(String(cell));
          }
        }
        lines.push("- " + parts.join(" | "));
      }
    } else if (sec.kind === "panels") {
      for (const panel of sec.panels) {
        const note = panel.note ? ` (${panel.note})` : "";
        lines.push(`### ${panel.title}${note}`);
        for (const it of panel.items) {
          let ref = "";
          if (it.url) {
            const lbl = it.label || it.url;
            ref = ` [${lbl}: ${it.url}]`;
          } else if (it.label) {
            ref = ` [${it.label}]`;
          }
          lines.push(`- ${it.text}${ref}`);
        }
      }
    }
    lines.push("");
  }

  if (data.tips.length > 0) {
    lines.push("## TIPS & DEMOS");
    for (const item of data.tips) {
      lines.push(`- ${item.title}: ${item.summary}`);
      if (item.code) lines.push(item.code);
      if (item.action_url) {
        lines.push(`  ${item.action_label || "Read docs"}: ${item.action_url}`);
      }
      if (item.sources && item.sources.length > 0) {
        lines.push(`  Source: ${_fmt_sources_plain(item.sources)}`);
      }
    }
    lines.push("");
  }

  if (data.coming_soon.length > 0) {
    lines.push("## COMING SOON");
    for (const item of data.coming_soon) {
      const eta = item.eta ? ` (ETA ${item.eta})` : "";
      lines.push(`- ${item.title}${eta}: ${item.summary}`);
      if (item.action_url) {
        lines.push(`  ${item.action_label || "Early access"}: ${item.action_url}`);
      }
      if (item.sources && item.sources.length > 0) {
        lines.push(`  Source: ${_fmt_sources_plain(item.sources)}`);
      }
    }
    lines.push("");
  }

  if (data.feedback_url) {
    lines.push(`${data.feedback_label || "Feedback & pitches"}: ${data.feedback_url}`);
  }

  return lines.join("\n").trim() + "\n";
}

function _render_sources_web(sources: SourceEntry[]): string {
  if (!sources || sources.length === 0) return "";
  const links = sources
    .map(
      (s) =>
        `<a href="${_esc(s.url)}" target="_blank" rel="noopener noreferrer">${_esc(s.label)}</a>`
    )
    .join(", ");
  return `          <p class="sources">Source: ${links}</p>`;
}

function _render_media_web(
  media: MediaEntry[],
  mediaPaths: Record<string, string>,
  linkUrl: string | null = null,
): string {
  if (!media || media.length === 0) return "";
  const out: string[] = [];
  for (const m of media) {
    const uri = _data_uri(mediaPaths[m.src]);
    let imgTag = `<img src="${uri}" alt="${_esc(m.alt)}" loading="lazy">`;
    if (linkUrl) {
      imgTag = `<a href="${_esc(linkUrl)}" target="_blank" rel="noopener noreferrer">${imgTag}</a>`;
    }
    const cap = m.caption ? `<figcaption>${_esc(m.caption)}</figcaption>` : "";
    out.push(`          <figure class="shot">${imgTag}${cap}</figure>`);
  }
  return out.join("\n");
}

function _render_scene_web(sceneId: string | null | undefined): string {
  if (!sceneId) return "";
  return (
    `          <div class="fig"><div class="fig-s">` +
    `<div data-scene="${_esc(sceneId)}"></div>` +
    `</div></div>`
  );
}

function _render_artifact(
  data: NormalizedNewsletter,
  palette: BrandPalette,
  counts: NewsletterCounts,
  assets: NewsletterAssets,
  outlookEmail: Record<string, string>,
): string {
  const { signal: sig_l, ink: ink_l, on: on_l } = palette.light;
  const { signal: sig_d, ink: ink_d, on: on_d } = palette.dark;

  const pub = _esc(data.publication);
  const issue = _esc(data.issue);
  const dateIso = _esc(data.date);
  const dateHuman = _esc(data.date_human || _format_date(data.date));
  const numBit = data.number !== null && data.number !== undefined ? ` &middot; #${_esc(data.number)}` : "";
  const icons = data.icons || {};
  const mediaPaths = assets.media;

  const mastheadSvg = _svg_icon(data.masthead_icon, "ico-masthead");
  const navLinks: string[] = [];
  if (data.actions.length > 0) {
    navLinks.push('<a class="nav-pill" href="#actions" target="_self">~/actions</a>');
  }
  if (data.headline) {
    navLinks.push('<a class="nav-pill" href="#spotlight" target="_self">~/spotlight</a>');
  }
  if (data.shipped.length > 0) {
    navLinks.push('<a class="nav-pill" href="#shipped" target="_self">~/shipped</a>');
  }
  if (data.tips.length > 0) {
    navLinks.push('<a class="nav-pill" href="#tips" target="_self">~/tips</a>');
  }
  if (data.coming_soon.length > 0) {
    navLinks.push('<a class="nav-pill" href="#coming-soon" target="_self">~/coming-soon</a>');
  }

  let legacyStatsBlock = "";
  if (data.stats.length === 0) {
    const statTiles: [string, number, string][] = [
      ["Spotlight", counts.headline, "featured release"],
      ["Shipped", counts.shipped, "ready to use"],
      ["Tips & Demos", counts.tips, "workflows & snippets"],
      ["Coming Soon", counts.coming_soon, "early previews"],
    ];
    const statsHtml = statTiles
      .map(
        ([label, val, ctx]) => `      <div class="stat-tile">
        <div class="label">${_esc(label)}</div>
        <div class="stat-val">${val}</div>
        <div class="stat-ctx">${_esc(ctx)}</div>
      </div>`
      )
      .join("\n");
    legacyStatsBlock = `      <div class="stats-row" aria-label="Issue counts">
${statsHtml}
      </div>`;
  }

  const sections: string[] = [];

  if (data.notice) {
    const nt = data.notice;
    const nIco = _svg_icon(nt.icon, "nico");
    const nDate = nt.date ? ` <span class="nstrip-date">// ${_esc(nt.date)}</span>` : "";
    let factsHtml = "";
    if (nt.facts.length > 0) {
      const factCards = nt.facts
        .map(
          (f) =>
            '<div class="nf">' +
            `${_svg_icon(f.icon, "nfico")}` +
            `<b>${_esc(f.title)}</b>` +
            `<span>${_prose_html(f.text)}</span>` +
            "</div>"
        )
        .join("");
      factsHtml = `        <div class="nfacts">${factCards}</div>`;
    }
    const actBits: string[] = [];
    if (nt.action_url) {
      const lbl = _esc(nt.action_label || "Learn more");
      actBits.push(
        `<a class="nbtn" href="${_esc(nt.action_url)}" target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a>`
      );
    }
    if (nt.ask) {
      actBits.push(`<span>${_prose_html(nt.ask)}</span>`);
    }
    const actRow = actBits.length > 0 ? `        <div class="nact">${actBits.join("")}</div>` : "";
    const nSrc = _render_sources_web(nt.sources);
    sections.push(
      `    <section id="notice" class="notice" role="status">
      <div class="nstrip">${nIco}<span>${_esc(nt.kind)}</span>${nDate}</div>
      <div class="nb">
        <p class="nlead">${_prose_html(nt.lead)}</p>
${factsHtml}
${actRow}
${nSrc}
      </div>
    </section>`
    );
  }

  if (data.stats.length > 0) {
    const statCards = data.stats.map((st) => {
      const sIco = _svg_icon(st.icon, "ico");
      return `      <a class="stat-tile stat-link" href="${_esc(st.url)}" target="_blank" rel="noopener noreferrer">
        <div class="label stat-k">${sIco}<span>${_esc(st.unit)}</span></div>
        <div class="stat-val">${_esc(st.value)}</div>
        <div class="stat-ctx">${_esc(st.caption)}</div>
      </a>`;
    });
    sections.push(
      `    <section id="stats" class="stats-grid" aria-label="Issue metrics">
${statCards.join("\n")}
    </section>`
    );
  }

  if (data.actions.length > 0) {
    const nAct = data.actions.length;
    const countLbl = `${nAct} ${nAct === 1 ? "change" : "changes"}`;
    const actIco = _svg_icon(icons["Do this today"], "sico");
    const actItems = data.actions.map((act) => {
      const origin = _origin_of(act.action_url);
      const bodyTxt = _prose_html(act.text, { link_base_url: origin, code_links: true });
      let linkBit = "";
      if (act.action_url) {
        const lbl = _esc(act.action_label || "Open");
        linkBit =
          ` <a class="inline-cta" href="${_esc(act.action_url)}" ` +
          `target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a>`;
      }
      return `          <li><b>${_esc(act.title)}</b> ${bodyTxt}${linkBit}</li>`;
    });
    sections.push(
      `    <section id="actions" class="section" aria-labelledby="h-actions">
      <div class="panel">
        <div class="strip">
          <span class="strip-l">${actIco}<span>Do this today <span class="strip-sep">//</span> <span class="strip-note">${_esc(countLbl)}</span></span></span>
        </div>
        <div class="panel-body">
          <ol class="actions-list">
${actItems.join("\n")}
          </ol>
        </div>
      </div>
    </section>`
    );
  }

  if (data.headline) {
    const hl = data.headline;
    const tag = _esc(hl.tag || "Featured");
    const hlIco = _svg_icon(icons[hl.title], "sico");
    const hlOrigin = _origin_of(hl.action_url);
    const paras = [
      `          <p class="prose">${_prose_html(hl.summary, { link_base_url: hlOrigin, code_links: true })}</p>`,
    ];
    for (const para of hl.body ?? []) {
      paras.push(
        `          <p class="prose prose-next">${_prose_html(para, { link_base_url: hlOrigin, code_links: true })}</p>`
      );
    }
    let whyBlock = "";
    if (hl.why_it_matters) {
      whyBlock =
        '        <div class="callout">' +
        '<span class="callout-tag">Why it matters //</span> ' +
        `${_prose_html(hl.why_it_matters)}` +
        "</div>";
    }
    let proofPill = "";
    if (hl.proof) {
      proofPill = `<span class="pill pill-ok">&#10003; ${_esc(hl.proof)}</span>`;
    }
    let actionBtn = "";
    if (hl.action_url) {
      const btnLabel = _esc(hl.action_label || "Try it");
      actionBtn =
        `<a class="btn btn-primary" href="${_esc(hl.action_url)}" ` +
        `target="_blank" rel="noopener noreferrer">` +
        `<span class="btn-mark" aria-hidden="true">$ </span>${btnLabel}</a>`;
    }
    let footerRow = "";
    if (proofPill || actionBtn) {
      footerRow = `        <div class="card-actions">${proofPill}${actionBtn}</div>`;
    }
    const sceneBlock = _render_scene_web(hl.scene);
    const mediaBlock = _render_media_web(hl.media ?? [], mediaPaths, hl.action_url);
    const srcBlock = _render_sources_web(hl.sources ?? []);

    sections.push(
      `    <section id="spotlight" class="section" aria-labelledby="h-spotlight">
      <h2 id="h-spotlight" class="sec-head"><span class="mark" aria-hidden="true">## </span>Spotlight</h2>
      <article class="panel panel-spotlight">
        <div class="strip">
          <span class="strip-l">${hlIco}<span>Spotlight <span class="strip-sep">//</span> <span class="strip-note">${tag}</span></span></span>
          <span class="strip-meta">Issue ${issue}</span>
        </div>
        <div class="panel-body">
          <h3 class="spot-title">${_esc(hl.title)}</h3>
${paras.join("\n")}
${whyBlock}
${footerRow}
${sceneBlock}
${mediaBlock}
${srcBlock}
        </div>
      </article>
    </section>`
    );
  }

  if (data.shipped.length > 0) {
    const richShipped = data.shipped.some(
      (item) =>
        (item.body && item.body.length > 0) ||
        (item.media && item.media.length > 0) ||
        Boolean(item.scene) ||
        Boolean(icons[item.title])
    );
    const cards: string[] = [];
    for (const item of data.shipped) {
      const origin = _origin_of(item.action_url);
      const itemIco = _svg_icon(icons[item.title], "sico");
      const tagHtml = item.tag ? `<span class="tag-pill">${_esc(item.tag)}</span>` : "";
      const proofHtml = item.proof ? `<span class="pill pill-ok">&#10003; ${_esc(item.proof)}</span>` : "";
      let linkHtml = "";
      if (item.action_url) {
        const lbl = _esc(item.action_label || "Learn more");
        linkHtml =
          `<a class="inline-cta" href="${_esc(item.action_url)}" ` +
          `target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a>`;
      }
      const paras = [
        `            <p class="prose">${_prose_html(item.summary, { link_base_url: origin, code_links: true })}</p>`,
      ];
      for (const para of item.body ?? []) {
        paras.push(
          `            <p class="prose prose-next">${_prose_html(para, { link_base_url: origin, code_links: true })}</p>`
        );
      }
      const sceneBlock = _render_scene_web(item.scene);
      const mediaBlock = _render_media_web(item.media ?? [], mediaPaths, item.action_url);
      const srcBlock = _render_sources_web(item.sources ?? []);

      if (richShipped) {
        const tagStrip = item.tag
          ? ` <span class="strip-sep">//</span> <span class="strip-note">${_esc(item.tag)}</span>`
          : "";
        const proofRow = proofHtml ? `<div class="card-meta">${proofHtml}</div>` : "";
        const ctaRow = linkHtml ? `<div class="card-cta">${linkHtml}</div>` : "";
        cards.push(
          `        <article class="panel card">
          <div class="strip">
            <span class="strip-l">${itemIco}<span>${_esc(item.title)}${tagStrip}</span></span>
          </div>
          <div class="panel-body">
            ${proofRow}
${paras.join("\n")}
            ${ctaRow}
${sceneBlock}
${mediaBlock}
${srcBlock}
          </div>
        </article>`
        );
      } else {
        const metaRow = tagHtml || proofHtml ? `<div class="card-meta">${tagHtml}${proofHtml}</div>` : "";
        const ctaRow = linkHtml ? `<div class="card-cta">${linkHtml}</div>` : "";
        cards.push(
          `        <article class="panel card">
          <div class="panel-body">
            ${metaRow}
            <h3 class="card-title">${_esc(item.title)}</h3>
${paras.join("\n")}
            ${ctaRow}
${srcBlock}
          </div>
        </article>`
        );
      }
    }
    const gridCls = richShipped ? "stack-list" : "card-grid";
    sections.push(
      `    <section id="shipped" class="section" aria-labelledby="h-shipped">
      <h2 id="h-shipped" class="sec-head"><span class="mark" aria-hidden="true">## </span>Shipped</h2>
      <div class="${gridCls}">
${cards.join("\n")}
      </div>
    </section>`
    );
  }

  for (let i = 0; i < data.sections.length; i++) {
    const sec = data.sections[i];
    const sIdx = i + 1;
    const secId = `section-${sIdx}`;
    const hId = `h-sec-${sIdx}`;
    if (sec.kind === "table") {
      const ths = sec.columns.map((c) => `<th>${_esc(c)}</th>`).join("");
      const bodyRows = sec.rows.map((row) => {
        const tds = row.map((cell) => {
          let cellHtml: string;
          if (Array.isArray(cell)) {
            cellHtml = cell
              .map(
                (lk) =>
                  `<a href="${_esc(lk.url)}" target="_blank" rel="noopener noreferrer">${_esc(lk.text)}</a>`
              )
              .join(", ");
          } else {
            cellHtml = _esc(cell);
          }
          return `<td>${cellHtml}</td>`;
        });
        return `            <tr>${tds.join("")}</tr>`;
      });
      sections.push(
        `    <section id="${secId}" class="section" aria-labelledby="${hId}">
      <h2 id="${hId}" class="sec-head"><span class="mark" aria-hidden="true">## </span>${_esc(sec.heading)}</h2>
      <div class="panel">
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr>${ths}</tr></thead>
            <tbody>
${bodyRows.join("\n")}
            </tbody>
          </table>
        </div>
      </div>
    </section>`
      );
    } else if (sec.kind === "panels") {
      const pCards = sec.panels.map((panel) => {
        const pIco = _svg_icon(panel.icon || icons[panel.title], "sico");
        const noteBit = panel.note
          ? ` <span class="strip-sep">//</span> <span class="strip-note">${_esc(panel.note)}</span>`
          : "";
        const liRows = panel.items.map((it) => {
          let ref = "";
          if (it.url) {
            const lbl = _esc(it.label || it.url);
            ref = ` <a href="${_esc(it.url)}" target="_blank" rel="noopener noreferrer">${lbl}</a>`;
          } else if (it.label) {
            ref = ` <span class="tag-pill">${_esc(it.label)}</span>`;
          }
          return `            <li>${_prose_html(it.text)}${ref}</li>`;
        });
        return `        <article class="panel">
          <div class="strip">
            <span class="strip-l">${pIco}<span>${_esc(panel.title)}${noteBit}</span></span>
          </div>
          <div class="panel-body">
            <ul class="panel-list">
${liRows.join("\n")}
            </ul>
          </div>
        </article>`;
      });
      sections.push(
        `    <section id="${secId}" class="section" aria-labelledby="${hId}">
      <h2 id="${hId}" class="sec-head"><span class="mark" aria-hidden="true">## </span>${_esc(sec.heading)}</h2>
      <div class="stack-list">
${pCards.join("\n")}
      </div>
    </section>`
      );
    }
  }

  if (data.tips.length > 0) {
    const tipCards = data.tips.map((item, i) => {
      const idx = i + 1;
      const tipIco = _svg_icon(icons[item.title], "sico");
      let codeBlock = "";
      if (item.code) {
        const codeLbl = _esc(item.code_label || "Command");
        const codeId = `tip-code-${idx}`;
        codeBlock = `          <div class="code-panel">
            <div class="code-strip">
              <span>Snippet <span class="strip-sep">//</span> <span class="strip-note">${codeLbl}</span></span>
              <button type="button" class="copy-btn" data-copy-target="${codeId}" aria-label="Copy command">Copy</button>
            </div>
            <pre class="code-body"><code id="${codeId}">${_esc(item.code)}</code></pre>
          </div>`;
      }
      let linkHtml = "";
      if (item.action_url) {
        const lbl = _esc(item.action_label || "Read docs");
        linkHtml =
          `<div class="card-cta"><a class="inline-cta" href="${_esc(item.action_url)}" ` +
          `target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a></div>`;
      }
      const srcBlock = _render_sources_web(item.sources ?? []);
      if (tipIco) {
        const noteLbl = _esc(item.code_label || "Tip");
        return `        <article class="panel card">
          <div class="strip">
            <span class="strip-l">${tipIco}<span>${_esc(item.title)} <span class="strip-sep">//</span> <span class="strip-note">${noteLbl}</span></span></span>
          </div>
          <div class="panel-body">
            <p class="prose">${_prose_html(item.summary)}</p>
${codeBlock}
            ${linkHtml}
${srcBlock}
          </div>
        </article>`;
      }
      return `        <article class="panel card">
          <div class="panel-body">
            <h3 class="card-title">${_esc(item.title)}</h3>
            <p class="prose">${_prose_html(item.summary)}</p>
${codeBlock}
            ${linkHtml}
${srcBlock}
          </div>
        </article>`;
    });
    sections.push(
      `    <section id="tips" class="section" aria-labelledby="h-tips">
      <h2 id="h-tips" class="sec-head"><span class="mark" aria-hidden="true">## </span>Tips &amp; Demos</h2>
      <div class="stack-list">
${tipCards.join("\n")}
      </div>
    </section>`
    );
  }

  if (data.coming_soon.length > 0) {
    const nextIco = _svg_icon(icons["Next"], "sico");
    if (nextIco && data.coming_soon.every((it) => !it.eta)) {
      const soonRows = data.coming_soon.map((item) => {
        const extraBits: string[] = [];
        if (item.action_url) {
          const lbl = _esc(item.action_label || "Early access");
          extraBits.push(
            `<a class="inline-cta" href="${_esc(item.action_url)}" target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a>`
          );
        }
        if (item.sources && item.sources.length > 0) {
          extraBits.push(
            item.sources
              .map(
                (s) =>
                  `<a href="${_esc(s.url)}" target="_blank" rel="noopener noreferrer">${_esc(s.label)}</a>`
              )
              .join(", ")
          );
        }
        const tail = extraBits.length > 0 ? " " + extraBits.join(" &middot; ") : "";
        return `            <li><b>${_esc(item.title)}.</b> ${_prose_html(item.summary)}${tail}</li>`;
      });
      sections.push(
        `    <section id="coming-soon" class="section" aria-labelledby="h-soon">
      <h2 id="h-soon" class="sec-head"><span class="mark" aria-hidden="true">## </span>Coming Soon</h2>
      <article class="panel">
        <div class="strip">
          <span class="strip-l">${nextIco}<span>Next <span class="strip-sep">//</span> <span class="strip-note">in progress</span></span></span>
        </div>
        <div class="panel-body">
          <ul class="panel-list">
${soonRows.join("\n")}
          </ul>
        </div>
      </article>
    </section>`
      );
    } else {
      const soonCards = data.coming_soon.map((item) => {
        const etaHtml = item.eta
          ? `<span class="pill pill-open">&#9675; ETA ${_esc(item.eta)}</span>`
          : '<span class="pill pill-open">&#9675; Preview</span>';
        let linkHtml = "";
        if (item.action_url) {
          const lbl = _esc(item.action_label || "Early access");
          linkHtml =
            `<div class="card-cta"><a class="inline-cta" href="${_esc(item.action_url)}" ` +
            `target="_blank" rel="noopener noreferrer">${lbl} &rarr;</a></div>`;
        }
        const srcBlock = _render_sources_web(item.sources ?? []);
        return `        <article class="panel card card-soon">
          <div class="panel-body">
            <div class="card-meta">${etaHtml}</div>
            <h3 class="card-title">${_esc(item.title)}</h3>
            <p class="prose">${_prose_html(item.summary)}</p>
            ${linkHtml}
${srcBlock}
          </div>
        </article>`;
      });
      sections.push(
        `    <section id="coming-soon" class="section" aria-labelledby="h-soon">
      <h2 id="h-soon" class="sec-head"><span class="mark" aria-hidden="true">## </span>Coming Soon</h2>
      <div class="card-grid">
${soonCards.join("\n")}
      </div>
    </section>`
      );
    }
  }

  const introHtml = data.intro ? `      <p class="lead">${_prose_html(data.intro)}</p>` : "";

  let feedbackHtml = "";
  if (data.feedback_url) {
    const fbLabel = _esc(data.feedback_label || "Send feedback or pitch the next issue");
    feedbackHtml =
      `<a class="inline-cta" href="${_esc(data.feedback_url)}" ` +
      `target="_blank" rel="noopener noreferrer">${fbLabel} &rarr;</a>`;
  }

  const heroHeading = data.title ? _esc(data.title) : pub;
  const eyebrowText = data.title
    ? `${pub}${numBit} // ${issue} &middot; ${dateHuman}`
    : `Issue ${issue}${numBit} // ${dateHuman} (${dateIso})`;

  let outlookBtnHtml: string;
  let outlookToastHtml: string;
  let outlookJs: string;
  if (data.outlook_draft_url) {
    outlookBtnHtml =
      `<a class="btn btn-outlook" href="${_esc(data.outlook_draft_url)}" ` +
      'target="_blank" rel="noopener noreferrer" data-outlook-mode="direct">Open in Outlook</a>';
    outlookToastHtml = "";
    outlookJs = "";
  } else {
    outlookBtnHtml =
      '<button class="btn btn-outlook" type="button" data-open-outlook ' +
      'data-outlook-mode="clipboard">Copy for Outlook</button>';
    outlookToastHtml = '\n<div id="outlook-toast" class="toast" aria-hidden="true"></div>';
    outlookJs = String.raw`
  var toastEl=document.getElementById("outlook-toast");
  var toastTimer=null;
  function showToast(ok,tag,msg,actionUrl,actionLabel){
    if(toastTimer) clearTimeout(toastTimer);
    if(toastEl){
      toastEl.textContent="";
      var span=document.createElement("span");
      span.className="toast-tag";
      span.textContent=tag;
      toastEl.appendChild(span);
      toastEl.appendChild(document.createTextNode(" "+msg));
      if(actionUrl&&actionLabel){
        var link=document.createElement("a");
        link.className="toast-link";
        link.href=actionUrl;
        link.target="_blank";
        link.rel="noopener noreferrer";
        link.textContent=actionLabel;
        toastEl.appendChild(link);
      }
      toastEl.classList.toggle("toast-warn",!ok);
      toastEl.classList.add("is-visible");
      toastEl.setAttribute("aria-hidden","false");
      toastTimer=setTimeout(function(){
        toastEl.classList.remove("is-visible");
        toastEl.setAttribute("aria-hidden","true");
        toastTimer=null;
      },actionUrl?8000:4500);
    }
    announce(msg);
  }
  var isSandboxed=(window.origin==="null");
  function legacyCopyHtml(htmlStr,plainStr,returnFocus){
    var div=document.createElement("div");
    div.style.position="fixed"; div.style.top="-9999px"; div.style.left="-9999px";
    div.style.width="960px"; div.style.opacity="0"; div.style.pointerEvents="none";
    div.textContent=plainStr||" ";
    document.body.appendChild(div);
    var handled=false;
    function onCopy(ev){
      if(ev.clipboardData){
        ev.clipboardData.setData("text/html",htmlStr);
        ev.clipboardData.setData("text/plain",plainStr||"");
        ev.preventDefault();
        handled=true;
      }
    }
    var ok=false;
    document.addEventListener("copy",onCopy,true);
    try{
      var range=document.createRange();
      range.selectNodeContents(div);
      var sel=window.getSelection();
      if(sel){sel.removeAllRanges(); sel.addRange(range);}
      ok=document.execCommand("copy");
      if(sel) sel.removeAllRanges();
    }catch(e){ok=false;}
    finally{
      document.removeEventListener("copy",onCopy,true);
      document.body.removeChild(div);
      if(returnFocus&&returnFocus.focus) returnFocus.focus();
    }
    return Boolean(ok&&handled);
  }
  function copyRichHtml(htmlStr,plainStr,returnFocus,onDone){
    if(isSandboxed){
      onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
      return;
    }
    if(navigator.clipboard&&navigator.clipboard.write&&typeof ClipboardItem!=="undefined"){
      try{
        var item=new ClipboardItem({
          "text/html":new Blob([htmlStr],{type:"text/html"}),
          "text/plain":new Blob([plainStr||""],{type:"text/plain"})
        });
        navigator.clipboard.write([item]).then(function(){onDone(true);}).catch(function(){onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));});
        return;
      }catch(e){}
    }
    onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
  }
  var outlookPayload=null;
  var dataNode=document.getElementById("newsletter-data");
  if(dataNode){
    try{
      var parsed=JSON.parse(dataNode.textContent||"{}");
      if(parsed&&parsed.outlook_email) outlookPayload=parsed.outlook_email;
    }catch(e){outlookPayload=null;}
  }
  var outlookSeq=0;
  [].slice.call(document.querySelectorAll("[data-open-outlook]")).forEach(function(btn){
    btn.addEventListener("click",function(){
      if(!outlookPayload||!outlookPayload.html){
        showToast(false,"\u25B2 WARN //","Email payload unavailable");
        return;
      }
      var seq=++outlookSeq;
      var subject=outlookPayload.subject||document.title||"";
      var composeUrl="https://outlook.cloud.microsoft/mail/deeplink/compose?subject="+encodeURIComponent(subject);
      function finish(ok){
        if(seq!==outlookSeq) return;
        if(isSandboxed){
          if(ok){
            showToast(true,"\u2713 OK //","Email HTML copied \u2014 switch to Outlook and press Cmd/Ctrl+V");
          }else{
            showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste");
          }
          return;
        }
        window.open(composeUrl,"_blank","noopener,noreferrer");
        if(ok){
          showToast(true,"\u2713 OK //","Email HTML copied \u2014 press Cmd/Ctrl+V in Outlook",composeUrl,"Open Outlook \u2192");
        }else{
          showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste",composeUrl,"Open Outlook \u2192");
        }
      }
      copyRichHtml(outlookPayload.html,outlookPayload.plain||"",btn,finish);
    });
  });`;
  }

  const embeddedPayload = {
    ...data,
    counts,
    outlook_email: outlookEmail,
  };
  const embeddedJson = _safe_json_for_script(embeddedPayload);
  const sceneFragmentBlock = assets.fragment_html ? `\n${assets.fragment_html}\n` : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<base target="_blank">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#EAEAE7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0D0E0F">
<title>${pub} — ${issue}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root {
  --mono: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --sig-l: ${sig_l}; --ink-l: ${ink_l}; --on-l: ${on_l};
  --sig-d: ${sig_d}; --ink-d: ${ink_d}; --on-d: ${on_d};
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
  --t-instant: 80ms; --t-fast: 150ms; --t-base: 220ms; --t-slow: 360ms; --t-data: 600ms;
  --e-out: cubic-bezier(.2, .8, .2, 1);
  --e-in: cubic-bezier(.4, 0, 1, 1);
  --e-move: cubic-bezier(.6, 0, .2, 1);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; } }
:root[data-theme="dark"] { color-scheme: dark; }
:root[data-mode="light"] { color-scheme: light; }
:root[data-mode="dark"] { color-scheme: dark; }

*, *::before, *::after { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background-color: var(--bg);
  color: var(--fg);
  font: 400 .86rem/1.65 var(--mono);
  -webkit-font-smoothing: antialiased;
}

a { color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px; }
a, button { touch-action: manipulation; }
h1, h2, h3 { text-wrap: balance; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

.skip-link {
  position: absolute; left: -9999px; top: 8px; z-index: 100;
  padding: 8px 14px; border-radius: 999px; background: var(--fg); color: var(--bg);
  font: 500 .75rem/1 var(--mono); text-decoration: none;
}
.skip-link:focus { left: 16px; }

.topbar {
  position: sticky; top: 0; z-index: 40;
  background: var(--surface); border-bottom: 1px solid var(--line);
}
.topbar-inner {
  max-width: 1040px; margin: 0 auto; padding: 10px 20px;
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
}
.topbar-brand {
  display: flex; align-items: center; gap: 10px; min-width: 0; flex: none;
  font: 500 .75rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}
.topbar-title {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ico-masthead {
  width: 16px; height: 16px; flex: none; fill: none; stroke: var(--signal);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}
.led {
  width: 8px; height: 8px; border-radius: 999px; background: var(--signal); flex: none;
}
.topbar-meta { color: var(--muted); white-space: nowrap; }
.topbar-nav { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; }
.nav-pill {
  display: inline-flex; align-items: center; min-height: 28px; padding: 5px 10px; border-radius: 999px; white-space: nowrap;
  border: 1px solid transparent; color: var(--muted); text-decoration: none;
  font: 500 .7rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase;
  transition: color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}
.nav-pill:hover { color: var(--fg); border-color: var(--line); }
.topbar-right { display: flex; align-items: center; gap: 12px; flex: none; }

.page { max-width: 1040px; margin: 0 auto; padding: 28px 20px 56px; }

.panel {
  background: var(--surface); border: 1px dashed var(--line); border-radius: 3px;
  min-width: 0; overflow: hidden;
  animation: rise var(--t-base) var(--e-out) both;
}
.panel-body { padding: 20px; min-width: 0; }
.hero { margin-bottom: 24px; }
.eyebrow {
  display: flex; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}
.display-title {
  margin: 0 0 12px; font: 500 clamp(1.6rem, 3.4vw, 2.4rem)/1.12 var(--mono);
  letter-spacing: -.03em; color: var(--fg); overflow-wrap: break-word;
}
.mark { color: var(--signal); }
.cursor {
  display: inline-block; color: var(--signal); margin-left: 4px;
  animation: blink 1s steps(1) infinite;
}
.lead {
  margin: 0 0 16px; max-width: 68ch;
  font: 400 1.05rem/1.68 var(--sans); color: var(--muted); overflow-wrap: anywhere;
}

.notice {
  --dk: light-dark(#A22B00, #FF9960);
  --dkon: light-dark(#FFFFFF, #111111);
  margin: 0 0 24px; border: 1px solid var(--dk); border-radius: 3px; overflow: hidden;
  background: color-mix(in oklch, var(--dk) 6%, var(--surface));
  animation: rise var(--t-base) var(--e-out) both;
}
.nstrip {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  background: var(--dk); color: var(--dkon);
  font: 700 .74rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase;
  padding: 9px 16px;
}
.nstrip .nico {
  width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor;
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}
.nstrip-date { margin-left: auto; font-weight: 500; opacity: .88; }
.nb { padding: 16px 18px; min-width: 0; }
.nlead { margin: 0 0 14px; font: 500 1.02rem/1.55 var(--sans); color: var(--fg); overflow-wrap: anywhere; }
.nfacts {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 10px;
}
.nf {
  display: grid; grid-template-columns: 24px 1fr; column-gap: 10px; row-gap: 2px; align-items: start;
  min-width: 0; background: var(--surface);
  border: 1px dashed color-mix(in oklch, var(--dk) 55%, var(--soft));
  border-radius: 3px; padding: 12px;
}
.nf .nfico {
  grid-row: span 2; width: 22px; height: 22px; fill: none; stroke: var(--dk);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}
.nf b {
  font: 600 .76rem/1.3 var(--mono); letter-spacing: .06em; text-transform: uppercase;
  color: var(--dk); overflow-wrap: anywhere;
}
.nf span { font: 400 .9rem/1.5 var(--sans); color: var(--muted); overflow-wrap: anywhere; }
.nact { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; margin-top: 16px; }
.nact span { font: 500 .92rem/1.5 var(--sans); color: var(--fg); overflow-wrap: anywhere; }
.nbtn {
  display: inline-flex; align-items: center; min-height: 36px; padding: 8px 18px;
  border-radius: 999px; background: var(--dk); color: var(--dkon); text-decoration: none;
  font: 600 .72rem/1 var(--mono); letter-spacing: .1em; text-transform: uppercase;
}
.notice .sources a { color: var(--dk); }

.stats-row {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(165px, 100%), 1fr));
  gap: 12px; padding-top: 18px; border-top: 1px dashed var(--soft);
}
.stats-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(155px, 100%), 1fr));
  gap: 12px; margin: 0 0 24px;
}
.stat-tile {
  min-width: 0; padding: 12px 14px; background: var(--surface);
  border: 1px dashed var(--line); border-radius: 3px;
}
.hero .stat-tile { background: var(--bg); border-color: var(--soft); }
a.stat-link {
  display: block; color: inherit; text-decoration: none;
  transition: border-color var(--t-instant) var(--e-out);
}
a.stat-link:hover { border-color: var(--signal); }
.stat-k { display: flex; align-items: center; gap: 6px; }
.ico {
  width: 15px; height: 15px; flex: none; fill: none; stroke: currentColor;
  stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round;
}
.label {
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}
.stat-val {
  margin: 4px 0 2px; font: 500 1.85rem/1.1 var(--mono); letter-spacing: -.03em;
  font-variant-numeric: tabular-nums; color: var(--fg);
}
.stat-ctx { font: 400 .75rem/1.35 var(--mono); color: var(--muted); overflow-wrap: anywhere; }

.section { margin-top: 32px; scroll-margin-top: 72px; }
.sec-head {
  margin: 0 0 14px; font: 500 1rem/1.3 var(--mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg);
}

.strip {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 9px 16px; background: var(--fg); color: var(--bg);
  font: 500 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  border-radius: 2px 2px 0 0;
  animation: wipe 180ms var(--e-out) both;
}
.strip-l { display: flex; align-items: center; gap: 9px; min-width: 0; overflow-wrap: anywhere; }
.sico {
  width: 18px; height: 18px; flex: none; fill: none; stroke: var(--strip-signal);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}
.strip-sep { opacity: .55; }
.strip-note { color: var(--strip-signal); }
.strip-meta { opacity: .75; white-space: nowrap; }

.spot-title {
  margin: 0 0 10px; font: 500 1.3rem/1.3 var(--mono); letter-spacing: -.02em; color: var(--fg);
  overflow-wrap: break-word;
}
.card-title {
  margin: 0 0 8px; font: 500 1.02rem/1.35 var(--mono); letter-spacing: -.01em; color: var(--fg);
  overflow-wrap: break-word;
}
.prose {
  margin: 0; max-width: 68ch; font: 400 1rem/1.7 var(--sans); color: var(--fg);
  overflow-wrap: anywhere;
}
.prose-next { margin-top: 10px; }
.prose code, .actions-list code, .panel-list code {
  padding: 1px 5px; border-radius: 3px; background: var(--sunken);
  font: 400 .84rem/1.4 var(--mono); overflow-wrap: anywhere;
}

.actions-list { margin: 0; padding-left: 1.35em; }
.actions-list li {
  margin: 7px 0; font: 400 1rem/1.65 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}
.panel-list { margin: 0; padding-left: 1.25em; }
.panel-list li {
  margin: 7px 0; font: 400 .98rem/1.65 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}

.shot { margin: 14px 0 0; }
.shot img {
  display: block; width: 100%; max-width: 100%; height: auto;
  border: 1px solid var(--soft); border-radius: 3px;
}
.shot figcaption {
  margin-top: 6px; font: 400 .78rem/1.45 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}
.fig { margin-top: 14px; max-width: 100%; overflow: hidden; }
.sources {
  margin: 12px 0 0; font: 400 .78rem/1.5 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}

.data-table-wrap { width: 100%; max-width: 100%; overflow-x: auto; }
.data-table {
  width: 100%; border-collapse: collapse; font: 400 .86rem/1.5 var(--mono);
}
.data-table th {
  font: 500 .7rem/1.3 var(--mono); text-transform: uppercase; letter-spacing: .08em;
  color: var(--muted); text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--line);
}
.data-table td {
  padding: 10px 14px; border-bottom: 1px dashed var(--soft); vertical-align: top;
  overflow-wrap: anywhere;
}
.data-table tbody tr:last-child td { border-bottom: 0; }

.callout {
  margin-top: 16px; padding: 12px 14px;
  border-left: 3px solid var(--signal); border-radius: 0 3px 3px 0;
  background: color-mix(in srgb, var(--signal) 10%, var(--surface));
  font: 400 .9rem/1.6 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}
.callout-tag {
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  color: var(--signal-ink); margin-right: 4px;
}

.card-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.card-actions {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 12px; margin-top: 18px; padding-top: 14px; border-top: 1px dashed var(--soft);
}
.card-cta { margin-top: 14px; }

.tag-pill {
  display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px;
  border: 1px solid var(--soft); background: var(--bg); color: var(--muted);
  font: 500 .7rem/1.1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}
.pill {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 999px;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .06em; text-transform: uppercase;
}
.pill-ok {
  color: var(--ok); border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 10%, var(--surface));
}
.pill-open {
  color: var(--muted); border: 1px dashed var(--line); background: var(--bg);
}

.btn {
  display: inline-flex; align-items: center; gap: 2px; min-height: 36px; padding: 8px 16px;
  border-radius: 999px; text-decoration: none;
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: transform var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out);
}
.btn:active { transform: translateY(1px); }
.btn-primary { background: var(--fg); color: var(--bg); border: 1px solid var(--fg); }
.btn-primary:hover { background: var(--signal); color: var(--on-signal); border-color: var(--signal); }
.btn-primary:hover .btn-mark { color: var(--on-signal); }
.btn-mark { color: var(--strip-signal); }
.btn-outlook {
  background: var(--surface); color: var(--fg); border: 1px solid var(--line);
  cursor: pointer; white-space: nowrap; min-height: 36px; padding: 7px 14px;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}
.btn-outlook:hover { border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }

.toast {
  position: fixed;
  right: max(20px, env(safe-area-inset-right, 0px));
  bottom: max(20px, env(safe-area-inset-bottom, 0px));
  z-index: 60;
  max-width: min(460px, calc(100vw - 32px));
  padding: 10px 14px; border-radius: 3px;
  background: var(--surface); color: var(--fg);
  border: 1px solid var(--ok);
  box-shadow: 0 0 0 3px var(--bg);
  font: 500 .74rem/1.45 var(--mono);
  opacity: 0; pointer-events: none; transform: translateY(12px);
  transition: opacity var(--t-fast) var(--e-in), transform var(--t-fast) var(--e-in);
}
.toast.is-visible {
  opacity: 1; pointer-events: auto; transform: translateY(0);
  transition: opacity var(--t-base) var(--e-out), transform var(--t-base) var(--e-out);
}
.toast.toast-warn { border-color: var(--warn); }
.toast-tag { color: var(--ok); letter-spacing: .06em; text-transform: uppercase; margin-right: 4px; }
.toast.toast-warn .toast-tag { color: var(--warn); }
.toast-link {
  display: inline-block; margin-left: 8px;
  color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px;
  white-space: nowrap;
}
.toast-link:hover { color: var(--fg); }

.inline-cta {
  font: 500 .78rem/1.4 var(--mono); color: var(--signal-ink); text-decoration: underline;
  text-underline-offset: 3px; overflow-wrap: anywhere;
  transition: color var(--t-instant) var(--e-out);
}
.inline-cta:hover { color: var(--fg); text-decoration-thickness: 2px; }

.card-grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
}
.stack-list { display: flex; flex-direction: column; gap: 16px; }
.card-soon { background: var(--bg); }

.code-panel {
  margin-top: 14px; border: 1px dashed var(--soft); border-radius: 3px; overflow: hidden; max-width: 100%;
}
.code-strip {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 12px; background: var(--fg); color: var(--bg);
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}
.copy-btn {
  display: inline-flex; align-items: center; min-height: 28px;
  padding: 4px 10px; border-radius: 999px; border: 1px solid var(--bg);
  background: transparent; color: var(--bg); cursor: pointer;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: background-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}
.copy-btn:hover { background: var(--bg); color: var(--fg); border-color: var(--bg); }
.code-strip .copy-btn:focus-visible { outline: 2px solid var(--strip-signal); outline-offset: 2px; }
.code-body {
  margin: 0; padding: 14px; overflow-x: auto; background: var(--sunken); color: var(--fg);
  font: 400 .8rem/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
}

.footer {
  margin-top: 40px; padding-top: 18px; border-top: 1px dashed var(--line);
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  font: 400 .78rem/1.5 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}

@keyframes rise { from { opacity: 0; transform: translateY(6px); } }
@keyframes wipe { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
@keyframes blink { 50% { opacity: 0; } }

.theme-btn {
  display: grid; place-items: center; width: 36px; height: 36px; padding: 0;
  border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
  color: var(--fg); cursor: pointer; flex: none;
  transition: transform 80ms cubic-bezier(.2, .8, .2, 1), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out);
}
.theme-btn:hover { border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }
.theme-btn:active { transform: translateY(1px) scale(.96); }
@media (pointer: coarse) {
  .theme-btn { width: 44px; height: 44px; }
  .copy-btn, .btn, .nav-pill { min-height: 44px; }
}
.theme-btn svg {
  width: 20px; height: 20px; fill: none; stroke: currentColor;
  stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; overflow: visible;
}
.theme-btn .core, .theme-btn .rays line {
  transform-box: view-box; transform-origin: 12px 12px;
  transition: transform 220ms cubic-bezier(.6, 0, .2, 1), opacity 150ms;
}
.theme-btn .rays line { transition-delay: calc(var(--i) * 18ms + 120ms); }
.theme-btn .core { transition-delay: 120ms; }
.theme-btn .moon {
  stroke-dasharray: 1; stroke-dashoffset: 1;
  transition: stroke-dashoffset 220ms cubic-bezier(.4, 0, 1, 1);
}
.theme-btn[aria-pressed="true"] .core { transform: scale(.4); opacity: 0; transition-delay: 0ms; }
.theme-btn[aria-pressed="true"] .rays line { transform: scale(.45); opacity: 0; transition-delay: calc(var(--i) * 18ms); }
.theme-btn[aria-pressed="true"] .moon {
  stroke-dashoffset: 0; transition: stroke-dashoffset 360ms cubic-bezier(.6, 0, .2, 1) 140ms;
}
::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
::view-transition-new(root) { animation: theme-reveal 360ms cubic-bezier(.6, 0, .2, 1); }
@keyframes theme-reveal {
  from { clip-path: circle(0 at var(--vx, 100%) var(--vy, 0)); }
  to { clip-path: circle(150vmax at var(--vx, 100%) var(--vy, 0)); }
}

@media (max-width: 1100px) {
  .topbar-nav { display: none; }
}

@media (max-width: 760px) {
  .card-grid { grid-template-columns: 1fr; }
}

@media (max-width: 520px) {
  .page { padding: 18px 12px 44px; }
  .panel-body, .nb { padding: 14px; }
  .topbar-inner { padding: 10px 12px; gap: 8px; }
  .topbar-meta { display: none; }
  .topbar-right { gap: 8px; }
  .btn-outlook { padding: 6px 10px; font-size: .66rem; letter-spacing: .04em; }
  .data-table th, .data-table td { padding: 8px 6px; font-size: .76rem; }
}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .panel, .notice, .strip, .cursor { animation: none !important; }
  .theme-btn, .theme-btn *, .btn, .copy-btn, .inline-cta, .nav-pill { transition: none !important; }
  .toast { transform: none; transition: opacity 100ms linear !important; }
  ::view-transition-new(root) { animation: none; }
}

@media (prefers-contrast: more) {
  :root { --muted: var(--fg); --soft: var(--line); }
  body { background-image: none; }
  .panel, .stat-tile, .code-panel, .pill-open, .footer, .stats-row, .card-actions, .nf { border-style: solid; }
}

@media print {
  :root, :root[data-mode="dark"], :root[data-theme="dark"] {
    color-scheme: light !important;
    --bg: #FFFFFF; --surface: #FFFFFF; --sunken: #F0F0ED;
    --fg: #141414; --muted: #575757; --line: #141414; --soft: #C4C4BF;
  }
  body { background: #FFFFFF; background-image: none; color: #141414; }
  .topbar, .theme-btn, .copy-btn, .skip-link, .btn-outlook, .toast { display: none !important; }
  .page { max-width: 100%; padding: 0; }
  .panel, .notice { break-inside: avoid; animation: none; }
  .cursor { animation: none; }
  a[href^="http"]::after { content: " (" attr(href) ")"; font-size: .72rem; color: #575757; }
}
</style>
</head>
<body>
<a class="skip-link" href="#main" target="_self">Skip to content</a>
<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-brand">
      ${mastheadSvg || '<span class="led" aria-hidden="true"></span>'}
      <span class="topbar-title">${pub}</span>
      <span class="topbar-meta">// ${issue}</span>
    </div>
    <nav class="topbar-nav" aria-label="Sections">
      ${navLinks.join("")}
    </nav>
    <div class="topbar-right">
      ${outlookBtnHtml}
      <button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
    </div>
  </div>
</header>

<main id="main" class="page">
  <section class="panel hero">
    <div class="panel-body">
      <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>${eyebrowText}</span></div>
      <h1 class="display-title"><span class="mark" aria-hidden="true">&gt; </span>${heroHeading}<span class="cursor" aria-hidden="true">&#9608;</span></h1>
${introHtml}
${legacyStatsBlock}
    </div>
  </section>

${sections.join("\n")}

  <footer class="footer">
    <span>${pub} // ${issue} &middot; ${dateIso}</span>
    <span>${feedbackHtml}</span>
  </footer>
</main>
<div id="copy-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>${outlookToastHtml}

<script id="newsletter-data" type="application/json">
${embeddedJson}
</script>
<script>
(function(){
  var root=document.documentElement, KEY="ops-theme", mq=window.matchMedia("(prefers-color-scheme: dark)");
  var btns=[].slice.call(document.querySelectorAll("[data-theme-toggle]"));
  function sys(){var t=root.getAttribute("data-theme"); return t?t==="dark":mq.matches;}
  function isDark(){var m=root.getAttribute("data-mode"); return m?m==="dark":sys();}
  function paint(){var d=isDark(); btns.forEach(function(b){b.setAttribute("aria-pressed",String(d)); b.setAttribute("aria-label",d?"Switch to light theme":"Switch to dark theme"); b.title=b.getAttribute("aria-label");});}
  function set(dark){
    if(dark===sys()){root.removeAttribute("data-mode"); try{localStorage.removeItem(KEY);}catch(e){}}
    else{root.setAttribute("data-mode",dark?"dark":"light"); try{localStorage.setItem(KEY,dark?"dark":"light");}catch(e){}}
    paint();
  }
  try{var saved=localStorage.getItem(KEY); if(saved==="dark"||saved==="light") root.setAttribute("data-mode",saved);}catch(e){}
  paint();
  btns.forEach(function(b){b.addEventListener("click",function(){
    var next=!isDark(), r=b.getBoundingClientRect();
    var still=root.getAttribute("data-motion")==="off"||window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!document.startViewTransition||still){set(next); return;}
    root.style.setProperty("--vx",(r.left+r.width/2)+"px"); root.style.setProperty("--vy",(r.top+r.height/2)+"px");
    document.startViewTransition(function(){set(next);});
  });});
  if(mq.addEventListener) mq.addEventListener("change",paint);
  new MutationObserver(paint).observe(root,{attributes:true,attributeFilter:["data-theme","data-mode"]});

  var copyStatus=document.getElementById("copy-status");
  function announce(msg){
    if(!copyStatus) return;
    copyStatus.textContent="";
    setTimeout(function(){copyStatus.textContent=msg;},10);
  }
  function legacyCopy(text,returnFocus){
    var ta=document.createElement("textarea");
    ta.value=text;
    ta.setAttribute("readonly","");
    ta.style.position="fixed"; ta.style.top="-9999px"; ta.style.left="-9999px";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok=false;
    try{ok=document.execCommand("copy");}catch(e){ok=false;}
    document.body.removeChild(ta);
    if(returnFocus&&returnFocus.focus) returnFocus.focus();
    return ok;
  }
  [].slice.call(document.querySelectorAll("[data-copy-target]")).forEach(function(btn){
    var timer=null;
    function finish(ok){
      if(timer) clearTimeout(timer);
      btn.textContent=ok?"Copied":"Copy failed";
      announce(ok?"Snippet copied to clipboard":"Copy failed");
      timer=setTimeout(function(){btn.textContent="Copy"; timer=null;},1400);
    }
    btn.addEventListener("click",function(){
      var el=document.getElementById(btn.getAttribute("data-copy-target"));
      if(!el) return;
      var text=el.textContent||"";
      if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(text).then(function(){finish(true);}).catch(function(){finish(legacyCopy(text,btn));});
      }else{
        finish(legacyCopy(text,btn));
      }
    });
  });${outlookJs}
})();
</script>${sceneFragmentBlock}</body>
</html>
`;
}

function _image_width(filePath: string): number | null {
  let head: Buffer;
  try {
    head = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  if (
    head.length >= 24 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return head.readUInt32BE(16);
  }
  if (head.length >= 10) {
    const sig = head.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") {
      return head.readUInt16LE(6);
    }
  }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    let i = 2;
    const n = head.length;
    while (i + 4 <= n) {
      if (head[i] !== 0xff) break;
      while (i < n && head[i] === 0xff) i++;
      if (i >= n) break;
      const marker = head[i];
      i++;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (i + 2 > n) break;
      const segLen = head.readUInt16BE(i);
      if (segLen < 2 || i + segLen > n) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen >= 7) {
          return head.readUInt16BE(i + 5);
        }
        break;
      }
      i += segLen;
    }
  }
  return null;
}

function _xmlCharRefReplace(str: string): string {
  let out = "";
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (cp > 127) {
      out += `&#${cp};`;
    } else {
      out += ch;
    }
  }
  return out;
}

function _email_chip(
  textHtml: string,
  borderColor: string,
  textColor: string,
  cls: string,
  mono: string,
  margin: string,
): string {
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:${margin};">` +
    `<tr><td class="${cls}" style="border:1px solid ${borderColor};padding:2px 8px;` +
    `font-family:${mono};font-size:12px;line-height:16px;font-weight:700;` +
    `letter-spacing:0.6px;text-transform:uppercase;color:${textColor};">` +
    `${textHtml}</td></tr></table>`
  );
}

interface ManifestItem {
  glyph: string;
  color: string;
  file: string;
}

type CidAttachment = [string, string, string];

function _makeMsgId(domain: string): string {
  const timeval = Math.floor(Date.now() / 10);
  const rand = crypto.randomBytes(8).readBigUInt64BE(0).toString();
  return `${timeval}.${process.pid}.${rand}@${domain}`;
}

function _render_email_parts(
  data: NormalizedNewsletter,
  palette: BrandPalette,
  counts: NewsletterCounts,
  assets: NewsletterAssets,
  iconsDir: string | null = null,
  useCid = false,
): [string, string, ManifestItem[], CidAttachment[]] {
  const { signal: sig_l, ink: ink_l } = palette.light;
  const { signal: sig_d, ink: ink_d } = palette.dark;

  const mono = "Consolas,Menlo,'Courier New',monospace";
  const sans = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif";
  const inlineCodeStyle =
    `font-family:${mono};font-size:14px;background-color:#F0F0ED;` +
    "color:#141414;padding:1px 4px;border:1px solid #C4C4BF;";
  const linkStyle = `color:${ink_l};text-decoration:underline;`;

  const glyphs = _load_glyphs();
  const iconsMap = data.icons || {};
  const mediaPaths = assets.media;
  const scenePngs = assets.scene_pngs;

  const manifestSeen = new Set<string>();
  const manifestItems: ManifestItem[] = [];
  const cidByPath = new Map<string, string>();
  const cidAttachments: CidAttachment[] = [];

  const imgSrc = (filePath: string): string => {
    const resolved = _resolvePath(filePath);
    if (!useCid) {
      return _data_uri(resolved);
    }
    let cid = cidByPath.get(resolved);
    if (cid === undefined) {
      cid = _makeMsgId("newsletter.local");
      cidByPath.set(resolved, cid);
      cidAttachments.push([cid, resolved, IMAGE_MIME[_pathSuffix(resolved).toLowerCase()]]);
    }
    return `cid:${cid}`;
  };

  const emailIcon = (
    glyph: string | null | undefined,
    color: string,
    size = 16,
    vAlign = "-3px",
  ): string => {
    if (!glyph || !Object.prototype.hasOwnProperty.call(glyphs, glyph)) {
      return "";
    }
    const col = color.toUpperCase();
    const fname = `${glyph}-${col.replace(/^#+/, "").toLowerCase()}.png`;
    if (!manifestSeen.has(fname)) {
      manifestSeen.add(fname);
      manifestItems.push({ glyph, color: col, file: fname });
    }
    if (iconsDir === null) return "";
    const iconFile = path.join(iconsDir, fname);
    let isFile = false;
    try {
      isFile = fs.statSync(iconFile).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) return "";
    return (
      `<img src="${imgSrc(iconFile)}" width="${size}" height="${size}" alt="" ` +
      `style="display:inline-block;width:${size}px;height:${size}px;vertical-align:${vAlign};` +
      `margin-right:7px;border:0;">`
    );
  };

  const emailImg = (
    filePath: string,
    alt: string,
    caption: string | null = null,
    linkUrl: string | null = null,
  ): string => {
    const natW = _image_width(filePath);
    const maxW = natW && natW > 0 ? Math.min(natW, 900) : 900;
    let tag =
      `<img src="${imgSrc(filePath)}" alt="${_esc(alt)}" width="100%" ` +
      `style="display:block;width:100%;max-width:${maxW}px;height:auto;border:1px solid #C4C4BF;margin-top:12px;">`;
    if (linkUrl) {
      tag = `<a href="${_esc(linkUrl)}" target="_blank" rel="noopener">${tag}</a>`;
    }
    const cap = caption
      ? `<p class="nl-tm" style="margin:6px 0 0 0;font-family:${mono};font-size:13px;line-height:19px;color:#575757;">${_esc(caption)}</p>`
      : "";
    return tag + cap;
  };

  const emailSources = (sources: SourceEntry[], color = ""): string => {
    if (!sources || sources.length === 0) return "";
    const clr = color || ink_l;
    const links = sources
      .map(
        (s) =>
          `<a href="${_esc(s.url)}" class="nl-link" target="_blank" rel="noopener" ` +
          `style="color:${clr};text-decoration:underline;">${_esc(s.label)}</a>`
      )
      .join(", ");
    return (
      `<p class="nl-tm" style="margin:10px 0 0 0;font-family:${mono};font-size:13px;line-height:19px;color:#575757;">` +
      `Source: ${links}</p>`
    );
  };

  const prose = (text: string, linkBaseUrl: string | null = null): string =>
    _prose_html(text, {
      code_style: inlineCodeStyle,
      code_class: "nl-sunken",
      link_base_url: linkBaseUrl,
      link_style: linkStyle,
      link_class: "nl-link",
      link_target: true,
    });

  const pub = _esc(data.publication);
  const issue = _esc(data.issue);
  const issueUpper = _esc(data.issue.toUpperCase());
  const numBit = data.number !== null && data.number !== undefined ? ` &middot; #${_esc(data.number)}` : "";
  const dateIso = _esc(data.date);
  const dateHumanUpper = _esc((data.date_human || _format_date(data.date)).toUpperCase());
  const preview = _esc(data.preview);

  const styleBlock =
    "<style>" +
    ":root{color-scheme:light dark;supported-color-schemes:light dark;}" +
    `table,td,p,h1,h2,h3,a,span,strong,li,th{font-family:${sans};}` +
    "@media only screen and (max-width:600px){" +
    '[class~="nl-card"],.nl-card{width:100% !important;}' +
    '[class~="nl-stack"],.nl-stack{display:block !important;width:100% !important;}' +
    "}" +
    "@media (prefers-color-scheme: dark){" +
    '[class~="nl-page"]{background-color:transparent !important;background-image:none !important;}' +
    '[class~="nl-card"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[class~="nl-head"]{background-color:#050505 !important;background-image:none !important;border-top-color:' +
    sig_d +
    " !important;border-bottom-color:#454A52 !important;}" +
    '[class~="nl-strip"]{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}' +
    '[class~="nl-strip-sig"]{color:' +
    sig_d +
    " !important;}" +
    '[class~="nl-panel"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[class~="nl-sunken"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}' +
    '[class~="nl-notice"]{background-color:#050505 !important;background-image:none !important;border-color:#FF9960 !important;}' +
    '[class~="nl-notice-strip"]{background-color:#050505 !important;background-image:none !important;color:#FF9960 !important;border-bottom:1px solid #FF9960 !important;}' +
    '[class~="nl-tp"]{color:#E3E5E8 !important;}' +
    '[class~="nl-tm"]{color:#8D939B !important;}' +
    '[class~="nl-sig"]{color:' +
    sig_d +
    " !important;}" +
    '[class~="nl-link"]{color:' +
    ink_d +
    " !important;}" +
    '[class~="nl-ok"]{color:#3FB950 !important;border-color:#3FB950 !important;}' +
    '[class~="nl-callout"]{background-color:#050505 !important;background-image:none !important;border-left-color:' +
    sig_d +
    " !important;}" +
    '[class~="nl-bar"]{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}' +
    '[class~="nl-btn"]{background-color:#050505 !important;background-image:none !important;border:1px solid ' +
    sig_d +
    " !important;}" +
    '[class~="nl-btn-a"]{color:#E3E5E8 !important;}' +
    '[class~="nl-btn-mark"]{color:' +
    sig_d +
    " !important;}" +
    '[class~="nl-rule"]{border-color:#2A2D32 !important;}' +
    "}" +
    '[data-ogsb] .nl-page{background-color:transparent !important;background-image:none !important;}' +
    '[data-ogsb] .nl-card{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[data-ogsb] .nl-head{background-color:#050505 !important;background-image:none !important;border-top-color:' +
    sig_d +
    " !important;border-bottom-color:#454A52 !important;}" +
    '[data-ogsb] .nl-strip{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}' +
    '[data-ogsb] .nl-strip-sig{color:' +
    sig_d +
    " !important;}" +
    '[data-ogsb] .nl-panel{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}' +
    '[data-ogsb] .nl-sunken{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}' +
    '[data-ogsb] .nl-notice{background-color:#050505 !important;background-image:none !important;border-color:#FF9960 !important;}' +
    '[data-ogsb] .nl-notice-strip{background-color:#050505 !important;background-image:none !important;color:#FF9960 !important;border-bottom:1px solid #FF9960 !important;}' +
    '[data-ogsb] .nl-callout{background-color:#050505 !important;background-image:none !important;border-left-color:' +
    sig_d +
    " !important;}" +
    '[data-ogsb] .nl-bar{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}' +
    '[data-ogsb] .nl-btn{background-color:#050505 !important;background-image:none !important;border:1px solid ' +
    sig_d +
    " !important;}" +
    '[data-ogsb] .nl-btn-a{color:#E3E5E8 !important;}' +
    '[data-ogsb] .nl-btn-mark{color:' +
    sig_d +
    " !important;}" +
    '[data-ogsb] .nl-tp{color:#E3E5E8 !important;}' +
    '[data-ogsb] .nl-tm{color:#8D939B !important;}' +
    '[data-ogsb] .nl-sig{color:' +
    sig_d +
    " !important;}" +
    '[data-ogsb] .nl-link{color:' +
    ink_d +
    " !important;}" +
    '[data-ogsb] .nl-ok{color:#3FB950 !important;border-color:#3FB950 !important;}' +
    '[data-ogsb] .nl-rule{border-color:#2A2D32 !important;}' +
    "</style>";

  const rows: string[] = [];

  const headingMain = data.title ? _esc(data.title) : pub;
  const eyebrowLeft = data.title
    ? `${pub.toUpperCase()}${numBit} &middot; ${issueUpper} &middot; ${dateHumanUpper}`
    : `<span class="nl-sig" style="color:${sig_l};">&#9679;</span> ISSUE ${issueUpper}${numBit} &middot; ${dateHumanUpper}`;
  rows.push(
    '<tr><td bgcolor="#F5F5F2" class="nl-head" ' +
      `style="background-color:#F5F5F2;border-top:3px solid ${sig_l};border-bottom:1px solid #141414;padding:22px 24px;">` +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
      `<td class="nl-tm" valign="bottom" style="font-family:${mono};font-size:12px;line-height:17px;letter-spacing:1px;text-transform:uppercase;color:#575757;">` +
      `${eyebrowLeft}` +
      "</td>" +
      `<td class="nl-tm" valign="bottom" align="right" style="font-family:${mono};font-size:12px;line-height:17px;color:#575757;">${dateIso}</td>` +
      "</tr></table>" +
      `<h1 class="nl-tp" style="margin:8px 0 0 0;font-family:${mono};font-size:24px;line-height:30px;font-weight:700;color:#141414;">` +
      `<span class="nl-sig" style="color:${sig_l};">&gt; </span>${headingMain}` +
      "</h1>" +
      "</td></tr>"
  );

  if (data.artifact_url) {
    const artUrl = _esc(data.artifact_url);
    rows.push(
      '<tr><td bgcolor="#F5F5F2" class="nl-bar" ' +
        'style="background-color:#F5F5F2;border-bottom:1px dashed #141414;padding:10px 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        `<td class="nl-tm nl-stack" style="font-family:${mono};font-size:13px;line-height:19px;letter-spacing:0.6px;text-transform:uppercase;color:#575757;">` +
        "WEB EDITION // INTERACTIVE OPS CONSOLE" +
        "</td>" +
        '<td align="right" class="nl-stack">' +
        `<a href="${artUrl}" class="nl-link" target="_blank" rel="noopener" ` +
        `style="font-family:${mono};font-size:13px;line-height:19px;font-weight:700;color:${ink_l};text-decoration:underline;">` +
        "Read full web edition &rarr;</a>" +
        "</td>" +
        "</tr></table>" +
        "</td></tr>"
    );
  }

  const summaryParts = [
    counts.headline ? `${counts.headline} SPOTLIGHT` : null,
    counts.shipped ? `${counts.shipped} SHIPPED` : null,
    counts.tips ? `${counts.tips} ${counts.tips === 1 ? "TIP" : "TIPS"}` : null,
    counts.coming_soon ? `${counts.coming_soon} COMING SOON` : null,
  ].filter((p): p is string => p !== null);
  const summaryLine = summaryParts.join(" &middot; ");

  const introParts: string[] = [];
  if (data.intro) {
    introParts.push(
      `<p class="nl-tp" style="margin:0 0 10px 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">` +
        `${prose(data.intro)}</p>`
    );
  }
  if (summaryLine) {
    introParts.push(
      `<p class="nl-tm" style="margin:0;font-family:${mono};font-size:12px;line-height:17px;` +
        `letter-spacing:0.8px;text-transform:uppercase;color:#575757;">IN THIS ISSUE // ${summaryLine}</p>`
    );
  }
  if (introParts.length > 0) {
    rows.push(
      '<tr><td class="nl-rule" style="padding:18px 24px 16px 24px;border-bottom:1px dashed #C4C4BF;">' +
        introParts.join("") +
        "</td></tr>"
    );
  }

  // 1. Notice
  if (data.notice) {
    const nt = data.notice;
    const nDate = nt.date ? ` <span style="color:#F5C9B8;">// ${_esc(nt.date)}</span>` : "";
    let factsBlock = "";
    if (nt.facts.length > 0) {
      const wPct = Math.max(1, Math.floor(100 / nt.facts.length));
      const fcells = nt.facts
        .map(
          (f) =>
            `<td width="${wPct}%" valign="top" bgcolor="#FFFFFE" class="nl-panel nl-stack" ` +
            'style="background-color:#FFFFFE;border:1px dashed #D8A08A;padding:10px 12px;">' +
            `${emailIcon(f.icon, "#A22B00", 18, "-4px")}` +
            `<span style="font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#A22B00;">${_esc(f.title)}</span><br>` +
            `<span class="nl-tm" style="font-family:${sans};font-size:14px;line-height:21px;color:#575757;">${prose(f.text)}</span>` +
            "</td>"
        )
        .join("");
      factsBlock =
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="6" border="0" style="margin:0 -6px 10px -6px;">' +
        `<tr>${fcells}</tr></table>`;
    }
    let nBtn = "";
    if (nt.action_url) {
      const lbl = _esc(nt.action_label || "Learn more");
      nBtn =
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px 0;"><tr>' +
        '<td bgcolor="#A22B00" class="nl-btn" style="background-color:#A22B00;border:1px solid #A22B00;padding:8px 16px;">' +
        `<a href="${_esc(nt.action_url)}" class="nl-btn-a" target="_blank" rel="noopener" ` +
        `style="font-family:${mono};font-size:13px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#FFFFFE;text-decoration:none;">` +
        `${lbl} &rarr;</a></td></tr></table>`;
    }
    const nAsk = nt.ask
      ? `<p class="nl-tp" style="margin:0 0 6px 0;font-family:${sans};font-size:16px;line-height:24px;font-weight:700;color:#141414;">${prose(nt.ask)}</p>`
      : "";
    const nSrc = emailSources(nt.sources, "#A22B00");
    rows.push(
      '<tr><td style="padding:18px 24px 0 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FBF1EC" class="nl-notice" ' +
        'style="background-color:#FBF1EC;border:1px solid #A22B00;">' +
        `<tr><td bgcolor="#A22B00" class="nl-notice-strip" style="background-color:#A22B00;padding:9px 16px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#FFFFFE;">` +
        `${_esc(nt.kind)}${nDate}</td></tr>` +
        '<tr><td style="padding:14px 16px;">' +
        `<p class="nl-tp" style="margin:0 0 12px 0;font-family:${sans};font-size:16px;line-height:24px;font-weight:700;color:#141414;">${prose(nt.lead)}</p>` +
        `${factsBlock}${nBtn}${nAsk}${nSrc}` +
        "</td></tr></table></td></tr>"
    );
  }

  // 2. Stats
  if (data.stats.length > 0) {
    const statList = data.stats;
    const perRow = statList.length >= 3 ? 3 : statList.length;
    const colW = Math.max(1, Math.floor(100 / perRow));
    const statTrs: string[] = [];
    for (let idx = 0; idx < statList.length; idx += perRow) {
      const chunk = statList.slice(idx, idx + perRow);
      const tds = chunk.map((st) => {
        const sIco = emailIcon(st.icon, "#575757", 14, "-2px");
        return (
          `<td width="${colW}%" valign="top" class="nl-stack" style="width:${colW}%;padding:0 4px 8px 4px;">` +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" ' +
          'style="background-color:#F5F5F2;border:1px dashed #141414;"><tr><td style="padding:10px 12px;">' +
          `<p class="nl-tm" style="margin:0;font-family:${mono};font-size:11px;line-height:15px;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">${sIco}${_esc(st.unit)}</p>` +
          `<p style="margin:4px 0 2px 0;font-family:${mono};font-size:22px;line-height:26px;font-weight:700;">` +
          `<a href="${_esc(st.url)}" class="nl-tp" target="_blank" rel="noopener" style="color:#141414;text-decoration:none;">${_esc(st.value)}</a></p>` +
          `<p class="nl-tm" style="margin:0;font-family:${mono};font-size:12px;line-height:16px;color:#575757;">${_esc(st.caption)}</p>` +
          "</td></tr></table></td>"
        );
      });
      statTrs.push(`<tr>${tds.join("")}</tr>`);
    }
    rows.push(
      '<tr><td style="padding:16px 20px 0 20px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
        statTrs.join("") +
        "</table></td></tr>"
    );
  } else {
    const statDefs: [string, number, string][] = [
      ["SPOTLIGHT", counts.headline, "featured release"],
      ["SHIPPED", counts.shipped, "ready to use"],
      ["TIPS & DEMOS", counts.tips, "workflows & snippets"],
      ["COMING SOON", counts.coming_soon, "early previews"],
    ];
    const statCells = statDefs
      .filter(([, val]) => val > 0)
      .map(
        ([label, val, sublabel]) =>
          '<td width="25%" valign="top" class="nl-stack" style="width:25%;padding:0 4px 8px 4px;">' +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" ' +
          'style="background-color:#F5F5F2;border:1px dashed #C4C4BF;"><tr><td style="padding:10px 12px;">' +
          `<p class="nl-tm" style="margin:0;font-family:${mono};font-size:11px;line-height:15px;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">${_esc(label)}</p>` +
          `<p class="nl-tp" style="margin:4px 0 2px 0;font-family:${mono};font-size:24px;line-height:28px;font-weight:700;color:#141414;">${val}</p>` +
          `<p class="nl-tm" style="margin:0;font-family:${mono};font-size:12px;line-height:16px;color:#575757;">${_esc(sublabel)}</p>` +
          "</td></tr></table></td>"
      );
    if (statCells.length > 0) {
      rows.push(
        '<tr><td style="padding:16px 20px 0 20px;">' +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
          statCells.join("") +
          "</tr></table></td></tr>"
      );
    }
  }

  // 3. Actions ("Do this today")
  if (data.actions.length > 0) {
    const nAct = data.actions.length;
    const cntLbl = `${nAct} ${nAct === 1 ? "CHANGE" : "CHANGES"}`;
    const actLis = data.actions.map((act) => {
      const origin = _origin_of(act.action_url);
      let linkBit = "";
      if (act.action_url) {
        const lbl = _esc(act.action_label || "Open");
        linkBit =
          ` <a href="${_esc(act.action_url)}" class="nl-link" target="_blank" rel="noopener" ` +
          `style="color:${ink_l};font-weight:700;text-decoration:underline;">${lbl} &rarr;</a>`;
      }
      return (
        `<li class="nl-tp" style="margin:0 0 8px 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">` +
        `<strong>${_esc(act.title)}</strong> ${prose(act.text, origin)}${linkBit}</li>`
      );
    });
    rows.push(
      '<tr><td style="padding:18px 24px 0 24px;">' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">' +
        `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
        `DO THIS TODAY // <span class="nl-strip-sig" style="color:${ink_l};">${cntLbl}</span></td></tr>` +
        '<tr><td style="padding:14px 16px;">' +
        `<ol style="margin:0;padding-left:20px;">${actLis.join("")}</ol>` +
        "</td></tr></table></td></tr>"
    );
  }

  // 4. Headline (Spotlight)
  if (data.headline) {
    const hl = data.headline;
    const tag = _esc((hl.tag || "Featured").toUpperCase());
    const hlOrigin = _origin_of(hl.action_url);
    const paras = [
      `<p class="nl-tp" style="margin:0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(hl.summary, hlOrigin)}</p>`,
    ];
    for (const para of hl.body ?? []) {
      paras.push(
        `<p class="nl-tp" style="margin:10px 0 0 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(para, hlOrigin)}</p>`
      );
    }
    let whyHtml = "";
    if (hl.why_it_matters) {
      whyHtml =
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 0 0;">' +
        `<tr><td bgcolor="#F5F5F2" class="nl-callout nl-tp" style="background-color:#F5F5F2;border-left:3px solid ${sig_l};padding:10px 12px;font-family:${sans};font-size:15px;line-height:23px;color:#141414;">` +
        `<span class="nl-link" style="font-family:${mono};font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:${ink_l};">WHY IT MATTERS // </span>` +
        `${prose(hl.why_it_matters)}` +
        "</td></tr></table>";
    }
    let proofHtml = "";
    if (hl.proof) {
      proofHtml = _email_chip(
        `&#10003; ${_esc(hl.proof.toUpperCase())}`,
        "#1A7F37",
        "#1A7F37",
        "nl-ok",
        mono,
        "12px 0 0 0",
      );
    }
    let btnHtml = "";
    if (hl.action_url) {
      const lbl = _esc((hl.action_label || "Try it").toUpperCase());
      btnHtml =
        '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:14px 0 0 0;"><tr>' +
        `<td bgcolor="#F5F5F2" class="nl-btn" style="background-color:#F5F5F2;border:2px solid ${sig_l};padding:9px 16px;">` +
        `<a href="${_esc(hl.action_url)}" class="nl-btn-a" target="_blank" rel="noopener" ` +
        `style="font-family:${mono};font-size:13px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:${ink_l};text-decoration:none;">` +
        `<span class="nl-btn-mark" style="color:${sig_l};">$ </span>${lbl}</a>` +
        "</td></tr></table>";
    }
    let sceneImg = "";
    if (hl.scene && Object.prototype.hasOwnProperty.call(scenePngs, hl.scene)) {
      sceneImg = emailImg(scenePngs[hl.scene], `Diagram: ${hl.title}`, null, hl.action_url);
    }
    const mediaHtml = (hl.media ?? [])
      .map((m) => emailImg(mediaPaths[m.src], m.alt, m.caption, hl.action_url))
      .join("");
    const srcHtml = emailSources(hl.sources ?? []);
    rows.push(
      '<tr><td style="padding:22px 24px 0 24px;">' +
        `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
        `<span class="nl-sig" style="color:${sig_l};">## </span>SPOTLIGHT</h2>` +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">' +
        `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
        `SPOTLIGHT // <span class="nl-strip-sig" style="color:${ink_l};">${tag}</span></td></tr>` +
        '<tr><td style="padding:16px;">' +
        `<h3 class="nl-tp" style="margin:0 0 8px 0;font-family:${mono};font-size:19px;line-height:25px;font-weight:700;color:#141414;">${_esc(hl.title)}</h3>` +
        paras.join("") +
        `${whyHtml}${proofHtml}${btnHtml}${sceneImg}${mediaHtml}${srcHtml}` +
        "</td></tr></table>" +
        "</td></tr>"
    );
  }

  // 5. Shipped
  if (data.shipped.length > 0) {
    const shippedCards: string[] = [];
    for (const item of data.shipped) {
      const origin = _origin_of(item.action_url);
      const useStrip = Boolean(
        iconsMap[item.title] ||
          (item.body && item.body.length > 0) ||
          (item.media && item.media.length > 0) ||
          item.scene
      );
      let tagLine = "";
      if (item.tag && !useStrip) {
        tagLine = _email_chip(_esc(item.tag.toUpperCase()), "#C4C4BF", "#575757", "nl-tm", mono, "0 0 8px 0");
      }
      let proofLine = "";
      if (item.proof) {
        proofLine = _email_chip(
          `&#10003; ${_esc(item.proof.toUpperCase())}`,
          "#1A7F37",
          "#1A7F37",
          "nl-ok",
          mono,
          "8px 0 0 0",
        );
      }
      let ctaLine = "";
      if (item.action_url) {
        const lbl = _esc(item.action_label || "Learn more");
        ctaLine =
          `<p style="margin:10px 0 0 0;font-family:${mono};font-size:13px;line-height:19px;">` +
          `<a href="${_esc(item.action_url)}" class="nl-link" target="_blank" rel="noopener" ` +
          `style="color:${ink_l};font-weight:700;text-decoration:underline;">${lbl} &rarr;</a></p>`;
      }
      const paras = [
        `<p class="nl-tp" style="margin:0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(item.summary, origin)}</p>`,
      ];
      for (const para of item.body ?? []) {
        paras.push(
          `<p class="nl-tp" style="margin:10px 0 0 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(para, origin)}</p>`
        );
      }
      let sceneImg = "";
      if (item.scene && Object.prototype.hasOwnProperty.call(scenePngs, item.scene)) {
        sceneImg = emailImg(scenePngs[item.scene], `Diagram: ${item.title}`, null, item.action_url);
      }
      const mediaHtml = (item.media ?? [])
        .map((m) => emailImg(mediaPaths[m.src], m.alt, m.caption, item.action_url))
        .join("");
      const srcHtml = emailSources(item.sources ?? []);

      if (useStrip) {
        const tagSpan = item.tag
          ? ` // <span class="nl-strip-sig" style="color:${ink_l};">${_esc(item.tag.toUpperCase())}</span>`
          : "";
        shippedCards.push(
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
            'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 12px 0;">' +
            `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
            `${_esc(item.title)}${tagSpan}</td></tr>` +
            '<tr><td style="padding:14px 16px;">' +
            paras.join("") +
            `${proofLine}${ctaLine}${sceneImg}${mediaHtml}${srcHtml}` +
            "</td></tr></table>"
        );
      } else {
        shippedCards.push(
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
            'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">' +
            `${tagLine}` +
            `<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:${mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">${_esc(item.title)}</h3>` +
            paras.join("") +
            `${proofLine}${ctaLine}${srcHtml}` +
            "</td></tr></table>"
        );
      }
    }
    rows.push(
      '<tr><td style="padding:22px 24px 0 24px;">' +
        `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
        `<span class="nl-sig" style="color:${sig_l};">## </span>SHIPPED</h2>` +
        shippedCards.join("") +
        "</td></tr>"
    );
  }

  // 6. Extra sections (in given order)
  for (const sec of data.sections) {
    if (sec.kind === "table") {
      const ths = sec.columns
        .map(
          (c) =>
            `<th align="left" class="nl-tm" style="padding:8px 10px;border-bottom:1px solid #141414;font-family:${mono};font-size:11px;line-height:15px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">${_esc(c)}</th>`
        )
        .join("");
      const trs = sec.rows.map((row) => {
        const tds = row.map((cell, ci) => {
          let cellHtml: string;
          let style: string;
          if (Array.isArray(cell)) {
            cellHtml = cell
              .map(
                (lk) =>
                  `<a href="${_esc(lk.url)}" class="nl-link" target="_blank" rel="noopener" ` +
                  `style="color:${ink_l};font-weight:700;text-decoration:underline;">${_esc(lk.text)}</a>`
              )
              .join(", ");
            style = `padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:${mono};font-size:14px;line-height:20px;color:#141414;vertical-align:top;`;
          } else {
            cellHtml = _esc(cell);
            if (ci === row.length - 1 && row.length > 2) {
              style = `padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:${mono};font-size:12px;line-height:19px;text-transform:uppercase;color:${ink_l};vertical-align:top;`;
            } else {
              style = `padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:${sans};font-size:15px;line-height:22px;color:#141414;vertical-align:top;`;
            }
          }
          return `<td class="nl-tp" style="${style}">${cellHtml}</td>`;
        });
        return `<tr>${tds.join("")}</tr>`;
      });
      rows.push(
        '<tr><td style="padding:20px 24px 0 24px;">' +
          `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
          `<span class="nl-sig" style="color:${sig_l};">## </span>${_esc(sec.heading)}</h2>` +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
          'style="background-color:#FFFFFE;border:1px dashed #141414;">' +
          `<tr>${ths}</tr>${trs.join("")}</table></td></tr>`
      );
    } else if (sec.kind === "panels") {
      const panelTables = sec.panels.map((panel) => {
        const noteSpan = panel.note
          ? ` // <span class="nl-strip-sig" style="color:${ink_l};">${_esc(panel.note)}</span>`
          : "";
        const liBits = panel.items.map((it) => {
          let ref = "";
          if (it.url) {
            const lbl = _esc(it.label || it.url);
            ref =
              ` <a href="${_esc(it.url)}" class="nl-link" target="_blank" rel="noopener" ` +
              `style="color:${ink_l};text-decoration:underline;">${lbl}</a>`;
          } else if (it.label) {
            ref = ` <span class="nl-tm" style="font-family:${mono};font-size:13px;color:#575757;">[${_esc(it.label)}]</span>`;
          }
          return (
            `<li class="nl-tp" style="margin:0 0 6px 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">` +
            `${prose(it.text)}${ref}</li>`
          );
        });
        return (
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
          'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 12px 0;">' +
          `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
          `${_esc(panel.title)}${noteSpan}</td></tr>` +
          `<tr><td style="padding:14px 16px;"><ul style="margin:0;padding-left:20px;">${liBits.join("")}</ul></td></tr></table>`
        );
      });
      rows.push(
        '<tr><td style="padding:20px 24px 0 24px;">' +
          `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
          `<span class="nl-sig" style="color:${sig_l};">## </span>${_esc(sec.heading)}</h2>` +
          panelTables.join("") +
          "</td></tr>"
      );
    }
  }

  // 7. Tips
  if (data.tips.length > 0) {
    const tipCards = data.tips.map((item) => {
      let codeHtml = "";
      if (item.code) {
        const codeLbl = _esc((item.code_label || "Command").toUpperCase());
        codeHtml =
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 0 0;">' +
          '<tr><td bgcolor="#EBEBE6" class="nl-strip" ' +
          `style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:5px 12px;font-family:${mono};font-size:11px;line-height:15px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
          `SNIPPET // <span class="nl-strip-sig" style="color:${ink_l};">${codeLbl}</span></td></tr>` +
          '<tr><td bgcolor="#F0F0ED" class="nl-sunken" ' +
          `style="background-color:#F0F0ED;border:1px dashed #C4C4BF;border-top:0;padding:10px 12px;font-family:${mono};font-size:13px;line-height:20px;color:#141414;white-space:pre-wrap;word-break:break-word;">` +
          `${_esc(item.code)}</td></tr></table>`;
      }
      let ctaLine = "";
      if (item.action_url) {
        const lbl = _esc(item.action_label || "Read docs");
        ctaLine =
          `<p style="margin:8px 0 0 0;font-family:${mono};font-size:13px;line-height:19px;">` +
          `<a href="${_esc(item.action_url)}" class="nl-link" target="_blank" rel="noopener" ` +
          `style="color:${ink_l};font-weight:700;text-decoration:underline;">${lbl} &rarr;</a></p>`;
      }
      const srcHtml = emailSources(item.sources ?? []);
      if (iconsMap[item.title]) {
        const noteLbl = _esc((item.code_label || "Tip").toUpperCase());
        return (
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
          'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;">' +
          `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
          `${_esc(item.title)} // <span class="nl-strip-sig" style="color:${ink_l};">${noteLbl}</span></td></tr>` +
          '<tr><td style="padding:14px 16px;">' +
          `<p class="nl-tp" style="margin:0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(item.summary)}</p>` +
          `${codeHtml}${ctaLine}${srcHtml}` +
          "</td></tr></table>"
        );
      }
      return (
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" ' +
        'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">' +
        `<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:${mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">${_esc(item.title)}</h3>` +
        `<p class="nl-tp" style="margin:0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(item.summary)}</p>` +
        `${codeHtml}${ctaLine}${srcHtml}` +
        "</td></tr></table>"
      );
    });
    rows.push(
      '<tr><td style="padding:16px 24px 0 24px;">' +
        `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
        `<span class="nl-sig" style="color:${sig_l};">## </span>TIPS &amp; DEMOS</h2>` +
        tipCards.join("") +
        "</td></tr>"
    );
  }

  // 8. Coming soon
  if (data.coming_soon.length > 0) {
    if (iconsMap["Next"] && data.coming_soon.every((it) => !it.eta)) {
      const liBits = data.coming_soon.map((item) => {
        const extraBits: string[] = [];
        if (item.action_url) {
          const lbl = _esc(item.action_label || "Early access");
          extraBits.push(
            `<a href="${_esc(item.action_url)}" class="nl-link" target="_blank" rel="noopener" ` +
              `style="color:${ink_l};font-weight:700;text-decoration:underline;">${lbl} &rarr;</a>`
          );
        }
        if (item.sources && item.sources.length > 0) {
          extraBits.push(
            item.sources
              .map(
                (s) =>
                  `<a href="${_esc(s.url)}" class="nl-link" target="_blank" rel="noopener" ` +
                  `style="color:${ink_l};text-decoration:underline;">${_esc(s.label)}</a>`
              )
              .join(", ")
          );
        }
        const tail = extraBits.length > 0 ? " " + extraBits.join(" &middot; ") : "";
        return (
          `<li class="nl-tp" style="margin:0 0 8px 0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">` +
          `<strong>${_esc(item.title)}.</strong> ${prose(item.summary)}${tail}</li>`
        );
      });
      rows.push(
        '<tr><td style="padding:16px 24px 0 24px;">' +
          `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
          `<span class="nl-sig" style="color:${sig_l};">## </span>COMING SOON</h2>` +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">' +
          `<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid ${sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">` +
          `NEXT // <span class="nl-strip-sig" style="color:${ink_l};">IN PROGRESS</span></td></tr>` +
          `<tr><td style="padding:14px 16px;"><ul style="margin:0;padding-left:20px;">${liBits.join("")}</ul></td></tr></table>` +
          "</td></tr>"
      );
    } else {
      const soonCards = data.coming_soon.map((item) => {
        const etaText = item.eta ? `ETA ${_esc(item.eta.toUpperCase())}` : "PREVIEW";
        let ctaLine = "";
        if (item.action_url) {
          const lbl = _esc(item.action_label || "Early access");
          ctaLine =
            `<p style="margin:8px 0 0 0;font-family:${mono};font-size:13px;line-height:19px;">` +
            `<a href="${_esc(item.action_url)}" class="nl-link" target="_blank" rel="noopener" ` +
            `style="color:${ink_l};font-weight:700;text-decoration:underline;">${lbl} &rarr;</a></p>`;
        }
        const srcHtml = emailSources(item.sources ?? []);
        return (
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" ' +
          'style="background-color:#F5F5F2;border:1px dashed #575757;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">' +
          `<p class="nl-tm" style="margin:0 0 4px 0;font-family:${mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">&#9675; ${etaText}</p>` +
          `<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:${mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">${_esc(item.title)}</h3>` +
          `<p class="nl-tp" style="margin:0;font-family:${sans};font-size:16px;line-height:25px;color:#141414;">${prose(item.summary)}</p>` +
          `${ctaLine}${srcHtml}` +
          "</td></tr></table>"
        );
      });
      rows.push(
        '<tr><td style="padding:16px 24px 0 24px;">' +
          `<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:${mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">` +
          `<span class="nl-sig" style="color:${sig_l};">## </span>COMING SOON</h2>` +
          soonCards.join("") +
          "</td></tr>"
      );
    }
  }

  // 9. Footer
  const footerLinks: string[] = [];
  if (data.artifact_url) {
    footerLinks.push(
      `<a href="${_esc(data.artifact_url)}" class="nl-link" target="_blank" rel="noopener" ` +
        `style="color:${ink_l};text-decoration:underline;">Web edition</a>`
    );
  }
  if (data.feedback_url) {
    const fbLbl = _esc(data.feedback_label || "Feedback & pitches");
    footerLinks.push(
      `<a href="${_esc(data.feedback_url)}" class="nl-link" target="_blank" rel="noopener" ` +
        `style="color:${ink_l};text-decoration:underline;">${fbLbl}</a>`
    );
  }
  const footerRight = footerLinks.join(" &middot; ");

  rows.push(
    '<tr><td style="padding:20px 24px 22px 24px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="nl-rule" style="border-top:1px dashed #141414;"><tr>' +
      `<td class="nl-tm nl-stack" style="padding-top:12px;font-family:${mono};font-size:12px;line-height:19px;color:#575757;">${pub} // ${issue} &middot; ${dateIso}</td>` +
      `<td align="right" class="nl-tm nl-stack" style="padding-top:12px;font-family:${mono};font-size:12px;line-height:19px;color:#575757;">${footerRight}</td>` +
      "</tr></table>" +
      "</td></tr>"
  );

  const cardHtml =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" align="center" bgcolor="#FFFFFE" class="nl-card" ' +
    'style="width:100%;max-width:960px;margin:0 auto;background-color:#FFFFFE;border:1px solid #141414;">' +
    rows.join("") +
    "</table>";
  const doc =
    `<html><head><meta charset="utf-8">${styleBlock}</head>` +
    '<body class="nl-page" style="margin:0;padding:0;background-color:#EAEAE7;">' +
    `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;">${preview}</div>` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EAEAE7" class="nl-page" style="background-color:#EAEAE7;">' +
    '<tr><td align="center" class="nl-page" bgcolor="#EAEAE7" style="padding:20px 10px;background-color:#EAEAE7;">' +
    cardHtml +
    "</td></tr></table></body></html>";

  return [
    _xmlCharRefReplace(doc),
    _xmlCharRefReplace(cardHtml),
    manifestItems,
    cidAttachments,
  ];
}

export function _render_email(
  data: NormalizedNewsletter,
  palette: BrandPalette,
  counts: NewsletterCounts,
  assets: NewsletterAssets | null = null,
  iconsDir: string | null = null,
): string {
  const resolvedAssets = assets ?? { media: {}, fragment_html: null, scene_pngs: {} };
  return _render_email_parts(data, palette, counts, resolvedAssets, iconsDir)[0];
}

function _mimeBoundary(): string {
  const digits = crypto.randomBytes(8).readBigUInt64BE(0).toString().padStart(19, "0").slice(0, 19);
  return `===============${digits}==`;
}

function _base64Lines(buf: Buffer): string {
  const b64 = buf.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\n") + "\n";
}

function _qpEncode(buf: Buffer, maxLen = 78): string {
  // Matches Python email.quoprimime.body_encode(s, maxlinelen=78)
  // Note: body_encode wraps lines so len(line) <= maxLen (up to maxLen - 1 chars + '=').
  const out: string[] = [];
  let i = 0;
  while (i < buf.length) {
    let lineEnd = i;
    while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) lineEnd++;
    const hasNl = lineEnd < buf.length && buf[lineEnd] === 0x0a;
    const line = buf.subarray(i, lineEnd);
    let cur = "";
    const pushChar = (enc: string) => {
      if (cur.length + enc.length > maxLen - 1) {
        out.push(cur + "=");
        cur = enc;
      } else {
        cur += enc;
      }
    };
    for (let j = 0; j < line.length; j++) {
      const b = line[j];
      const isLast = j === line.length - 1;
      const needsEscape =
        b === 0x3d || // '='
        (b < 0x20 && b !== 0x09) ||
        b > 0x7e ||
        (isLast && (b === 0x20 || b === 0x09));
      const enc = needsEscape ? "=" + b.toString(16).toUpperCase().padStart(2, "0") : String.fromCharCode(b);
      pushChar(enc);
    }
    if (hasNl) {
      out.push(cur);
    } else if (cur.length > 0 || line.length === 0) {
      out.push(cur);
    }
    i = hasNl ? lineEnd + 1 : lineEnd;
  }
  return out.join("\n") + "\n";
}

function _isPureAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) return false;
  }
  return true;
}

function _rfc2047EncodeHeader(name: string, value: string): string {
  // Mirrors Python email.policy.default (max_line_length=78) UnstructuredHeader folding.
  const MAXLEN = 78;
  const encodeQ = (buf: Buffer): string => {
    let s = "";
    for (const b of buf) {
      if (b === 0x20) s += "_";
      else if (
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a) ||
        b === 0x21 || b === 0x2a || b === 0x2b || b === 0x2d || b === 0x2f
      ) {
        s += String.fromCharCode(b);
      } else {
        s += "=" + b.toString(16).toUpperCase().padStart(2, "0");
      }
    }
    return s;
  };
  const encodeWord = (text: string): string => {
    const buf = Buffer.from(text, "utf-8");
    const q = `=?utf-8?q?${encodeQ(buf)}?=`;
    const b = `=?utf-8?b?${buf.toString("base64")}?=`;
    return q.length <= b.length ? q : b;
  };

  if (_isPureAscii(value) && name.length + 2 + value.length <= MAXLEN) {
    return `${name}: ${value}`;
  }

  // Split into whitespace-prefixed tokens, then coalesce consecutive non-ASCII tokens
  // (matching Python email._header_value_parser._refold_parse_tree).
  const rawTokens: { ws: string; word: string; nonAscii: boolean }[] = [];
  const re = /(\s*)(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) {
    rawTokens.push({ ws: m[1], word: m[2], nonAscii: !_isPureAscii(m[2]) });
  }
  const tokens: { ws: string; word: string; nonAscii: boolean }[] = [];
  for (const t of rawTokens) {
    if (t.nonAscii && tokens.length > 0 && tokens[tokens.length - 1].nonAscii) {
      const prev = tokens[tokens.length - 1];
      const merged = prev.word + t.ws + t.word;
      if (encodeWord(merged).length <= MAXLEN - 1) {
        prev.word = merged;
        continue;
      }
    }
    tokens.push({ ...t });
  }

  const lines: string[] = [];
  let current = `${name}: `;
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx];
    const ws = idx === 0 ? "" : t.ws;
    const piece = t.nonAscii ? encodeWord(t.word) : t.word;
    if (current.length + ws.length + piece.length <= MAXLEN) {
      current += ws + piece;
    } else {
      lines.push(current);
      current = (ws || " ") + piece;
    }
  }
  lines.push(current);
  return lines.join("\n");
}

function _encodeTextPart(text: string): { cte: string; body: string } {
  // Mirrors Python email.contentmanager._encode_text(string, "utf-8", None, email.policy.default)
  const MAXLEN = 78;
  const rawBuf = Buffer.from(text, "utf-8");
  const splitLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (splitLines.length > 0 && splitLines[splitLines.length - 1] === "") {
    splitLines.pop();
  }
  const maxLineBytes = splitLines.reduce((m, l) => Math.max(m, Buffer.byteLength(l, "utf-8")), 0);
  const normalBody = splitLines.join("\n") + "\n";
  if (maxLineBytes <= MAXLEN) {
    if (_isPureAscii(text)) {
      return { cte: "7bit", body: normalBody };
    }
    return { cte: "8bit", body: normalBody };
  }
  const sniffStr = splitLines.slice(0, 10).join("\n") + "\n";
  const sniffBuf = Buffer.from(sniffStr, "utf-8");
  const sniffQp = _qpEncode(sniffBuf, MAXLEN);
  const sniffB64Len = Math.ceil(sniffBuf.length / 3) * 4 + 1;
  if (sniffQp.length > sniffB64Len) {
    const fullBuf = Buffer.from(normalBody, "utf-8");
    const b64 = fullBuf.toString("base64");
    const outLines: string[] = [];
    for (let i = 0; i < b64.length; i += 76) outLines.push(b64.slice(i, i + 76));
    return { cte: "base64", body: outLines.join("\n") + "\n" };
  }
  if (splitLines.length <= 10) {
    return { cte: "quoted-printable", body: sniffQp };
  }
  return { cte: "quoted-printable", body: _qpEncode(Buffer.from(normalBody, "utf-8"), MAXLEN) };
}

function _formatFilenameParam(filename: string): string {
  if (_isPureAscii(filename) && !/["\\]/.test(filename)) {
    return `filename="${filename}"`;
  }
  const encoded = encodeURIComponent(filename);
  return `filename*=utf-8''${encoded}`;
}

function _build_eml(
  subject: string,
  plainText: string,
  emlHtml: string,
  cidAttachments: CidAttachment[],
): Buffer {
  const altBoundary = _mimeBoundary();
  const plainEnc = _encodeTextPart(plainText);
  const htmlEnc = _encodeTextPart(emlHtml);

  const plainPart =
    'Content-Type: text/plain; charset="utf-8"\n' +
    `Content-Transfer-Encoding: ${plainEnc.cte}\n\n` +
    plainEnc.body;

  let secondPart: string;
  if (cidAttachments.length === 0) {
    secondPart =
      'Content-Type: text/html; charset="utf-8"\n' +
      `Content-Transfer-Encoding: ${htmlEnc.cte}\n` +
      "MIME-Version: 1.0\n\n" +
      htmlEnc.body;
  } else {
    const relBoundary = _mimeBoundary();
    const relParts: string[] = [];
    relParts.push(
      'Content-Type: text/html; charset="utf-8"\n' +
        `Content-Transfer-Encoding: ${htmlEnc.cte}\n\n` +
        htmlEnc.body
    );
    for (const [cid, imgPath, mime] of cidAttachments) {
      const imgBytes = fs.readFileSync(imgPath);
      const fname = path.basename(imgPath);
      relParts.push(
        `Content-Type: ${mime}\n` +
          "Content-Transfer-Encoding: base64\n" +
          `Content-Disposition: inline; ${_formatFilenameParam(fname)}\n` +
          `Content-ID: <${cid}>\n` +
          "MIME-Version: 1.0\n\n" +
          _base64Lines(imgBytes)
      );
    }
    secondPart =
      "MIME-Version: 1.0\n" +
      "Content-Type: multipart/related;\n" +
      ` boundary="${relBoundary}"\n\n` +
      relParts.map((p) => `--${relBoundary}\n${p}`).join("\n") +
      `\n--${relBoundary}--\n`;
  }

  const full =
    `${_rfc2047EncodeHeader("Subject", subject)}\n` +
    "X-Unsent: 1\n" +
    "MIME-Version: 1.0\n" +
    "Content-Type: multipart/alternative;\n" +
    ` boundary="${altBoundary}"\n\n` +
    `--${altBoundary}\n` +
    plainPart +
    `\n--${altBoundary}\n` +
    secondPart +
    `\n--${altBoundary}--\n`;

  return Buffer.from(full, "utf-8");
}

export interface RenderMeta {
  publication: string;
  issue: string;
  date: string;
  subject: string;
  brand: string;
  theme: string;
  counts: NewsletterCounts;
}

function _render_all(
  data: unknown,
  baseDir: string | null = null,
  iconsDir: string | null = null,
  needEml = false,
): [string, string, RenderMeta, ManifestItem[], Buffer | null] {
  const [normalized, brandName, palette, counts, assets] = _validate_data(data, baseDir);
  const [emailHtml, emailFragment, manifestItems] = _render_email_parts(
    normalized,
    palette,
    counts,
    assets,
    iconsDir,
    false,
  );
  const plainText = _render_plain_text(normalized);
  const subject = normalized.subject || `${normalized.publication} — ${normalized.issue}`;
  const outlookEmail = { subject, html: emailFragment, plain: plainText };
  const artifactHtml = _render_artifact(normalized, palette, counts, assets, outlookEmail);
  let emlBytes: Buffer | null = null;
  if (needEml) {
    const [emlHtml, , , cidAttachments] = _render_email_parts(
      normalized,
      palette,
      counts,
      assets,
      iconsDir,
      true,
    );
    emlBytes = _build_eml(subject, plainText, emlHtml, cidAttachments);
  }
  const meta: RenderMeta = {
    publication: normalized.publication,
    issue: normalized.issue,
    date: normalized.date,
    subject,
    brand: brandName,
    theme: "light + dark (system-following)",
    counts,
  };
  return [artifactHtml, emailHtml, meta, manifestItems, emlBytes];
}

export function render(
  data: unknown,
  baseDir: string | null = null,
  iconsDir: string | null = null,
): [string, string, RenderMeta] {
  const [artifactHtml, emailHtml, meta] = _render_all(data, baseDir, iconsDir, false);
  return [artifactHtml, emailHtml, meta];
}

export function open_draft(emailPath: string, subject: string): void {
  const resolved = _resolvePath(emailPath);
  const result = spawnSync("osascript", ["-", resolved, subject], {
    input: DRAFT_SCRIPT,
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      throw new Error("osascript timed out after 30s");
    }
    throw new Error(`osascript unavailable: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || "").trim() || `osascript exited ${result.status}`);
  }
}

function _is_unset(data: Record<string, unknown>, key: string): boolean {
  const val = data[key];
  return val === undefined || val === null || (typeof val === "string" && !val.trim());
}

function _apply_ledger_defaults(data: Record<string, unknown>, ledgerPath: string): void {
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf-8"));
  if (!_isPlainObject(ledger)) {
    throw new NewsletterError("ledger must be a JSON object");
  }
  const cfg = ledger["config"];
  if (!_isPlainObject(cfg)) return;
  const nlCfgRaw = cfg["newsletter"];
  const nlCfg = _isPlainObject(nlCfgRaw) ? nlCfgRaw : {};

  if (_is_unset(data, "publication")) {
    const name = nlCfg["name"];
    if (typeof name === "string" && name.trim()) {
      data["publication"] = name.trim();
    }
  }
  if (_is_unset(data, "brand")) {
    const ledgerBrand = nlCfg["brand"] || cfg["brand"];
    if (typeof ledgerBrand === "string" && ledgerBrand.trim()) {
      data["brand"] = ledgerBrand.trim();
    }
  }
  if (_is_unset(data, "feedback_url")) {
    const fb = nlCfg["feedback_url"];
    if (typeof fb === "string" && fb.trim()) {
      data["feedback_url"] = fb.trim();
    }
  }
}

interface CliArgs {
  input: string;
  ledger: string | null;
  brand: string | null;
  artifact_url: string | null;
  outlook_draft_url: string | null;
  no_outlook_draft: boolean;
  create_outlook_draft: boolean;
  to: string[] | null;
  cc: string[] | null;
  tenant: string | null;
  icons_dir: string | null;
  icon_manifest: string | null;
  out_artifact: string | null;
  out_email: string | null;
  out_eml: string | null;
  draft: boolean;
}

function _usageText(prog: string): string {
  return (
    `usage: ${prog} [-h] --input INPUT [--ledger LEDGER]\n` +
    `                            [--brand BRAND] [--artifact-url ARTIFACT_URL]\n` +
    `                            [--outlook-draft-url OUTLOOK_DRAFT_URL]\n` +
    `                            [--no-outlook-draft] [--create-outlook-draft]\n` +
    `                            [--to TO] [--cc CC] [--tenant TENANT]\n` +
    `                            [--icons-dir ICONS_DIR]\n` +
    `                            [--icon-manifest ICON_MANIFEST]\n` +
    `                            [--out-artifact OUT_ARTIFACT]\n` +
    `                            [--out-email OUT_EMAIL] [--out-eml OUT_EML]\n` +
    `                            [--draft]\n`
  );
}

function _helpText(prog: string): string {
  return (
    _usageText(prog) +
    "\n" +
    "Render an engineering newsletter as an Ops Console v2.3 web artifact,\n" +
    "an Outlook-safe inline-style email draft, an optional .eml file, and plain text.\n" +
    "\n" +
    "  render_newsletter.py --input issue.json --out-artifact issue.artifact.html \\\n" +
    "      --out-email issue.email.html [--out-eml issue.eml] [--ledger curated.json] \\\n" +
    "      [--brand ops-orange] [--icons-dir icons/] [--icon-manifest icons.json] \\\n" +
    "      [--artifact-url https://...] [--outlook-draft-url https://... | --shared] \\\n" +
    "      [--create-outlook-draft [--to a@b.com] [--cc c@d.com] [--tenant ...]] [--draft]\n" +
    "\n" +
    "Exit 0 on success, 2 on invalid input or JSON, 1 when creating/opening the Outlook draft fails.\n" +
    "\n" +
    "options:\n" +
    "  -h, --help            show this help message and exit\n" +
    "  --input INPUT         Newsletter JSON input file\n" +
    "  --ledger LEDGER       Optional curated.json ledger for defaults\n" +
    "  --brand BRAND         Ops Console brand preset or #RRGGBB hex (overrides\n" +
    "                        JSON/ledger)\n" +
    "  --artifact-url ARTIFACT_URL\n" +
    "                        Published web artifact URL for email link bar\n" +
    "  --outlook-draft-url OUTLOOK_DRAFT_URL\n" +
    "                        Direct Outlook draft webLink for topbar button\n" +
    "  --no-outlook-draft, --shared\n" +
    "                        Strip any outlook_draft_url from the rendered artifact\n" +
    "                        (use for shared/org-wide publishing)\n" +
    "  --create-outlook-draft\n" +
    "                        Create an unsent Outlook draft via Graph\n" +
    "                        (outlook_draft.py) and link it in the artifact\n" +
    "  --to TO               Recipient email for --create-outlook-draft (repeatable\n" +
    "                        or comma-separated)\n" +
    "  --cc CC               CC email for --create-outlook-draft (repeatable or\n" +
    "                        comma-separated)\n" +
    "  --tenant TENANT       Entra tenant override for --create-outlook-draft\n" +
    "  --icons-dir ICONS_DIR\n" +
    "                        Directory of pre-rendered icon PNGs for email\n" +
    "  --icon-manifest ICON_MANIFEST\n" +
    "                        Write JSON list of icon PNGs used by the email\n" +
    "  --out-artifact OUT_ARTIFACT\n" +
    "                        Output path for standalone web HTML\n" +
    "  --out-email OUT_EMAIL\n" +
    "                        Output path for Outlook-safe email HTML\n" +
    "  --out-eml OUT_EML     Optional output path for unsent .eml draft\n" +
    "  --draft               Open an unsent Outlook draft on macOS\n"
  );
}

function _parseArgs(argv: string[], prog: string): { ok: true; args: CliArgs } | { ok: false; code: number } {
  const args: CliArgs = {
    input: "",
    ledger: null,
    brand: null,
    artifact_url: null,
    outlook_draft_url: null,
    no_outlook_draft: false,
    create_outlook_draft: false,
    to: null,
    cc: null,
    tenant: null,
    icons_dir: null,
    icon_manifest: null,
    out_artifact: null,
    out_email: null,
    out_eml: null,
    draft: false,
  };
  let hasInput = false;
  const valueFlags = new Set([
    "--input",
    "--ledger",
    "--brand",
    "--artifact-url",
    "--outlook-draft-url",
    "--to",
    "--cc",
    "--tenant",
    "--icons-dir",
    "--icon-manifest",
    "--out-artifact",
    "--out-email",
    "--out-eml",
  ]);
  const boolFlags = new Set([
    "--no-outlook-draft",
    "--shared",
    "--create-outlook-draft",
    "--draft",
  ]);

  const fail = (msg: string): { ok: false; code: number } => {
    process.stderr.write(_usageText(prog) + `${prog}: error: ${msg}\n`);
    return { ok: false, code: 2 };
  };

  const unrecognized: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "-h" || raw === "--help") {
      process.stdout.write(_helpText(prog));
      return { ok: false, code: 0 };
    }
    let flag = raw;
    let inlineVal: string | undefined;
    if (raw.startsWith("--") && raw.includes("=")) {
      const eq = raw.indexOf("=");
      flag = raw.slice(0, eq);
      inlineVal = raw.slice(eq + 1);
    }
    if (boolFlags.has(flag)) {
      if (inlineVal !== undefined) {
        return fail(`argument ${flag}: ignored explicit argument ${_pyRepr(inlineVal)}`);
      }
      if (flag === "--no-outlook-draft" || flag === "--shared") args.no_outlook_draft = true;
      else if (flag === "--create-outlook-draft") args.create_outlook_draft = true;
      else if (flag === "--draft") args.draft = true;
      continue;
    }
    if (valueFlags.has(flag)) {
      let val: string;
      if (inlineVal !== undefined) {
        val = inlineVal;
      } else {
        if (i + 1 >= argv.length || (argv[i + 1].startsWith("-") && argv[i + 1].length > 1 && !/^-\d/.test(argv[i + 1]))) {
          return fail(`argument ${flag}: expected one argument`);
        }
        val = argv[++i];
      }
      switch (flag) {
        case "--input":
          args.input = val;
          hasInput = true;
          break;
        case "--ledger":
          args.ledger = val;
          break;
        case "--brand":
          args.brand = val;
          break;
        case "--artifact-url":
          args.artifact_url = val;
          break;
        case "--outlook-draft-url":
          args.outlook_draft_url = val;
          break;
        case "--to":
          if (!args.to) args.to = [];
          args.to.push(val);
          break;
        case "--cc":
          if (!args.cc) args.cc = [];
          args.cc.push(val);
          break;
        case "--tenant":
          args.tenant = val;
          break;
        case "--icons-dir":
          args.icons_dir = val;
          break;
        case "--icon-manifest":
          args.icon_manifest = val;
          break;
        case "--out-artifact":
          args.out_artifact = val;
          break;
        case "--out-email":
          args.out_email = val;
          break;
        case "--out-eml":
          args.out_eml = val;
          break;
      }
      continue;
    }
    unrecognized.push(raw);
  }
  if (!hasInput) {
    return fail("the following arguments are required: --input");
  }
  if (unrecognized.length > 0) {
    return fail(`unrecognized arguments: ${unrecognized.join(" ")}`);
  }
  return { ok: true, args };
}

export async function main(argv?: string[]): Promise<number> {
  const cliArgv = argv ?? process.argv.slice(2);
  const prog = path.basename(process.argv[1] || "render_newsletter.ts");
  const parsed = _parseArgs(cliArgv, prog);
  if (!parsed.ok) return parsed.code;
  const args = parsed.args;

  let data: Record<string, unknown>;
  let baseDir: string;
  let artifactHtml: string;
  let emailHtml: string;
  let meta: RenderMeta;
  let manifestItems: ManifestItem[];
  let emlBytes: Buffer | null;

  try {
    if (args.no_outlook_draft && args.outlook_draft_url !== null) {
      throw new NewsletterError("cannot combine --no-outlook-draft/--shared with --outlook-draft-url");
    }
    if (args.icon_manifest === null && (args.out_artifact === null || args.out_email === null)) {
      throw new NewsletterError("--out-artifact and --out-email are required");
    }
    if (args.draft && args.out_email === null) {
      throw new NewsletterError("--draft requires --out-email");
    }
    const rawData = JSON.parse(fs.readFileSync(args.input, "utf-8"));
    if (!_isPlainObject(rawData)) {
      throw new NewsletterError("input must be a JSON object");
    }
    data = rawData;
    if (args.ledger !== null) {
      _apply_ledger_defaults(data, args.ledger);
    }
    if (args.brand !== null) {
      data["brand"] = args.brand;
    }
    if (args.artifact_url !== null) {
      data["artifact_url"] = args.artifact_url;
    }
    if (args.no_outlook_draft) {
      delete data["outlook_draft_url"];
    } else if (args.outlook_draft_url !== null) {
      data["outlook_draft_url"] = args.outlook_draft_url;
    }
    baseDir = path.dirname(_resolvePath(args.input));
    [artifactHtml, emailHtml, meta, manifestItems, emlBytes] = _render_all(
      data,
      baseDir,
      args.icons_dir,
      args.out_eml !== null,
    );
    if (args.icon_manifest !== null) {
      fs.mkdirSync(path.dirname(path.resolve(args.icon_manifest)), { recursive: true });
      fs.writeFileSync(args.icon_manifest, JSON.stringify(manifestItems, null, 2) + "\n", "utf-8");
    }
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    process.stderr.write(`render_newsletter: ${msg}\n`);
    return 2;
  }

  let draftUrl: string | null = null;
  if (args.create_outlook_draft) {
    const modPath = path.join(import.meta.dir, "outlook_draft.ts");
    const outlookDraft = (await import(modPath)) as {
      OutlookDraftError: new (...a: unknown[]) => Error;
      resolveTenant: (opts: { tenant?: string | null; ledgerPath?: string | null }) => string | null | undefined;
      splitAddrs: (value?: string[] | string | null) => string[];
      createDraft: (
        subject: string,
        html: string,
        opts: { to: string[]; cc: string[]; tenant?: string | null },
      ) => Promise<{ id: string; web_link: string; subject: string }>;
    };
    try {
      const tenant = outlookDraft.resolveTenant({
        tenant: args.tenant,
        ledgerPath: args.ledger,
      });
      const draft = await outlookDraft.createDraft(meta.subject, emailHtml, {
        to: outlookDraft.splitAddrs(args.to),
        cc: outlookDraft.splitAddrs(args.cc),
        tenant,
      });
      draftUrl = draft.web_link;
      if (!args.no_outlook_draft) {
        data["outlook_draft_url"] = draftUrl;
        [artifactHtml, emailHtml, meta, , emlBytes] = _render_all(
          data,
          baseDir,
          args.icons_dir,
          args.out_eml !== null,
        );
      }
    } catch (exc) {
      if (exc instanceof outlookDraft.OutlookDraftError || exc instanceof NewsletterError) {
        process.stderr.write(`render_newsletter: Outlook Graph draft failed: ${exc.message}\n`);
        return 1;
      }
      throw exc;
    }
  }

  try {
    if (args.out_artifact !== null) {
      fs.mkdirSync(path.dirname(path.resolve(args.out_artifact)), { recursive: true });
      fs.writeFileSync(args.out_artifact, artifactHtml, "utf-8");
    }
    if (args.out_email !== null) {
      fs.mkdirSync(path.dirname(path.resolve(args.out_email)), { recursive: true });
      fs.writeFileSync(args.out_email, emailHtml, "utf-8");
    }
    if (args.out_eml !== null && emlBytes !== null) {
      fs.mkdirSync(path.dirname(path.resolve(args.out_eml)), { recursive: true });
      fs.writeFileSync(args.out_eml, emlBytes);
    }
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    process.stderr.write(`render_newsletter: cannot write output: ${msg}\n`);
    return 2;
  }

  if (args.draft) {
    try {
      open_draft(args.out_email!, meta.subject);
    } catch (exc) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      process.stderr.write(`render_newsletter: Outlook draft failed: ${msg}\n`);
      return 1;
    }
  }

  const parts: string[] = [`Rendered newsletter ${meta.issue}:`];
  if (args.out_artifact !== null) parts.push(`artifact=${args.out_artifact},`);
  if (args.out_email !== null) parts.push(`email=${args.out_email},`);
  if (args.out_eml !== null) parts.push(`eml=${args.out_eml},`);
  if (args.icon_manifest !== null) parts.push(`icon_manifest=${args.icon_manifest},`);
  parts.push(`brand=${meta.brand}, theme=${meta.theme}`);
  if (draftUrl) parts.push(`, draft_url=${draftUrl}`);
  process.stdout.write(parts.join(" ").replace(/ ,/g, ",") + "\n");
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
