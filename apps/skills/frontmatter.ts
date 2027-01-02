import type { Document, Scalar } from "yaml";
import { loadYaml } from "./readiness";

// A JS Map otherwise erases the sign of zero and Date erases date-only syntax.
export const negativeZero = Symbol("-0.0");
// JS Date loses microseconds and the difference between local and UTC time.
// Keep the original wall clock for diagnostics, the instant for key equality.
export class Timestamp {
  readonly id: string;
  readonly sortKey: string;
  readonly repr: string;

  constructor(source: string) {
    const [year, month, day, hour, minute, second] = source.match(/\d+/g)!.map(Number);
    // Date.UTC remaps years below 100 and JS silently rolls invalid dates over.
    const instant = new Date(0);
    instant.setUTCFullYear(year, month - 1, day);
    if (!year || instant.getUTCFullYear() !== year || instant.getUTCMonth() !== month - 1 || instant.getUTCDate() !== day)
      throw new Error("invalid calendar date");
    const date = `${year}, ${month}, ${day}`;
    if (hour === undefined) {
      this.id = this.sortKey = source;
      this.repr = `datetime.date(${date})`;
      return;
    }
    const fraction = (source.match(/\.(\d*)/)?.[1] ?? "").padEnd(6, "0").slice(0, 6);
    const zone = source.match(/(Z|([+-])(\d{1,2})(?::(\d\d))?)$/);
    const offset = zone && zone[2]
      ? (zone[2] === "-" ? -1 : 1) * (Number(zone[3]) * 3600 + Number(zone[4] ?? 0) * 60) : 0;
    const wall = [year, month, day, hour, minute, second].map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0"));
    const seconds = offset < 0 ? `days=-1, seconds=${86400 + offset}` : `seconds=${offset}`;
    const tz = offset ? `datetime.timezone(datetime.timedelta(${seconds}))` : "datetime.timezone.utc";
    const args = [date, hour, minute];
    if (second || Number(fraction)) args.push(second);
    if (Number(fraction)) args.push(Number(fraction));
    if (zone) args.push(`tzinfo=${tz}`);
    this.repr = `datetime.datetime(${args.join(", ")})`;
    if (hour > 23 || minute > 59 || second > 59 || Math.abs(offset) >= 86400) throw new Error("invalid timestamp");
    instant.setUTCHours(hour, minute, second);
    this.id = `${zone ? "utc" : "local"}:${instant.getTime() / 1000 - offset}:${fraction}`;
    const suffix = !zone ? "" : offset ? `${zone[2]}${zone[3].padStart(2, "0")}:${zone[4] ?? "00"}` : "+00:00";
    this.sortKey = `${wall.slice(0, 3).join("-")} ${wall.slice(3).join(":")}${Number(fraction) ? "." + fraction : ""}${suffix}`;
  }
}

const PY_BOOL = /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/;
const PY_INT = /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const PY_FLOAT = /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const PY_TIMESTAMP = /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/;

function normalizePlain(node: Scalar): void {
  if (node.type !== "PLAIN" || node.tag !== undefined) return;
  const source = node.source ?? "";
  const value = node.value;
  const mismatch =
    (typeof value === "boolean" && !PY_BOOL.test(source)) ||
    (typeof value === "bigint" && !PY_INT.test(source)) ||
    (typeof value === "number" && !PY_FLOAT.test(source)) ||
    (value instanceof Date && !PY_TIMESTAMP.test(source));
  if (mismatch) {
    node.value = source;
    node.tag = "tag:yaml.org,2002:str";
  }
}

function inRange(ranges: ReadonlyArray<readonly [number, number]>, pos: number): boolean {
  return ranges.some(([start, end]) => pos >= start && pos < end);
}

function rejectUnquotedTabs(raw: string, doc: Document, visit: ReturnType<typeof loadYaml>["visit"]): void {
  if (!raw.includes("\t")) return;
  const quoted: Array<readonly [number, number]> = [];
  visit(doc, {
    Scalar(_key, node) {
      if ((node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE" || node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") && node.range)
        quoted.push([node.range[0], node.range[1]]);
    },
  });
  for (let i = raw.indexOf("\t"); i !== -1; i = raw.indexOf("\t", i + 1)) {
    if (inRange(quoted, i)) continue;
    const lineStart = raw.lastIndexOf("\n", i - 1) + 1;
    let comment = false;
    for (let k = lineStart; k < i; k++) {
      const ch = raw[k];
      if (ch === "#" && (k === lineStart || raw[k - 1] === " " || raw[k - 1] === "\t") && !inRange(quoted, k)) {
        comment = true;
        break;
      }
    }
    if (!comment) throw new Error("while scanning for the next token");
  }
}

// Preserve each << until aliases are resolved. PyYAML applies merges in source
// order (last value wins), then applies explicit fields regardless of position.
class Merge {}

function resolveMerges(data: unknown, seen = new Set<unknown>()): void {
  if (seen.has(data)) return;
  seen.add(data);
  if (Array.isArray(data)) {
    for (const value of data) resolveMerges(value, seen);
  } else if (data instanceof Map) {
    const merged = new Map<unknown, unknown>();
    for (const [key, value] of data) {
      resolveMerges(value, seen);
      if (!(key instanceof Merge)) continue;
      for (const source of Array.isArray(value) ? value : [value]) {
        if (!(source instanceof Map)) throw new Error("expected a mapping for merging");
        for (const [k, v] of source) if (!(k instanceof Merge)) merged.set(k, v);
      }
      data.delete(key);
    }
    if (!merged.size) return;
    for (const [key, value] of data) merged.set(key, value);
    data.clear();
    for (const [key, value] of merged) data.set(key, value);
  }
}

// PyYAML ignores non-alphabet ASCII, but requires a complete final quartet.
// Bun's decoder alone accepts missing padding and the URL-safe alphabet.
function binaryScalar(source: string): Uint8Array {
  if (/[^\x00-\x7f]/.test(source)) throw new Error("non-ASCII binary data");
  let data = "";
  let padding = 0;
  for (const ch of source.replace(/[^A-Za-z0-9+/=]/g, "")) {
    if (ch === "=") {
      const remainder = data.length % 4;
      if (remainder >= 2 && remainder + ++padding === 4) return Buffer.from(data + "=".repeat(padding), "base64");
    } else {
      padding = 0;
      data += ch;
    }
  }
  if (data.length % 4) throw new Error("incorrect binary padding");
  return Buffer.from(data, "base64");
}

// Explicit tags have wider input syntax than implicit YAML 1.1 scalars.
function explicitInteger(source: string): bigint {
  const text = source.replaceAll("_", "");
  const sign = text.startsWith("-") ? -1n : 1n;
  const unsigned = text.replace(/^[+-]/, "");
  // Select the radix before trimming: "077 " is octal, " 077" is decimal.
  if (unsigned.startsWith("0b")) return sign * BigInt("0b" + unsigned.slice(2).trim());
  if (unsigned.startsWith("0x")) return sign * BigInt("0x" + unsigned.slice(2).trim());
  if (unsigned.startsWith("0")) return sign * BigInt("0o" + unsigned.replace(/^0[oO]/, "").trimEnd());
  return sign * unsigned.split(":").reduce((value, part) => {
    const digits = part.trim();
    if (!/^[+-]?\d+$/.test(digits)) throw new Error("invalid integer");
    return value * 60n + BigInt(digits);
  }, 0n);
}

function explicitFloat(source: string): number {
  const text = source.replaceAll("_", "").trim().toLowerCase();
  const sign = text.startsWith("-") ? -1 : 1;
  const unsigned = text.replace(/^[+-]/, "");
  if (/^\.?nan$/.test(unsigned)) return NaN;
  if (/^(?:\.?inf|infinity)$/.test(unsigned)) return sign * Infinity;
  const parts = unsigned.split(":");
  if (parts.some((part) => !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(part)))
    throw new Error("invalid floating point value");
  return sign * parts.reduce((value, part) => value * 60 + Number(part), 0);
}

const explicitTags = [
  { tag: "tag:yaml.org,2002:null", resolve: () => null },
  { tag: "tag:yaml.org,2002:value", resolve: (value: string) => value },
  { tag: "tag:yaml.org,2002:int", resolve: explicitInteger },
  { tag: "tag:yaml.org,2002:float", resolve: explicitFloat },
  { tag: "tag:yaml.org,2002:bool", resolve: (value: string) => {
    if (!PY_BOOL.test(value.toLowerCase())) throw new Error("invalid boolean");
    return /^(yes|true|on)$/i.test(value);
  } },
];

/** Parse frontmatter with YAML 1.1 types, matching PyYAML's safe_load mapping. */
export function parseFrontmatterYaml(raw: string): unknown {
  const { isAlias, isScalar, parseDocument, Scalar, visit } = loadYaml();
  const doc = parseDocument(raw, { version: "1.1", intAsBigInt: true, uniqueKeys: false, prettyErrors: false, customTags: explicitTags });
  const warnings = doc.warnings.filter((w) => /unresolved tag/i.test(w.message));
  if (doc.errors.length > 0) throw new Error(doc.errors[0].message.split("\n")[0]);
  if (warnings.length > 0) throw new Error(warnings[0].message.split("\n")[0]);

  const anchors = new Set<string>();
  const seenAnchor = (node: { anchor?: string }) => {
    if (!node.anchor) return;
    if (anchors.has(node.anchor)) throw new Error(`found duplicate anchor '${node.anchor}'`);
    anchors.add(node.anchor);
  };
  visit(doc, {
    Map(_key, map) {
      seenAnchor(map);
      for (const pair of map.items) {
        let key = pair.key;
        if (isAlias(key)) key = key.resolve(doc);
        if (!isScalar(key)) throw new Error("found unhashable key");
      }
    },
    Seq(_key, seq) {
      seenAnchor(seq);
    },
    Scalar(key, scalar) {
      seenAnchor(scalar);
      const plain = scalar.type === "PLAIN" && scalar.tag === undefined;
      const merge = scalar.tag === "tag:yaml.org,2002:merge" || (plain && scalar.source === "<<");
      const value = scalar.tag === "tag:yaml.org,2002:value" || (plain && scalar.source === "=");
      if ((merge || value) && key !== "key") throw new Error("mapping key used as a value");
      if (merge) return new Scalar(new Merge());
      if (scalar.tag === "tag:yaml.org,2002:binary") scalar.value = binaryScalar(scalar.source ?? "");
      normalizePlain(scalar);
      if (Object.is(scalar.value, -0)) scalar.value = negativeZero;
      if (scalar.value instanceof Date) {
        scalar.value = new Timestamp(scalar.source!);
      }
    },
  });
  rejectUnquotedTabs(raw, doc, visit);

  try {
    const data = doc.toJS({ mapAsMap: true });
    resolveMerges(data);
    return data;
  } catch (error) {
    throw new Error(error instanceof Error ? error.message.split("\n")[0] : String(error));
  }
}
