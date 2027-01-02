/**
 * Trigger evals for any skill in this repo, under the repo safe-run rules.
 *
 *   bun scripts/run_triggers.ts --skill <name> <out-dir> [--runs 2] [--indices 0,6] [--workers 8] [--rescore]
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pyCmp, splitLines } from "../../scripts/skillcheck/text";

const REPO = path.resolve(import.meta.dir, "../../skills");
const PROG = path.basename(import.meta.filename);
// No pinned model: the host default applies unless ANTHROPIC_MODEL names one.
const MODEL = process.env.ANTHROPIC_MODEL ?? null;
const TIMEOUT_MS = 180_000;
const THRESHOLD = 0.5;
const USAGE = `usage: ${PROG} [-h] --skill SKILL [--runs RUNS] [--indices INDICES]
                       [--workers WORKERS] [--rescore]
                       out`;
const HELP = `${USAGE}

positional arguments:
  out

options:
  -h, --help         show this help message and exit
  --skill SKILL
  --runs RUNS
  --indices INDICES  comma list of query indexes to run; default all
  --workers WORKERS
  --rescore          no new runs: re-read the saved transcripts and rewrite
                     results.json`;

const ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR",
];

interface Query { query: string; should_trigger: boolean; }

function queryAt(queries: readonly Query[], i: number): Query {
  const q = queries[i < 0 ? queries.length + i : i];
  if (q === undefined) throw new Error("IndexError: list index out of range");
  return q;
}

interface RunResult {
  i: number; run: number; query: string; should_trigger: boolean;
  exit: number | null; timed_out: boolean; wall_s: number;
  skills_called: string[]; triggered: boolean; read_skill: string[]; other_tools: string[];
}

function failArgs(msg: string): never {
  console.error(`${USAGE}\n${PROG}: error: ${msg}`);
  process.exit(2);
}

const LONG_OPTIONS = ["--help", "--skill", "--runs", "--indices", "--workers", "--rescore"] as const;
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;

function parsePyInt(v: string): number | undefined {
  const t = v.trim();
  if (!/^[+-]?\d(?:_?\d)*$/.test(t)) return undefined;
  return Number(t.replaceAll("_", ""));
}

function resolveLongOption(name: string): (typeof LONG_OPTIONS)[number] | undefined {
  if ((LONG_OPTIONS as readonly string[]).includes(name)) return name as (typeof LONG_OPTIONS)[number];
  const matches = LONG_OPTIONS.filter((opt) => opt.startsWith(name));
  if (matches.length > 1) failArgs(`ambiguous option: ${name} could match ${matches.join(", ")}`);
  return matches[0];
}

function parseArgs(argv: string[]) {
  let skill: string | undefined, out: string | undefined, indices: string | undefined;
  let runs = 2, workers = 8, rescore = false;
  const extras: string[] = [];
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!positionalOnly && a === "--") { positionalOnly = true; continue; }
    if (positionalOnly || a === "-" || !a.startsWith("-")) {
      if (out === undefined) out = a;
      else extras.push(a);
      continue;
    }
    if (a === "-h") { console.log(HELP); process.exit(0); }
    if (!a.startsWith("--")) { extras.push(a); continue; }
    const eqAt = a.indexOf("=");
    const base = eqAt >= 0 ? a.slice(0, eqAt) : a;
    const eqVal = eqAt >= 0 ? a.slice(eqAt + 1) : undefined;
    const flag = resolveLongOption(base);
    if (!flag) { extras.push(a); continue; }
    if (flag === "--help") {
      if (eqVal !== undefined) failArgs(`argument -h/--help: ignored explicit argument '${eqVal}'`);
      console.log(HELP); process.exit(0);
    }
    if (flag === "--rescore") {
      if (eqVal !== undefined) failArgs(`argument --rescore: ignored explicit argument '${eqVal}'`);
      rescore = true;
      continue;
    }
    let v = eqVal;
    if (v === undefined) {
      if (i + 1 >= argv.length) failArgs(`argument ${flag}: expected one argument`);
      const next = argv[i + 1];
      if (next.startsWith("-") && next !== "-" && !NEGATIVE_NUMBER.test(next)) {
        failArgs(`argument ${flag}: expected one argument`);
      }
      v = argv[++i];
    }
    if (flag === "--skill") skill = v;
    else if (flag === "--indices") indices = v;
    else if (flag === "--runs") {
      const n = parsePyInt(v);
      if (n === undefined) failArgs(`argument --runs: invalid int value: '${v}'`);
      runs = n;
    } else if (flag === "--workers") {
      const n = parsePyInt(v);
      if (n === undefined) failArgs(`argument --workers: invalid int value: '${v}'`);
      workers = n;
    }
  }
  const missing: string[] = [];
  if (skill === undefined) missing.push("--skill");
  if (out === undefined) missing.push("out");
  if (missing.length) failArgs(`the following arguments are required: ${missing.join(", ")}`);
  if (extras.length) failArgs(`unrecognized arguments: ${extras.join(" ")}`);
  return { skill: skill!, out: out!, runs, indices, workers, rescore };
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function analyse(filePath: string): [string[], string[], string[]] {
  const skills: string[] = [], reads: string[] = [], other: string[] = [];
  for (const line of splitLines(readFileSync(filePath, "utf-8"))) {
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const m = e.message;
    if (e.type !== "assistant" || !m || typeof m !== "object" || Array.isArray(m)) continue;
    const content = (m as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (!c || typeof c !== "object" || (c as Record<string, unknown>).type !== "tool_use") continue;
      const tool = c as Record<string, unknown>;
      const input = (tool.input && typeof tool.input === "object" ? tool.input : {}) as Record<string, unknown>;
      if (tool.name === "Skill") skills.push(typeof input.skill === "string" ? input.skill : "");
      else if (tool.name === "Read") reads.push(typeof input.file_path === "string" ? input.file_path : "");
      else other.push(String(tool.name));
    }
  }
  return [skills, reads, other];
}

const FLOAT_KEYS = new Set(["wall_s", "trigger_rate", "precision", "recall"]);
const pyFloat = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(n));

function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    if (ch === "\\" || ch === quote) out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch.codePointAt(0)! < 0x20 || ch === "\x7f")
      out += "\\x" + ch.codePointAt(0)!.toString(16).padStart(2, "0");
    else out += ch;
  }
  return out + quote;
}

const pyList = (items: string[]) => `[${items.map(pyRepr).join(", ")}]`;

/** Match Python json.dumps(..., ensure_ascii=True) byte-for-byte without post-hoc string replacement. */
function pyJsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code >= 0x7f) out += "\\u" + code.toString(16).padStart(4, "0");
    else out += s[i];
  }
  return out + '"';
}

function pyJson(value: unknown, indent?: number, depth = 0, isFloat = false): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return isFloat ? pyFloat(value) : String(value);
  if (typeof value === "string") return pyJsonString(value);
  const pad = indent !== undefined ? " ".repeat(indent * (depth + 1)) : "";
  const closePad = indent !== undefined ? " ".repeat(indent * depth) : "";
  const itemSep = indent !== undefined ? `,\n${pad}` : ", ";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((v) => pyJson(v, indent, depth + 1));
    return indent !== undefined ? `[\n${pad}${items.join(itemSep)}\n${closePad}]` : `[${items.join(itemSep)}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  const pairs = entries.map(([k, v]) => `${pyJsonString(k)}: ${pyJson(v, indent, depth + 1, FLOAT_KEYS.has(k))}`);
  return indent !== undefined ? `{\n${pad}${pairs.join(itemSep)}\n${closePad}}` : `{${pairs.join(itemSep)}}`;
}

function rescoreRun(skill: string, i: number, k: number, q: Query, dir: string, code: number | null, timedOut: boolean, wall: number): RunResult {
  const [skills, reads, other] = analyse(path.join(dir, "transcript.jsonl"));
  const r: RunResult = {
    i, run: k, query: q.query, should_trigger: q.should_trigger, exit: code,
    timed_out: timedOut, wall_s: wall, skills_called: skills,
    triggered: skills.includes(skill),
    read_skill: reads.filter((x) => x.includes(`/skills/${skill}/`)),
    other_tools: other,
  };
  writeFileSync(path.join(dir, "run.json"), pyJson(r, 2));
  return r;
}

function runOne(outDir: string, skill: string, q: Query, i: number, k: number, rescore: boolean): Promise<RunResult> {
  const dir = path.join(outDir, `q${String(i).padStart(2, "0")}`, `run-${k}`);
  if (rescore) {
    const old = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf-8")) as { exit: number | null; timed_out: boolean; wall_s: number };
    return Promise.resolve(rescoreRun(skill, i, k, q, dir, old.exit, old.timed_out, old.wall_s));
  }
  mkdirSync(dir, { recursive: true });
  const cwd = path.join(outDir, "cwd", randomUUID().replaceAll("-", "").slice(0, 8));
  mkdirSync(cwd, { recursive: true });
  const args = ["-p", ...(MODEL ? ["--model", MODEL] : []), "--strict-mcp-config", "--tools", "Skill,Read", "--output-format", "stream-json", "--verbose", "--", q.query];
  const t0 = performance.now();
  const fd = openSync(path.join(dir, "transcript.jsonl"), "w");
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let fdOpen = true;
    const closeFd = () => { if (fdOpen) { fdOpen = false; closeSync(fd); } };
    const child = spawn("claude", args, { cwd, env: childEnv(), detached: true, stdio: ["ignore", fd, fd] });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
      }
    }, TIMEOUT_MS);
    child.once("error", (err) => { clearTimeout(timer); closeFd(); reject(err); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      closeFd();
      const signum = signal ? os.constants.signals[signal as keyof typeof os.constants.signals] : undefined;
      const exitCode = code ?? (signum !== undefined ? -signum : null);
      const wall = Math.round(((performance.now() - t0) / 1000) * 10) / 10;
      resolve(rescoreRun(skill, i, k, q, dir, exitCode, timedOut, wall));
    });
  });
}

export async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  const rawOut = a.out === "~" ? os.homedir() : a.out.startsWith("~/") ? path.join(os.homedir(), a.out.slice(2)) : a.out;
  const outDir = path.resolve(rawOut);
  const queries = JSON.parse(readFileSync(path.join(REPO, a.skill, "evals", "trigger-evals.json"), "utf-8")) as Query[];
  const idx = a.indices ? a.indices.split(",").map((part) => {
    const n = parsePyInt(part);
    if (n === undefined) throw new Error(`ValueError: invalid literal for int() with base 10: '${part}'`);
    return n;
  }) : queries.map((_, i) => i);
  if (a.workers <= 0) throw new Error("ValueError: max_workers must be greater than 0");
  const jobs = idx.flatMap((i) => Array.from({ length: a.runs }, (_, n) => [i, n + 1] as const));
  const runs: RunResult[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const [i, k] = jobs[cursor++];
      const r = await runOne(outDir, a.skill, queryAt(queries, i), i, k, a.rescore);
      runs.push(r);
      console.log(`q${String(r.i).padStart(2, "0")} run-${r.run} triggered=${r.triggered ? "True" : "False"} skills=${pyList(r.skills_called)} other=${pyList(r.other_tools)} exit=${r.exit} ${pyFloat(r.wall_s)}s`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, a.workers), jobs.length || 1) }, worker));
  const results = idx.map((i) => {
    const rs = runs.filter((r) => r.i === i);
    if (rs.length === 0) throw new Error("ZeroDivisionError: division by zero");
    const q = queryAt(queries, i);
    const n = rs.filter((r) => r.triggered).length;
    const rate = n / rs.length;
    const st = q.should_trigger;
    return {
      query: q.query, should_trigger: st, runs: rs.length, triggered: n, trigger_rate: rate,
      read_skill: rs.filter((r) => r.read_skill.length > 0).length,
      other_tools: [...new Set(rs.flatMap((r) => r.other_tools))].sort(pyCmp),
      pass: st ? rate >= THRESHOLD : rate < THRESHOLD,
    };
  });
  const tp = runs.filter((r) => r.should_trigger && r.triggered).length;
  const fp = runs.filter((r) => !r.should_trigger && r.triggered).length;
  const fn = runs.filter((r) => r.should_trigger && !r.triggered).length;
  const summary = {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    run_level: { tp, fp, fn },
    precision: tp + fp ? tp / (tp + fp) : null,
    recall: tp + fn ? tp / (tp + fn) : null,
  };
  writeFileSync(path.join(outDir, "results.json"), pyJson({ skill_name: a.skill, model: MODEL, results, summary }, 2));
  console.log(pyJson(summary));
}

if (import.meta.main) {
  await main();
}
