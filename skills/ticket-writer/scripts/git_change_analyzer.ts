#!/usr/bin/env bun
/**
 * Git Change Analyzer - Extract intent from git diffs and commits.
 *
 * Analyzes git history to understand what changed and why, then
 * extracts structured information for work item creation.
 */
import path from "node:path";

const PY_WS_SET = new Set([0x9, 0xa, 0xb, 0xc, 0xd, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]);
const isPyWs = (cp: number) => PY_WS_SET.has(cp) || (cp >= 0x2000 && cp <= 0x200a);
const pyStrip = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && isPyWs(s.codePointAt(a)!)) a += s.codePointAt(a)! > 0xffff ? 2 : 1;
  while (b > a) {
    const c = s.charCodeAt(b - 1);
    const cp = c >= 0xdc00 && c <= 0xdfff && b - 2 >= a ? s.codePointAt(b - 2)! : c;
    if (!isPyWs(cp)) break;
    b -= cp > 0xffff ? 2 : 1;
  }
  return s.slice(a, b);
};
const cpCmp = (a: string, b: string) => {
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!, cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1; j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
};
const pyStr = (s: string) => {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34) out += '\\"';
    else if (c === 92) out += "\\\\";
    else if (c === 8) out += "\\b";
    else if (c === 12) out += "\\f";
    else if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c < 32 || c > 127) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += s[i];
  }
  return out + '"';
};
const pyJson = (val: unknown, depth = 0): string => {
  if (val === null) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") return pyStr(val);
  const pad = "  ".repeat(depth + 1), close = "  ".repeat(depth);
  if (Array.isArray(val)) return val.length ? `[\n${val.map((v) => pad + pyJson(v, depth + 1)).join(",\n")}\n${close}]` : "[]";
  const entries = Object.entries(val as Record<string, unknown>);
  return entries.length ? `{\n${entries.map(([k, v]) => `${pad}${pyStr(k)}: ${pyJson(v, depth + 1)}`).join(",\n")}\n${close}}` : "{}";
};

interface ChangeIntent {
  action: string;
  target: string;
  motivation: string;
  impact: string;
  scope: string;
  commits: string[];
  files_changed: string[];
}

const DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
function runGitCommand(cmd: string[]): string {
  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    process.stderr.write(`Git command failed: ${cmd.join(" ")}\n`);
    process.stderr.write(`Error: ${DECODER.decode(res.stderr)}\n`);
    return "";
  }
  return pyStrip(DECODER.decode(res.stdout));
}

function getCommitsInBranch(baseBranch = "main"): string[] {
  const output = runGitCommand(["git", "log", `${baseBranch}..HEAD`, "--oneline", "--no-merges"]);
  if (!output) return [];
  const commits: string[] = [];
  for (const line of output.split("\n")) {
    if (!pyStrip(line)) continue;
    const sp = line.indexOf(" ");
    if (sp !== -1) commits.push(line.slice(sp + 1));
  }
  return commits;
}

const getChangedFiles = (baseBranch = "main"): string[] =>
  runGitCommand(["git", "diff", `${baseBranch}..HEAD`, "--name-only"]).split("\n").map(pyStrip).filter(Boolean);

const CONVENTIONAL_RE = /^(?<type>[\p{L}\p{N}_]+)(?:\((?<scope>[^)]+)\))?: (?<subject>.+)$/u;
function parseConventionalCommit(message: string) {
  const m = CONVENTIONAL_RE.exec(message);
  if (m?.groups) return { type: m.groups.type, scope: m.groups.scope ?? "", subject: m.groups.subject };
  return { type: "", scope: "", subject: message };
}

const ACTION_MAP: Record<string, string> = {
  feat: "Added", feature: "Added", add: "Added", fix: "Fixed", bugfix: "Fixed",
  refactor: "Refactored", remove: "Removed", delete: "Removed", update: "Updated",
  docs: "Documented", test: "Tested", chore: "Updated", perf: "Optimized", security: "Secured",
};
const determineAction = (commitType: string) => ACTION_MAP[commitType.toLowerCase()] ?? "Modified";

function inferScopeFromFiles(files: string[]): string {
  if (!files.length) return "Unknown";
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length > 1) dirs.add(parts[0]);
  }
  return dirs.size ? [...dirs].sort(cpCmp).join(", ") : "General";
}

const MOTIVATION_KEYWORDS: [string, string][] = [
  ["fix", "to resolve an issue"], ["bug", "to fix a bug"], ["feat", "to add new functionality"],
  ["add", "to add new capability"], ["update", "to improve existing functionality"],
  ["refactor", "to improve code quality"], ["security", "to address security concerns"],
  ["perf", "to improve performance"],
];
function inferMotivation(commits: string[], files: string[]): string {
  for (const commit of commits) {
    const lower = commit.toLowerCase();
    for (const [kw, motivation] of MOTIVATION_KEYWORDS) if (lower.includes(kw)) return motivation;
  }
  if (files.some((f) => f.toLowerCase().includes("test"))) return "to improve test coverage";
  if (files.some((f) => f.toLowerCase().includes("doc"))) return "to improve documentation";
  return "to implement required changes";
}

function inferImpact(action: string, target: string): string {
  const t = target.toLowerCase();
  if (action === "Added" || action === "Implemented") return `Users can now ${t}`;
  if (action === "Fixed") return `Users no longer experience issues with ${t}`;
  if (action === "Refactored") return `System is more maintainable with improved ${t}`;
  if (action === "Optimized") return `Users experience better performance in ${t}`;
  return `Changes to ${t} are now in effect`;
}

function analyzeChanges(baseBranch = "main"): ChangeIntent {
  const commits = getCommitsInBranch(baseBranch);
  const files = getChangedFiles(baseBranch);
  if (!commits.length) {
    return { action: "Unknown", target: "Unknown", motivation: "No changes detected", impact: "None", scope: "Unknown", commits: [], files_changed: files };
  }
  const parsed = parseConventionalCommit(commits[0]);
  const action = determineAction(parsed.type);
  const scope = parsed.scope || inferScopeFromFiles(files);
  const target = parsed.subject;
  return {
    action, target, motivation: inferMotivation(commits, files),
    impact: inferImpact(action, target), scope, commits, files_changed: files,
  };
}

function main(): void {
  const prog = path.basename(process.argv[1] || "git_change_analyzer.ts");
  const usage = `usage: ${prog} [-h] [--base-branch BASE_BRANCH] [--json]`;
  const dieArg = (msg: string): never => { process.stderr.write(`${usage}\n${prog}: error: ${msg}\n`); process.exit(2); };
  let baseBranch = "main", asJson = false, stopOpts = false;
  const bad: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopOpts && a === "--") { stopOpts = true; continue; }
    if (!stopOpts && (a === "-h" || a === "--help")) {
      console.log(`${usage}\n\nAnalyze git changes and extract intent for work items\n\noptions:\n  -h, --help            show this help message and exit\n  --base-branch BASE_BRANCH\n                        Base branch to compare against (default: main)\n  --json                Output as JSON`);
      return;
    }
    if (!stopOpts && a === "--json") { asJson = true; continue; }
    if (!stopOpts && (a === "--base-branch" || a.startsWith("--base-branch="))) {
      baseBranch = a === "--base-branch" ? (i + 1 < argv.length ? argv[++i] : dieArg("argument --base-branch: expected one argument")) : a.slice(14);
      continue;
    }
    bad.push(a);
  }
  if (bad.length) dieArg(`unrecognized arguments: ${bad.join(" ")}`);

  const intent = analyzeChanges(baseBranch);
  if (asJson) {
    console.log(pyJson(intent));
    return;
  }
  console.log(`Action: ${intent.action}`);
  console.log(`Target: ${intent.target}`);
  console.log(`Scope: ${intent.scope}`);
  console.log(`Motivation: ${intent.motivation}`);
  console.log(`Impact: ${intent.impact}`);
  console.log(`\nCommits (${intent.commits.length}):`);
  for (const c of intent.commits) console.log(`  - ${c}`);
  console.log(`\nFiles changed (${intent.files_changed.length}):`);
  for (const f of intent.files_changed.slice(0, 10)) console.log(`  - ${f}`);
  if (intent.files_changed.length > 10) console.log(`  ... and ${intent.files_changed.length - 10} more`);
}

main();
