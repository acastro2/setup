#!/usr/bin/env bun
/** Audit GitHub Actions CI timing: waiting, setup and running per job, p50 and p95. */
import fs from "node:fs";
import path from "node:path";

const PY_W = "[\\p{L}\\p{N}_]";
const PY_B = `(?:(?<!${PY_W})(?=${PY_W})|(?<=${PY_W})(?!${PY_W}))`;
const SETUP_RE = new RegExp(
  `^(?!post )(set up job|set ?up${PY_B}|setup${PY_B}|run actions/(checkout|cache|setup-)|run [\\p{L}\\p{N}_.-]+/setup-|checkout${PY_B}|install${PY_B}|restore${PY_B}|cache${PY_B})`,
  "iu",
);
const FLOAT_KEYS = new Set(["waiting", "setup", "running", "duration", "completed_ts", "p50", "p95"]);
const f64Buf = new ArrayBuffer(8), f64View = new Float64Array(f64Buf), u64View = new BigUint64Array(f64Buf);
const pyRound1 = (x: number): string => {
  const neg = Object.is(x, -0) || x < 0, abs = Math.abs(x);
  if (abs === 0) return (neg ? "-" : "") + "0.0";
  f64View[0] = abs;
  const bits = u64View[0], eb = Number((bits >> 52n) & 0x7ffn), fb = bits & ((1n << 52n) - 1n);
  const mant = eb === 0 ? fb : (1n << 52n) | fb, exp = eb === 0 ? -1074 : eb - 1075;
  let num = mant * 10n, den = 1n;
  if (exp >= 0) num <<= BigInt(exp); else den <<= BigInt(-exp);
  let q = num / den;
  const twoR = (num % den) << 1n;
  if (twoR > den || (twoR === den && (q & 1n) === 1n)) q += 1n;
  const d = q.toString().padStart(2, "0");
  return (neg ? "-" : "") + d.slice(0, -1) + "." + d.slice(-1);
};
const pyRepr = (s: string): string => {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  return q + s.replace(/\\/g, "\\\\").replace(new RegExp(q, "g"), "\\" + q).replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + q;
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
const pyJson = (val: unknown, key = "", depth = 0): string => {
  if (val === null) return "null";
  if (typeof val === "boolean") return String(val);
  if (typeof val === "number") return FLOAT_KEYS.has(key) && Number.isInteger(val) ? `${val}.0` : String(val);
  if (typeof val === "string") return pyStr(val);
  const pad = "  ".repeat(depth + 1), close = "  ".repeat(depth);
  if (Array.isArray(val)) return val.length ? `[\n${val.map((v) => pad + pyJson(v, "", depth + 1)).join(",\n")}\n${close}]` : "[]";
  const entries = Object.entries(val as Record<string, unknown>);
  return entries.length ? `{\n${entries.map(([k, v]) => `${pad}${pyStr(k)}: ${pyJson(v, k, depth + 1)}`).join(",\n")}\n${close}}` : "{}";
};
const cpLen = (s: string) => Array.from(s).length;
function die(msg: string): never { process.stderr.write(`error: ${msg}\n`); process.exit(2); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
class GhError extends Error {}

async function gh(apiPath: string, fatal = true): Promise<any> {
  // Transient 5xx, stream resets, bad JSON and rate limits are retried; then skip the run or exit 2.
  let err = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn(["gh", "api", apiPath], { stdout: "pipe", stderr: "pipe" });
    } catch {
      die("gh CLI not found; install it and run `gh auth login`");
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    let delay = 0;
    if (code === 0) {
      try { return JSON.parse(stdout); }
      catch { err = "invalid JSON from gh"; delay = 2 ** attempt; }
    } else {
      err = stderr.trim() || stdout.trim();
      if (/HTTP (429|403)/.test(err) && /HTTP 429|rate limit/i.test(err)) delay = [5, 15, 15][attempt];
      else if (/HTTP 5\d\d|stream error/.test(err)) delay = 2 ** attempt;
      else break;
    }
    if (attempt < 2) await sleep(delay * 1000);
  }
  const msg = `gh api ${apiPath.split("?")[0]} failed: ${err}`;
  if (!fatal) throw new GhError(msg);
  die(msg);
}

const ts = (s?: string | null): number | null => (s ? Date.parse(s.replace(/Z$/, "+00:00")) / 1000 : null);
const pct = (vals: number[], p: number): number => {
  if (!vals.length) return 0.0;
  const s = [...vals].sort((a, b) => a - b);
  const k = Math.ceil((p * s.length) / 100);
  return s[Math.min(s.length - 1, Math.max(0, k - 1))];
};

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) { const i = idx++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function resolveWorkflow(repo: string, workflow: string): Promise<string> {
  if (/^\d+$/.test(workflow) || workflow.endsWith(".yml") || workflow.endsWith(".yaml")) return workflow;
  const names = new Map<string, number>();
  for (let page = 1; ; page++) {
    const batch: any[] = (await gh(`repos/${repo}/actions/workflows?per_page=100&page=${page}`)).workflows;
    for (const w of batch) names.set(w.name, w.id);
    if (batch.length < 100) break;
  }
  if (!names.has(workflow)) {
    const avail = [...names.keys()].sort(cpCmp).join(", ") || "(none)";
    die(`workflow ${pyRepr(workflow)} not found; available: ${avail}`);
  }
  return String(names.get(workflow));
}

async function fetchRuns(repo: string, n: number, workflow: string | null, branch?: string, event?: string): Promise<any[]> {
  const base = `repos/${repo}/actions/` + (workflow ? `workflows/${workflow}/runs` : "runs");
  const baseQ: [string, string][] = [["status", "completed"], ["per_page", "100"]];
  if (branch) baseQ.push(["branch", branch]);
  if (event) baseQ.push(["event", event]);
  const runs: any[] = [];
  for (let page = 1; runs.length < n; page++) {
    const batch: any[] = (await gh(`${base}?${new URLSearchParams([...baseQ, ["page", String(page)]])}`)).workflow_runs;
    if (!batch.length) break;
    for (const r of batch) if (r.conclusion !== "cancelled" && r.conclusion !== "skipped") runs.push(r);
  }
  return runs.slice(0, n);
}

async function fetchJobs(repo: string, runId: number): Promise<any[]> {
  const jobs: any[] = [];
  for (let page = 1; ; page++) {
    const batch: any[] = (await gh(`repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=50&page=${page}`, false)).jobs;
    jobs.push(...batch);
    if (batch.length < 50) return jobs;
  }
}

interface JobRecord {
  run_id: number; job_id: number; name: string; waiting: number;
  setup: number; running: number; duration: number; completed_ts: number;
}
function jobRecord(run: any, j: any): JobRecord | null {
  const created = ts(j.created_at), started = ts(j.started_at), done = ts(j.completed_at);
  if (started === null || done === null || j.conclusion === "skipped" || j.conclusion === "cancelled") return null;
  let setup = 0.0;
  for (const s of j.steps ?? []) {
    const a = ts(s.started_at), b = ts(s.completed_at);
    if (a !== null && b !== null && SETUP_RE.test(s.name)) setup += Math.max(0.0, b - a);
  }
  const totalRun = done - started;
  return {
    run_id: run.id, job_id: j.id, name: `${run.name} / ${j.name}`,
    waiting: Math.max(0.0, started - (created ?? started)), setup,
    running: Math.max(0.0, totalRun - setup), duration: Math.max(0.0, totalRun), completed_ts: done,
  };
}

function parseArgs() {
  const prog = path.basename(process.argv[1] || "ci_audit.ts");
  const usage = `usage: ${prog} [-h] [--runs RUNS] [--workflow WORKFLOW] [--branch BRANCH]\n${" ".repeat(prog.length + 8)}[--event EVENT] [--json OUT]\n${" ".repeat(prog.length + 8)}OWNER/REPO`;
  const dieArg = (msg: string): never => { process.stderr.write(`${usage}\n${prog}: error: ${msg}\n`); process.exit(2); };
  const argv = process.argv.slice(2);
  let repo = "", runs = 150, workflow: string | undefined, branch: string | undefined, event: string | undefined, out: string | undefined, stopOpts = false;
  const bad: string[] = [];
  const valFlags = new Set(["--runs", "--workflow", "--branch", "--event", "--json"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopOpts && a === "--") { stopOpts = true; continue; }
    if (!stopOpts && (a === "-h" || a === "--help")) {
      console.log(`${usage}\n\npositional arguments:\n  OWNER/REPO\n\noptions:\n  -h, --help           show this help message and exit\n  --runs RUNS\n  --workflow WORKFLOW\n  --branch BRANCH\n  --event EVENT\n  --json OUT`);
      process.exit(0);
    }
    const eq = a.indexOf("="), flag = eq > 0 ? a.slice(0, eq) : a;
    if (!stopOpts && valFlags.has(flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : i + 1 < argv.length ? argv[++i] : dieArg(`argument ${flag}: expected one argument`);
      if (flag === "--runs") {
        if (!/^[+-]?\d+$/.test(val.trim())) dieArg(`argument --runs: invalid int value: ${pyRepr(val)}`);
        runs = parseInt(val.trim(), 10);
      } else if (flag === "--workflow") workflow = val;
      else if (flag === "--branch") branch = val;
      else if (flag === "--event") event = val;
      else if (flag === "--json") out = val;
      continue;
    }
    if (!stopOpts && a.startsWith("-") && a.length > 1) { bad.push(a); continue; }
    if (!repo) repo = a; else bad.push(a);
  }
  if (bad.length) dieArg(`unrecognized arguments: ${bad.join(" ")}`);
  if (!repo) dieArg("the following arguments are required: OWNER/REPO");
  return { repo, runs, workflow, branch, event, out };
}

async function main() {
  const a = parseArgs();
  const workflow = a.workflow ? await resolveWorkflow(a.repo, a.workflow) : null;
  const runs = await fetchRuns(a.repo, a.runs, workflow, a.branch, a.event);
  const results = await mapLimit(runs, 8, async (r) => {
    try { return { r, jobs: await fetchJobs(a.repo, r.id), err: null }; }
    catch (err) { return { r, jobs: null, err: err as Error }; }
  });
  const records: JobRecord[] = [], walls: number[] = [], skipped: number[] = [], empty: number[] = [];
  for (const { r, jobs, err } of results) {
    if (err) { process.stderr.write(`warning: skipped run ${r.id}: ${err.message}\n`); skipped.push(r.id); continue; }
    const recs = jobs!.map((j) => jobRecord(r, j)).filter((x): x is JobRecord => x !== null);
    const ends = jobs!.filter((j) => j.completed_at).map((j) => ts(j.completed_at)!);
    if (!recs.length || !ends.length) { empty.push(r.id); continue; }
    records.push(...recs);
    const start = ts(r.run_started_at || r.created_at)!;
    walls.push(Math.max(0.0, Math.max(...ends) - start));
  }
  const byName = new Map<string, JobRecord[]>();
  for (const r of records) { const arr = byName.get(r.name) ?? []; arr.push(r); byName.set(r.name, arr); }
  const buckets = ["waiting", "setup", "running", "total"] as const;
  const stats: Record<string, Record<string, any>> = {};
  for (const [name, rs] of byName) {
    stats[name] = { n: rs.length };
    for (const b of buckets) {
      const vals = rs.map((x) => (b === "total" ? x.waiting + x.duration : x[b]));
      stats[name][b] = { p50: pct(vals, 50), p95: pct(vals, 95) };
    }
  }
  const wall = { p50: pct(walls, 50), p95: pct(walls, 95) };
  const w = Math.max(...Object.keys(stats).map(cpLen), "RUN WALL TIME".length, "WORKFLOW / JOB".length);
  const padR = (s: string) => s + " ".repeat(Math.max(0, w - cpLen(s)));
  console.log(`${padR("WORKFLOW / JOB")} ${"n".padStart(4)} ` + buckets.map((b) => `${`${b} p50`.padStart(11)} ${`${b} p95`.padStart(11)}`).join(" "));
  for (const name of Object.keys(stats).sort(cpCmp)) {
    const s = stats[name];
    const cells = buckets.map((b) => `${pyRound1(s[b].p50).padStart(11)} ${pyRound1(s[b].p95).padStart(11)}`).join(" ");
    console.log(`${padR(name)} ${String(s.n).padStart(4)} ${cells}`);
  }
  console.log(`${padR("RUN WALL TIME")} ${String(walls.length).padStart(4)} ${" ".repeat(72)}${pyRound1(wall.p50).padStart(11)} ${pyRound1(wall.p95).padStart(11)}`);
  if (Object.keys(stats).length) {
    let best = "waiting", bestVal = -Infinity;
    for (const b of buckets.slice(0, 3)) {
      const sum = Object.values(stats).reduce((acc, s) => acc + s[b].p50, 0);
      if (sum > bestVal) { bestVal = sum; best = b; }
    }
    console.log(`Fix first: ${best}`);
  } else console.log("Fix first: n/a (no jobs)");
  console.log("(sum of p50 across jobs; parallel jobs overlap, so read it as where time goes, not wall time)");
  const minutes = records.reduce((acc, r) => acc + Math.ceil(r.duration / 60), 0);
  console.log(`Billable-ish minutes: ${minutes} | runs: ${walls.length} | jobs: ${records.length}`);
  if (skipped.length) process.stderr.write(`warning: skipped ${skipped.length} runs whose jobs could not be fetched: [${skipped.join(", ")}]\n`);
  if (empty.length) process.stderr.write(`warning: ${empty.length} runs had no usable jobs: [${empty.join(", ")}]\n`);
  if (runs.length < a.runs) process.stderr.write(`warning: fetched ${runs.length} runs, asked for ${a.runs}; percentiles on a small sample are noisy\n`);
  if (a.out) fs.writeFileSync(a.out, pyJson({ repo: a.repo, jobs: stats, wall_time: wall, skipped_runs: skipped, empty_runs: empty, records }));
  if (skipped.length * 10 > runs.length) { process.stderr.write(`error: ${skipped.length} of ${runs.length} runs skipped (over 10%); numbers are partial\n`); process.exit(1); }
}

await main();
