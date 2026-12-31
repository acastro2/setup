#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const PROG = path.basename(process.argv[1] || "evidence_dates.ts");
const USAGE = `usage: ${PROG} [-h] --vault VAULT [--report REPORT] {propose,apply}`;
const HELP = `${USAGE}\n\nPropose or apply Evidence document dates.\n\npositional arguments:\n  {propose,apply}\n\noptions:\n  -h, --help       show this help message and exit\n  --vault VAULT\n  --report REPORT\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

export interface CatalogRow { path: string; date: string | null; date_precision: string; date_source: string; [k: string]: unknown }

export const loadRows = (evidence: string): CatalogRow[] => {
  const p = path.join(evidence, "catalog.jsonl");
  if (!existsSync(p)) { process.stderr.write("catalog.jsonl missing; run evidence_catalog.py build first\n"); process.exit(1); }
  return readFileSync(p, "utf8").split(/\r?\n|\r/).filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as CatalogRow);
};
const curatedRows = (rows: CatalogRow[]): CatalogRow[] => rows.filter((r) => !r.path.startsWith("Sources/"));
const dateSnippet = (p: string, date: string): string => {
  if (!date) return "";
  const lines = readFileSync(p).toString("utf8").split(/\r?\n|\r/).slice(0, 300);
  for (const line of lines) if (line.includes(date) || line.includes(date.slice(0, 7))) return line.trim().slice(0, 160);
  return "";
};
const csvCell = (v: string): string => /[,"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
const writeCsvRow = (cols: string[]): void => { process.stdout.write(cols.map(csvCell).join(",") + "\r\n"); };

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuote) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuote = false; }
      else field += c;
    } else if (c === '"') inQuote = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const headers = rows[0]!;
  return rows.slice(1).map((r) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => { obj[h] = r[idx] ?? ""; });
    return obj;
  });
}

export function setFrontmatter(text: string, updates: Record<string, string>): [string, boolean] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return [text, false];
  const lines = match[1]!.split(/\r?\n|\r/);
  const replaced = new Set<string>();
  const output: string[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    const key = colon !== -1 ? line.slice(0, colon).trim() : "";
    if (Object.hasOwn(updates, key)) { output.push(`${key}: ${updates[key]}`); replaced.add(key); }
    else output.push(line);
  }
  for (const [key, value] of Object.entries(updates)) if (!replaced.has(key)) output.push(`${key}: ${value}`);
  return [`---\n${output.join("\n")}\n---\n` + text.slice(match[0].length), true];
}

function propose(vault: string): number {
  const evidence = path.join(vault, "Evidence");
  writeCsvRow(["path", "date", "date_precision", "date_source", "snippet"]);
  for (const row of curatedRows(loadRows(evidence))) {
    writeCsvRow([row.path, row.date || "", row.date_precision, row.date_source, dateSnippet(path.join(evidence, row.path), row.date || "")]);
  }
  return 0;
}

function apply(vault: string, report?: string): number {
  const evidence = path.join(vault, "Evidence");
  const rows = curatedRows(loadRows(evidence));
  let allowed: Set<string> | null = null;
  if (report) {
    allowed = new Set();
    for (const r of parseCsv(readFileSync(report, "utf8"))) allowed.add(r.path ?? "");
  }
  let changed = 0, skipped = 0;
  for (const row of rows) {
    if (!row.date || (allowed !== null && !allowed.has(row.path))) { skipped++; continue; }
    const p = path.join(evidence, row.path);
    const text = readFileSync(p).toString("utf8");
    const [newText, hasFm] = setFrontmatter(text, { date: row.date, date_precision: row.date_precision, date_source: row.date_source });
    if (!hasFm) { skipped++; continue; }
    if (newText !== text) { writeFileSync(p, newText, "utf8"); changed++; }
  }
  process.stdout.write(`dates applied: ${changed}; skipped: ${skipped}\n`);
  return 0;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let vault: string | undefined, report: string | undefined, cmd: string | undefined;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (key === "--vault" || key === "--report") {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die(`argument ${key}: expected one argument`));
      if (key === "--vault") vault = v; else report = v;
    } else if (a.startsWith("-") && a !== "-") unknown.push(a);
    else if (cmd === undefined) {
      if (a !== "propose" && a !== "apply") die(`argument command: invalid choice: '${a}' (choose from propose, apply)`);
      cmd = a;
    } else unknown.push(a);
  }
  const missing: string[] = [];
  if (cmd === undefined) missing.push("command");
  if (vault === undefined) missing.push("--vault");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);
  return cmd === "propose" ? propose(vault!) : apply(vault!, report);
}

if (import.meta.main) process.exit(main());
