#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { split, type PromiseItem } from "../desk";

const TZ = "America/Chicago";
const PR_LIMIT = 200, RATE_TRIES = 8, RATE_WAIT_MS = 20000, MAX_CALLS = 40;
const MIN_SPAN_MS = 15 * 60 * 1000, BULK_MIN = 10, BULK_GAP_MS = 60 * 1000;
const PROG = path.basename(process.argv[1] || "collect.ts");
const USAGE = `usage: ${PROG} [-h] --vault VAULT [--date DATE] [--no-github] [--jira JIRA]\n${" ".repeat(7 + PROG.length + 1)}[--jira-moved JIRA_MOVED] [--slack SLACK]`;
const HELP = `${USAGE}\n\nCollect the facts for one weekly report: the Mon-Fri window, desk's promises\n(<vault>/Desk/promises.json), the Bard\nnotes written that week, the user's GitHub pull requests, and, when configured, how the team's\nproduct moved (team PRs, saved Jira pages, saved Slack reads). Judgment stays with the model;\nthis script only gathers what can be counted, so two runs over the same week agree.\n\nUsage:\n  collect.py --vault <vault> [--date YYYY-MM-DD] [--no-github] [--jira FILE ...] [--slack FILE] > facts.json\nConfig (optional): ~/.config/weekly-report.json\n    {"manager": "<first name>", "github_orgs": ["org", ...],\n   "team": {"name": "<team name>", "org": "<github org>", "repos": ["<repo>", ...]},\n   "start_week": "2026-W46", "week_tag_until": "2026-12-31"}\n\noptions:\n  -h, --help            show this help message and exit\n  --vault VAULT\n  --date DATE           any day in the week; default today\n  --no-github\n  --jira JIRA           saved Jira search page; repeat per page\n  --jira-moved JIRA_MOVED\n                        saved Jira status-move search page; repeat per page\n  --slack SLACK         saved Slack reads, JSON (desk intake)\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

const chiFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const chiParts = (ms: number) => {
  const p: Record<string, number> = {};
  for (const part of chiFmt.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = +part.value;
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
};
const chiDayNum = (ms: number): number => { const p = chiParts(ms); return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86400000); };
const chiOffsetMin = (ms: number): number => {
  const p = chiParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
};
const chiMidnightUtcMs = (dn: number): number => {
  const base = dn * 86400000;
  const guess = base - chiOffsetMin(base) * 60000;
  return base - chiOffsetMin(guess) * 60000;
};
const chiNowIso = (): string => {
  const ms = Date.now(), p = chiParts(ms), off = chiOffsetMin(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const abs = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${off >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};
const parseDay = (s: string): number => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`invalid date value: '${s}'`);
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) throw new Error(`invalid date value: '${s}'`);
  return Math.floor(dt.getTime() / 86400000);
};
const dayStr = (dn: number): string => new Date(dn * 86400000).toISOString().slice(0, 10);
const parseIso = (s: string): { ms: number; iso: string } | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!m) return null;
  const [y, mo, d, hh, mi, ss] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || hh > 23 || mi > 59 || ss > 59) return null;
  const frac = (m[7] ?? "").padEnd(6, "0");
  const msFrac = Math.floor(+frac / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const tzRaw = m[8];
  let offSec = 0, tzFmt = "";
  if (tzRaw) {
    if (tzRaw === "Z") { tzFmt = "+00:00"; }
    else {
      const clean = tzRaw.replace(":", "");
      const oh = +clean.slice(1, 3), om = +clean.slice(3, 5);
      if (oh > 23 || om > 59) return null;
      offSec = (clean[0] === "-" ? -1 : 1) * (oh * 3600 + om * 60);
      tzFmt = `${clean[0]}${pad(oh)}:${pad(om)}`;
    }
    const utcMs = dt.getTime() + msFrac - offSec * 1000;
    const fracStr = +frac === 0 ? "" : `.${frac}`;
    return { ms: utcMs, iso: `${m[1]}-${m[2]}-${m[3]}T${pad(hh)}:${pad(mi)}:${pad(ss)}${fracStr}${tzFmt}` };
  }
  const naiveUtc = dt.getTime() + msFrac;
  const off = chiOffsetMin(naiveUtc - chiOffsetMin(naiveUtc) * 60000);
  return { ms: naiveUtc - off * 60000, iso: s };
};
const chicagoDay = (stamp?: string | null): number | null => {
  if (!stamp) return null;
  const p = parseIso(stamp);
  if (!p) throw new Error(`Invalid isoformat string: '${stamp}'`);
  return chiDayNum(p.ms);
};
const noteDay = (stamp: string): number | null => { const p = parseIso(stamp); return p ? chiDayNum(p.ms) : null; };
const weekWindow = (dn: number): [number, number] => {
  const pyWd = (new Date(dn * 86400000).getUTCDay() + 6) % 7;
  const mon = dn - pyWd;
  return [mon, mon + 4];
};
const isoWeekLabel = (mon: number): string => {
  const d = new Date(mon * 86400000);
  d.setUTCDate(d.getUTCDate() + 3);
  const yr = d.getUTCFullYear();
  const jan4 = Date.UTC(yr, 0, 4);
  const wk = 1 + Math.round(((d.getTime() - jan4) / 86400000 - 3 + ((new Date(jan4).getUTCDay() + 6) % 7)) / 7);
  return `${yr}-W${String(wk).padStart(2, "0")}`;
};
const inWin = (dn: number, w: [number, number]): boolean => dn >= w[0] && dn <= w[1];
const stampUtc = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19) + "Z";

function parsePromises(items: PromiseItem[], win: [number, number], today: number) {
  const [now, later] = split(items, today);
  const row = (i: PromiseItem, horizon: string) => ({ line: `${i.who}: ${i.what}`, horizon, priority: null, due: i.due ?? null, source: i.source_url ?? null });
  const done = items.filter((i) => i.status === "done" && i.closed_on && inWin(parseDay(i.closed_on), win))
    .map((i) => ({ line: `${i.who}: ${i.what}`, date: i.closed_on, source: i.source_url ?? null }));
  return { open: [...now.map((i) => row(i, "Now")), ...later.map((i) => row(i, "Later"))], done };
}

function frontmatter(text: string): Record<string, string> {
  if (!text.startsWith("---\n")) return {};
  const block = text.slice(4).split("\n---", 1)[0]!;
  const meta: Record<string, string> = {};
  for (const line of block.split(/\r?\n|\r/)) {
    if (line.includes(":") && !line.startsWith(" ")) {
      const idx = line.indexOf(":");
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^"+|"+$/g, "");
    }
  }
  return meta;
}
function bardNotes(bardDir: string, win: [number, number]) {
  if (!existsSync(bardDir)) return [];
  const notes: Record<string, string | null>[] = [];
  for (const name of readdirSync(bardDir).filter((f) => f.endsWith(".md")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const meta = frontmatter(readFileSync(path.join(bardDir, name)).toString("utf8"));
    if (!meta.type || ["hub", "board", "index", "reference"].includes(meta.type)) continue;
    const d = noteDay(meta.timestamp || "");
    if (d !== null && inWin(d, win)) {
      notes.push({ title: meta.title ?? null, type: meta.type ?? null, description: meta.description ?? null, up: meta.up ?? null, source: meta.source ?? null, resource: meta.resource ?? null });
    }
  }
  return notes;
}

interface RawPr { repository: { name: string; nameWithOwner: string }; number: number; title: string; state: string; url: string; closedAt?: string | null; isDraft?: boolean; author?: { login?: string } | null }
function selectPrs(raw: RawPr[], win: [number, number]) {
  const kept = [];
  for (const p of raw) {
    const s = p.closedAt || "";
    const closed = s && !s.startsWith("0001") ? s.slice(0, 10) : null;
    if (closed && !inWin(parseDay(closed), win)) continue;
    kept.push({ repo: p.repository.nameWithOwner, number: p.number, title: p.title, state: p.state, url: p.url, closed });
  }
  return kept;
}

async function runCmd(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 60000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); }
}

async function searchSpan(cmd: string[], flag: string, start: number, end: number, label: string, truncated: string[]): Promise<RawPr[]> {
  const one = async (span: [number, number]): Promise<RawPr[]> => {
    const rng = `${stampUtc(span[0])}..${stampUtc(span[1] - 1000)}`;
    let lastErr = "";
    for (let attempt = 0; attempt < RATE_TRIES; attempt++) {
      const proc = await runCmd([...cmd, `${flag}=${rng}`, "--limit", String(PR_LIMIT)]);
      if (proc.code === 0) return JSON.parse(proc.stdout || "[]") as RawPr[];
      lastErr = proc.stderr;
      if (!proc.stderr.toLowerCase().includes("rate limit") || attempt === RATE_TRIES - 1) break;
      await Bun.sleep(RATE_WAIT_MS);
    }
    throw new Error(lastErr.trim().slice(0, 300));
  };
  let spans: [number, number][] = [];
  let cut = start;
  while (cut < end) {
    const nxt = Math.min(end, chiMidnightUtcMs(chiDayNum(cut) + 1));
    spans.push([cut, nxt]);
    cut = nxt;
  }
  const found = new Map<string, RawPr>();
  let calls = 0;
  while (spans.length) {
    if (calls + spans.length > MAX_CALLS) {
      for (const s of spans) truncated.push(`${label} ${stampUtc(s[0])} (call cap)`);
      break;
    }
    calls += spans.length;
    const pages: RawPr[][] = new Array(spans.length);
    let idx = 0;
    const worker = async () => { while (idx < spans.length) { const my = idx++; pages[my] = await one(spans[my]!); } };
    await Promise.all([worker(), ...(spans.length > 1 ? [worker()] : [])]);
    const again: [number, number][] = [];
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i]!, page = pages[i]!;
      for (const p of page) found.set(p.url, p);
      if (page.length >= PR_LIMIT) {
        if (span[1] - span[0] > MIN_SPAN_MS) { const mid = (span[0] + span[1]) / 2; again.push([span[0], mid], [mid, span[1]]); }
        else truncated.push(`${label} ${stampUtc(span[0])}`);
      }
    }
    spans = again;
  }
  return [...found.values()];
}

async function githubPrs(win: [number, number], orgs: string[]) {
  const start = chiMidnightUtcMs(win[0]), end = chiMidnightUtcMs(win[1] + 1);
  const owners = orgs.flatMap((o) => ["--owner", o]);
  const truncated: string[] = [];
  const search = async (name: string, ...flags: string[]) => {
    const cmd = ["gh", "search", "prs", ...flags, ...owners, "--json", "repository,number,title,state,closedAt,url,updatedAt"];
    const found = new Map<string, RawPr>();
    for (const flag of ["--updated", "--merged-at"]) {
      for (const p of await searchSpan(cmd, flag, start, end, `${name} ${flag}`, truncated)) found.set(p.url, p);
    }
    return [...found.values()];
  };
  const authored = await search("authored", "--author", "@me");
  const mine = new Set(authored.map((a) => a.url));
  const reviewed = (await search("reviewed", "--reviewed-by", "@me")).filter((p) => !mine.has(p.url));
  return { authored: selectPrs(authored, win), reviewed: selectPrs(reviewed, win), truncated };
}

interface TeamCfg { name?: string; org: string; repos: string[] }
async function teamPrs(win: [number, number], team: TeamCfg, mineUrls: Set<string>) {
  const repos = new Set(team.repos);
  const start = chiMidnightUtcMs(win[0]), end = chiMidnightUtcMs(win[1] + 1);
  const truncated: string[] = [];
  const search = async (name: string, flag: string, ...flags: string[]) => {
    const cmd = ["gh", "search", "prs", "--owner", team.org, ...flags, "--json", "repository,number,title,author,closedAt,url,isDraft,state"];
    const rows = [];
    for (const p of await searchSpan(cmd, flag, start, end, `team ${name}`, truncated)) {
      if (!repos.has(p.repository.name)) continue;
      const s = p.closedAt || "";
      const d = s && !s.startsWith("0001") ? chicagoDay(s) : null;
      if (name === "merged" && !(d !== null && inWin(d, win))) continue;
      rows.push({ repo: p.repository.name, number: p.number, title: p.title, author: p.author?.login ?? null, url: p.url, closed: d !== null ? dayStr(d) : null, draft: Boolean(p.isDraft), mine: mineUrls.has(p.url) });
    }
    return rows;
  };
  const merged = await search("merged", "--merged-at");
  const open = await search("open", "--updated", "--state", "open");
  return { merged, open, truncated };
}

function jiraNode(node: any, me?: string | null) {
  const f = node.fields, assignee = f.assignee;
  return {
    key: node.key, summary: f.summary, type: f.issuetype.name, status: f.status.name,
    assignee: assignee ? assignee.displayName : null, url: node.webUrl,
    created: chicagoDay(f.created), resolved: chicagoDay(f.resolutiondate ?? null),
    mine: Boolean(assignee) && Boolean(me) && assignee.accountId === me,
  };
}
function parseJiraMoved(pages: string[]) {
  const items = new Map<string, Record<string, unknown>>();
  let total = 0;
  for (const text of pages) {
    const data = JSON.parse(text);
    const me = data.context?.atlassianAccountId;
    total = Math.max(total, data.issues.totalCount ?? 0);
    for (const node of data.issues.nodes) {
      const r = jiraNode(node, me);
      if (!items.has(r.key)) items.set(r.key, { key: r.key, summary: r.summary, status: r.status, assignee: r.assignee, url: r.url, mine: r.mine });
    }
  }
  return { items: [...items.values()], missing: Math.max(0, total - items.size) };
}
function parseJira(pages: string[], win: [number, number]) {
  const issues = new Map<string, any>();
  const moments = new Map<string, { ms: number; iso: string }>();
  let total = 0;
  for (const text of pages) {
    const data = JSON.parse(text);
    const me = data.context?.atlassianAccountId;
    total = Math.max(total, data.issues.totalCount ?? 0);
    for (const node of data.issues.nodes) {
      if (node.fields.resolutiondate && !moments.has(node.key)) {
        const parsed = parseIso(node.fields.resolutiondate);
        if (!parsed) throw new Error(`Invalid isoformat string: '${node.fields.resolutiondate}'`);
        moments.set(node.key, parsed);
      }
      if (!issues.has(node.key)) issues.set(node.key, jiraNode(node, me));
    }
  }
  const inside = (d: number | null) => d !== null && inWin(d, win);
  const items = [...issues.values()];
  const res = [...moments.entries()].filter(([k]) => inside(issues.get(k).resolved)).map(([k, m]) => ({ k, ...m })).sort((a, b) => a.ms - b.ms);
  const runs: (typeof res)[] = [];
  for (const item of res) {
    if (runs.length && item.ms - runs[runs.length - 1]![runs[runs.length - 1]!.length - 1]!.ms <= BULK_GAP_MS) runs[runs.length - 1]!.push(item);
    else runs.push([item]);
  }
  const bulkRuns = runs.filter((r) => r.length >= BULK_MIN);
  const bulkKeys = new Set(bulkRuns.flatMap((r) => r.map((x) => x.k)));
  for (const i of items) i.bulk = bulkKeys.has(i.key);
  const out = {
    resolved: items.filter((i) => inside(i.resolved)),
    created: items.filter((i) => inside(i.created)),
    bugs: items.filter((i) => i.type === "Bug" && (inside(i.created) || inside(i.resolved))),
  };
  for (const i of items) { i.created = dayStr(i.created); i.resolved = i.resolved !== null ? dayStr(i.resolved) : null; }
  return { ...out, bulk_runs: bulkRuns.map((r) => ({ start: r[0]!.iso, count: r.length })), total, missing: Math.max(0, total - items.length) };
}
function parseSlack(text: string) {
  const calls = JSON.parse(text)?.calls;
  if (!Array.isArray(calls) || !calls.length) throw new Error("slack file needs a non-empty 'calls' list");
  for (const c of calls) {
    if (!(c && typeof c === "object" && !Array.isArray(c) && typeof c.tool === "string" && c.args && typeof c.args === "object" && !Array.isArray(c.args) && typeof c.content === "string"))
      throw new Error("each slack call needs tool (str), args (object), content (str)");
  }
  return { calls: calls.length, items: calls.map((c: any) => ({ tool: c.tool, args: c.args, content: c.content })) };
}

async function teamFacts(team: TeamCfg, win: [number, number], facts: any, args: { noGithub: boolean; jira: string[]; jiraMoved: string[]; slack?: string }) {
  const gaps: string[] = [];
  let prs: unknown = null, prsError: string | null = null;
  if (args.noGithub) gaps.push("github: not fetched (--no-github)");
  else {
    const mine = new Set<string>((facts.github?.authored ?? []).map((p: any) => p.url));
    try { prs = await teamPrs(win, team, mine); }
    catch (e) { prsError = (e as Error).message; gaps.push(`github: ${prsError}`); }
  }
  let jira: any = null, slack: any = null, jiraMoved: any = null;
  if (!args.jira.length) gaps.push("jira: not fetched");
  else {
    try { jira = parseJira(args.jira.map((p) => readFileSync(p, "utf8")), win); }
    catch (e) { gaps.push(`jira: unreadable page (${(e as Error).name}: ${(e as Error).message})`.slice(0, 300)); }
    if (jira && jira.missing > 0) gaps.push(`jira: ${jira.missing} issues missing (pass every page; bulk flags are unreliable)`);
  }
  if (args.jiraMoved.length) {
    let moved: any = null;
    try { moved = parseJiraMoved(args.jiraMoved.map((p) => readFileSync(p, "utf8"))); }
    catch (e) { gaps.push(`jira moved: unreadable page (${(e as Error).name}: ${(e as Error).message})`.slice(0, 300)); }
    if (moved) {
      if (moved.missing > 0) gaps.push(`jira moved: ${moved.missing} issues missing (pass every page)`);
      if (jira === null) jiraMoved = moved; else jira.moved = moved;
    }
  }
  if (args.slack) {
    try { slack = parseSlack(readFileSync(args.slack, "utf8")); }
    catch (e) { gaps.push(`slack: unreadable file (${(e as Error).message})`.slice(0, 300)); }
  } else gaps.push("slack: not fetched");
  gaps.push("datadog: not fetched");
  return { name: team.name ?? null, prs, prs_error: prsError, jira, jira_moved: jiraMoved, slack, gaps };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let vault: string | undefined, dateArg: string | undefined, noGithub = false, slack: string | undefined;
  const jira: string[] = [], jiraMoved: string[] = [];
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    if (a === "--no-github") { noGithub = true; continue; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (["--vault", "--date", "--jira", "--jira-moved", "--slack"].includes(key)) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die(`argument ${key}: expected one argument`));
      if (key === "--vault") vault = v;
      else if (key === "--date") { try { parseDay(v); } catch { die(`argument --date: invalid fromisoformat value: '${v}'`); } dateArg = v; }
      else if (key === "--jira") jira.push(v);
      else if (key === "--jira-moved") jiraMoved.push(v);
      else slack = v;
    } else unknown.push(a);
  }
  if (vault === undefined) die("the following arguments are required: --vault");
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);
  const cfgPath = path.join(os.homedir(), ".config", "weekly-report.json");
  const config = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
  const today = chiDayNum(Date.now());
  const win = weekWindow(dateArg ? parseDay(dateArg) : today);
  const bardDir = path.join(vault!, "Bard");
  const stateFile = path.join(bardDir, ".bard-state.json");
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const promisesFile = path.join(vault!, "Desk", "promises.json");
  const promises = existsSync(promisesFile) ? JSON.parse(readFileSync(promisesFile, "utf8")) : [];
  const wk = isoWeekLabel(win[0]);
  const facts: Record<string, any> = {
    week: wk, window: [dayStr(win[0]), dayStr(win[1])],
    manager: config.manager ?? null, start_week: config.start_week ?? null, week_tag_until: config.week_tag_until ?? null,
    collected_at: chiNowIso(), bard_last_run: state.last_run ?? null,
    bard_fresh: Boolean(state.last_run) && noteDay(state.last_run) === today,
    board: parsePromises(promises, win, today), notes: bardNotes(bardDir, win),
    github: null, github_error: null, team: null,
    report_path: path.join(vault!, "Reports", "Weekly", `${wk}.md`),
  };
  if (!noGithub) {
    try { facts.github = await githubPrs(win, config.github_orgs ?? []); }
    catch (e) { facts.github_error = (e as Error).message; }
  }
  if (config.team) facts.team = await teamFacts(config.team, win, facts, { noGithub, jira, jiraMoved, slack });
  process.stdout.write(JSON.stringify(facts, null, 2) + "\n");
  return 0;
}

if (import.meta.main) process.exit(await main());
