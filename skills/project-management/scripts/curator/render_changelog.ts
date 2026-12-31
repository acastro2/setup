#!/usr/bin/env bun
/**
 * Render a rolling engineering changelog page in Ops Console HTML, build a
 * monthly newsletter digest input for render_newsletter.ts, and build a
 * paste-ready Slack channel message.
 *
 *   render_changelog.ts --input changelog.json --out page.html
 *   render_changelog.ts --input changelog.json --digest-since YYYY-MM-DD \
 *       [--digest-until YYYY-MM-DD] --out-digest digest.json
 *   render_changelog.ts --input changelog.json --slack-since YYYY-MM-DD \
 *       [--slack-until YYYY-MM-DD] [--slack-kind daily|weekly] \
 *       [--slack-style sentence|list] [--page-url URL] --out-slack msg.md
 *
 * Exit 0 on success, 2 on invalid input, JSON, or CLI usage.
 *
 * Notes on the hand-written parts (Bun has no stdlib XML, Python-style JSON
 * errors, or argparse): the XML, JSON and option parsers below keep the same
 * error messages, positions and value kinds as the Python stdlib.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import {
  ISO_DATE_RE,
  NewsletterError,
  _esc,
  _format_date,
  _opt_str,
  _opt_url,
  _req_str,
  _req_url,
  _resolve_local_file,
  _svg_icon,
  _validate_sources,
  resolve_brand,
  type BrandPalette,
  type SourceEntry,
} from "./render_newsletter";

export {
  ISO_DATE_RE,
  NewsletterError,
  _esc,
  _format_date,
  _opt_str,
  _opt_url,
  _req_str,
  _req_url,
  _resolve_local_file,
  _svg_icon,
  _validate_sources,
  resolve_brand,
};

export const VALID_KINDS: readonly string[] = ["new", "improved", "fixed"];
export const EMOJI_FORBIDDEN_CHARS = new Set(Array.from("<>[]()*_`~|:@"));
export const SLACK_HOOK_MAX_LEN = 120;
export const SLACK_ASK_MAX_LEN = 160;
export const MASS_MENTION_RE = /@(channel|here|everyone)/gi;
export const WHITESPACE_RE = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu;
const PY_WS_CHARS = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
const PY_WS_SET = new Set(Array.from(PY_WS_CHARS));
export const KIND_BADGE: Record<string, [string, string]> = {
  new: ["&#9679;", "kind-new"],
  improved: ["&#10003;", "kind-improved"],
  fixed: ["&#9432;", "kind-fixed"],
};
export const MONTH_NAMES: readonly string[] = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export class ChangelogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangelogError";
  }
}

// ---- Python value semantics -------------------------------------------------

class PyFloat {
  constructor(public readonly value: number) {}
}

function _isPyDict(val: unknown): val is Record<string, unknown> {
  return (
    typeof val === "object" &&
    val !== null &&
    !Array.isArray(val) &&
    !(val instanceof PyFloat)
  );
}

function _cpLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function _pyStrip(s: string): string {
  const cps = Array.from(s);
  let a = 0;
  let b = cps.length;
  while (a < b && PY_WS_SET.has(cps[a])) a++;
  while (b > a && PY_WS_SET.has(cps[b - 1])) b--;
  return cps.slice(a, b).join("");
}

function _pyRstrip(s: string): string {
  const cps = Array.from(s);
  let b = cps.length;
  while (b > 0 && PY_WS_SET.has(cps[b - 1])) b--;
  return cps.slice(0, b).join("");
}

function _cpIsSpace(ch: string): boolean {
  return PY_WS_SET.has(ch);
}

// Python str.isupper for one code point: Uppercase property, not titlecase.
function _cpIsUpper(ch: string): boolean {
  return /\p{Uppercase}/u.test(ch);
}

function _isAsciiAlnum(ch: string): boolean {
  return /^[A-Za-z0-9]$/.test(ch);
}

function _pyStrLess(a: string, b: string): boolean {
  const ca = Array.from(a);
  const cb = Array.from(b);
  const n = Math.min(ca.length, cb.length);
  for (let i = 0; i < n; i++) {
    const x = ca[i].codePointAt(0)!;
    const y = cb[i].codePointAt(0)!;
    if (x !== y) return x < y;
  }
  return ca.length < cb.length;
}

function _pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (Object.is(x, -0)) return "-0.0";
  const neg = x < 0;
  const ax = Math.abs(x);
  // Shortest round-trip digits from JS, re-formatted with Python's -4 / 16 rule.
  let expStr = ax.toExponential();
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(expStr);
  if (!m) return String(x);
  const digits = m[1] + (m[2] || "");
  const exp = parseInt(m[3], 10);
  let body: string;
  if (exp < -4 || exp >= 16) {
    const mant =
      digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    const sign = exp < 0 ? "-" : "+";
    const absE = Math.abs(exp);
    body = `${mant}e${sign}${absE < 10 ? "0" + absE : String(absE)}`;
  } else if (exp >= 0) {
    if (digits.length <= exp + 1) {
      body = digits + "0".repeat(exp + 1 - digits.length) + ".0";
    } else {
      body = digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
    }
  } else {
    body = "0." + "0".repeat(-exp - 1) + digits;
  }
  return (neg ? "-" : "") + body;
}

function _pyStrRepr(s: string): string {
  const hasSingle = s.includes("'");
  const hasDouble = s.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += "\\" + quote;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else {
      const cp = ch.codePointAt(0)!;
      const ctrl = cp < 0x20 || cp === 0x7f;
      const nonprint = /\p{C}/u.test(ch) || (/\p{Z}/u.test(ch) && ch !== " ");
      if (ctrl || nonprint) {
        if (cp < 0x100) out += "\\x" + cp.toString(16).padStart(2, "0");
        else if (cp < 0x10000) out += "\\u" + cp.toString(16).padStart(4, "0");
        else out += "\\U" + cp.toString(16).padStart(8, "0");
      } else {
        out += ch;
      }
    }
  }
  return out + quote;
}

export function _pyRepr(val: unknown): string {
  if (typeof val === "string") return _pyStrRepr(val);
  if (val === null || val === undefined) return "None";
  if (val === true) return "True";
  if (val === false) return "False";
  if (val instanceof PyFloat) return _pyFloatRepr(val.value);
  if (typeof val === "bigint") return val.toString();
  if (typeof val === "number") {
    if (Number.isInteger(val)) return String(val);
    return _pyFloatRepr(val);
  }
  if (Array.isArray(val)) {
    return "[" + val.map((v) => _pyRepr(v)).join(", ") + "]";
  }
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    return (
      "{" +
      entries.map(([k, v]) => `${_pyStrRepr(k)}: ${_pyRepr(v)}`).join(", ") +
      "}"
    );
  }
  return String(val);
}

// ---- Python JSON decoding (names/value kinds and error messages) ------------

class PyJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JSONDecodeError";
  }
}

class PyUnicodeDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnicodeDecodeError";
  }
}

class PyFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OSError";
  }
}

function decodeUtf8Py(bytes: Uint8Array): string {
  const parts: string[] = [];
  const err = (start: number, end: number, reason: string): never => {
    if (start === end) {
      const b = bytes[start].toString(16).padStart(2, "0");
      throw new PyUnicodeDecodeError(
        `'utf-8' codec can't decode byte 0x${b} in position ${start}: ${reason}`,
      );
    }
    throw new PyUnicodeDecodeError(
      `'utf-8' codec can't decode bytes in position ${start}-${end}: ${reason}`,
    );
  };
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      parts.push(String.fromCharCode(b0));
      i++;
      continue;
    }
    let need: number;
    let cp: number;
    let min: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      need = 1;
      cp = b0 & 0x1f;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      need = 2;
      cp = b0 & 0x0f;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      need = 3;
      cp = b0 & 0x07;
      min = 0x10000;
    } else {
      err(i, i, "invalid start byte");
      throw new Error("unreachable");
    }
    let j = i + 1;
    for (let k = 0; k < need; k++) {
      if (j >= bytes.length) {
        err(i, bytes.length - 1, "unexpected end of data");
      }
      const c = bytes[j];
      if ((c & 0xc0) !== 0x80) {
        err(i, i, "invalid continuation byte");
      }
      cp = (cp << 6) | (c & 0x3f);
      j++;
    }
    if (
      cp < min ||
      cp > 0x10ffff ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      (b0 === 0xe0 && (bytes[i + 1] & 0x20) === 0 && cp < 0x800) ||
      (b0 === 0xed && bytes[i + 1] >= 0xa0) ||
      (b0 === 0xf0 && bytes[i + 1] < 0x90) ||
      (b0 === 0xf4 && bytes[i + 1] > 0x8f)
    ) {
      err(i, i, "invalid continuation byte");
    }
    parts.push(String.fromCodePoint(cp));
    i = j;
  }
  return parts.join("");
}

function _pyPathStr(p: string): string {
  if (p === "") return ".";
  const abs = p.startsWith("/");
  const pieces: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    pieces.push(part);
  }
  const joined = pieces.join("/");
  if (abs) return "/" + joined;
  return joined === "" ? "." : joined;
}

function _pyOsError(exc: unknown, displayPath: string): PyFileError {
  const e = exc as NodeJS.ErrnoException;
  const code = e && typeof e === "object" ? e.code : undefined;
  const table: Record<string, [number, string]> = {
    ENOENT: [2, "No such file or directory"],
    EACCES: [13, "Permission denied"],
    EPERM: [1, "Operation not permitted"],
    EISDIR: [21, "Is a directory"],
    ENOTDIR: [20, "Not a directory"],
    ELOOP: [40, "Too many levels of symbolic links"],
    ENAMETOOLONG: [36, "File name too long"],
  };
  const row = code ? table[code] : undefined;
  if (row) {
    return new PyFileError(
      `[Errno ${row[0]}] ${row[1]}: ${_pyStrRepr(_pyPathStr(displayPath))}`,
    );
  }
  return new PyFileError(String(e && e.message ? e.message : exc));
}

function pyReadBytes(filePath: string): Uint8Array {
  try {
    return fs.readFileSync(filePath);
  } catch (exc) {
    throw _pyOsError(exc, filePath);
  }
}

function pyReadText(filePath: string): string {
  const text = decodeUtf8Py(pyReadBytes(filePath));
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function _jsonDecode(text: string): unknown {
  const cps = Array.from(text);
  const n = cps.length;
  if (n > 0 && cps[0] === "\ufeff") {
    throw _jsonErr(
      "Unexpected UTF-8 BOM (decode using utf-8-sig)",
      cps,
      0,
    );
  }
  const isWs = (ch: string): boolean =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  const skipWs = (idx: number): number => {
    while (idx < n && isWs(cps[idx])) idx++;
    return idx;
  };
  const jsonErr = (msg: string, pos: number): never => {
    throw _jsonErr(msg, cps, pos);
  };
  const scanString = (end: number, strict: boolean): [string, number] => {
    const begin = end - 1;
    const out: string[] = [];
    while (true) {
      if (end >= n) jsonErr("Unterminated string starting at", begin);
      const ch = cps[end];
      if (ch === '"') return [out.join(""), end + 1];
      if (ch === "\\") {
        end++;
        if (end >= n) jsonErr("Unterminated string starting at", begin);
        const esc = cps[end];
        if (esc === "u") {
          const hexStart = end + 1;
          const hex = cps.slice(hexStart, hexStart + 4).join("");
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            jsonErr("Invalid \\uXXXX escape", hexStart - 1);
          }
          let uni = parseInt(hex, 16);
          end += 5;
          if (
            uni >= 0xd800 &&
            uni <= 0xdbff &&
            cps[end] === "\\" &&
            cps[end + 1] === "u"
          ) {
            const hex2 = cps.slice(end + 2, end + 6).join("");
            if (!/^[0-9a-fA-F]{4}$/.test(hex2)) {
              jsonErr("Invalid \\uXXXX escape", end + 1);
            }
            const uni2 = parseInt(hex2, 16);
            if (uni2 >= 0xdc00 && uni2 <= 0xdfff) {
              uni = 0x10000 + (((uni - 0xd800) << 10) | (uni2 - 0xdc00));
              end += 6;
            }
          }
          out.push(String.fromCodePoint(uni));
          continue;
        }
        const map: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (!(esc in map)) {
          jsonErr("Invalid \\escape", end - 1);
        }
        out.push(map[esc]);
        end++;
        continue;
      }
      const code = ch.codePointAt(0)!;
      if (code < 0x20) {
        if (strict) {
          jsonErr("Invalid control character at", end);
        }
        out.push(ch);
        end++;
        continue;
      }
      out.push(ch);
      end++;
    }
  };
  const scanNumber = (idx: number): [unknown, number] | null => {
    const rest = cps.slice(idx, idx + 400);
    const s = rest.join("");
    const m = /^-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/.exec(s);
    if (!m) return null;
    const consumed = _cpLen(m[0]);
    const lit = m[0];
    if (m[1] !== undefined || m[2] !== undefined) {
      const val = Number(lit);
      return [new PyFloat(val), idx + consumed];
    }
    const bi = BigInt(lit);
    if (bi >= -9007199254740991n && bi <= 9007199254740991n) {
      return [Number(bi), idx + consumed];
    }
    return [bi, idx + consumed];
  };
  const scanOnce = (idx: number): [unknown, number] => {
    if (idx >= n) jsonErr("Expecting value", idx);
    const ch = cps[idx];
    if (ch === '"') return scanString(idx + 1, true);
    if (ch === "{") {
      let end = idx + 1;
      const pairs: Array<[string, unknown]> = [];
      let nextChar = cps[end] ?? "";
      if (nextChar !== '"') {
        if (isWs(nextChar)) end = skipWs(end);
        nextChar = cps[end] ?? "";
        if (nextChar === "}") {
          const obj: Record<string, unknown> = Object.create(null);
          return [obj, end + 1];
        } else if (nextChar !== '"') {
          jsonErr("Expecting property name enclosed in double quotes", end);
        }
      }
      end += 1;
      while (true) {
        const [key, e2] = scanString(end, true);
        end = e2;
        if ((cps[end] ?? "") !== ":") {
          end = skipWs(end);
          if ((cps[end] ?? "") !== ":") {
            jsonErr("Expecting ':' delimiter", end);
          }
        }
        end += 1;
        if (isWs(cps[end] ?? "")) {
          end += 1;
          if (isWs(cps[end] ?? "")) end = skipWs(end + 1);
        }
        let value: unknown;
        const [v, e3] = scanOnce(end);
        value = v;
        end = e3;
        pairs.push([key, value]);
        nextChar = cps[end] ?? "";
        if (isWs(nextChar)) {
          end = skipWs(end + 1);
          nextChar = cps[end] ?? "";
        }
        end += 1;
        if (nextChar === "}") {
          break;
        } else if (nextChar !== ",") {
          jsonErr("Expecting ',' delimiter", end - 1);
        }
        const commaIdx = end - 1;
        end = skipWs(end);
        nextChar = cps[end] ?? "";
        end += 1;
        if (nextChar !== '"') {
          if (nextChar === "}") {
            jsonErr("Illegal trailing comma before end of object", commaIdx);
          }
          jsonErr("Expecting property name enclosed in double quotes", end - 1);
        }
      }
      const obj: Record<string, unknown> = Object.create(null);
      for (const [k, v] of pairs) obj[k] = v;
      return [obj, end];
    }
    if (ch === "[") {
      let end = idx + 1;
      const values: unknown[] = [];
      let nextChar = cps[end] ?? "";
      if (isWs(nextChar)) {
        end = skipWs(end + 1);
        nextChar = cps[end] ?? "";
      }
      if (nextChar === "]") return [values, end + 1];
      while (true) {
        const [v, e2] = scanOnce(end);
        end = e2;
        values.push(v);
        nextChar = cps[end] ?? "";
        if (isWs(nextChar)) {
          end = skipWs(end + 1);
          nextChar = cps[end] ?? "";
        }
        end += 1;
        if (nextChar === "]") break;
        if (nextChar !== ",") jsonErr("Expecting ',' delimiter", end - 1);
        const commaIdx = end - 1;
        if (isWs(cps[end] ?? "")) {
          end += 1;
          if (isWs(cps[end] ?? "")) end = skipWs(end + 1);
        }
        nextChar = cps[end] ?? "";
        if (nextChar === "]") {
          jsonErr("Illegal trailing comma before end of array", commaIdx);
        }
      }
      return [values, end];
    }
    if (ch === "n" && cps.slice(idx, idx + 4).join("") === "null") {
      return [null, idx + 4];
    }
    if (ch === "t" && cps.slice(idx, idx + 4).join("") === "true") {
      return [true, idx + 4];
    }
    if (ch === "f" && cps.slice(idx, idx + 5).join("") === "false") {
      return [false, idx + 5];
    }
    if (ch === "N" && cps.slice(idx, idx + 3).join("") === "NaN") {
      return [new PyFloat(NaN), idx + 3];
    }
    if (ch === "I" && cps.slice(idx, idx + 8).join("") === "Infinity") {
      return [new PyFloat(Infinity), idx + 8];
    }
    if (ch === "-" && cps.slice(idx, idx + 9).join("") === "-Infinity") {
      return [new PyFloat(-Infinity), idx + 9];
    }
    const num = scanNumber(idx);
    if (num) return num;
    jsonErr("Expecting value", idx);
    throw new Error("unreachable");
  };
  let end = skipWs(0);
  const [value, end2] = scanOnce(end);
  end = skipWs(end2);
  if (end !== n) jsonErr("Extra data", end);
  return value;
}

function _jsonErr(msg: string, cps: string[], pos: number): PyJsonError {
  let lineno = 1;
  let lastNl = -1;
  for (let i = 0; i < pos && i < cps.length; i++) {
    if (cps[i] === "\n") {
      lineno++;
      lastNl = i;
    }
  }
  const colno = pos - lastNl;
  return new PyJsonError(
    `${msg}: line ${lineno} column ${colno} (char ${pos})`,
  );
}

// ---- XML parsing (ElementTree-compatible subset, expat error messages) ------

interface XmlElement {
  tag: string;
  attrib: Record<string, string>;
  text: string;
  children: XmlElement[];
  tail: string;
}

class XmlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
export const ALLOWED_SVG_ELEMENTS = new Set([
  "svg", "g", "polygon", "polyline", "path", "line", "rect", "circle",
  "ellipse", "title", "desc",
]);
export const ALLOWED_SVG_ATTRS = new Set([
  "class", "points", "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy",
  "r", "rx", "ry", "width", "height", "viewBox", "role", "aria-label",
  "transform", "fill", "stroke", "stroke-width", "opacity", "style",
]);

function _xmlNameStart(ch: string): boolean {
  if (!ch) return false;
  const cp = ch.codePointAt(0)!;
  if (
    ch === ":" || ch === "_" ||
    (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) ||
    (cp >= 0xc0 && cp <= 0xd6) || (cp >= 0xd8 && cp <= 0xf6) ||
    (cp >= 0xf8 && cp <= 0x2ff) || (cp >= 0x370 && cp <= 0x37d) ||
    (cp >= 0x37f && cp <= 0x1fff) || (cp >= 0x200c && cp <= 0x200d) ||
    (cp >= 0x2070 && cp <= 0x218f) || (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) || (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0xeffff)
  ) {
    return true;
  }
  return false;
}

function _xmlNameChar(ch: string): boolean {
  if (!ch) return false;
  if (_xmlNameStart(ch)) return true;
  const cp = ch.codePointAt(0)!;
  return (
    ch === "-" || ch === "." ||
    (cp >= 0x30 && cp <= 0x39) || cp === 0xb7 ||
    (cp >= 0x300 && cp <= 0x36f) || cp === 0x203f || cp === 0x2040
  );
}

function _validXmlChar(cp: number): boolean {
  return (
    cp === 0x9 || cp === 0xa || cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function _parseXml(src: string): XmlElement {
  const cps = Array.from(src);
  const n = cps.length;
  const lineCol = (pos: number): [number, number] => {
    let line = 1;
    let col = 0;
    let i = 0;
    const p = Math.min(pos, n);
    while (i < p) {
      const ch = cps[i];
      if (ch === "\r") {
        if (cps[i + 1] === "\n" && i + 1 < p) i += 2;
        else i++;
        line++;
        col = 0;
      } else if (ch === "\n") {
        i++;
        line++;
        col = 0;
      } else {
        i++;
        col++;
      }
    }
    return [line, col];
  };
  const perr = (msg: string, pos: number): never => {
    const [l, c] = lineCol(pos);
    throw new XmlParseError(`${msg}: line ${l}, column ${c}`);
  };
  const at = (i: number): string => (i < n ? cps[i] : "");
  const startsWith = (i: number, s: string): boolean => {
    const a = Array.from(s);
    for (let k = 0; k < a.length; k++) {
      if (cps[i + k] !== a[k]) return false;
    }
    return true;
  };
  const readName = (i: number): [string, number] | null => {
    if (i >= n || !_xmlNameStart(cps[i])) return null;
    let j = i + 1;
    while (j < n && _xmlNameChar(cps[j])) j++;
    return [cps.slice(i, j).join(""), j];
  };
  const normalizeNewlines = (s: string): string =>
    s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const decodeRef = (
    ampPos: number,
    text: string,
    inAttr: boolean,
    attrTagStart: number,
  ): { ch: string; next: number } => {
    if (text.startsWith("#x") || text.startsWith("#X")) {
      let j = 2;
      while (j < text.length && /[0-9a-fA-F]/.test(text[j])) j++;
      if (j === 2 || text[j] !== ";") {
        perr("not well-formed (invalid token)", ampPos + 1 + j);
      }
      const cp = parseInt(text.slice(2, j), 16);
      if (!_validXmlChar(cp)) {
        perr("reference to invalid character number", ampPos);
      }
      return { ch: String.fromCodePoint(cp), next: j + 1 };
    }
    if (text.startsWith("#")) {
      let j = 1;
      while (j < text.length && /[0-9]/.test(text[j])) j++;
      if (j === 1 || text[j] !== ";") {
        perr("not well-formed (invalid token)", ampPos + 1 + j);
      }
      const cp = parseInt(text.slice(1, j), 10);
      if (!_validXmlChar(cp)) {
        perr("reference to invalid character number", ampPos);
      }
      return { ch: String.fromCodePoint(cp), next: j + 1 };
    }
    let j = 0;
    while (j < text.length && _xmlNameChar(text[j])) j++;
    if (j === 0) {
      perr("not well-formed (invalid token)", ampPos + 1);
    }
    if (text[j] !== ";") {
      perr("not well-formed (invalid token)", ampPos + 1 + j);
    }
    const name = text.slice(0, j);
    const named: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      apos: "'",
      quot: '"',
    };
    if (!Object.prototype.hasOwnProperty.call(named, name)) {
      if (inAttr) perr("undefined entity", attrTagStart);
      perr("undefined entity", ampPos);
    }
    return { ch: named[name], next: j + 1 };
  };
  interface RawAttr {
    name: string;
    value: string;
    namePos: number;
  }
  const validateQName = (name: string, start: number, ltPos: number): void => {
    const first = name.indexOf(":");
    if (first === 0) perr("not well-formed (invalid token)", start);
    if (first > 0) {
      const last = name.lastIndexOf(":");
      if (last !== first) {
        // Expat reports at the second colon.
        let idx = 0;
        for (let k = 0; k <= last; k++) {
          if (name[k] === ":") {
            if (idx === 1) perr("not well-formed (invalid token)", start + k);
            idx++;
          }
        }
      }
      if (first === name.length - 1) {
        perr("not well-formed (invalid token)", start + first);
      }
    }
    void ltPos;
  };
  const parseTag = (
    ltPos: number,
  ): { name: string; attrs: RawAttr[]; selfClose: boolean; next: number } => {
    let i = ltPos + 1;
    const nm = readName(i);
    if (!nm) perr("not well-formed (invalid token)", i);
    const name = nm![0];
    validateQName(name, i, ltPos);
    i = nm![1];
    const attrs: RawAttr[] = [];
    const rawSeen = new Set<string>();
    while (true) {
      const wsStart = i;
      while (i < n && /[ \t\r\n]/.test(at(i))) i++;
      if (i >= n) perr("unclosed token", ltPos);
      if (startsWith(i, "/>")) {
        return { name, attrs, selfClose: true, next: i + 2 };
      }
      if (at(i) === "/") {
        if (i + 1 >= n) perr("unclosed token", ltPos);
        perr("not well-formed (invalid token)", i + 1);
      }
      if (at(i) === ">") {
        return { name, attrs, selfClose: false, next: i + 1 };
      }
      if (i === wsStart) {
        perr("not well-formed (invalid token)", i);
      }
      const an = readName(i);
      if (!an) perr("not well-formed (invalid token)", i);
      validateQName(an![0], i, ltPos);
      if (rawSeen.has(an![0])) {
        perr("duplicate attribute", i);
      }
      rawSeen.add(an![0]);
      const namePos = i;
      i = an![1];
      while (i < n && /[ \t\r\n]/.test(at(i))) i++;
      if (at(i) !== "=") perr("not well-formed (invalid token)", i);
      i++;
      while (i < n && /[ \t\r\n]/.test(at(i))) i++;
      const q = at(i);
      if (q !== '"' && q !== "'") {
        perr("not well-formed (invalid token)", i);
      }
      i++;
      const valParts: string[] = [];
      let litParts: string[] = [];
      const flushLiteral = (): void => {
        if (litParts.length === 0) return;
        const lit = normalizeNewlines(litParts.join("")).replace(/[\t\n]/g, " ");
        valParts.push(lit);
        litParts = [];
      };
      while (true) {
        if (i >= n) perr("unclosed token", ltPos);
        const ch = cps[i];
        if (ch === q) {
          i++;
          break;
        }
        if (ch === "<") {
          perr("not well-formed (invalid token)", i);
        }
        if (ch === "&") {
          flushLiteral();
          const rest = cps.slice(i + 1, i + 200).join("");
          const ref = decodeRef(i, rest, true, ltPos);
          valParts.push(ref.ch);
          i = i + 1 + ref.next;
          continue;
        }
        if (!_validXmlChar(ch.codePointAt(0)!)) {
          perr("not well-formed (invalid token)", i);
        }
        if (ch === "\r" || ch === "\n" || ch === "\t") {
          litParts.push(ch);
          i++;
          continue;
        }
        litParts.push(ch);
        i++;
      }
      flushLiteral();
      attrs.push({ name: an![0], value: valParts.join(""), namePos });
    }
  };
  const XML_NS = "http://www.w3.org/XML/1998/namespace";
  const resolveTagName = (
    rawTag: string,
    tagStart: number,
    scope: Map<string, string>,
  ): string => {
    const colon = rawTag.indexOf(":");
    if (colon >= 0) {
      const prefix = rawTag.slice(0, colon);
      const local = rawTag.slice(colon + 1);
      if (!scope.has(prefix)) perr("unbound prefix", tagStart);
      const uri = scope.get(prefix)!;
      return uri ? `{${uri}}${local}` : local;
    }
    const def = scope.get("") || "";
    return def ? `{${def}}${rawTag}` : rawTag;
  };
  const resolveAttrName = (
    rawAttr: string,
    tagStart: number,
    scope: Map<string, string>,
  ): string => {
    const colon = rawAttr.indexOf(":");
    if (colon >= 0) {
      const prefix = rawAttr.slice(0, colon);
      const local = rawAttr.slice(colon + 1);
      if (!scope.has(prefix)) perr("unbound prefix", tagStart);
      const uri = scope.get(prefix)!;
      return uri ? `{${uri}}${local}` : local;
    }
    return rawAttr;
  };
  const findPiEnd = (ltPos: number): number => {
    for (let j = ltPos + 2; j + 1 < n; j++) {
      if (cps[j] === "?" && cps[j + 1] === ">") return j;
    }
    return -1;
  };
  const isXmlDecl = (i: number): boolean => {
    if (!startsWith(i, "<?xml")) return false;
    const nx = at(i + 5);
    return nx === " " || nx === "\t" || nx === "\r" || nx === "\n" || nx === "?";
  };

  let i = 0;
  if (cps[0] === "\ufeff") i = 1;
  let root: XmlElement | null = null;
  let current: XmlElement | null = null;
  let lastChildOfCurrent: XmlElement | null = null;
  const stack: Array<{ el: XmlElement; rawName: string; scope: Map<string, string> }> = [];
  const appendText = (txt: string): void => {
    if (!txt || !current) return;
    if (lastChildOfCurrent) lastChildOfCurrent.tail += txt;
    else current.text += txt;
  };
  const openTag = (ltPos: number): void => {
    const tag = parseTag(ltPos);
    const parentScope = stack.length
      ? stack[stack.length - 1].scope
      : new Map<string, string>([["xml", XML_NS]]);
    let scope = parentScope;
    let copied = false;
    const ensureScope = (): Map<string, string> => {
      if (!copied) {
        scope = new Map(parentScope);
        copied = true;
      }
      return scope;
    };
    for (const a of tag.attrs) {
      if (a.name === "xmlns") {
        ensureScope().set("", a.value);
      } else if (a.name.startsWith("xmlns:")) {
        const prefix = a.name.slice(6);
        if (prefix === "xml" && a.value !== XML_NS) {
          perr(
            "reserved prefix (xml) must not be undeclared or bound to another namespace name",
            ltPos,
          );
        }
        if (prefix === "xmlns") {
          perr("reserved prefix (xmlns) must not be declared or undeclared", ltPos);
        }
        if (!prefix) perr("not well-formed (invalid token)", a.namePos);
        ensureScope().set(prefix, a.value);
      }
    }
    const tagName = resolveTagName(tag.name, ltPos, scope);
    const attrib: Record<string, string> = Object.create(null);
    for (const a of tag.attrs) {
      if (a.name === "xmlns" || a.name.startsWith("xmlns:")) continue;
      const expanded = resolveAttrName(a.name, ltPos, scope);
      if (Object.prototype.hasOwnProperty.call(attrib, expanded)) {
        perr("duplicate attribute", ltPos);
      }
      attrib[expanded] = a.value;
    }
    const el: XmlElement = { tag: tagName, attrib, text: "", children: [], tail: "" };
    if (current) {
      current.children.push(el);
      lastChildOfCurrent = el;
    } else {
      root = el;
    }
    if (!tag.selfClose) {
      stack.push({ el, rawName: tag.name, scope });
      current = el;
      lastChildOfCurrent = null;
    }
    i = tag.next;
  };

  // Prolog: optional XML declaration at offset 0, then misc and root tag.
  if (isXmlDecl(i)) {
    const pend = findPiEnd(i);
    if (pend < 0) perr("unclosed token", i);
    i = pend + 2;
  }
  while (true) {
    while (i < n && /[ \t\r\n]/.test(at(i))) i++;
    if (i >= n) perr("no element found", n);
    if (startsWith(i, "<?")) {
      if (isXmlDecl(i)) {
        perr("XML or text declaration not at start of entity", i);
      }
      const pend = findPiEnd(i);
      if (pend < 0) perr("unclosed token", i);
      i = pend + 2;
      continue;
    }
    if (at(i) === "<") {
      if (i + 1 >= n) perr("unclosed token", i);
      const nx = at(i + 1);
      if (nx === "/") perr("not well-formed (invalid token)", i + 1);
      if (nx === "!") perr("not well-formed (invalid token)", i + 1);
      if (_xmlNameStart(nx)) {
        openTag(i);
        break;
      }
      perr("not well-formed (invalid token)", i + 1);
    }
    let lt = -1;
    for (let j = i + 1; j < n; j++) {
      if (cps[j] === "<") {
        lt = j;
        break;
      }
    }
    if (lt >= 0) perr("not well-formed (invalid token)", lt);
    perr("syntax error", i);
  }

  while (i < n) {
    if (stack.length === 0) {
      while (i < n && /[ \t\r\n]/.test(at(i))) i++;
      if (i >= n) break;
      if (startsWith(i, "<?")) {
        if (isXmlDecl(i)) {
          perr("XML or text declaration not at start of entity", i);
        }
        const pend = findPiEnd(i);
        if (pend < 0) perr("unclosed token", i);
        i = pend + 2;
        continue;
      }
      if (at(i) === "&") {
        perr("not well-formed (invalid token)", i);
      }
      if (at(i) === "<") {
        if (i + 1 >= n) perr("unclosed token", i);
        const nx = at(i + 1);
        if (nx === "/") perr("not well-formed (invalid token)", i + 1);
        if (nx === "!") {
          // Comments/CDATA/DOCTYPE are rejected before parsing by the caller.
          perr("not well-formed (invalid token)", i + 1);
        }
        if (_xmlNameStart(nx)) perr("junk after document element", i);
        perr("not well-formed (invalid token)", i + 1);
      }
      perr("junk after document element", i);
    }
    const ch = at(i);
    if (ch === "<") {
      if (i + 1 >= n) perr("unclosed token", i);
      if (at(i + 1) === "?") {
        if (isXmlDecl(i)) {
          perr("XML or text declaration not at start of entity", i);
        }
        const pend = findPiEnd(i);
        if (pend < 0) perr("unclosed token", i);
        i = pend + 2;
        continue;
      }
      if (at(i + 1) === "/") {
        const nameStart = i + 2;
        const nm = readName(nameStart);
        if (!nm) {
          if (nameStart >= n) perr("unclosed token", i);
          perr("not well-formed (invalid token)", nameStart);
        }
        let j = nm![1];
        while (j < n && /[ \t\r\n]/.test(at(j))) j++;
        if (j >= n) perr("unclosed token", i);
        if (at(j) !== ">") perr("not well-formed (invalid token)", j);
        const top = stack[stack.length - 1];
        if (top.rawName !== nm![0]) perr("mismatched tag", nameStart);
        stack.pop();
        current = stack.length ? stack[stack.length - 1].el : null;
        if (current) {
          lastChildOfCurrent =
            current.children[current.children.length - 1] || null;
        }
        i = j + 1;
        continue;
      }
      if (at(i + 1) === "!") {
        perr("not well-formed (invalid token)", i + 1);
      }
      if (!_xmlNameStart(at(i + 1))) {
        perr("not well-formed (invalid token)", i + 1);
      }
      openTag(i);
      continue;
    }
    if (ch === "&") {
      const rest = cps.slice(i + 1, i + 200).join("");
      const ref = decodeRef(i, rest, false, i);
      appendText(ref.ch);
      i = i + 1 + ref.next;
      continue;
    }
    if (ch === "]" && startsWith(i, "]]>")) {
      perr("not well-formed (invalid token)", i + 2);
    }
    const start = i;
    while (
      i < n &&
      at(i) !== "<" &&
      at(i) !== "&" &&
      !(at(i) === "]" && startsWith(i, "]]>"))
    ) {
      if (!_validXmlChar(cps[i].codePointAt(0)!)) {
        perr("not well-formed (invalid token)", i);
      }
      i++;
    }
    appendText(normalizeNewlines(cps.slice(start, i).join("")));
  }
  if (stack.length > 0) perr("no element found", n);
  if (!root) perr("no element found", n);
  return root!;
}

// ---- SVG validation (matches Python ElementTree/XML messages) -------------

export function _strip_svg_ns(tag: string, iconId: string): string {
  if (tag.startsWith("{")) {
    const idx = tag.indexOf("}");
    const ns = tag.slice(1, idx);
    const local = tag.slice(idx + 1);
    if (ns !== SVG_NS) {
      throw new ChangelogError(
        `changelog.icons: icon ${_pyRepr(iconId)} has disallowed namespace ${_pyRepr(ns)} on <${local}>`,
      );
    }
    return local;
  }
  return tag;
}

function _isStyleName(s: string): boolean {
  const cps = Array.from(s);
  if (cps.length < 3 || cps[0] !== "-" || cps[1] !== "-") return false;
  for (let i = 2; i < cps.length; i++) {
    const ch = cps[i];
    const cp = ch.codePointAt(0)!;
    if (
      !(
        (cp >= 0x30 && cp <= 0x39) ||
        (cp >= 0x41 && cp <= 0x5a) ||
        (cp >= 0x61 && cp <= 0x7a) ||
        ch === "-" ||
        cp === 0x130 || cp === 0x131 || cp === 0x17f || cp === 0x212a
      )
    ) {
      return false;
    }
  }
  return true;
}

function _isStyleVal(s: string): boolean {
  const cps = Array.from(s);
  if (cps.length === 0) return false;
  for (const ch of cps) {
    const cp = ch.codePointAt(0)!;
    if (
      !(
        (cp >= 0x30 && cp <= 0x39) ||
        (cp >= 0x41 && cp <= 0x5a) ||
        (cp >= 0x61 && cp <= 0x7a) ||
        ch === "-" || ch === "." || ch === " " || ch === "%" ||
        cp === 0x130 || cp === 0x131 || cp === 0x17f || cp === 0x212a
      )
    ) {
      return false;
    }
  }
  return true;
}

export function _validate_svg_style(value: string, iconId: string, tag: string): string {
  const raw = _pyStrip(value);
  if (!raw) {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} has empty style attribute on <${tag}>`,
    );
  }
  let parts = raw.split(";");
  if (parts.length > 0 && !_pyStrip(parts[parts.length - 1])) {
    parts = parts.slice(0, -1);
  }
  if (parts.length === 0) {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} has empty style attribute on <${tag}>`,
    );
  }
  const cleaned: string[] = [];
  for (const part of parts) {
    const decl = _pyStrip(part);
    if (!decl.includes(":")) {
      throw new ChangelogError(
        `changelog.icons: icon ${_pyRepr(iconId)} has disallowed style declaration ${_pyRepr(decl)} on <${tag}>`,
      );
    }
    const colon = decl.indexOf(":");
    const prop = _pyStrip(decl.slice(0, colon));
    const val = _pyStrip(decl.slice(colon + 1));
    if (!_isStyleName(prop) || !_isStyleVal(val)) {
      throw new ChangelogError(
        `changelog.icons: icon ${_pyRepr(iconId)} has disallowed style declaration ${_pyRepr(decl)} on <${tag}>`,
      );
    }
    cleaned.push(`${prop}:${val}`);
  }
  return cleaned.join(";");
}

export function _serialize_svg_element(el: XmlElement, iconId: string): string {
  const local = _strip_svg_ns(el.tag, iconId);
  if (!ALLOWED_SVG_ELEMENTS.has(local)) {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} has disallowed element <${local}>`,
    );
  }
  let attrsStr = "";
  for (const [attrName, attrVal] of Object.entries(el.attrib)) {
    if (!ALLOWED_SVG_ATTRS.has(attrName)) {
      throw new ChangelogError(
        `changelog.icons: icon ${_pyRepr(iconId)} has disallowed attribute ${_pyRepr(attrName)} on <${local}>`,
      );
    }
    const val =
      attrName === "style" ? _validate_svg_style(attrVal, iconId, local) : attrVal;
    attrsStr += ` ${attrName}="${_esc(val)}"`;
  }
  const inner: string[] = [];
  if (el.text) inner.push(_esc(el.text));
  for (const child of el.children) {
    inner.push(_serialize_svg_element(child, iconId));
    if (child.tail) inner.push(_esc(child.tail));
  }
  if (inner.length === 0) return `<${local}${attrsStr}/>`;
  return `<${local}${attrsStr}>${inner.join("")}</${local}>`;
}

export function _validate_svg(raw: unknown, iconId: string): string {
  if (typeof raw !== "string") {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} must be an SVG string`,
    );
  }
  const cleaned = _pyStrip(raw);
  if (cleaned.includes("<!")) {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} contains disallowed '<!' construct`,
    );
  }
  let root: XmlElement;
  try {
    root = _parseXml(cleaned);
  } catch (exc) {
    if (exc instanceof XmlParseError) {
      throw new ChangelogError(
        `changelog.icons: icon ${_pyRepr(iconId)} is not valid XML: ${exc.message}`,
      );
    }
    throw exc;
  }
  const rootLocal = _strip_svg_ns(root.tag, iconId);
  if (rootLocal !== "svg") {
    throw new ChangelogError(
      `changelog.icons: icon ${_pyRepr(iconId)} root element must be 'svg', got <${rootLocal}>`,
    );
  }
  return _serialize_svg_element(root, iconId);
}

function _load_icons(
  iconsCfg: { file: string; css: string } | null,
  entries: CleanEntry[],
  baseDir: string | null,
): [Record<string, string>, string | null] {
  if (iconsCfg === null) {
    for (const entry of entries) {
      if (entry.icon !== null) {
        throw new ChangelogError(
          `changelog.entries[${entry.id}]: icon ${_pyRepr(entry.icon)} requires top-level 'icons'`,
        );
      }
    }
    return [{}, null];
  }
  let filePath: string;
  let cssPath: string;
  try {
    const [, fp] = _resolve_local_file(iconsCfg.file, baseDir, [".json"], "changelog.icons.file");
    const [, cp] = _resolve_local_file(iconsCfg.css, baseDir, [".css"], "changelog.icons.css");
    filePath = fp;
    cssPath = cp;
  } catch (exc) {
    if (exc instanceof NewsletterError) {
      throw new ChangelogError(exc.message);
    }
    throw exc;
  }
  let rawIcons: unknown;
  let cssText: string;
  try {
    rawIcons = _jsonDecode(pyReadText(filePath));
    cssText = pyReadText(cssPath);
  } catch (exc) {
    if (
      exc instanceof PyJsonError ||
      exc instanceof PyUnicodeDecodeError ||
      exc instanceof PyFileError
    ) {
      throw new ChangelogError(
        `changelog.icons: failed to read icon assets: ${exc.message}`,
      );
    }
    throw exc;
  }
  if (!_isPyDict(rawIcons)) {
    throw new ChangelogError(
      "changelog.icons.file: must be a JSON object mapping icon ids to SVG strings",
    );
  }
  const validated: Record<string, string> = {};
  for (const entry of entries) {
    const iconId = entry.icon;
    if (iconId === null || Object.prototype.hasOwnProperty.call(validated, iconId)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(rawIcons, iconId)) {
      throw new ChangelogError(
        `changelog.entries[${entry.id}]: unknown icon ${_pyRepr(iconId)}`,
      );
    }
    validated[iconId] = _validate_svg(rawIcons[iconId], iconId);
  }
  return [validated, cssText];
}

// ---- validation ------------------------------------------------------------

export function _validate_iso_date(value: unknown, where: string, key: string): string {
  const nd = "\\p{Nd}";
  const dateRe = new RegExp(`^${nd}{4}-${nd}{2}-${nd}{2}$`, "u");
  if (typeof value !== "string" || !dateRe.test(_pyStrip(value))) {
    throw new ChangelogError(`${where}: '${key}' must be a YYYY-MM-DD date`);
  }
  const clean = _pyStrip(value);
  // Python date.fromisoformat accepts only ASCII digits; regex allowed Unicode Nd.
  const ascii = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(clean);
  if (!ascii) {
    throw new ChangelogError(
      `${where}: invalid calendar date ${_pyRepr(clean)} for '${key}'`,
    );
  }
  const year = parseInt(ascii[1], 10);
  const month = parseInt(ascii[2], 10);
  const day = parseInt(ascii[3], 10);
  if (!_validYmd(year, month, day)) {
    throw new ChangelogError(
      `${where}: invalid calendar date ${_pyRepr(clean)} for '${key}'`,
    );
  }
  return clean;
}

function _validYmd(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const days = [31, (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

export function _month_heading(ym: string): string {
  const parts = ym.split("-");
  const year = parts[0];
  const month = parts[1];
  return `${MONTH_NAMES[parseInt(month, 10) - 1]} ${year}`;
}

export function _neutralize_mentions(text: string): string {
  let out = text.replace(
    /@(channel|here|everyone)/gi,
    (_m, g1: string) => `@\u200b${g1}`,
  );
  out = out.split("<!" ).join("<\u200b!");
  return out;
}

export function _sanitize_slack_text(text: string): string {
  const collapsed = text.replace(WHITESPACE_RE, " ");
  return _neutralize_mentions(_pyStrip(collapsed));
}

export function _validate_emoji(value: unknown, where: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new ChangelogError(`${where}: 'emoji' must be a string`);
  }
  const cps = Array.from(value);
  if (!(cps.length >= 1 && cps.length <= 8)) {
    throw new ChangelogError(`${where}: 'emoji' must be 1 to 8 code points`);
  }
  for (const ch of cps) {
    if (
      _cpIsSpace(ch) ||
      (_isAscii(ch) && _isAsciiAlnum(ch)) ||
      EMOJI_FORBIDDEN_CHARS.has(ch)
    ) {
      throw new ChangelogError(
        `${where}: 'emoji' contains disallowed character ${_pyRepr(ch)}`,
      );
    }
  }
  return value;
}

function _isAscii(ch: string): boolean {
  return ch.codePointAt(0)! < 0x80;
}

export function _validate_slack_bounded_str(
  value: unknown,
  where: string,
  key: string,
  maxLen: number,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new ChangelogError(`${where}: '${key}' must be a string`);
  }
  const sanitized = _sanitize_slack_text(value);
  if (!sanitized) {
    throw new ChangelogError(`${where}: '${key}' must not be empty`);
  }
  if (_cpLen(sanitized) > maxLen) {
    throw new ChangelogError(
      `${where}: '${key}' exceeds ${maxLen} chars (${_cpLen(sanitized)})`,
    );
  }
  return sanitized;
}

interface CleanEntry {
  id: string;
  date: string;
  title: string;
  summary: string;
  kind: string;
  tag: string | null;
  url: string;
  ui_url: string | null;
  icon: string | null;
  emoji: string | null;
  hook: string | null;
  rank: number | bigint | null;
  sources: SourceEntry[];
}

interface CleanChangelog {
  publication: string;
  brand: string;
  brand_explicit: boolean;
  palette: BrandPalette;
  updated: string;
  feedback_url: string | null;
  feedback_label: string | null;
  slack_ask: string | null;
  icons: { file: string; css: string } | null;
  entries: CleanEntry[];
}

export function _validate_data(data: unknown): CleanChangelog {
  if (!_isPyDict(data)) {
    throw new ChangelogError("changelog: input root must be a JSON object");
  }
  let publication: string;
  let brandName: string;
  let palette: BrandPalette;
  let feedbackUrl: string | null;
  let feedbackLabel: string | null;
  try {
    publication = _req_str(data, "publication", "changelog");
    const brandRaw = _opt_str(data, "brand", "changelog") || "ops-orange";
    [brandName, palette] = resolve_brand(brandRaw);
    feedbackUrl = _opt_url(data, "feedback_url", "changelog");
    feedbackLabel = _opt_str(data, "feedback_label", "changelog");
  } catch (exc) {
    if (exc instanceof NewsletterError) throw new ChangelogError(exc.message);
    throw exc;
  }
  const slackAsk = _validate_slack_bounded_str(
    data["slack_ask"],
    "changelog",
    "slack_ask",
    SLACK_ASK_MAX_LEN,
  );
  const updatedRaw = data["updated"];
  const updated =
    updatedRaw !== undefined && updatedRaw !== null
      ? _validate_iso_date(updatedRaw, "changelog", "updated")
      : null;

  const iconsRaw = data["icons"];
  let iconsCfg: { file: string; css: string } | null = null;
  if (iconsRaw !== undefined && iconsRaw !== null) {
    if (!_isPyDict(iconsRaw)) {
      throw new ChangelogError("changelog: 'icons' must be a JSON object");
    }
    try {
      iconsCfg = {
        file: _req_str(iconsRaw, "file", "changelog.icons"),
        css: _req_str(iconsRaw, "css", "changelog.icons"),
      };
    } catch (exc) {
      if (exc instanceof NewsletterError) throw new ChangelogError(exc.message);
      throw exc;
    }
  }

  const rawEntries = data["entries"];
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new ChangelogError("changelog: 'entries' must be a non-empty list");
  }
  const entries: CleanEntry[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawEntries.length; i++) {
    const raw = rawEntries[i];
    const where = `changelog.entries[${i}]`;
    if (!_isPyDict(raw)) {
      throw new ChangelogError(`${where}: entry must be a JSON object`);
    }
    let entryId: string;
    let title: string;
    let summary: string;
    let kind: string;
    let tag: string | null;
    let url: string;
    let uiUrl: string | null;
    let icon: string | null;
    let sources: SourceEntry[];
    try {
      entryId = _req_str(raw, "id", where);
      title = _req_str(raw, "title", where);
      summary = _req_str(raw, "summary", where);
      kind = _req_str(raw, "kind", where);
      tag = _opt_str(raw, "tag", where);
      url = _req_url(raw, "url", where);
      uiUrl = _opt_url(raw, "ui_url", where);
      icon = _opt_str(raw, "icon", where);
      sources = _validate_sources(raw["sources"], where);
    } catch (exc) {
      if (exc instanceof NewsletterError) throw new ChangelogError(exc.message);
      throw exc;
    }
    const emoji = _validate_emoji(raw["emoji"], where);
    const hook = _validate_slack_bounded_str(
      raw["hook"],
      where,
      "hook",
      SLACK_HOOK_MAX_LEN,
    );
    const rankRaw = raw["rank"];
    let rank: number | bigint | null = null;
    if (rankRaw !== undefined && rankRaw !== null) {
      const isInt =
        typeof rankRaw === "bigint" ||
        (typeof rankRaw === "number" && Number.isInteger(rankRaw));
      if (typeof rankRaw === "boolean" || !isInt) {
        throw new ChangelogError(
          `${where}: 'rank' must be an integer >= 1, got ${_pyRepr(rankRaw)}`,
        );
      }
      const tooSmall =
        typeof rankRaw === "bigint" ? rankRaw < 1n : rankRaw < 1;
      if (tooSmall) {
        throw new ChangelogError(
          `${where}: 'rank' must be an integer >= 1, got ${_pyRepr(rankRaw)}`,
        );
      }
      rank = rankRaw;
    }
    if (seenIds.has(entryId)) {
      throw new ChangelogError(
        `${where}: duplicate entry id ${_pyRepr(entryId)}`,
      );
    }
    seenIds.add(entryId);
    const dateIso = _validate_iso_date(raw["date"], where, "date");
    if (!VALID_KINDS.includes(kind)) {
      throw new ChangelogError(
        `${where}: 'kind' must be one of ${VALID_KINDS.join(", ")}, got ${_pyRepr(kind)}`,
      );
    }
    entries.push({
      id: entryId,
      date: dateIso,
      title,
      summary,
      kind,
      tag,
      url,
      ui_url: uiUrl,
      icon,
      emoji,
      hook,
      rank,
      sources,
    });
  }
  entries.sort((a, b) =>
    _pyStrLess(b.date, a.date) ? -1 : _pyStrLess(a.date, b.date) ? 1 : 0,
  );
  const effectiveUpdated = updated || entries[0].date;
  const brandRawVal = data["brand"];
  return {
    publication,
    brand: brandName,
    brand_explicit: brandRawVal !== undefined && brandRawVal !== null,
    palette,
    updated: effectiveUpdated,
    feedback_url: feedbackUrl,
    feedback_label: feedbackLabel,
    slack_ask: slackAsk,
    icons: iconsCfg,
    entries,
  };
}

// ---- render ----------------------------------------------------------------

export function render(data: unknown, baseDir: string | null = null): string {
  const clean = _validate_data(data);
  const [iconMap, sceneCss] = _load_icons(clean.icons, clean.entries, baseDir);
  const palette = clean.palette;
  const sig_l = palette.light.signal;
  const ink_l = palette.light.ink;
  const on_l = palette.light.on;
  const sig_d = palette.dark.signal;
  const ink_d = palette.dark.ink;
  const on_d = palette.dark.on;

  const pub = _esc(clean.publication);
  const updatedIso = _esc(clean.updated);
  const updatedHuman = _esc(_format_date(clean.updated));
  const total = clean.entries.length;
  const mastheadIco = _svg_icon("activity", "ico-masthead");

  const groups: Array<[string, CleanEntry[]]> = [];
  for (const entry of clean.entries) {
    const ym = Array.from(entry.date).slice(0, 7).join("");
    if (groups.length === 0 || groups[groups.length - 1][0] !== ym) {
      groups.push([ym, [entry]]);
    } else {
      groups[groups.length - 1][1].push(entry);
    }
  }

  const monthSections: string[] = [];
  for (const [ym, items] of groups) {
    const heading = _esc(_month_heading(ym));
    const countLbl = `${items.length} ${items.length === 1 ? "entry" : "entries"}`;
    const rows: string[] = [];
    for (const item of items) {
      const badge = KIND_BADGE[item.kind];
      const sym = badge[0];
      const kindCls = badge[1];
      const kindHtml = `<span class="pill ${kindCls}">${sym} ${_esc(item.kind)}</span>`;
      const tagHtml = item.tag
        ? `<span class="tag-pill">${_esc(item.tag)}</span>`
        : "";
      let sourcesHtml = "";
      const sourceLinks = item.sources.map(
        (s) =>
          `<a href="${_esc(s.url)}" target="_blank" rel="noopener">${_esc(s.label)}</a>`,
      );
      if (item.ui_url) {
        sourceLinks.push(
          `<a href="${_esc(item.ui_url)}" target="_blank" rel="noopener">Open</a>`,
        );
      }
      if (sourceLinks.length > 0) {
        const links = sourceLinks.join(" &middot; ");
        sourcesHtml = `<div class="sources"><span class="sources-lbl">Sources //</span> ${links}</div>`;
      }
      const titleHtml = `<h3 class="entry-title"><a href="${_esc(item.url)}" target="_blank" rel="noopener">${_esc(item.title)}</a></h3>`;
      let headHtml: string;
      if (item.icon) {
        headHtml = `<div class="entry-head"><div class="entry-icon">${iconMap[item.icon]}</div>${titleHtml}</div>`;
      } else {
        headHtml = titleHtml;
      }
      rows.push(`        <article class="entry" id="${_esc(item.id)}">
          <div class="entry-meta">
            <time class="entry-date" datetime="${_esc(item.date)}">${_esc(item.date)}</time>
            ${kindHtml}
            ${tagHtml}
          </div>
          ${headHtml}
          <p class="prose">${_esc(item.summary)}</p>
          ${sourcesHtml}
        </article>`);
    }
    monthSections.push(`    <section class="month" id="m-${_esc(ym)}" aria-labelledby="h-${_esc(ym)}">
      <div class="panel">
        <div class="strip">
          <h2 id="h-${_esc(ym)}" class="strip-title">${heading} <span class="strip-sep">//</span> <span class="strip-note">${_esc(ym)}</span></h2>
          <span class="strip-meta">${_esc(countLbl)}</span>
        </div>
        <div class="panel-body">
${rows.join("\n")}
        </div>
      </div>
    </section>`);
  }

  const ranked = clean.entries
    .filter((e) => e.rank !== null)
    .slice()
    .sort((a, b) => _rankCmp(a.rank!, b.rank!));
  let tryFirstHtml = "";
  if (ranked.length > 0) {
    const tryCountLbl = `${ranked.length} ${ranked.length === 1 ? "pick" : "picks"}`;
    const tryCards: string[] = [];
    for (const item of ranked) {
      const cardIconHtml = item.icon
        ? `<div class="try-icon">${iconMap[item.icon]}</div>`
        : "";
      const ctaUrl =
        item.ui_url || (item.sources.length > 0 ? item.sources[0].url : item.url);
      tryCards.push(`          <div class="try-card">
            ${cardIconHtml}
            <h3 class="try-title"><a href="${_esc(item.url)}" target="_blank" rel="noopener">${_esc(item.title)}</a></h3>
            <p class="try-summary">${_esc(item.summary)}</p>
            <a class="try-cta" href="${_esc(ctaUrl)}" target="_blank" rel="noopener">Open</a>
          </div>`);
    }
    tryFirstHtml = `    <section class="try-first" id="try-first" aria-labelledby="h-try-first">
      <div class="panel">
        <div class="strip">
          <h2 id="h-try-first" class="strip-title">Try these first</h2>
          <span class="strip-meta">${_esc(tryCountLbl)}</span>
        </div>
        <div class="try-grid">
${tryCards.join("\n")}
        </div>
      </div>
    </section>
`;
  }

  let feedbackHtml = "";
  if (clean.feedback_url) {
    const fbLabel = _esc(clean.feedback_label || "Send feedback");
    feedbackHtml =
      `<a class="inline-cta" href="${_esc(clean.feedback_url)}" ` +
      `target="_blank" rel="noopener">${fbLabel} &rarr;</a>`;
  }

  const extraCssParts: string[] = [];
  if (ranked.length > 0) {
    extraCssParts.push(
      ".try-first {\n" +
        "  margin-bottom: 20px;\n" +
        "}\n" +
        ".try-grid {\n" +
        "  display: grid;\n" +
        "  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));\n" +
        "  gap: 14px;\n" +
        "  padding: 16px 18px;\n" +
        "}\n" +
        ".try-card {\n" +
        "  display: flex;\n" +
        "  flex-direction: column;\n" +
        "  gap: 10px;\n" +
        "  padding: 14px;\n" +
        "  border: 1px dashed var(--soft);\n" +
        "  border-radius: 3px;\n" +
        "  background: var(--bg);\n" +
        "}\n" +
        ".try-icon {\n" +
        "  width: 96px;\n" +
        "  height: 96px;\n" +
        "  flex: 0 0 96px;\n" +
        "}\n" +
        ".try-icon svg {\n" +
        "  width: 100%;\n" +
        "  height: auto;\n" +
        "  display: block;\n" +
        "}\n" +
        ".try-title {\n" +
        "  margin: 0;\n" +
        "  font: 500 0.96rem/1.35 var(--mono);\n" +
        "  overflow-wrap: anywhere;\n" +
        "  word-break: break-word;\n" +
        "}\n" +
        ".try-title a {\n" +
        "  color: var(--fg);\n" +
        "  text-decoration: underline;\n" +
        "  text-decoration-color: var(--signal);\n" +
        "  text-underline-offset: 3px;\n" +
        "}\n" +
        ".try-title a:hover {\n" +
        "  color: var(--signal-ink);\n" +
        "}\n" +
        ".try-summary {\n" +
        "  margin: 0;\n" +
        "  font: 400 0.9rem/1.55 var(--sans);\n" +
        "  color: var(--muted);\n" +
        "  flex: 1 1 auto;\n" +
        "  overflow-wrap: anywhere;\n" +
        "  word-break: break-word;\n" +
        "}\n" +
        ".try-cta {\n" +
        "  align-self: flex-start;\n" +
        "  display: inline-flex;\n" +
        "  align-items: center;\n" +
        "  padding: 6px 14px;\n" +
        "  border-radius: 999px;\n" +
        "  border: 1px solid var(--fg);\n" +
        "  background: var(--fg);\n" +
        "  color: var(--bg);\n" +
        "  font: 500 0.72rem/1.3 var(--mono);\n" +
        "  text-transform: uppercase;\n" +
        "  letter-spacing: 0.08em;\n" +
        "  text-decoration: none;\n" +
        "}\n" +
        ".try-cta:hover {\n" +
        "  background: var(--signal);\n" +
        "  border-color: var(--signal);\n" +
        "  color: var(--on-signal);\n" +
        "}\n",
    );
  }
  if (sceneCss !== null) {
    const safeCss = sceneCss.replace(/<\/style/gi, "<\\/style");
    extraCssParts.push(
      ":root {\n" +
        "  --warn: light-dark(#8A5A00, #D29922);\n" +
        "  --crit: light-dark(#C62531, #F85149);\n" +
        "}\n" +
        ".entry-head {\n" +
        "  display: flex;\n" +
        "  align-items: center;\n" +
        "  gap: 14px;\n" +
        "  margin-bottom: 6px;\n" +
        "}\n" +
        ".entry-head .entry-title {\n" +
        "  margin: 0;\n" +
        "}\n" +
        ".entry-icon {\n" +
        "  width: 72px;\n" +
        "  height: 72px;\n" +
        "  flex: 0 0 72px;\n" +
        "}\n" +
        ".entry-icon svg {\n" +
        "  width: 100%;\n" +
        "  height: auto;\n" +
        "  display: block;\n" +
        "}\n" +
        `${safeCss}`,
    );
  }
  const iconsStyleHtml =
    extraCssParts.length > 0
      ? `\n<style>\n${extraCssParts.join("")}</style>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#EAEAE7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0D0E0F">
<title>${pub}</title>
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
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root { color-scheme: dark; }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background-color: var(--bg);
  color: var(--fg);
  font: 400 0.86rem/1.65 var(--mono);
  -webkit-font-smoothing: antialiased;
}
.dots {
  background-image: radial-gradient(var(--dot) 1px, transparent 1.6px);
  background-size: 22px 22px;
  border-bottom: 1px dashed var(--line);
}
.wrap {
  max-width: 960px;
  margin: 0 auto;
  padding: 0 20px;
}
header.hero {
  padding: 32px 0 24px;
}
.eyebrow {
  display: flex;
  align-items: center;
  gap: 8px;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  margin-bottom: 10px;
}
.led {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--signal);
  flex: 0 0 auto;
}
.ico-masthead {
  width: 24px;
  height: 24px;
  stroke: var(--signal);
  fill: none;
  stroke-width: 1.8;
  vertical-align: -4px;
  margin-right: 8px;
}
h1.title {
  margin: 0;
  font: 500 clamp(1.5rem, 4vw, 2.3rem)/1.2 var(--mono);
  letter-spacing: -0.03em;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.prompt { color: var(--signal); }
.cursor { color: var(--signal); }
.meta-row {
  margin-top: 10px;
  font: 400 0.8rem/1.5 var(--mono);
  color: var(--muted);
}
main {
  padding: 24px 0 40px;
}
.month {
  margin-bottom: 20px;
}
.panel {
  background: var(--surface);
  border: 1px dashed var(--line);
  border-radius: 3px;
  overflow: hidden;
}
.strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 18px;
  background: var(--fg);
  color: var(--bg);
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
}
.strip-title {
  margin: 0;
  font: inherit;
}
.strip-sep { opacity: 0.55; }
.strip-note { color: var(--strip-signal); }
.strip-meta { opacity: 0.8; }
.panel-body {
  padding: 6px 18px;
}
.entry {
  padding: 16px 0;
  border-bottom: 1px dashed var(--soft);
}
.entry:last-child {
  border-bottom: 0;
}
.entry-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.entry-date {
  font: 500 0.75rem/1.4 var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid currentColor;
  font: 500 0.68rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.kind-new {
  color: var(--signal-ink);
  background: color-mix(in srgb, var(--signal) 14%, transparent);
}
.kind-improved {
  color: var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, transparent);
}
.kind-fixed {
  color: var(--info);
  background: color-mix(in srgb, var(--info) 12%, transparent);
}
.tag-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px dashed var(--soft);
  color: var(--muted);
  font: 500 0.68rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.entry-title {
  margin: 0 0 6px;
  font: 500 1.02rem/1.4 var(--mono);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.entry-title a {
  color: var(--fg);
  text-decoration: underline;
  text-decoration-color: var(--signal);
  text-underline-offset: 3px;
}
.entry-title a:hover {
  color: var(--signal-ink);
}
.prose {
  margin: 0;
  font: 400 0.98rem/1.65 var(--sans);
  color: var(--fg);
  max-width: 68ch;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.sources {
  margin-top: 8px;
  font: 400 0.76rem/1.5 var(--mono);
  color: var(--muted);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.sources-lbl {
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.sources a, .inline-cta {
  color: var(--signal-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  overflow-wrap: anywhere;
  word-break: break-word;
}
footer.foot {
  border-top: 1px dashed var(--soft);
  padding: 18px 0 36px;
  font: 400 0.76rem/1.5 var(--mono);
  color: var(--muted);
}
.foot-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
@media (max-width: 600px) {
  .wrap { padding: 0 14px; }
  header.hero { padding: 22px 0 18px; }
  .strip { padding: 10px 14px; }
  .panel-body { padding: 4px 14px; }
}
</style>${iconsStyleHtml}
</head>
<body>
  <header class="hero dots">
    <div class="wrap">
      <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>Updated ${updatedIso} &middot; ${updatedHuman}</span></div>
      <h1 class="title">${mastheadIco}<span class="prompt" aria-hidden="true">&gt; </span>${pub}<span class="cursor" aria-hidden="true"> &#9608;</span></h1>
      <div class="meta-row">${total} ${total === 1 ? "entry" : "entries"}</div>
    </div>
  </header>
  <main class="wrap">
${tryFirstHtml}${monthSections.join("\n")}
  </main>
  <footer class="foot">
    <div class="wrap foot-row">
      <span>${pub} // Updated ${updatedIso}</span>
      ${feedbackHtml}
    </div>
  </footer>
</body>
</html>
`;
}

function _rankCmp(a: number | bigint, b: number | bigint): number {
  let av: bigint;
  let bv: bigint;
  if (typeof a === "bigint" && typeof b === "bigint") {
    av = a;
    bv = b;
  } else if (typeof a === "number" && typeof b === "number") {
    return a - b;
  } else {
    av = typeof a === "bigint" ? a : BigInt(a);
    bv = typeof b === "bigint" ? b : BigInt(b);
  }
  return av < bv ? -1 : av > bv ? 1 : 0;
}

// ---- digest ----------------------------------------------------------------

export interface DigestSource {
  label: string;
  url: string;
}

export interface DigestEntry {
  title: string;
  summary: string;
  action_label: string;
  action_url: string;
  sources: DigestSource[];
  tag?: string;
}

export interface DigestResult {
  publication: string;
  issue: string;
  date: string;
  shipped: DigestEntry[];
  brand?: string;
  feedback_url?: string;
}

export function digest(
  data: unknown,
  since: unknown,
  until: unknown = null,
): DigestResult {
  const clean = _validate_data(data);
  const sinceIso = _validate_iso_date(since, "digest", "since");
  const untilIso =
    until !== null && until !== undefined
      ? _validate_iso_date(until, "digest", "until")
      : null;
  const inWindow = clean.entries.filter(
    (entry) =>
      !_pyStrLess(entry.date, sinceIso) &&
      (untilIso === null || !_pyStrLess(untilIso, entry.date)),
  );
  if (inWindow.length === 0) {
    const endLabel = untilIso || "latest";
    throw new ChangelogError(
      `digest: no entries in window ${sinceIso}..${endLabel}`,
    );
  }
  const shipped: DigestEntry[] = [];
  for (const entry of inWindow) {
    const item: DigestEntry = {
      title: entry.title,
      summary: entry.summary,
      action_label: "Open",
      action_url: entry.url,
      sources: entry.sources.map((src) => ({ label: src.label, url: src.url })),
    };
    if (entry.tag) item.tag = entry.tag;
    shipped.push(item);
  }
  const result: DigestResult = {
    publication: clean.publication,
    issue: Array.from(sinceIso).slice(0, 7).join(""),
    date: untilIso || inWindow[0].date,
    shipped,
  };
  if (clean.brand_explicit) result.brand = clean.brand;
  if (clean.feedback_url) result.feedback_url = clean.feedback_url;
  return result;
}

// ---- Slack / Teams ---------------------------------------------------------

export function _sanitize_slack_title(title: string): string {
  let neutralized = _sanitize_slack_text(title);
  if (
    neutralized &&
    !(_cpLen(neutralized) >= 2 && _cpIsUpper(_cpAt(neutralized, 1)!))
  ) {
    neutralized = _cpAt(neutralized, 0)!.toLowerCase() + _cpRest(neutralized, 1);
  }
  return neutralized;
}

export function _format_slack_list_title(title: string): string {
  let neutralized = _sanitize_slack_text(title);
  if (neutralized) {
    neutralized = _cpAt(neutralized, 0)!.toUpperCase() + _cpRest(neutralized, 1);
  }
  return neutralized
    .split("\\").join("\\\\")
    .split("[").join("\\[")
    .split("]").join("\\]");
}

export function _format_slack_hook(summary: string): string {
  const neutralized = _sanitize_slack_text(summary);
  const dotIdx = neutralized.indexOf(". ");
  let hook = dotIdx >= 0 ? neutralized.slice(0, dotIdx) : neutralized;
  if (hook.endsWith(".")) hook = hook.slice(0, -1);
  hook = _pyRstrip(hook);
  if (hook && !(_cpLen(hook) >= 2 && _cpIsUpper(_cpAt(hook, 1)!))) {
    hook = _cpAt(hook, 0)!.toLowerCase() + _cpRest(hook, 1);
  }
  return hook;
}

function _cpAt(s: string, index: number): string | undefined {
  let i = 0;
  for (const ch of s) {
    if (i === index) return ch;
    i++;
  }
  return undefined;
}

function _cpRest(s: string, from: number): string {
  return Array.from(s).slice(from).join("");
}

export function _sanitize_slack_url(url: string): string {
  const stripped = _pyStrip(url);
  const clean = stripped.replace(WHITESPACE_RE, "%20");
  return _neutralize_mentions(clean);
}

export function _sanitize_slack_link_url(url: string): string {
  return _sanitize_slack_url(url)
    .split("\\").join("%5C")
    .split("(").join("%28")
    .split(")").join("%29");
}

function _sort_by_rank(items: CleanEntry[]): CleanEntry[] {
  return items.slice().sort((a, b) => {
    const an = a.rank === null;
    const bn = b.rank === null;
    if (an !== bn) return an ? 1 : -1;
    if (!an && !bn) {
      const av = a.rank!;
      const bv = b.rank!;
      if (av !== null && bv !== null) {
        const cmp = _rankCmp(av, bv);
        if (cmp !== 0) return cmp;
      }
    }
    return 0;
  });
}

export function slack(
  data: unknown,
  since: unknown,
  until: unknown = null,
  kind: unknown = "daily",
  pageUrl: unknown = null,
  style: unknown = "list",
): string {
  const clean = _validate_data(data);
  const sinceIso = _validate_iso_date(since, "slack", "since");
  const untilIso =
    until !== null && until !== undefined
      ? _validate_iso_date(until, "slack", "until")
      : null;
  if (kind !== "daily" && kind !== "weekly") {
    throw new ChangelogError(
      `slack: 'kind' must be 'daily' or 'weekly', got ${_pyRepr(kind)}`,
    );
  }
  if (style !== "sentence" && style !== "list") {
    throw new ChangelogError(
      `slack: 'style' must be 'sentence' or 'list', got ${_pyRepr(style)}`,
    );
  }
  let validatedPageUrl: string | null;
  try {
    validatedPageUrl = _opt_url(
      { page_url: pageUrl },
      "page_url",
      "slack",
    );
  } catch (exc) {
    if (exc instanceof NewsletterError) throw new ChangelogError(exc.message);
    throw exc;
  }
  let inWindow = clean.entries.filter(
    (entry) =>
      !_pyStrLess(entry.date, sinceIso) &&
      (untilIso === null || !_pyStrLess(untilIso, entry.date)),
  );
  if (inWindow.length === 0) {
    const endLabel = untilIso || "latest";
    throw new ChangelogError(`slack: no entries in window ${sinceIso}..${endLabel}`);
  }
  if (style === "list") {
    if (!validatedPageUrl) {
      throw new ChangelogError("slack: 'page_url' is required for list style");
    }
  } else if (
    !(kind === "daily" && inWindow.length === 1) &&
    !validatedPageUrl
  ) {
    throw new ChangelogError(
      "slack: 'page_url' is required except for daily with 1 entry",
    );
  }
  inWindow = _sort_by_rank(inWindow);
  if (style === "list") {
    const header =
      kind === "weekly"
        ? "Hey all, this week we shipped:"
        : "Hey all, today we shipped:";
    const bullets: string[] = [];
    for (const entry of inWindow.slice(0, 5)) {
      const prefix = entry.emoji ? `- ${entry.emoji} ` : "- ";
      const titleMd = _format_slack_list_title(entry.title);
      const urlMd = _sanitize_slack_link_url(entry.ui_url || entry.url);
      const hook =
        entry.hook !== null ? entry.hook : _format_slack_hook(entry.summary);
      bullets.push(_pyRstrip(`${prefix}[${titleMd}](${urlMd}): ${hook}`));
    }
    const parts = [header, bullets.join("\n")];
    const more = inWindow.length - 5;
    if (clean.slack_ask) {
      const askLine =
        more > 0
          ? `Plus ${more} more. ${clean.slack_ask}`
          : clean.slack_ask;
      parts.push(askLine, "Full list:");
    } else {
      parts.push(more > 0 ? `Plus ${more} more. Full list:` : "Full list:");
    }
    parts.push(_pyRstrip(_sanitize_slack_url(validatedPageUrl!)));
    return parts.join("\n\n") + "\n";
  }
  const titles = inWindow.map((entry) => _sanitize_slack_title(entry.title));
  const count = titles.length;
  let lead: string;
  let link: string;
  if (kind === "daily") {
    if (count === 1) {
      lead = `Shipped ${titles[0]}:`;
      link = _sanitize_slack_url(inWindow[0].url);
    } else if (count === 2) {
      lead = `Shipped ${titles[0]} and ${titles[1]} today. Changelog:`;
      link = _sanitize_slack_url(validatedPageUrl!);
    } else if (count === 3) {
      lead = `Shipped ${titles[0]}, ${titles[1]} and ${titles[2]} today. Changelog:`;
      link = _sanitize_slack_url(validatedPageUrl!);
    } else {
      lead = `Shipped ${titles[0]}, ${titles[1]} and ${count - 2} more today. Changelog:`;
      link = _sanitize_slack_url(validatedPageUrl!);
    }
  } else {
    let items: string;
    if (count === 1) items = titles[0];
    else if (count === 2) items = `${titles[0]} and ${titles[1]}`;
    else if (count === 3) items = `${titles[0]}, ${titles[1]} and ${titles[2]}`;
    else items = `${titles[0]}, ${titles[1]} and ${titles[2]}, plus ${count - 3} more`;
    lead = `Hey all, this week we shipped ${items}. Full list:`;
    link = _sanitize_slack_url(validatedPageUrl!);
  }
  return `${_pyRstrip(lead)}\n\n${_pyRstrip(link)}\n`;
}

export function teams(
  data: unknown,
  since: unknown,
  until: unknown = null,
  kind: unknown = "daily",
  pageUrl: unknown = null,
): string {
  const clean = _validate_data(data);
  const sinceIso = _validate_iso_date(since, "teams", "since");
  const untilIso =
    until !== null && until !== undefined
      ? _validate_iso_date(until, "teams", "until")
      : null;
  if (kind !== "daily" && kind !== "weekly") {
    throw new ChangelogError(
      `teams: 'kind' must be 'daily' or 'weekly', got ${_pyRepr(kind)}`,
    );
  }
  let validatedPageUrl: string | null;
  try {
    validatedPageUrl = _opt_url(
      { page_url: pageUrl },
      "page_url",
      "teams",
    );
  } catch (exc) {
    if (exc instanceof NewsletterError) throw new ChangelogError(exc.message);
    throw exc;
  }
  if (!validatedPageUrl) {
    throw new ChangelogError("teams: 'page_url' is required");
  }
  let inWindow = clean.entries.filter(
    (entry) =>
      !_pyStrLess(entry.date, sinceIso) &&
      (untilIso === null || !_pyStrLess(untilIso, entry.date)),
  );
  if (inWindow.length === 0) {
    const endLabel = untilIso || "latest";
    throw new ChangelogError(`teams: no entries in window ${sinceIso}..${endLabel}`);
  }
  inWindow = _sort_by_rank(inWindow);
  const header =
    kind === "weekly"
      ? "Hey all, this week we shipped:"
      : "Hey all, today we shipped:";
  const bullets: string[] = [];
  for (const entry of inWindow.slice(0, 5)) {
    const prefix = entry.emoji ? `\u2022 ${entry.emoji} ` : "\u2022 ";
    const titleTxt = _format_slack_list_title(entry.title).split("`").join("");
    const urlTxt = _pyRstrip(_sanitize_slack_url(entry.ui_url || entry.url));
    const hook = (
      entry.hook !== null ? entry.hook : _format_slack_hook(entry.summary)
    ).split("`").join("");
    bullets.push(_pyRstrip(`${prefix}${titleTxt}: ${hook}\n  ${urlTxt}`));
  }
  const parts = [header, bullets.join("\n")];
  const more = inWindow.length - 5;
  if (clean.slack_ask) {
    const askLine =
      more > 0 ? `Plus ${more} more. ${clean.slack_ask}` : clean.slack_ask;
    parts.push(askLine);
    parts.push(
      `Full list:\n${_pyRstrip(_sanitize_slack_url(validatedPageUrl))}`,
    );
  } else {
    const leadFull =
      more > 0 ? "Plus " + more + " more.\n\nFull list:" : "Full list:";
    parts.push(
      `${leadFull}\n${_pyRstrip(_sanitize_slack_url(validatedPageUrl))}`,
    );
  }
  return parts.join("\n\n") + "\n";
}

// ---- Python json.dumps(..., indent=2, ensure_ascii=False) -----------------

function _pyJsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      out += ch;
    }
  }
  return out + '"';
}

export function _pyJsonDumps(value: unknown, indent = 2, level = 0): string {
  const pad = " ".repeat(indent * level);
  const padNext = " ".repeat(indent * (level + 1));
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return _pyJsonString(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return (
      "[\n" +
      value
        .map((v) => padNext + _pyJsonDumps(v, indent, level + 1))
        .join(",\n") +
      "\n" +
      pad +
      "]"
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return "{}";
    return (
      "{\n" +
      entries
        .map(
          ([k, v]) =>
            padNext + _pyJsonString(k) + ": " + _pyJsonDumps(v, indent, level + 1),
        )
        .join(",\n") +
      "\n" +
      pad +
      "}"
    );
  }
  return _pyJsonString(String(value));
}

// ---- argparse-compatible CLI ----------------------------------------------

interface CliArgs {
  input: string;
  out: string | null;
  digest_since: string | null;
  digest_until: string | null;
  out_digest: string | null;
  slack_since: string | null;
  slack_until: string | null;
  slack_kind: string;
  slack_style: string;
  page_url: string | null;
  out_slack: string | null;
  out_teams: string | null;
}

interface OptionSpec {
  name: string;
  dest: keyof CliArgs;
  takesValue: boolean;
  help: string;
  choices?: readonly string[];
  metavar: string;
  required?: boolean;
}

const HELP_ACTION: OptionSpec = {
  name: "--help",
  dest: "input",
  takesValue: false,
  help: "show this help message and exit",
  metavar: "",
};
const OPTION_SPECS: OptionSpec[] = [
  { name: "--input", dest: "input", takesValue: true, help: "Path to changelog.json", metavar: "INPUT", required: true },
  { name: "--out", dest: "out", takesValue: true, help: "Path to write rendered HTML page", metavar: "OUT" },
  { name: "--digest-since", dest: "digest_since", takesValue: true, help: "Window start date (YYYY-MM-DD) for newsletter digest", metavar: "DIGEST_SINCE" },
  { name: "--digest-until", dest: "digest_until", takesValue: true, help: "Optional window end date (YYYY-MM-DD) for digest", metavar: "DIGEST_UNTIL" },
  { name: "--out-digest", dest: "out_digest", takesValue: true, help: "Path to write newsletter digest JSON", metavar: "OUT_DIGEST" },
  { name: "--slack-since", dest: "slack_since", takesValue: true, help: "Window start date (YYYY-MM-DD) for Slack message", metavar: "SLACK_SINCE" },
  { name: "--slack-until", dest: "slack_until", takesValue: true, help: "Optional window end date (YYYY-MM-DD) for Slack message", metavar: "SLACK_UNTIL" },
  { name: "--slack-kind", dest: "slack_kind", takesValue: true, help: "Slack message kind: daily or weekly (default: daily)", metavar: "{daily,weekly}", choices: ["daily", "weekly"] },
  { name: "--slack-style", dest: "slack_style", takesValue: true, help: "Slack message style: list or sentence (default: list)", metavar: "{sentence,list}", choices: ["sentence", "list"] },
  { name: "--page-url", dest: "page_url", takesValue: true, help: "Shared changelog URL for Slack/Teams messages", metavar: "PAGE_URL" },
  { name: "--out-slack", dest: "out_slack", takesValue: true, help: "Path to write paste-ready Slack message", metavar: "OUT_SLACK" },
  { name: "--out-teams", dest: "out_teams", takesValue: true, help: "Path to write paste-ready Teams plain-text message", metavar: "OUT_TEAMS" },
];
const DESCRIPTION =
  "Render a rolling changelog HTML page, newsletter digest JSON, or Slack message.";
const PROG_HELP_OPTION_NAME = "-h/--help";

function _terminalColumns(): number {
  const envCols = process.env.COLUMNS;
  if (envCols && /^[0-9]+$/.test(envCols) && parseInt(envCols, 10) > 0) {
    return parseInt(envCols, 10);
  }
  if (process.stdout.isTTY && process.stdout.columns > 0) {
    return process.stdout.columns;
  }
  return 80;
}

interface HelpModel {
  width: number;
  maxHelpPosition: number;
  actionMaxLength: number;
  actions: Array<{ invocation: string; help: string }>;
  usageParts: string[];
}

function _helpModel(): HelpModel {
  const width = _terminalColumns() - 2;
  const maxHelpPosition = Math.min(24, Math.max(width - 20, 4));
  const actions: Array<{ invocation: string; help: string }> = [
    { invocation: "-h, --help", help: HELP_ACTION.help },
  ];
  for (const spec of OPTION_SPECS) {
    actions.push({
      invocation: `${spec.name} ${spec.metavar}`,
      help: spec.help,
    });
  }
  let actionMaxLength = 0;
  for (const a of actions) {
    actionMaxLength = Math.max(actionMaxLength, _cpLen(a.invocation) + 2);
  }
  const usageParts: string[] = ["[-h]"];
  for (const spec of OPTION_SPECS) {
    const part = `${spec.name} ${spec.metavar}`;
    usageParts.push(spec.required ? part : `[${part}]`);
  }
  return { width, maxHelpPosition, actionMaxLength, actions, usageParts };
}

function _formatUsageAndError(
  prog: string,
  model: HelpModel,
  withDescriptionAndActions: boolean,
): string {
  const W = model.width;
  const prefix = "usage: ";
  const usageStr = [prog, ...model.usageParts].join(" ");
  let usageBody: string;
  if (_cpLen(prefix) + _cpLen(usageStr) > W) {
    const wrapParts = (parts: string[], indent: string, prefixStr: string | null): string[] => {
      const lines: string[] = [];
      let line: string[] = [];
      const indentLength = _cpLen(indent);
      let lineLen = prefixStr !== null ? _cpLen(prefixStr) - 1 : indentLength - 1;
      for (const part of parts) {
        const partLen = _cpLen(part);
        if (lineLen + 1 + partLen > W && line.length > 0) {
          lines.push(indent + line.join(" "));
          line = [];
          lineLen = indentLength - 1;
        }
        line.push(part);
        lineLen += partLen + 1;
      }
      if (line.length > 0) lines.push(indent + line.join(" "));
      if (prefixStr !== null) {
        lines[0] = lines[0].slice(indentLength);
      }
      return lines;
    };
    const progLen = _cpLen(prog);
    if (_cpLen(prefix) + progLen <= 0.75 * W) {
      const indent = " ".repeat(_cpLen(prefix) + progLen + 1);
      const lines = wrapParts([prog, ...model.usageParts], indent, prefix);
      usageBody = lines.join("\n");
    } else {
      const indent = " ".repeat(_cpLen(prefix));
      const lines = wrapParts([prog, ...model.usageParts], indent, null);
      lines[0] = prog;
      usageBody = lines.join("\n");
    }
  } else {
    usageBody = usageStr;
  }
  let out = `${prefix}${usageBody}\n`;
  if (!withDescriptionAndActions) return out;

  const descText = DESCRIPTION.replace(/\s+/g, " ").trim();
  const descLines = _pyTextwrapWrap(descText, W);
  out += "\n" + descLines.join("\n") + "\n";

  const helpPosition = Math.min(model.actionMaxLength + 2, model.maxHelpPosition);
  const helpWidth = Math.max(W - helpPosition, 11);
  const actionWidth = helpPosition - 2 - 2;
  out += "\noptions:\n";
  for (const action of model.actions) {
    const inv = action.invocation;
    let actionOut: string;
    if (_cpLen(inv) <= actionWidth) {
      actionOut = "  " + inv.padEnd(actionWidth - (_cpLen(inv) - inv.length), " ") + "  ";
      const helpLines = _pyTextwrapWrap(action.help, helpWidth);
      actionOut += helpLines[0] + "\n";
      for (let k = 1; k < helpLines.length; k++) {
        actionOut += " ".repeat(helpPosition) + helpLines[k] + "\n";
      }
    } else {
      actionOut = "  " + inv + "\n";
      const helpLines = _pyTextwrapWrap(action.help, helpWidth);
      actionOut += " ".repeat(helpPosition) + helpLines[0] + "\n";
      for (let k = 1; k < helpLines.length; k++) {
        actionOut += " ".repeat(helpPosition) + helpLines[k] + "\n";
      }
    }
    out += actionOut;
  }
  out = out.replace(/\n\n\n+/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "") + "\n";
  return out;
}

// Port of Python textwrap.wrap with default options (break_long_words,
// break_on_hyphens, drop_whitespace all true), matching help line breaks.
function _pyTextwrapWrap(text: string, width: number): string[] {
  const wsClass = "[ \\t\\n\\v\\f\\r]";
  const wordPunct = "[\\w!\"'&.,?]";
  const letter = "[^\\d\\W]";
  const nws = "[^ \\t\\n\\v\\f\\r]";
  const wordSepRe = new RegExp(
    "(" +
      wsClass + "+" +
      "|(?<=" + wordPunct + ")-{2,}(?=\\w)" +
      "|" + nws + "+?(?:" +
      "-(?:(?<=" + letter + "{2}-)|(?<=" + letter + "-" + letter + "-))(?=" + letter + "-?" + letter + ")" +
      "|(?=" + wsClass + "|$)" +
      "|(?<=" + wordPunct + ")(?=-{2,}\\w)" +
      "))",
    "g",
  );
  const chunks = text.split(wordSepRe).filter((c) => c.length > 0);
  const reversed = chunks.slice().reverse();
  const lines: string[] = [];
  while (reversed.length > 0) {
    let curLine: string[] = [];
    let curLen = 0;
    const lineWidth = width;
    if (reversed[reversed.length - 1].trim() === "" && lines.length > 0) {
      reversed.pop();
    }
    while (reversed.length > 0) {
      const last = reversed[reversed.length - 1];
      const l = _cpLen(last);
      if (curLen + l <= lineWidth) {
        curLine.push(reversed.pop()!);
        curLen += l;
      } else {
        break;
      }
    }
    if (reversed.length > 0 && _cpLen(reversed[reversed.length - 1]) > lineWidth) {
      const chunk = reversed[reversed.length - 1];
      let spaceLeft = lineWidth - curLen;
      if (spaceLeft < 1) spaceLeft = 1;
      let end = spaceLeft;
      if (_cpLen(chunk) > spaceLeft) {
        const cps = Array.from(chunk);
        let hyphen = -1;
        for (let j = Math.min(spaceLeft, cps.length) - 1; j >= 0; j--) {
          if (cps[j] === "-") {
            hyphen = j;
            break;
          }
        }
        if (hyphen > 0 && cps.slice(0, hyphen).some((c) => c !== "-")) {
          end = hyphen + 1;
        }
      }
      const cps = Array.from(chunk);
      curLine.push(cps.slice(0, end).join(""));
      reversed[reversed.length - 1] = cps.slice(end).join("");
      curLen += end;
    }
    if (
      curLine.length > 0 &&
      curLine[curLine.length - 1].trim() === ""
    ) {
      curLen -= _cpLen(curLine[curLine.length - 1]);
      curLine.pop();
    }
    if (curLine.length > 0) {
      lines.push(curLine.join(""));
    }
  }
  return lines;
}

interface ParsedOk {
  ok: true;
  args: CliArgs;
}
interface ParsedErr {
  ok: false;
  code: number;
}

function _parseArgs(argv: string[], prog: string): ParsedOk | ParsedErr {
  const model = _helpModel();
  const args: CliArgs = {
    input: "",
    out: null,
    digest_since: null,
    digest_until: null,
    out_digest: null,
    slack_since: null,
    slack_until: null,
    slack_kind: "daily",
    slack_style: "list",
    page_url: null,
    out_slack: null,
    out_teams: null,
  };
  const optionMap = new Map<string, OptionSpec>();
  optionMap.set("-h", HELP_ACTION);
  optionMap.set("--help", HELP_ACTION);
  for (const spec of OPTION_SPECS) optionMap.set(spec.name, spec);

  const fail = (msg: string): ParsedErr => {
    process.stderr.write(
      _formatUsageAndError(prog, model, false) + `${prog}: error: ${msg}\n`,
    );
    return { ok: false, code: 2 };
  };
  const printHelp = (): ParsedErr => {
    process.stdout.write(_formatUsageAndError(prog, model, true));
    return { ok: false, code: 0 };
  };

  const negativeNumberRe = /^-\d+$/;
  type OptionalMatch = {
    spec: OptionSpec | null;
    optionString: string;
    sep: string | null;
    explicit: string | null;
  };
  const getOptionTuples = (arg: string): OptionalMatch[] => {
    const result: OptionalMatch[] = [];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const prefix = eq >= 0 ? arg.slice(0, eq) : arg;
      const sep = eq >= 0 ? "=" : null;
      const explicit = eq >= 0 ? arg.slice(eq + 1) : null;
      for (const [opt, spec] of optionMap) {
        if (opt.startsWith("--") && opt.startsWith(prefix)) {
          result.push({ spec, optionString: opt, sep, explicit });
        }
      }
      return result;
    }
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const prefix = eq >= 0 ? arg.slice(0, eq) : arg;
      const sep = eq >= 0 ? "=" : null;
      const explicit = eq >= 0 ? arg.slice(eq + 1) : null;
      const shortPrefix = arg.slice(0, 2);
      const shortExplicit = arg.slice(2);
      for (const [opt, spec] of optionMap) {
        if (opt === shortPrefix) {
          result.push({ spec, optionString: opt, sep: "", explicit: shortExplicit });
        } else if (opt.startsWith(prefix)) {
          result.push({ spec, optionString: opt, sep, explicit });
        }
      }
    }
    return result;
  };
  const parseOptional = (arg: string): OptionalMatch[] | null => {
    if (arg === "") return null;
    if (!arg.startsWith("-")) return null;
    if (optionMap.has(arg)) {
      return [{ spec: optionMap.get(arg)!, optionString: arg, sep: null, explicit: null }];
    }
    if (arg.length === 1) return null;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const before = arg.slice(0, eq);
      if (optionMap.has(before)) {
        return [
          {
            spec: optionMap.get(before)!,
            optionString: before,
            sep: "=",
            explicit: arg.slice(eq + 1),
          },
        ];
      }
    }
    const tuples = getOptionTuples(arg);
    if (tuples.length > 0) return tuples;
    if (negativeNumberRe.test(arg)) return null;
    if (arg.includes(" ")) return null;
    return [{ spec: null, optionString: arg, sep: null, explicit: null }];
  };

  const seenInput = { value: false };
  const extras: string[] = [];
  const handleAction = (
    spec: OptionSpec,
    optionString: string,
    value: string | null,
  ): ParsedErr | null => {
    if (spec === HELP_ACTION) {
      return printHelp();
    }
    if (spec.choices && value !== null && !spec.choices.includes(value)) {
      return fail(
        `argument ${optionString}: invalid choice: ${_pyRepr(value)} (choose from ${spec.choices
          .map((c) => _pyRepr(c))
          .join(", ")})`,
      );
    }
    if (spec.dest === "input") {
      seenInput.value = true;
      args.input = value ?? "";
    } else if (spec.dest === "slack_kind") {
      args.slack_kind = value ?? "daily";
    } else if (spec.dest === "slack_style") {
      args.slack_style = value ?? "list";
    } else {
      (args as unknown as Record<string, string | null>)[spec.dest] = value;
    }
    return null;
  };

  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === "--") {
      extras.push("--", ...argv.slice(i + 1));
      break;
    }
    const parsed = parseOptional(token);
    if (parsed === null) {
      extras.push(token);
      i++;
      continue;
    }
    if (parsed.length > 1) {
      return fail(
        `ambiguous option: ${token} could match ${parsed
          .map((p) => p.optionString)
          .join(", ")}`,
      );
    }
    const match = parsed[0];
    const spec = match.spec;
    if (spec === null) {
      extras.push(token);
      i++;
      continue;
    }
    if (spec === HELP_ACTION) {
      if (match.explicit !== null && match.explicit !== "") {
        if (match.sep || match.explicit.startsWith("-")) {
          return fail(
            `argument ${PROG_HELP_OPTION_NAME}: ignored explicit argument ${_pyRepr(match.explicit)}`,
          );
        }
        // Short option cluster: help runs, trailing chars become extras and
        // are never reported because help exits first.
        return printHelp();
      }
      return printHelp();
    }
    let value: string | null = null;
    if (match.explicit !== null) {
      value = match.explicit;
    } else {
      if (i + 1 >= argv.length) {
        return fail(`argument ${match.optionString}: expected one argument`);
      }
      const next = argv[i + 1];
      if (next === "--") {
        return fail(`argument ${match.optionString}: expected one argument`);
      }
      const nextOpt = parseOptional(next);
      if (nextOpt !== null) {
        return fail(`argument ${match.optionString}: expected one argument`);
      }
      value = next;
      i++;
    }
    const err = handleAction(spec, match.optionString, value);
    if (err) return err;
    i++;
  }
  if (!seenInput.value) {
    return fail("the following arguments are required: --input");
  }
  if (extras.length > 0) {
    return fail(`unrecognized arguments: ${extras.join(" ")}`);
  }
  return { ok: true, args };
}

// ---- main ------------------------------------------------------------------

function _cliArgv(): string[] {
  // Bun consumes a leading "--" separator before the script args; recover
  // the real argv from /proc/self/cmdline on Linux when available.
  try {
    const raw = fs.readFileSync("/proc/self/cmdline", "utf-8").split("\0");
    if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
    const script = process.argv[1];
    const idx = raw.indexOf(script);
    if (idx >= 0) return raw.slice(idx + 1);
  } catch {
    // fall back to process.argv below
  }
  return process.argv.slice(2);
}

export function main(argv?: string[]): number {
  const base = path.basename(process.argv[1] || "render_changelog.py");
  const prog = base.endsWith(".ts") ? base.slice(0, -3) + ".py" : base;
  const cliArgv = argv ?? _cliArgv();
  const parsed = _parseArgs(cliArgv, prog);
  if (!parsed.ok) return parsed.code;
  const args = parsed.args;

  const wantRender = Boolean(args.out);
  const wantDigest = Boolean(args.digest_since || args.out_digest);
  const wantSlack = Boolean(args.out_slack);
  const wantTeams = Boolean(args.out_teams);
  const wantMsg = Boolean(
    args.slack_since ||
      args.slack_until ||
      args.page_url ||
      wantSlack ||
      wantTeams,
  );
  if (!wantRender && !wantDigest && !wantMsg) {
    process.stderr.write(
      "error: pass --out, --digest-since with --out-digest, or --slack-since with --out-slack/--out-teams\n",
    );
    return 2;
  }
  if (wantDigest && (!args.digest_since || !args.out_digest)) {
    process.stderr.write(
      "error: --digest-since and --out-digest must be provided together\n",
    );
    return 2;
  }
  if (wantMsg && (!args.slack_since || !(wantSlack || wantTeams))) {
    process.stderr.write(
      "error: --slack-since must be paired with --out-slack and/or --out-teams\n",
    );
    return 2;
  }

  let htmlOut: string | null = null;
  let digestOut: DigestResult | null = null;
  let slackOut: string | null = null;
  let teamsOut: string | null = null;
  try {
    const rawText = pyReadText(_pyPathStr(args.input));
    const data = _jsonDecode(rawText);
    let baseDir: string | null = null;
    if (wantRender) {
      const resolvedInput = fs.realpathSync(path.resolve(_pyPathStr(args.input)));
      baseDir = path.dirname(resolvedInput);
    }
    htmlOut = wantRender ? render(data, baseDir) : null;
    digestOut = wantDigest
      ? digest(data, args.digest_since, args.digest_until)
      : null;
    slackOut = wantSlack
      ? slack(
          data,
          args.slack_since,
          args.slack_until,
          args.slack_kind,
          args.page_url,
          args.slack_style,
        )
      : null;
    teamsOut = wantTeams
      ? teams(
          data,
          args.slack_since,
          args.slack_until,
          args.slack_kind,
          args.page_url,
        )
      : null;
  } catch (exc) {
    if (
      exc instanceof PyFileError ||
      exc instanceof PyJsonError ||
      exc instanceof PyUnicodeDecodeError ||
      exc instanceof ChangelogError
    ) {
      process.stderr.write(`error: ${exc.message}\n`);
      return 2;
    }
    throw exc;
  }

  if (htmlOut !== null && args.out) {
    const outPath = _pyPathStr(args.out);
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, htmlOut, "utf-8");
  }
  if (digestOut !== null && args.out_digest) {
    const digestPath = _pyPathStr(args.out_digest);
    fs.mkdirSync(path.dirname(path.resolve(digestPath)), { recursive: true });
    fs.writeFileSync(digestPath, _pyJsonDumps(digestOut) + "\n", "utf-8");
  }
  if (slackOut !== null && args.out_slack) {
    const slackPath = _pyPathStr(args.out_slack);
    fs.mkdirSync(path.dirname(path.resolve(slackPath)), { recursive: true });
    fs.writeFileSync(slackPath, slackOut, "utf-8");
    process.stdout.write(slackOut);
  }
  if (teamsOut !== null && args.out_teams) {
    const teamsPath = _pyPathStr(args.out_teams);
    fs.mkdirSync(path.dirname(path.resolve(teamsPath)), { recursive: true });
    fs.writeFileSync(teamsPath, teamsOut, "utf-8");
    process.stdout.write(teamsOut);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
