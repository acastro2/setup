#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const SCHEMA_VERSION = 1;
const TOP_LEVEL_INDEX = new Set(["README.md", "AGENTS.md", "CATALOG.md"]);
const MIRROR_READMES = new Set(["Sources/Architecture/README.md", "Sources/Architecture-Private/README.md", "Sources/Developer/README.md"]);
const TYPE_HEADINGS: [string, string][] = [
  ["adr", "Decisions (ADR)"], ["rfc", "Proposals (RFC)"], ["sad", "Solution architecture (SAD)"],
  ["sow", "Statements of work (SOW)"], ["standard", "Standards"], ["runbook", "Runbooks"],
  ["plan", "Plans and proposals"], ["brief", "Technical briefs"], ["report", "Reports"],
  ["deck", "Decks and newsletters"], ["template", "Templates"], ["note", "Notes"], ["digest", "Developer digests"],
];
const FOLDER_DOC_TYPE: Record<string, string> = {
  ADRs: "adr", RFCs: "rfc", SADs: "sad", SOWs: "sow", Standards: "standard", Runbooks: "runbook",
  "Plans-Proposals": "plan", "Tech-Briefs": "brief", Reports: "report", Decks: "deck",
  Templates: "template", Notes: "note", Confidential: "note",
};
const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const METADATA_KEYS = [
  "date of review", "date proposed", "last updated", "sandbox-built",
  "created", "dated", "published", "revision", "status", "built", "as of", "date",
];
const PROG = path.basename(process.argv[1] || "evidence_catalog.ts");
const USAGE = `usage: ${PROG} [-h] --vault VAULT {build,check}`;
const HELP = `${USAGE}\n\nBuild or check the Evidence catalog.\n\npositional arguments:\n  {build,check}\n\noptions:\n  -h, --help     show this help message and exit\n  --vault VAULT\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

const pyJsonSort = (val: unknown, indent?: number, level = 0): string => {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return JSON.stringify(val);
  if (typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) {
    if (!val.length) return "[]";
    if (indent === undefined) return `[${val.map((x) => pyJsonSort(x)).join(", ")}]`;
    const pad = " ".repeat(indent * (level + 1)), end = " ".repeat(indent * level);
    return `[\n${val.map((x) => pad + pyJsonSort(x, indent, level + 1)).join(",\n")}\n${end}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!keys.length) return "{}";
  if (indent === undefined) return `{${keys.map((k) => `${JSON.stringify(k)}: ${pyJsonSort(obj[k])}`).join(", ")}}`;
  const pad = " ".repeat(indent * (level + 1)), end = " ".repeat(indent * level);
  return `{\n${keys.map((k) => `${pad}${JSON.stringify(k)}: ${pyJsonSort(obj[k], indent, level + 1)}`).join(",\n")}\n${end}}`;
};
const pyQuote = (s: string, safe = "/"): string => {
  const bytes = Buffer.from(s, "utf8");
  let out = "";
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || "_.-~".includes(ch) || safe.includes(ch)) out += ch;
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
};
const pyUnquote = (s: string): string => {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else for (const b of Buffer.from(s[i]!, "utf8")) out.push(b);
  }
  return Buffer.from(out).toString("utf8");
};
const readIgnore = (p: string): string => readFileSync(p).toString("utf8");
const splitLines = (s: string): string[] => {
  const res = s.split(/\r\n|\r|\n/);
  return s.endsWith("\r\n") || s.endsWith("\r") || s.endsWith("\n") ? res.slice(0, -1) : res;
};
const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stemOf = (p: string): string => { const b = path.posix.basename(p), d = b.lastIndexOf("."); return d > 0 ? b.slice(0, d) : b; };
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
    let inner = value.slice(1, -1);
    if (value[0] === '"') inner = inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    return inner;
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const parts: string[] = [];
    let cur = "", quote: string | null = null, esc = false;
    for (const ch of inner) {
      if (esc) { cur += ch; esc = false; continue; }
      if (ch === "\\") { esc = true; cur += ch; continue; }
      if (quote) { cur += ch; if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") { quote = ch; cur += ch; }
      else if (ch === ",") { parts.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    parts.push(cur.trim());
    return parts.filter(Boolean).map(parseScalar);
  }
  const low = value.toLowerCase();
  if (low === "true") return true;
  if (low === "false") return false;
  if (low === "null" || low === "none" || low === "~") return null;
  return value;
}

export function parseFrontmatter(text: string): [Record<string, unknown>, string, boolean] {
  if (!text.startsWith("---")) return [{}, text, false];
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return [{}, text, false];
  const body = text.slice(m[0].length);
  const data: Record<string, unknown> = {};
  const lines = splitLines(m[1]!);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#") || line.startsWith(" ") || line.startsWith("\t") || !line.includes(":")) continue;
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).trim(), raw = line.slice(colon + 1).trim();
    if (raw === "") {
      const items: unknown[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const s = lines[j]!.trimStart();
        if (!s.startsWith("- ")) break;
        items.push(parseScalar(s.slice(2).trim()));
        j++;
      }
      if (items.length) { data[key] = items; i = j - 1; continue; }
    }
    data[key] = parseScalar(raw);
  }
  return [data, body, true];
}

const firstHeading = (text: string): string | null => {
  for (const line of splitLines(text)) { const s = line.trim(); if (s.startsWith("# ")) return s.slice(2).trim(); }
  return null;
};
const cleanMarkdown = (text: string): string =>
  text.replace(/<[^>]+>/g, " ").replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();

function firstParagraph(body: string): string {
  let inCode = false;
  for (const line of splitLines(body)) {
    const s = line.trim();
    if (s.startsWith("```")) { inCode = !inCode; continue; }
    if (inCode || !s) continue;
    if (s.startsWith("<")) { const c = cleanMarkdown(s); if (c.length >= 40) return c; continue; }
    if (s.startsWith("#") || s.startsWith("|") || s.startsWith(">")) continue;
    if (s.toUpperCase() === s && (s.match(/[A-Za-z]/g)?.length ?? 0) > 3 && s.length < 90) continue;
    if (s.startsWith("- ") || s.startsWith("* ") || s.startsWith("1. ") || s.startsWith("---")) continue;
    if (s.length < 40) continue;
    return cleanMarkdown(s);
  }
  return "";
}

const monthNum = (name: string): number | undefined => MONTHS[name.toLowerCase().replace(/\.+$/, "")];
function parseDateText(text: string): [string | null, string] {
  let m = /(20\d{2})-(\d{2})-(\d{2})/.exec(text);
  if (m) return [`${m[1]}-${m[2]}-${m[3]}`, "day"];
  m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(20\d{2})/.exec(text);
  if (m && monthNum(m[1]!)) return [`${m[3]}-${String(monthNum(m[1]!)).padStart(2, "0")}-${String(+m[2]!).padStart(2, "0")}`, "day"];
  m = /(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(20\d{2})/.exec(text);
  if (m && monthNum(m[2]!)) return [`${m[3]}-${String(monthNum(m[2]!)).padStart(2, "0")}-${String(+m[1]!).padStart(2, "0")}`, "day"];
  m = /([A-Za-z]{3,9})\.?\s+(20\d{2})/.exec(text);
  if (m && monthNum(m[1]!)) return [`${m[2]}-${String(monthNum(m[1]!)).padStart(2, "0")}`, "month"];
  m = /(20\d{2})-(\d{2})\b/.exec(text);
  if (m) return [`${m[1]}-${m[2]}`, "month"];
  m = /(20\d{2})/.exec(text);
  if (m) return [m[1]!, "year"];
  return [null, "unknown"];
}

function metadataDate(line: string): [string | null, string] {
  const s = line.trim();
  if (s.startsWith("|") && s.endsWith("|")) {
    const cells = s.replace(/^\|+|\|+$/g, "").split("|").map((c) => c.trim().replace(/^\*+|\*+$/g, "").trim());
    for (let i = 0; i < cells.length - 1; i++) {
      if (METADATA_KEYS.includes(cells[i]!.toLowerCase().replace(/:+$/, "").trim())) {
        const [p, pr] = parseDateText(cells[i + 1]!);
        if (p) return [p, pr];
      }
    }
  }
  if (s.length <= 220) {
    for (const key of METADATA_KEYS) {
      const m = new RegExp(`(?:^|\\*\\*|\\|)\\s*${reEsc(key)}\\b\\s*\\*{0,2}\\s*:?\\s*\\*{0,2}`, "i").exec(s);
      if (!m) continue;
      const rest = s.slice(m.index + m[0].length);
      if (rest.length > 160) continue;
      const [p, pr] = parseDateText(rest);
      if (p) return [p, pr];
    }
  }
  return [null, "unknown"];
}

function extractDate(fm: Record<string, unknown>, stem: string, body: string): [string | null, string, string] {
  for (const key of ["date", "created", "timestamp"]) {
    const v = fm[key];
    if (!v) continue;
    const [p, pr] = parseDateText(String(v));
    if (p) return [p, pr, "frontmatter"];
  }
  const m = /(20\d{2})-(\d{2})-(\d{2})/.exec(stem);
  if (m) return [`${m[1]}-${m[2]}-${m[3]}`, "day", "filename"];
  for (const line of splitLines(body).slice(0, 300)) {
    const [p, pr] = metadataDate(line);
    if (p) return [p, pr, "body"];
  }
  return [null, "unknown", "none"];
}

function normaliseDocType(parts: string[], name: string, fm: Record<string, unknown>): [string, boolean] {
  if (fm.doc_type) return [String(fm.doc_type).trim().toLowerCase(), true];
  const kind = String(fm.type || "").trim().toLowerCase();
  if (kind === "developer-digest" || name === "_digest.md") return ["digest", true];
  if (kind === "evidence-twin") return [String(fm.doc_type || "note").trim().toLowerCase(), false];
  const folder = parts[0] ?? "";
  return FOLDER_DOC_TYPE[folder] ? [FOLDER_DOC_TYPE[folder]!, false] : ["note", false];
}

function loadOldFlags(catalogPath: string): Record<string, { jev_unsure: boolean; empty_text: boolean; source_mirror: boolean }> {
  const flags: Record<string, { jev_unsure: boolean; empty_text: boolean; source_mirror: boolean }> = {};
  if (!existsSync(catalogPath)) return flags;
  for (const line of splitLines(readIgnore(catalogPath))) {
    const m = /^\|\s*\[[^\]]*\]\(([^)]+)\)\s*\|/.exec(line);
    if (!m) continue;
    const cells = line.trim().replace(/^\|+|\|+$/g, "").split("|");
    const flagCell = (cells[cells.length - 1] ?? "").trim();
    flags[pyUnquote(m[1]!)] = { jev_unsure: flagCell.includes("\u2754"), empty_text: flagCell.includes("\u2205"), source_mirror: flagCell.includes("\u{1f4e6}") };
  }
  return flags;
}

function walkMd(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMd(full, out);
    else if (ent.isFile() && ent.name.endsWith(".md")) out.push(full);
  }
  return out;
}

function relParts(evidence: string, full: string): string[] {
  return path.relative(evidence, full).split(path.sep);
}

function eligibleFiles(evidence: string): string[] {
  return walkMd(evidence).sort((a, b) => {
    const pa = relParts(evidence, a), pb = relParts(evidence, b);
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) { const c = cmpStr(pa[i]!, pb[i]!); if (c !== 0) return c; }
    return pa.length - pb.length;
  }).filter((p) => {
    const parts = relParts(evidence, p);
    const posix = parts.join("/");
    return !parts.includes("_originals") && !parts.some((x) => x.endsWith(".assets")) &&
      !TOP_LEVEL_INDEX.has(posix) && !MIRROR_READMES.has(posix) && !path.basename(p).startsWith(".");
  });
}

function buildRow(evidence: string, filePath: string, oldFlags: Record<string, { jev_unsure: boolean; empty_text: boolean; source_mirror: boolean }>): Record<string, unknown> {
  const parts = relParts(evidence, filePath);
  const relPosix = parts.join("/");
  const name = path.basename(filePath);
  const stem = stemOf(name);
  const [fm, body] = parseFrontmatter(readIgnore(filePath));
  const [docType, explicitType] = normaliseDocType(parts, name, fm);
  const title = String(fm.title || firstHeading(body) || stem).trim();
  const topic = fm.topic ? String(fm.topic).trim() : null;
  let sensitivity = String(fm.sensitivity || "").trim().toLowerCase() || null;
  if (!sensitivity) sensitivity = (parts[0] === "Confidential" || fm.confidential === true) ? "confidential" : "internal";
  let [date, precision, dateSource] = extractDate(fm, stem, body);
  if (fm.date_source) dateSource = String(fm.date_source).trim();
  if (fm.date_precision) precision = String(fm.date_precision).trim();
  let summary = "";
  if (sensitivity !== "confidential") summary = fm.description ? cleanMarkdown(String(fm.description)) : firstParagraph(body);
  if (!summary) summary = cleanMarkdown(String(fm.description || "")) || title;
  summary = Array.from(summary).slice(0, 300).join("").trimEnd();
  let original: unknown = fm.original;
  if (!original && fm.source && (String(fm.source).startsWith("/") || String(fm.source).startsWith("http"))) original = fm.source;
  const origStr = original ? String(original).trim() : null;
  const sourceStatus = origStr && origStr.startsWith("/") ? (existsSync(origStr) ? "ok" : "missing") : "not_applicable";
  let related = fm.related || [];
  if (typeof related === "string") related = [related];
  const relArr = (related as unknown[]).map((x) => String(x).trim()).filter(Boolean);
  const old = oldFlags[relPosix] ?? {};
  const mirror = parts.length >= 2 && parts[0] === "Sources" && ["Architecture", "Architecture-Private", "Developer"].includes(parts[1]!) ? parts[1]! : null;
  return {
    schema: SCHEMA_VERSION, path: relPosix, title, doc_type: docType, topic, sensitivity, date,
    date_precision: precision, date_source: dateSource, summary, canonical: true, duplicate_of: null,
    source_mirror: mirror, original: origStr, original_status: origStr ? "recorded" : "not_recorded",
    source_status: sourceStatus, twin_of: fm.twin_of ? String(fm.twin_of).trim() : null,
    format: fm.format ? String(fm.format).trim() : null, jev_unsure: Boolean((old as { jev_unsure?: boolean }).jev_unsure),
    empty_text: Boolean((old as { empty_text?: boolean }).empty_text), needs_tag: !(explicitType && topic), related: relArr,
  };
}

function collectRows(vault: string): [Record<string, unknown>[], Record<string, unknown>] {
  const evidence = path.join(vault, "Evidence");
  const oldFlags = loadOldFlags(path.join(evidence, "CATALOG.md"));
  const files = eligibleFiles(evidence);
  const rows = files.map((f) => buildRow(evidence, f, oldFlags));
  const curated: Record<string, string> = {};
  for (const r of rows) if (!String(r.path).startsWith("Sources/")) { const k = stemOf(String(r.path)).toLowerCase(); if (!Object.hasOwn(curated, k)) curated[k] = String(r.path); }
  for (const r of rows) if (String(r.path).startsWith("Sources/")) { const k = stemOf(String(r.path)).toLowerCase(); if (Object.hasOwn(curated, k)) { r.canonical = false; r.duplicate_of = curated[k]; } }
  rows.sort((a, b) => cmpStr(String(a.path), String(b.path)));
  const excluded = walkMd(evidence).filter((f) => relParts(evidence, f).includes("_originals")).length;
  const meta = {
    schema: SCHEMA_VERSION,
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    vault, row_count: rows.length, eligible_files: files.length, excluded_originals: excluded,
    generator: "evidence_catalog.py",
  };
  return [rows, meta];
}

function renderCatalog(rows: Record<string, unknown>[]): string {
  const grouped: Record<string, Record<string, unknown>[]> = {};
  for (const r of rows) (grouped[String(r.doc_type)] ??= []).push(r);
  const lines = [
    "---", "type: index", 'title: "Evidence catalog"',
    'description: One row per document in Evidence: path, type, topic, sensitivity, date and summary. Generated; do not edit by hand.',
    "---", "", "# Evidence catalog", "",
    `${rows.length} documents. Generated from note frontmatter by \`~/.agents/skills/project-management/scripts/lessons/evidence_catalog.py\`.`,
    "Machine-readable copy: `catalog.jsonl` (same rows, one JSON object per line).", "",
    "Flags: \u{1f512} confidential \u00b7 \u{1f4e6} from a raw mirror under `Sources/` \u00b7 \u2754 Jev was unsure, tag is a best guess \u00b7 \u2205 no extractable text (image-only original) \u00b7 \u2605 canonical copy \u00b7 \u21b3 duplicate of a curated copy", "",
  ];
  for (const [docType, heading] of TYPE_HEADINGS) {
    const subset = grouped[docType];
    if (!subset?.length) continue;
    lines.push(`## ${heading} \u2014 ${subset.length}`, "", "| Path | Topic | Date | Summary | Flags |", "|---|---|---|---|---|");
    for (const r of subset) {
      const f: string[] = [];
      if (r.sensitivity === "confidential") f.push("\u{1f512}");
      if (r.source_mirror) f.push("\u{1f4e6}");
      if (r.jev_unsure) f.push("\u2754");
      if (r.empty_text) f.push("\u2205");
      f.push(r.canonical ? "\u2605" : "\u21b3");
      const esc = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|");
      lines.push(`| [${esc(r.title)}](${pyQuote(String(r.path), "/")}) | ${esc(r.topic)} | ${r.date || ""} | ${esc(r.summary)} | ${f.join(" ")} |`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

const writeAtomic = (p: string, text: string): void => { const t = p + ".tmp"; writeFileSync(t, text, "utf8"); renameSync(t, p); };

function build(vault: string): number {
  const evidence = path.join(vault, "Evidence");
  if (!existsSync(evidence) || !statSync(evidence).isDirectory()) { process.stderr.write(`error: no Evidence folder at ${evidence}\n`); return 2; }
  const [rows, meta] = collectRows(vault);
  writeAtomic(path.join(evidence, "catalog.jsonl"), rows.map((r) => pyJsonSort(r)).join("\n") + "\n");
  writeAtomic(path.join(evidence, "catalog.meta.json"), pyJsonSort(meta, 2) + "\n");
  writeAtomic(path.join(evidence, "CATALOG.md"), renderCatalog(rows));
  process.stdout.write(`built ${meta.row_count} rows; excluded ${meta.excluded_originals} originals\n`);
  return 0;
}

function check(vault: string): number {
  const evidence = path.join(vault, "Evidence");
  const jsonlPath = path.join(evidence, "catalog.jsonl");
  if (!existsSync(jsonlPath)) { process.stderr.write("error: catalog.jsonl missing\n"); return 2; }
  const rows: Record<string, unknown>[] = [], errors: string[] = [];
  splitLines(readFileSync(jsonlPath, "utf8")).forEach((line, idx) => {
    if (!line.trim()) return;
    try { rows.push(JSON.parse(line) as Record<string, unknown>); }
    catch (e) { errors.push(`line ${idx + 1}: ${(e as Error).message}`); }
  });
  const counts = new Map<string, number>();
  for (const r of rows) if (typeof r.path === "string") counts.set(r.path, (counts.get(r.path) ?? 0) + 1);
  const dups = [...counts.entries()].filter(([, c]) => c > 1).map(([k]) => k).sort(cmpStr);
  if (dups.length) errors.push(`duplicate paths: [${dups.slice(0, 5).map((d) => `'${d}'`).join(", ")}]`);
  for (const r of rows) {
    const p = r.path as string | undefined;
    if (!p || !existsSync(path.join(evidence, p))) errors.push(`missing file: ${p ?? "None"}`);
    if (r.canonical === false && !r.duplicate_of) errors.push(`non-canonical without duplicate_of: ${p ?? "None"}`);
  }
  const canonical = new Set(rows.filter((r) => r.canonical).map((r) => r.path));
  for (const r of rows) if (r.duplicate_of && !canonical.has(r.duplicate_of)) errors.push(`duplicate_of target not canonical: ${r.duplicate_of}`);
  if (errors.length) {
    for (const e of errors.slice(0, 20)) process.stderr.write(`error: ${e}\n`);
    process.stderr.write(`${errors.length} errors\n`);
    return 1;
  }
  process.stdout.write(`check OK: ${rows.length} rows\n`);
  return 0;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let vault: string | undefined, cmd: string | undefined;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (key === "--vault") {
      vault = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die("argument --vault: expected one argument"));
    } else if (a.startsWith("-") && a !== "-") unknown.push(a);
    else if (cmd === undefined) {
      if (a !== "build" && a !== "check") die(`argument command: invalid choice: '${a}' (choose from build, check)`);
      cmd = a;
    } else unknown.push(a);
  }
  const missing: string[] = [];
  if (cmd === undefined) missing.push("command");
  if (vault === undefined) missing.push("--vault");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);
  return cmd === "build" ? build(vault!) : check(vault!);
}

if (import.meta.main) process.exit(main());
