#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, utimesSync } from "node:fs";
import path from "node:path";

const PROG = path.basename(process.argv[1] || "evidence_restore.ts");
const USAGE = `usage: ${PROG} [-h] --backup BACKUP --vault VAULT [--dry-run]`;
const HELP = `${USAGE}\n\nRestore Evidence files from a backup manifest.\n\noptions:\n  -h, --help       show this help message and exit\n  --backup BACKUP\n  --vault VAULT\n  --dry-run\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

function sha256(filePath: string): string {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1 << 20);
  const fd = openSync(filePath, "r");
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let backup: string | undefined, vault: string | undefined, dryRun = false;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    if (a === "--dry-run") { dryRun = true; continue; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (key === "--backup" || key === "--vault") {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die(`argument ${key}: expected one argument`));
      if (key === "--backup") backup = v; else vault = v;
    } else unknown.push(a);
  }
  const missing: string[] = [];
  if (backup === undefined) missing.push("--backup");
  if (vault === undefined) missing.push("--vault");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);

  const manifestPath = path.join(backup!, "manifest.json");
  if (!existsSync(manifestPath)) { process.stderr.write(`error: no manifest at ${manifestPath}\n`); return 2; }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ path: string; sha256: string }>;
  const evidence = path.join(vault!, "Evidence");
  let missingCount = 0, bad = 0, restored = 0;
  for (const row of manifest) {
    const source = path.join(backup!, "Evidence", row.path);
    const target = path.join(evidence, row.path);
    if (!existsSync(source)) { process.stderr.write(`missing backup file: ${row.path}\n`); missingCount++; continue; }
    if (sha256(source) !== row.sha256) { process.stderr.write(`backup hash mismatch: ${row.path}\n`); bad++; continue; }
    if (dryRun) { restored++; continue; }
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
    const st = statSync(source);
    try { chmodSync(target, st.mode); } catch {}
    try { utimesSync(target, st.atime, st.mtime); } catch {}
    if (sha256(target) !== row.sha256) { process.stderr.write(`restore hash mismatch: ${row.path}\n`); bad++; continue; }
    restored++;
  }
  process.stdout.write(`${dryRun ? "verified" : "restored"}: ${restored}; missing: ${missingCount}; bad: ${bad}\n`);
  return missingCount || bad ? 1 : 0;
}

if (import.meta.main) process.exit(main());
