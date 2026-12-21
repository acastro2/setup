#!/usr/bin/env bun
/** Audit delivery from GitHub Deployments: lead time, frequency, change failure rate, recovery, deploy duration. */
import fs from "node:fs";
import path from "node:path";

const DAY = 86400, WEEK = 7 * 86400, LOOKBACK_DAYS = 30;
const TERMINAL = new Set(["success", "failure", "error", "inactive"]);
const FLOAT_KEYS = new Set(["p50", "p95", "deploys_per_week", "change_failure_rate", "recovery", "lead"]);
const ORDER: Record<string, number> = { Elite: 0, High: 1, Medium: 2, Low: 3 };
const f64Buf = new ArrayBuffer(8), f64View = new Float64Array(f64Buf), u64View = new BigUint64Array(f64Buf);

const pyFixed = (x: number, d: number): string => {
  const neg = Object.is(x, -0) || x < 0, abs = Math.abs(x);
  if (abs === 0) return (neg ? "-" : "") + (d === 0 ? "0" : "0." + "0".repeat(d));
  f64View[0] = abs;
  const bits = u64View[0], eb = Number((bits >> 52n) & 0x7ffn), fb = bits & ((1n << 52n) - 1n);
  const mant = eb === 0 ? fb : (1n << 52n) | fb, exp = eb === 0 ? -1074 : eb - 1075;
  let num = mant * 10n ** BigInt(d), den = 1n;
  if (exp >= 0) num <<= BigInt(exp); else den <<= BigInt(-exp);
  let q = num / den;
  const twoR = (num % den) << 1n;
  if (twoR > den || (twoR === den && (q & 1n) === 1n)) q += 1n;
  const s = q.toString().padStart(d + 1, "0");
  return (neg ? "-" : "") + (d === 0 ? s : s.slice(0, -d) + "." + s.slice(-d));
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
function die(msg: string): never { process.stderr.write(`error: ${msg}\n`); process.exit(2); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmtTs = (t: number) => new Date(Math.floor(t) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const ts = (s?: string | null): number | null => (s ? Date.parse(s.replace(/Z$/, "+00:00")) / 1000 : null);
const pct = (vals: number[], p: number): number => {
  if (!vals.length) return 0.0;
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p * s.length) / 100) - 1))];
};
const human = (sec: number | null): string =>
  sec === null ? "n/a" : sec < 60 ? `${pyFixed(sec, 0)}s` : sec < 3600 ? `${pyFixed(sec / 60, 1)}min` : sec < DAY ? `${pyFixed(sec / 3600, 1)}h` : `${pyFixed(sec / DAY, 1)}d`;
class GhError extends Error {}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) { const i = idx++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function rateCore(): Promise<[number, number] | null> {
  try {
    const proc = Bun.spawn(["gh", "api", "rate_limit"], { stdout: "pipe", stderr: "pipe" });
    const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const c = JSON.parse(stdout).resources.core;
    if (!("remaining" in c) || !("reset" in c)) return null;
    return [c.remaining, c.reset];
  } catch { return null; }
}

async function gh(apiPath: string, fatal = true): Promise<any> {
  // Transient 5xx, stream resets and bad JSON are retried. A rate limit waits once, and only when reset < 60 s.
  let err = "", attempt = 0, waited = false;
  while (attempt < 3) {
    let delay = 0, proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try { proc = Bun.spawn(["gh", "api", apiPath], { stdout: "pipe", stderr: "pipe" }); }
    catch { die("gh CLI not found; install it and run `gh auth login`"); }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    if (code === 0) {
      try { return JSON.parse(stdout); }
      catch { err = "invalid JSON from gh"; delay = 2 ** attempt; }
    } else {
      err = stderr.trim() || stdout.trim();
      if (/HTTP 429/.test(err) || (/HTTP 403/.test(err) && /rate limit/i.test(err))) {
        const core = await rateCore();
        const wait = core ? core[1] - Date.now() / 1000 : null;
        if (wait !== null && wait < 60 && !waited) { waited = true; await sleep((Math.max(wait, 0) + 1) * 1000); continue; }
        err += ` (rate limit; resets at ${core ? fmtTs(core[1]) : "unknown time"})`;
        break;
      } else if (/HTTP 5\d\d|stream error/.test(err)) delay = 2 ** attempt;
      else break;
    }
    attempt++;
    if (attempt < 3) await sleep(delay * 1000);
  }
  const msg = `gh api ${apiPath.split("?")[0]} failed: ${err}`;
  if (!fatal) throw new GhError(msg);
  die(msg);
}

const cache = new Map<string, Promise<string | null>>();
const failed: string[] = [];
const resetLookups = () => { cache.clear(); failed.length = 0; };
const lookup = (key: string, fn: () => Promise<string>): Promise<string | null> => {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = fn().catch((e) => { failed.push(String((e as Error).message)); return null; });
  cache.set(key, p);
  return p;
};
const compare = (repo: string, base: string, head: string) =>
  lookup(`cmp\0${base}\0${head}`, async () => (await gh(`repos/${repo}/compare/${base}...${head}?per_page=1`, false)).status);
const commitMsg = (repo: string, sha: string) =>
  lookup(`msg\0${sha}`, async () => (await gh(`repos/${repo}/commits/${sha}`, false)).commit.message);

async function paged(apiPath: string, q: Record<string, string>, stop?: (b: any[]) => boolean): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams([...Object.entries(q), ["per_page", "100"], ["page", String(page)]]);
    const batch: any[] = await gh(`${apiPath}?${qs}`);
    out.push(...batch);
    if (batch.length < 100 || (stop && stop(batch))) return out;
  }
}

const fetchDeployments = async (repo: string, env: string, cutoff: number) =>
  (await paged(`repos/${repo}/deployments`, { environment: env }, (b) => ts(b.at(-1).created_at)! < cutoff))
    .filter((d) => ts(d.created_at)! >= cutoff);

const mergedPrs = async (repo: string, branch: string, cutoff: number) =>
  (await paged(`repos/${repo}/pulls`, { state: "closed", base: branch, sort: "updated", direction: "desc" }, (b) => ts(b.at(-1).updated_at)! < cutoff))
    .filter((p) => p.merged_at && ts(p.merged_at)! >= cutoff);

interface DepRec { id: number; sha: string; created: number; success: number | null; failed: boolean; no_statuses: boolean; in_progress: boolean; }
function classify(dep: any, statuses: any[]): DepRec {
  const states = new Set<string>(statuses.map((s) => s.state));
  const succ = statuses.filter((s) => s.state === "success").map((s) => ts(s.created_at)!);
  const hasTerm = [...states].some((st) => TERMINAL.has(st));
  return {
    id: dep.id, sha: dep.sha, created: ts(dep.created_at)!,
    success: succ.length ? Math.min(...succ) : null,
    failed: !succ.length && (states.has("failure") || states.has("error")),
    no_statuses: !statuses.length,
    in_progress: Boolean(statuses.length) && !hasTerm,
  };
}

const contains = async (repo: string, mergeSha: string, deploySha: string) => {
  if (mergeSha === deploySha) return true;
  const st = await compare(repo, mergeSha, deploySha);
  return st === "identical" || st === "ahead";
};

async function firstContaining(repo: string, mergeSha: string, cands: DepRec[]): Promise<DepRec | null> {
  if (!cands.length) return null;
  let lo = 0, hi = cands.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (await contains(repo, mergeSha, cands[mid].sha)) hi = mid; else lo = mid + 1;
  }
  if ((await contains(repo, mergeSha, cands.at(-1)!.sha)) === (lo < cands.length)) return lo < cands.length ? cands[lo] : null;
  for (const d of cands) if (await contains(repo, mergeSha, d.sha)) return d;
  return null;
}

const collapse = (succ: DepRec[]) => {
  const out: DepRec[] = [];
  for (const d of succ) if (!out.length || out.at(-1)!.sha !== d.sha) out.push(d);
  return out;
};

async function compute(repo: string, branch: string, recs: DepRec[], prs: any[], cutoff: number, now: number, days: number, maxPrs = 200) {
  const shas = [...new Set(recs.map((r) => r.sha))].sort(cpCmp);
  const statuses = await mapLimit(shas, 8, (s) => compare(repo, branch, s));
  const status = new Map(shas.map((s, i) => [s, statuses[i]]));
  const kept = recs.filter((r) => { const st = status.get(r.sha); return st === null || st === "behind" || st === "identical"; });
  const succAll = kept.filter((r) => r.success !== null).sort((a, b) => a.success! - b.success!);
  const inWindow = succAll.filter((r) => r.success! >= cutoff);
  const durations = inWindow.filter((r) => r.success! >= r.created).map((r) => r.success! - r.created);
  const chain = collapse(succAll);
  const win = chain.filter((d) => d.success! >= cutoff);
  const cfs = (await mapLimit(Array.from({ length: Math.max(0, chain.length - 1) }, (_, i) => i), 8, async (i) => {
    const cur = chain[i], nxt = chain[i + 1];
    if (cur.success! < cutoff) return null;
    if ((await compare(repo, nxt.sha, cur.sha)) !== "ahead") {
      if (!((await commitMsg(repo, nxt.sha)) ?? "").startsWith("Revert")) return null;
    }
    return { deployment_id: cur.id, recovery: nxt.success! - cur.success! };
  })).filter((x): x is { deployment_id: number; recovery: number } => x !== null);
  const noSha = prs.filter((p) => !p.merge_commit_sha).map((p) => p.number as number);
  let usable = prs.filter((p) => p.merge_commit_sha).sort((a, b) => -cpCmp(a.merged_at, b.merged_at));
  const capped = usable.length > maxPrs;
  usable = usable.slice(0, maxPrs);
  const leads = await mapLimit(usable, 8, async (pr) => {
    const merged = ts(pr.merged_at)!;
    const d = await firstContaining(repo, pr.merge_commit_sha, chain.filter((c) => c.success! >= merged));
    return { pr: pr.number as number, merged_at: pr.merged_at as string, deployment_id: d ? d.id : null, lead: d ? d.success! - merged : null };
  });
  const span = win.length ? Math.max(DAY, Math.min(days * DAY, now - win[0].success!)) : days * DAY;
  return {
    dropped_off_branch: recs.length - kept.length, recs_kept: kept.length, successful: inWindow.length,
    distinct_deploys: win.length, failed_before_success: kept.filter((r) => r.failed && r.created >= cutoff).length,
    in_progress: kept.filter((r) => r.in_progress).length, durations, change_failures: cfs,
    cfr: win.length ? cfs.length / win.length : 0.0, per_week: win.length / (span / WEEK),
    leads, prs_no_merge_sha: noSha, prs_capped: capped, prs_measured: usable.length,
  };
}

const bandLead = (s: number | null) => s === null ? null : s < DAY ? "Elite" : s < WEEK ? "High" : s < 30 * DAY ? "Medium" : "Low";
const bandFreq = (pw: number) => pw > 7 ? "Elite" : pw >= 1 ? "High" : (pw * 52) / 12 >= 1 ? "Medium" : "Low";
const bandCfr = (rate: number) => ([["Elite", 5], ["High", 20], ["Medium", 10], ["Low", 40]] as [string, number][])
  .reduce((best, cur) => (Math.abs(cur[1] - rate * 100) < Math.abs(best[1] - rate * 100) ? cur : best))[0];
const bandRec = (s: number | null) => s === null ? null : s < 3600 ? "Elite" : s < DAY ? "High" : s >= 7 * DAY ? "Low" : "Medium";

function parseArgs() {
  const prog = path.basename(process.argv[1] || "cd_audit.ts");
  const usage = `usage: ${prog} [-h] [--environment ENVIRONMENT] [--days DAYS]\n${" ".repeat(prog.length + 8)}[--max-prs MAX_PRS] [--force] [--json OUT]\n${" ".repeat(prog.length + 8)}OWNER/REPO`;
  const dieArg = (msg: string): never => { process.stderr.write(`${usage}\n${prog}: error: ${msg}\n`); process.exit(2); };
  const argv = process.argv.slice(2);
  let repo = "", environment = "production", days = 90, maxPrs = 200, force = false, out: string | undefined, stopOpts = false;
  const bad: string[] = [], valFlags = new Set(["--environment", "--days", "--max-prs", "--json"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopOpts && a === "--") { stopOpts = true; continue; }
    if (!stopOpts && (a === "-h" || a === "--help")) {
      console.log(`${usage}\n\npositional arguments:\n  OWNER/REPO\n\noptions:\n  -h, --help            show this help message and exit\n  --environment ENVIRONMENT\n  --days DAYS\n  --max-prs MAX_PRS\n  --force               skip the rate limit pre-check\n  --json OUT`);
      process.exit(0);
    }
    if (!stopOpts && a === "--force") { force = true; continue; }
    const eq = a.indexOf("="), flag = eq > 0 ? a.slice(0, eq) : a;
    if (!stopOpts && valFlags.has(flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : i + 1 < argv.length ? argv[++i] : dieArg(`argument ${flag}: expected one argument`);
      if (flag === "--days" || flag === "--max-prs") {
        if (!/^[+-]?\d+$/.test(val.trim())) dieArg(`argument ${flag}: invalid int value: ${pyRepr(val)}`);
        if (flag === "--days") days = parseInt(val.trim(), 10); else maxPrs = parseInt(val.trim(), 10);
      } else if (flag === "--environment") environment = val;
      else out = val;
      continue;
    }
    if (!stopOpts && a.startsWith("-") && a.length > 1) { bad.push(a); continue; }
    if (!repo) repo = a; else bad.push(a);
  }
  if (bad.length) dieArg(`unrecognized arguments: ${bad.join(" ")}`);
  if (!repo) dieArg("the following arguments are required: OWNER/REPO");
  return { repo, environment, days, maxPrs, force, out };
}

async function main() {
  const a = parseArgs();
  const now = Date.now() / 1000, cutoff = now - a.days * DAY;
  const deps = await fetchDeployments(a.repo, a.environment, cutoff - LOOKBACK_DAYS * DAY);
  if (!deps.length) {
    const envs: string[] = ((await gh(`repos/${a.repo}/environments`)).environments ?? []).map((e: any) => e.name);
    die(`no deployments for environment ${pyRepr(a.environment)} in the last ${a.days + LOOKBACK_DAYS} days in ${a.repo}; available environments: ${envs.join(", ") || "(none)"}`);
  }
  const core = await rateCore(), est = deps.length * 3 + 200;
  if (core && core[0] < est && !a.force)
    die(`core rate limit remaining ${core[0]} is below the estimate ${est}; resets at ${fmtTs(core[1])} (use --force to run anyway)`);

  resetLookups();
  const got = await mapLimit(deps, 8, async (d) => {
    try { return [d, await gh(`repos/${a.repo}/deployments/${d.id}/statuses?per_page=100`, false)] as const; }
    catch (e) { failed.push(String((e as Error).message)); return [d, null] as const; }
  });
  const recs = got.filter(([, s]) => s !== null).map(([d, s]) => classify(d, s as any[]));
  const nostat = recs.filter((r) => r.no_statuses).map((r) => r.id);
  if (nostat.length) process.stderr.write(`warning: ${nostat.length} deployments have no statuses (GitHub may delete statuses older than 90 days)\n`);

  const branch: string = (await gh(`repos/${a.repo}`)).default_branch;
  const prs = await mergedPrs(a.repo, branch, cutoff);
  const r = await compute(a.repo, branch, recs, prs, cutoff, now, a.days, a.maxPrs);
  const lt = r.leads.filter((x) => x.lead !== null).map((x) => x.lead!);
  const undeployed = r.leads.filter((x) => x.lead === null).map((x) => x.pr);
  const rec = r.change_failures.map((c) => c.recovery);
  const p = (v: number[], q: number) => (v.length ? pct(v, q) : null);
  const stats = {
    lead_time: { p50: p(lt, 50), p95: p(lt, 95), n: lt.length },
    deploy_duration: { p50: p(r.durations, 50), p95: p(r.durations, 95), n: r.durations.length },
    recovery_time: { p50: p(rec, 50), p95: p(rec, 95), n: rec.length },
  };
  const bands: Record<string, string | null> = {
    lead_time: bandLead(stats.lead_time.p50),
    deploy_frequency: r.distinct_deploys ? bandFreq(r.per_week) : null,
    change_failure_rate: r.distinct_deploys ? bandCfr(r.cfr) : null,
    recovery_time: bandRec(stats.recovery_time.p50),
  };
  const ranked = Object.entries(bands).map(([m, b], i) => ({ m, b, i })).filter((x) => x.b !== null);
  const worst = ranked.length ? Math.max(...ranked.map((x) => ORDER[x.b!])) : -1;
  const fix = ranked.length ? ranked.find((x) => ORDER[x.b!] === worst)!.m : null;

  console.log(`Repo: ${a.repo} | env: ${a.environment} | window: ${a.days}d | default branch: ${branch}`);
  console.log(`Window: only deployments whose success time is in the last ${a.days}d are counted; ${LOOKBACK_DAYS} more days were fetched as ancestry context for rollback and redeploy checks.`);
  console.log(`Deployments: ${recs.length} | dropped (sha not on ${branch}): ${r.dropped_off_branch} | successful (in window): ${r.successful} | distinct deploys (same-sha repeats collapsed): ${r.distinct_deploys} | failed before success: ${r.failed_before_success} | in progress: ${r.in_progress}`);
  console.log("(failed before success = failure/error with no success; they never reached prod, so they are NOT change failures)");
  console.log(`Merged PRs: ${r.prs_measured} measured | deployed: ${lt.length} | not yet deployed: ${undeployed.length} | no merge_commit_sha: ${r.prs_no_merge_sha.length}`);
  if (r.prs_capped) process.stderr.write(`warning: more merged PRs than --max-prs ${a.maxPrs}; measured the newest ${a.maxPrs} by merge time\n`);
  if (r.prs_no_merge_sha.length) console.log(`PRs with no merge_commit_sha (not measured): [${r.prs_no_merge_sha.slice(0, 20).join(", ")}]`);
  if (undeployed.length) console.log(`Not yet deployed PRs: [${undeployed.slice(0, 20).join(", ")}]${undeployed.length > 20 ? " ..." : ""}`);
  console.log();
  console.log(`${"METRIC".padEnd(18)} ${"n".padStart(4)} ${"p50".padStart(9)} ${"p95".padStart(9)}`);
  for (const [name, s] of Object.entries(stats)) {
    const extra = name === "lead_time" ? `   (${lt.length} deployed of ${r.prs_measured} merged)` : "";
    console.log(`${name.padEnd(18)} ${String(s.n).padStart(4)} ${human(s.p50).padStart(9)} ${human(s.p95).padStart(9)}${extra}`);
  }
  if (r.prs_measured && undeployed.length * 10 > r.prs_measured)
    console.log(`note: ${undeployed.length} PRs not yet deployed are excluded from lead time; real lead time is worse`);
  console.log();
  console.log(`Deploys/week: ${pyFixed(r.per_week, 2)}`);
  console.log(`Change failure rate: ${pyFixed(r.cfr * 100, 1)}% (${r.change_failures.length} of ${r.distinct_deploys})`);
  console.log();
  console.log("DORA 2024 bands (lead <1d Elite, 1d-1w High, 1w-1mo Medium, 1-6mo Low; freq multiple/day Elite, daily-weekly High, weekly-monthly Medium, monthly-6 monthly Low;");
  console.log("                 CFR 5% Elite, 10% Medium, 20% High, 40% Low; recovery <1h Elite, <1d High/Medium, 1w-1mo Low)");
  for (const [m, b] of Object.entries(bands)) console.log(`  ${m.padEnd(20)} ${b ?? "n/a"}`);
  console.log("  CFR and recovery show the nearest band: bands are survey clusters, not targets");
  console.log(`Fix first: ${fix ?? "n/a"}`);
  if (a.out) {
    fs.writeFileSync(a.out, pyJson({
      repo: a.repo, environment: a.environment, days: a.days, default_branch: branch,
      counts: { deployments: recs.length, dropped_off_branch: r.dropped_off_branch, successful: r.successful, distinct_deploys: r.distinct_deploys, failed_before_success: r.failed_before_success, in_progress: r.in_progress, merged_prs: r.prs_measured, deployed_prs: lt.length, not_yet_deployed_prs: undeployed.length, prs_no_merge_sha: r.prs_no_merge_sha.length },
      stats, deploys_per_week: r.per_week, change_failure_rate: r.cfr, change_failures: r.change_failures,
      bands, fix_first: fix, no_status_deployments: nostat, failed_lookups: failed.length, leads: r.leads, undeployed_prs: undeployed,
    }));
  }
  if (failed.length) { process.stderr.write(`warning: ${failed.length} lookups failed; results are incomplete\n`); process.exit(1); }
}

await main();
