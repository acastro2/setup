#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./evidence_catalog";

const TOPIC_HUB: Record<string, string> = {
  "Security & Identity": "Security & Identity",
  "Snowflake & Data": "Snowflake & Data",
  "Terraform & AWS IaC": "Terraform & AWS IaC",
  "Observability & Grafana": "Observability & Grafana",
  "Data Pipelines": "Data Pipelines",
  "AWS Ops": "AWS Ops",
  "Product Incident Debugging": "Product Incident Debugging",
  "Delivery & Docs": "Delivery & Docs",
  "Hiring & People": "Hiring & People",
  "Tooling, MCP & Skills": "Tooling, MCP & Skills",
  "AI & Agents": "Tooling, MCP & Skills",
};
const STOP = new Set([
  "that", "this", "with", "from", "have", "were", "when", "then", "than",
  "which", "while", "after", "before", "into", "over", "under", "between",
  "about", "other", "their", "there", "these", "those", "using", "used",
  "make", "made", "does", "doesn", "also", "more", "most", "only", "just",
  "like", "need", "needs", "must", "should", "would", "could", "will",
]);
const PROG = path.basename(process.argv[1] || "evidence_links.ts");
const USAGE = `usage: ${PROG} [-h] --vault VAULT [--hub-links]\n${" ".repeat(7 + PROG.length + 1)}{propose,apply,verify}`;
const HELP = `${USAGE}\n\nPropose, apply, or verify Evidence cross-links.\n\npositional arguments:\n  {propose,apply,verify}\n\noptions:\n  -h, --help            show this help message and exit\n  --vault VAULT\n  --hub-links           apply deterministic topic-hub links\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

interface CatalogRow { path: string; title: string; summary: string; topic?: string | null; related?: string[] }
interface BardNote { title: string; description: string; source: string; resource: string; repo: string }

const loadRows = (evidence: string): CatalogRow[] => {
  const p = path.join(evidence, "catalog.jsonl");
  if (!existsSync(p)) { process.stderr.write("catalog.jsonl missing; run evidence_catalog.py build first\n"); process.exit(1); }
  return readFileSync(p, "utf8").split(/\r?\n|\r/).filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as CatalogRow);
};
function loadBard(vault: string): Record<string, BardNote> {
  const bardDir = path.join(vault, "Bard");
  const notes: Record<string, BardNote> = {};
  if (!existsSync(bardDir)) return notes;
  for (const name of readdirSync(bardDir).filter((f) => f.endsWith(".md"))) {
    const full = path.join(bardDir, name);
    const stem = name.slice(0, -3);
    const [fm] = parseFrontmatter(readFileSync(full).toString("utf8"));
    notes[stem] = {
      title: String(fm.title || stem), description: String(fm.description || ""),
      source: String(fm.source || ""), resource: String(fm.resource || ""), repo: String(fm.repo || ""),
    };
  }
  return notes;
}
const tokens = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((t) => !STOP.has(t)));
const csvCell = (v: string): string => /[,"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
const writeCsvRow = (cols: string[]): void => { process.stdout.write(cols.map(csvCell).join(",") + "\r\n"); };
const fmt2 = (x: number): string => {
  const scaled = x * 100;
  const f = Math.floor(scaled), diff = scaled - f;
  const r = Math.abs(diff - 0.5) < 1e-12 ? (f % 2 === 0 ? f : f + 1) : Math.round(scaled);
  return (r / 100).toFixed(2);
};

function hardLinks(row: CatalogRow, text: string, bard: Record<string, BardNote>): [string, string, string][] {
  const found: [string, string, string][] = [];
  const byTitle: Record<string, string> = {};
  for (const [name, v] of Object.entries(bard)) byTitle[v.title.toLowerCase()] = name;
  const tl = row.title.toLowerCase();
  if (Object.hasOwn(byTitle, tl)) found.push(["hard_title", byTitle[tl]!, "exact title"]);
  const sources = new Set(Object.values(bard).map((v) => v.source).filter(Boolean));
  for (const s of new Set(text.match(/ses_[A-Za-z0-9]+/g) ?? [])) {
    if (sources.has(s)) {
      const note = Object.entries(bard).find(([, v]) => v.source === s)![0];
      found.push(["hard_session", note, s]);
    }
  }
  const prToNote: Record<string, string> = {};
  for (const [name, v] of Object.entries(bard)) if (v.resource.includes("github.com") && v.resource.includes("/pull/")) prToNote[v.resource] = name;
  for (const u of new Set(text.match(/https:\/\/github\.com\/[^\s\]\)]+\/pull\/\d+/g) ?? [])) {
    if (Object.hasOwn(prToNote, u)) found.push(["hard_pr", prToNote[u]!, u]);
  }
  return found;
}

function softLinks(row: CatalogRow, bard: Record<string, BardNote>, limit = 3): [number, string][] {
  const et = tokens(`${row.title} ${row.summary}`);
  const scored: [number, string][] = [];
  for (const [name, v] of Object.entries(bard)) {
    const bt = tokens(`${v.title} ${v.description} ${v.repo}`);
    let inter = 0;
    for (const t of et) if (bt.has(t)) inter++;
    const union = et.size + bt.size - inter;
    const score = inter / Math.max(1, union);
    if (score >= 0.10) scored.push([score, name]);
  }
  scored.sort((a, b) => (b[0] !== a[0] ? b[0] - a[0] : (b[1] < a[1] ? -1 : b[1] > a[1] ? 1 : 0)));
  return scored.slice(0, limit);
}

export const hubLink = (row: { topic?: string | null }): string | null => {
  const hub = TOPIC_HUB[row.topic || ""];
  return hub ? `Bard/${hub}` : null;
};

export function setRelated(text: string, links: string[]): [string, boolean] {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return [text, false];
  const [fm] = parseFrontmatter(text);
  let existing = (fm.related || []) as unknown;
  if (typeof existing === "string") existing = [existing];
  const merged: string[] = [];
  for (const link of [...(existing as unknown[]), ...links]) {
    let v = String(link).trim();
    if (v.startsWith("[[") && v.endsWith("]]")) v = v.slice(2, -2).trim();
    if (v && !merged.includes(v)) merged.push(v);
  }
  if (!merged.length) return [text, false];
  const out: string[] = [];
  let skipping = false;
  for (const line of m[1]!.split(/\r?\n|\r/)) {
    if (line.startsWith("related:")) { skipping = true; continue; }
    if (skipping && line.trimStart().startsWith("- ")) continue;
    skipping = false;
    out.push(line);
  }
  out.push("related:", ...merged.map((l) => `  - "[[${l}]]"`));
  return [`---\n${out.join("\n")}\n---\n` + text.slice(m[0].length), true];
}

function propose(vault: string): number {
  const evidence = path.join(vault, "Evidence");
  const rows = loadRows(evidence).filter((r) => !r.path.startsWith("Sources/"));
  const bard = loadBard(vault);
  writeCsvRow(["evidence_path", "kind", "target", "score", "reason"]);
  for (const row of rows) {
    const text = readFileSync(path.join(evidence, row.path)).toString("utf8");
    for (const [kind, target, reason] of hardLinks(row, text, bard)) writeCsvRow([row.path, kind, target, "1.00", reason]);
    for (const [score, target] of softLinks(row, bard)) writeCsvRow([row.path, "soft", target, fmt2(score), "token overlap"]);
    const hub = hubLink(row);
    if (hub) writeCsvRow([row.path, "hub", hub, "1.00", `topic: ${row.topic}`]);
  }
  return 0;
}

function apply(vault: string, hubLinks: boolean): number {
  const evidence = path.join(vault, "Evidence");
  const rows = loadRows(evidence).filter((r) => !r.path.startsWith("Sources/"));
  const bard = loadBard(vault);
  let changed = 0, hardCount = 0, hubCount = 0;
  for (const row of rows) {
    const p = path.join(evidence, row.path);
    const text = readFileSync(p).toString("utf8");
    const links: string[] = [];
    for (const [, target] of hardLinks(row, text, bard)) { links.push(target); hardCount++; }
    if (hubLinks) { const hub = hubLink(row); if (hub) { links.push(hub); hubCount++; } }
    if (!links.length) continue;
    const [newText, ok] = setRelated(text, links);
    if (ok && newText !== text) { writeFileSync(p, newText, "utf8"); changed++; }
  }
  process.stdout.write(`links applied: ${changed} files; hard ${hardCount}; hub ${hubCount}\n`);
  return 0;
}

function verify(vault: string): number {
  const rows = loadRows(path.join(vault, "Evidence"));
  const broken: [string, string][] = [];
  let total = 0;
  for (const row of rows) {
    for (const link of row.related || []) {
      total++;
      let t = String(link).trim();
      if (t.startsWith("[[") && t.endsWith("]]")) t = t.slice(2, -2);
      t = t.split("|")[0]!.split("#")[0]!.trim();
      const targetPath = path.join(vault, t.toLowerCase().endsWith(".md") ? t : t + ".md");
      if (!existsSync(targetPath)) broken.push([row.path, t]);
    }
  }
  if (broken.length) {
    for (const [p, t] of broken.slice(0, 20)) process.stderr.write(`broken: ${p} -> ${t}\n`);
    process.stderr.write(`${broken.length} broken links\n`);
    return 1;
  }
  process.stdout.write(`links OK: ${total} links\n`);
  return 0;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let vault: string | undefined, hubLinks = false, cmd: string | undefined;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    if (a === "--hub-links") { hubLinks = true; continue; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (key === "--vault") {
      vault = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die("argument --vault: expected one argument"));
    } else if (a.startsWith("-") && a !== "-") unknown.push(a);
    else if (cmd === undefined) {
      if (a !== "propose" && a !== "apply" && a !== "verify") die(`argument command: invalid choice: '${a}' (choose from propose, apply, verify)`);
      cmd = a;
    } else unknown.push(a);
  }
  const missing: string[] = [];
  if (cmd === undefined) missing.push("command");
  if (vault === undefined) missing.push("--vault");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);
  return cmd === "propose" ? propose(vault!) : cmd === "apply" ? apply(vault!, hubLinks) : verify(vault!);
}

if (import.meta.main) process.exit(main());
