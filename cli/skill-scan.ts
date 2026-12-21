// Offline static security gate for skills/ using cisco-ai-skill-scanner==2.3.2.
// Fails only on HIGH/CRITICAL findings not listed in scripts/skill-scan-baseline.txt.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const ROOT = path.resolve(import.meta.dir, "..");
const SCANNER_PKG = "cisco-ai-skill-scanner==2.3.2";

const skillsDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, "skills");
const baselinePath = process.env.SKILL_SCAN_BASELINE ?? path.join(ROOT, "scripts", "skill-scan-baseline.txt");
const tmp = mkdtempSync(path.join(tmpdir(), "skill-scan-"));
const reportPath = path.join(tmp, "report.json");

try {
  const scan = Bun.spawnSync(
    ["uvx", "--from", SCANNER_PKG, "skill-scanner", "scan-all", skillsDir, "--recursive", "--format", "json", "--output-json", reportPath],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (scan.exitCode !== 0 || !existsSync(reportPath)) {
    process.stderr.write(`skill-scan: scanner failed with exit ${scan.exitCode}\n`);
    process.exit(1);
  }

  const baseline = new Set(
    readFileSync(baselinePath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#")),
  );
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    summary?: { total_skills_scanned?: number };
    results?: Array<{ skill_name?: string; skill_directory?: string; findings?: Array<{ severity?: string; rule_id?: string; file_path?: string; line_number?: number; title?: string }> }>;
  };

  const current = new Map<string, { line?: number; title?: string }>();
  for (const res of report.results ?? []) {
    const skill = res.skill_name || res.skill_directory || "";
    for (const f of res.findings ?? []) {
      const sev = (f.severity ?? "").toUpperCase();
      if (sev !== "HIGH" && sev !== "CRITICAL") continue;
      const rule = f.rule_id ?? "";
      const file = f.file_path ?? "";
      if (rule.startsWith("BYTECODE_") && file.includes("__pycache__/") && file.endsWith(".pyc")) continue;
      const key = `${sev}\t${skill}\t${rule}\t${file}`;
      if (!current.has(key)) current.set(key, { line: f.line_number, title: f.title });
    }
  }

  const newKeys = [...current.keys()].filter((k) => !baseline.has(k)).sort();
  process.stdout.write(
    `skill-scan: scanned ${report.summary?.total_skills_scanned ?? 0} skills, ${current.size} unique HIGH/CRITICAL keys (${baseline.size} baselined, ${newKeys.length} new)\n`,
  );
  if (newKeys.length > 0) {
    process.stderr.write("FAIL: new HIGH/CRITICAL findings detected:\n");
    for (const key of newKeys) {
      const sample = current.get(key) ?? {};
      process.stderr.write(`  ${key}${sample.line ? `:${sample.line}` : ""}  ${sample.title ?? ""}\n`);
    }
    process.exit(1);
  }
  process.stdout.write("OK: no new HIGH/CRITICAL skill findings\n");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
