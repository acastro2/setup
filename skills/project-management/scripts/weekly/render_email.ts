#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const TZ = "America/Chicago";
const ASSETS = path.resolve(import.meta.dir, "..", "..", "assets", "weekly", "email");
const MAX_DECISIONS = 5, MAX_DONE = 7, MAX_NEXT = 5, MAX_IDEAS = 3;
const MAX_IN_FLIGHT = 3, MAX_IN_FLIGHT_LINES = 3, MAX_SHIPPED = 8, MAX_FEATURES = 10, MAX_REPO_BARS = 10, MAX_JIRA_ROWS = 10;
const TONES = ["hi", "plain", "dashed"];
const DAY_BAR_MAX = 72, MIN_BAR = 2;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SOURCE_NAMES: Record<string, string> = { github: "GitHub" };
const NOT_FETCHED = "\u2013";
const DRAFT_SCRIPT = `on run argv\n  set h to read POSIX file (item 1 of argv) as «class utf8»\n  tell application "Microsoft Outlook"\n    set m to make new outgoing message with properties {subject:(item 2 of argv), content:h}\n    open m\n  end tell\nend run\n`;
const PROG = path.basename(process.argv[1] || "render_email.ts");
const USAGE = `usage: ${PROG} [-h] --report REPORT --facts FACTS [--out OUT]\n${" ".repeat(7 + PROG.length + 1)}[--out-artifact OUT_ARTIFACT] [--template TEMPLATE]\n${" ".repeat(7 + PROG.length + 1)}[--draft]`;
const HELP = `${USAGE}\n\nRender the weekly status email: the report's words (report JSON) in a designed template, with\nevery number computed from the collector's facts JSON.\n\n  render_email.py --report R --facts F [--out OUT] [--out-artifact ARTIFACT] [--template light] [--draft]\n\nOutput for --out is a plain <html><head><body> document: no doctype, no title, no comments, no\n<!--[if mso]> blocks, because those give an empty body in Outlook's AppleScript. The dark-mode\n<style> goes in <head>, because a <style> in the body shows up as visible text.\n--out-artifact writes a standalone Ops Console web viewer wrapping the same email card with a\nCopy as email button and theme toggle.\nColors and layout live in assets/weekly/email/<template>.html, never here.\nExit 0 on success, 2 for a bad report or bad JSON, 1 when the Outlook draft fails.\n\noptions:\n  -h, --help            show this help message and exit\n  --report REPORT\n  --facts FACTS\n  --out OUT             write Outlook-safe email HTML\n  --out-artifact OUT_ARTIFACT\n                        write standalone web artifact with Copy as email\n  --template TEMPLATE\n  --draft               also create and open an Outlook draft (requires --out)\n`;
const die = (msg: string): never => { process.stderr.write(`${USAGE}\n${PROG}: error: ${msg}\n`); process.exit(2); };

class ReportError extends Error {}
const chiFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const chiParts = (ms: number) => {
  const p: Record<string, number> = {};
  for (const part of chiFmt.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = +part.value;
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
};
const chiOffsetMin = (ms: number): number => {
  const p = chiParts(ms);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000) / 60000);
};
const parseIsoDate = (s: string): Date => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new ReportError(`Invalid isoformat string: '${s}'`);
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  if (d.getUTCFullYear() !== +m[1]! || d.getUTCMonth() !== +m[2]! - 1 || d.getUTCDate() !== +m[3]!) throw new ReportError(`Invalid isoformat string: '${s}'`);
  return d;
};
const isoCalMonday = (year: number, week: number): number => {
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Wd = (new Date(jan4).getUTCDay() + 6) % 7;
  return Math.floor(jan4 / 86400000) - jan4Wd + (week - 1) * 7;
};
const esc = (v: unknown): string => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const xmlAscii = (s: string): string => {
  let out = "";
  for (const ch of s) { const cp = ch.codePointAt(0)!; out += cp > 127 ? `&#${cp};` : ch; }
  return out;
};
const pyJsonCompact = (val: unknown): string => {
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(pyJsonCompact).join(", ")}]`;
  return `{${Object.entries(val as Record<string, unknown>).map(([k, v]) => `${JSON.stringify(k)}: ${pyJsonCompact(v)}`).join(", ")}}`;
};
const safeJsonForScript = (obj: unknown): string =>
  pyJsonCompact(obj).replace(/&/g, "\\u0026").replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const blank = (v: unknown): boolean => typeof v !== "string" || !v.trim();
const textField = (owner: Record<string, any>, key: string, where: string): string => {
  const v = owner[key];
  if (typeof v !== "string" || !v.trim()) throw new ReportError(`${where}: missing '${key}'`);
  return v;
};
const share = (part: number, whole: number, scale: number): number => Math.floor((2 * scale * part + whole) / (2 * whole));
const clock = (stamp: unknown): string => {
  if (!stamp || typeof stamp !== "string") return "unknown";
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(stamp);
  if (!m) return "unknown";
  const [y, mo, d, hh, mi, ss] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  const dt = new Date(Date.UTC(y, mo - 1, d, hh, mi, ss));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || hh > 23 || mi > 59 || ss > 59) return "unknown";
  let month = mo, day = d, hour = hh, minute = mi;
  if (m[7]) {
    let off = 0;
    if (m[7] !== "Z") { const c = m[7].replace(":", ""); off = (c[0] === "-" ? -1 : 1) * (+c.slice(1, 3) * 3600 + +c.slice(3, 5) * 60); }
    const p = chiParts(dt.getTime() - off * 1000);
    month = p.month; day = p.day; hour = p.hour; minute = p.minute;
  } else {
    void chiOffsetMin;
  }
  return `${MONTHS[month - 1]} ${day}, ${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"} CT`;
};
const weekRange = (first: Date, last: Date): string =>
  `${MONTHS[first.getUTCMonth()]} ${first.getUTCDate()}–${first.getUTCMonth() === last.getUTCMonth() ? last.getUTCDate() : `${MONTHS[last.getUTCMonth()]} ${last.getUTCDate()}`}`;

function loadBlocks(name: string): Record<string, string> {
  if (!/^[a-z0-9_-]+$/.test(name)) throw new ReportError(`template: bad name '${name}'`);
  const p = path.join(ASSETS, `${name}.html`);
  if (!existsSync(p)) throw new ReportError(`template: ${p} not found`);
  const parts = readFileSync(p, "utf8").split(/<!-- @block (\w+) -->/).slice(1);
  const blocks: Record<string, string> = {};
  for (let i = 0; i < parts.length; i += 2) blocks[parts[i]!] = parts[i + 1]!.replace(/<!--[\s\S]*?-->/g, "").replace(/^\n+|\n+$/g, "");
  return blocks;
}

class Email {
  constructor(private blocks: Record<string, string>) {}
  block(name: string): string { if (!Object.hasOwn(this.blocks, name)) throw new ReportError(`template: missing block '${name}'`); return this.blocks[name]!; }
  fill(block: string, slots: Record<string, unknown> = {}): string {
    return this.block(block).replace(/\$(?:\$|([_a-z][_a-z0-9]*)|\{([_a-z][_a-z0-9]*)\})/gi, (m, a, b) => {
      if (m === "$$") return "$";
      const k = a || b;
      if (!Object.hasOwn(slots, k)) throw new ReportError(`template: block '${block}' needs slot '${k}'`);
      return String(slots[k]);
    });
  }
  link(item: Record<string, any>, where: string): string {
    const url = item.url, ref = item.ref;
    if (!url) return "";
    const us = String(url);
    if (!us.startsWith("https://") && !us.startsWith("http://")) throw new ReportError(`${where}: url must start with http:// or https://`);
    let host = "";
    try { host = new URL(us).host; } catch {}
    return this.fill("link", { url: esc(url), ref: esc(ref || host) });
  }
  decision(n: number, item: Record<string, any>): [string, string] {
    const where = `decisions[${n - 1}]`, options = item.options;
    if (!Array.isArray(options) || !options.length) throw new ReportError(`${where}: needs at least one option`);
    const picks = options.map((o, i) => (o.picked ? i : -1)).filter((i) => i >= 0);
    if (picks.length !== 1) throw new ReportError(`${where}: exactly one option must be picked`);
    const rows = options.map((o, i) => {
      const code = `${n}${String.fromCharCode(65 + i)}`, label = esc(textField(o, "label", `${where}.options[${i}]`));
      if (i === picks[0]) return this.fill("option_picked", { code, label, detail: o.detail ? this.fill("option_detail", { detail: esc(o.detail) }) : "" });
      return this.fill("option_other", { code, label });
    });
    return [this.fill("decision", { n, ask: esc(textField(item, "ask", where)), options: rows.join("\n"), why: esc(textField(item, "why", where)) }), `${n}${String.fromCharCode(65 + picks[0]!)}`];
  }
  done(groups: any[]): string {
    const rows: string[] = [];
    let count = 0;
    groups.forEach((g, gi) => {
      rows.push(this.fill(gi ? "done_theme" : "done_theme_first", { theme: esc(textField(g, "theme", `done[${gi}]`).toUpperCase()) }));
      (g.items || []).forEach((it: any, ii: number) => {
        count++; const w = `done[${gi}].items[${ii}]`;
        rows.push(this.fill("done_item", { text: esc(textField(it, "text", w)), link: this.link(it, w) }));
      });
    });
    return this.fill("done", { count, rows: rows.join("\n") });
  }
  blocked(items: any[]): string {
    return this.fill("blocked", { rows: items.map((it, i) => this.fill("blocked_item", {
      text: esc(textField(it, "text", `blocked[${i}]`)), waiting: it.waiting_on ? this.fill("blocked_waiting", { name: esc(it.waiting_on) }) : "",
    })).join("\n") });
  }
  inFlight(items: any[], diagramsUrl?: string | null): string {
    const cards = items.map((it, i) => {
      const link = this.link(it, `in_flight[${i}]`);
      return this.fill("in_flight_item", {
        title: esc(it.title), lines: it.lines.map((t: string) => this.fill("in_flight_line", { text: esc(t) })).join("\n"),
        diagram: it.diagram ? this.diagram(it.diagram) : "", link: link ? this.fill("in_flight_link", { link: link.trim() }) : "",
      });
    });
    const diagrams = diagramsUrl ? "\n" + this.fill("in_flight_diagrams", { link: this.link({ url: diagramsUrl, ref: "deep dive" }, "diagrams_url") }) : "";
    return this.fill("in_flight", { rows: cards.join("\n"), diagrams });
  }
  diagram(rows: any[][]): string {
    return this.fill("diagram", { rows: rows.map((row) => this.fill("diagram_row", {
      cells: row.map((c) => Object.hasOwn(c, "arrow") ? this.fill("diagram_arrow", { arrow: esc(c.arrow) }) : this.fill(`diagram_box_${c.tone || "plain"}`, { label: esc(c.label) })).join("\n"),
    })).join("\n") });
  }
  shipped(themes: any[]): string {
    const cards = themes.map((g, ti) => this.fill("shipped_card", {
      theme: esc(g.theme.toUpperCase()), headline: esc(g.headline),
      features: g.features.map((f: any, fi: number) => this.fill("shipped_feature", {
        text: esc(f.text), refs: f.refs.map((r: any, ri: number) => this.link(r, `shipped[${ti}].features[${fi}].refs[${ri}]`).trim()).join(" &middot; "),
      })).join("\n"),
    }));
    return this.fill("shipped", { cards: cards.join("\n") });
  }
  stats(who: string, facts: Record<string, any>): string {
    const gh = facts.github, team = facts.team;
    const authored: any[] | null = isObj(gh) && gh.authored != null ? gh.authored : null;
    const prs: Record<string, any> | null = isObj(team) && team.prs != null ? team.prs : null;
    const merged = authored === null ? null : authored.filter((p) => p.state === "merged");
    const repos = new Map<string, number>();
    for (const p of merged || []) { const r = String(p.repo || "").split("/").pop()!; repos.set(r, (repos.get(r) ?? 0) + 1); }
    const byOthers = prs === null ? null : (prs.merged || []).filter((p: any) => !p.mine).length;
    const opened = authored === null ? null : authored.filter((p) => p.state === "open").length;
    const shown = (n: number | null) => (n === null ? NOT_FETCHED : n);
    const capped = isObj(gh) && (gh.truncated || []).some((t: any) => String(t).startsWith("authored")) ? this.fill("stat_warn") : "";
    const teamCapped = prs && (prs.truncated || []).length ? this.fill("stat_warn") : "";
    const name = esc(who);
    const cells = [
      this.fill("stat", { value: shown(merged === null ? null : merged.length), label: `PRs merged by ${name}`, warn: capped, sub: capped ? "at least; lower bound" : "this week" }),
      this.fill("stat", { value: shown(merged === null ? null : repos.size), label: "Repositories touched", warn: "", sub: `by ${name}'s merged PRs` }),
      this.fill("stat", { value: shown(byOthers), label: "PRs merged by the rest of the team", warn: teamCapped, sub: teamCapped ? "at least; lower bound" : "this week" }),
      this.fill("stat", { value: shown(opened), label: `${name}'s PRs still open`, warn: "", sub: "in review or in progress" }),
    ];
    const top = [...repos.entries()].sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, MAX_REPO_BARS);
    const bars = top.map(([repo, count], k) => {
      const w = Math.max(1, share(count, top[0]![1], 100));
      return this.fill(k === 0 ? "repo_bar_hi" : "repo_bar", { name: esc(repo), w, rest: w < 100 ? this.fill("flow_rest", { w: 100 - w }) : "", count });
    });
    return this.fill("stats", { first: cells.slice(0, 2).join(""), second: cells.slice(2).join(""), repos: bars.length ? "\n" + this.fill("repo_section", { from_name: esc(who.toUpperCase()), rows: bars.join("\n") }) : "" });
  }
  jira(jira: Record<string, any> | null, team: Record<string, any>): string {
    if (jira == null) return "";
    const moved = movedItems(jira, team);
    const card = (title: string, items: any[], marker: string, withStatus: boolean) => {
      const rows = items.slice(0, MAX_JIRA_ROWS).map((it, i) => {
        const w = `facts: jira ${title} [${i}]`;
        return this.fill("jira_item", { marker, key: esc(textField(it, "key", w)), summary: esc(textField(it, "summary", w)), status: withStatus ? this.fill("jira_status", { status: esc(textField(it, "status", w)) }) : "" });
      });
      if (items.length > MAX_JIRA_ROWS) rows.push(this.fill("jira_more", { count: items.length - MAX_JIRA_ROWS }));
      return this.fill("jira_card", { title: esc(title), rows: rows.join("\n") });
    };
    const created = (jira.created || []).filter((t: any) => !t.bulk);
    const cards: string[] = [];
    if (moved === null) cards.push(this.fill("jira_unfetched"));
    else if (moved.length) cards.push(card("Moved this week", moved, "&#9679;", true));
    if (created.length) cards.push(card("New", created, "&#9675;", false));
    return cards.length ? this.fill("jira", { cards: cards.join("\n") }) : "";
  }
  ideas(items: string[]): string { return this.fill("ideas", { rows: items.map((t) => this.fill("ideas_item", { text: esc(t) })).join("\n") }); }
  team(report: Record<string, any>, team: Record<string, any>, first: Date, bareZero = false): string {
    const prs = team.prs, jiraRaw = team.jira;
    const days = [0, 1, 2, 3, 4].map((i) => new Date(first.getTime() + i * 86400000));
    const merged: (string | undefined)[] = (prs?.merged || []).map((p: any) => p.closed);
    const counts = days.map((d) => { const ds = d.toISOString().slice(0, 10); return merged.filter((c) => c === ds).length; });
    const total = counts.reduce((a, b) => a + b, 0), peak = Math.max(...counts);
    const shown = (n: number) => (prs != null ? n : NOT_FETCHED);
    const busiest = peak ? counts.indexOf(peak) : -1;
    const bars = counts.map((n, i) => bareZero && !n ? this.fill("day_bar_none", { count: shown(n) }) : this.fill(i === busiest ? "day_bar_busy" : "day_bar", { count: shown(n), h: n ? share(n, peak, DAY_BAR_MAX) : MIN_BAR }));
    const labels = days.map((d, i) => this.fill(i === busiest ? "day_label_busy" : "day_label", { name: SHORT_DAYS[d.getUTCDay()] }));
    const chartTakeaway = prs == null ? "Merges not fetched." : busiest < 0 ? "No merges this week." : `${WEEKDAYS[busiest]} carried the week: ${peak} of ${total} merges.`;
    const inReview = (prs?.open || []).filter((p: any) => !p.draft).length;
    const fetched = jiraRaw != null, jira = jiraRaw || {};
    const resolved = (jira.resolved || []).filter((t: any) => !t.bulk).length;
    const created = (jira.created || []).length, bugs = (jira.bugs || []).length;
    const scale = Math.max(resolved, created, bugs);
    const flow = jiraRaw == null ? "Tickets not fetched." : resolved > created ? `Backlog shrank by ${resolved - created} tickets.` : created > resolved ? `Backlog grew by ${created - resolved} tickets.` : "Backlog held steady.";
    const flowRows = [["flow_resolved", resolved], ["flow_created", created], ["flow_bugs", bugs]].map(([name, val]) => {
      const w = scale && fetched ? share(val as number, scale, 100) : 0;
      return this.fill(name as string, { w, rest: w < 100 ? this.fill("flow_rest", { w: 100 - w }) : "", value: fetched ? val : NOT_FETCHED });
    });
    const cleanup = (jira.bulk_runs || []).reduce((s: number, r: any) => s + (r.count || 0), 0);
    const bulkNote = cleanup > 0 && fetched ? "\n" + this.fill("bulk_note", { count: cleanup }) : "";
    const lines = (report.team || []).map((it: any, i: number) => this.fill("team_line", { text: esc(textField(it, "text", `team[${i}]`)), link: this.link(it, `team[${i}]`) }));
    return this.fill("team", {
      team_name: esc(String(team.name || "").toUpperCase()), chart_takeaway: chartTakeaway,
      day_bars: bars.join("\n"), day_labels: labels.join("\n"), prs_merged: shown(total), prs_in_review: shown(inReview),
      flow_takeaway: flow, flow_rows: flowRows.join("\n"), bulk_note: bulkNote, lines: lines.join("\n"),
    });
  }
  footer(facts: Record<string, any>, team: Record<string, any> | null, rangeText: string): string {
    const status = facts.bard_fresh ? this.fill("footer_fresh") : this.fill("footer_stale", { last_run: clock(facts.bard_last_run) });
    let notes = "";
    if (team != null) {
      const names: string[] = [];
      for (const gap of team.gaps || []) {
        const src = String(gap).split(":")[0]!.trim().toLowerCase();
        const name = SOURCE_NAMES[src] ?? (src ? src[0]!.toUpperCase() + src.slice(1) : "");
        if (!names.includes(name)) names.push(name);
      }
      if ((team.prs?.truncated || []).length) names.push("GitHub search capped, PR counts may be low");
      notes = "\n" + (names.length ? this.fill("footer_gaps", { gaps: esc(names.join(", ")) }) : this.fill("footer_no_gaps"));
    }
    return this.fill("footer", { status, collected: clock(facts.collected_at), range: rangeText, notes });
  }
}

function movedItems(jira: Record<string, any>, team: Record<string, any>): any[] | null {
  const moved = Object.hasOwn(jira, "moved") ? jira.moved : team.jira_moved;
  if (moved == null) return null;
  const items = isObj(moved) ? moved.items : moved;
  if (!Array.isArray(items) || !items.every(isObj)) throw new ReportError("facts: jira moved must be a list of tickets, or {items: [...]}");
  items.forEach((it, i) => { for (const k of ["key", "summary", "status"]) textField(it, k, `facts: jira moved [${i}]`); });
  return items;
}
const shippedOf = (r: Record<string, any>): any[] | null => (r.shipped == null || (Array.isArray(r.shipped) && !r.shipped.length) ? null : r.shipped);
function checkDiagram(rows: unknown, where: string): void {
  if (!Array.isArray(rows) || !rows.length) throw new ReportError(`${where}: must be a non-empty list of rows`);
  rows.forEach((row, r) => {
    if (!Array.isArray(row) || !row.length) throw new ReportError(`${where}[${r}]: a row must be a non-empty list of cells`);
    row.forEach((c, ci) => {
      if (!isObj(c)) throw new ReportError(`${where}[${r}][${ci}]: a cell must be an object`);
      const ok = Object.hasOwn(c, "arrow") ? !blank(c.arrow) : (!blank(c.label) && (c.tone == null || TONES.includes(c.tone)));
      if (!ok) throw new ReportError(`${where}[${r}][${ci}]: a cell needs a non-blank 'label' (tone one of ${TONES.join(", ")}) or an 'arrow'`);
    });
  });
}
function checkShipped(themes: unknown): void {
  if (!Array.isArray(themes) || themes.length < 1 || themes.length > MAX_SHIPPED) throw new ReportError(`shipped: must be a list of 1 to ${MAX_SHIPPED} themes`);
  themes.forEach((g, t) => {
    const w = `shipped[${t}]`;
    if (!isObj(g)) throw new ReportError(`${w}: must be an object`);
    textField(g, "theme", w); textField(g, "headline", w);
    if (!Array.isArray(g.features) || g.features.length < 1 || g.features.length > MAX_FEATURES) throw new ReportError(`${w}: 'features' must be 1 to ${MAX_FEATURES} items`);
    g.features.forEach((f: any, fi: number) => {
      const th = `${w}.features[${fi}]`;
      if (!isObj(f)) throw new ReportError(`${th}: must be an object`);
      textField(f, "text", th);
      if (!Array.isArray(f.refs) || !f.refs.length) throw new ReportError(`${th}: needs at least one ref`);
      f.refs.forEach((r: any, ri: number) => { if (!isObj(r) || blank(r.ref) || blank(r.url)) throw new ReportError(`${th}.refs[${ri}]: needs 'ref' and 'url'`); });
    });
  });
}
function check(report: Record<string, any>, facts: Record<string, any>): void {
  textField(report, "from", "report"); textField(report, "preview", "report");
  for (const k of ["decisions", "done", "next"]) {
    if (k === "done" && shippedOf(report) !== null && report.done == null) continue;
    if (!Array.isArray(report[k])) throw new ReportError(`report: missing '${k}' list`);
  }
  for (const k of ["week", "manager", "collected_at"]) textField(facts, k, "facts");
  if (!Array.isArray(facts.window) || facts.window.length !== 2) throw new ReportError("facts: missing 'window'");
  report.next.forEach((it: unknown, i: number) => { if (blank(it)) throw new ReportError(`next[${i}]: must be a non-blank string`); });
  if (report.blocked != null && !(Array.isArray(report.blocked) && report.blocked.every(isObj))) throw new ReportError("blocked: must be a list of objects");
  if (report.ideas != null && !(Array.isArray(report.ideas) && report.ideas.every((i: unknown) => !blank(i)))) throw new ReportError("ideas: must be a list of non-blank strings");
  if (report.in_flight != null) {
    if (!Array.isArray(report.in_flight)) throw new ReportError("in_flight: must be a list");
    if (report.in_flight.length > MAX_IN_FLIGHT) throw new ReportError(`in_flight: at most ${MAX_IN_FLIGHT} items, got ${report.in_flight.length}`);
    report.in_flight.forEach((it: any, i: number) => {
      const w = `in_flight[${i}]`;
      if (!isObj(it)) throw new ReportError(`${w}: must be an object`);
      if (blank(it.title)) throw new ReportError(`${w}: missing 'title'`);
      if (!Array.isArray(it.lines) || it.lines.length < 1 || it.lines.length > MAX_IN_FLIGHT_LINES || !it.lines.every((t: unknown) => !blank(t))) throw new ReportError(`${w}: 'lines' must be 1 to ${MAX_IN_FLIGHT_LINES} non-blank strings`);
      for (const k of ["url", "ref"]) if (it[k] != null && typeof it[k] !== "string") throw new ReportError(`${w}: '${k}' must be a string`);
      if (it.diagram != null) checkDiagram(it.diagram, `${w}.diagram`);
    });
  }
  if (report.diagrams_url != null && typeof report.diagrams_url !== "string") throw new ReportError("in_flight: 'diagrams_url' must be a string");
  if (shippedOf(report) !== null) checkShipped(report.shipped);
  const doneCount = (report.done || []).reduce((s: number, g: any) => s + (g.items || []).length, 0);
  for (const [k, sz, lim] of [["decisions", report.decisions.length, MAX_DECISIONS], ["done", doneCount, MAX_DONE], ["next", report.next.length, MAX_NEXT], ["ideas", (report.ideas || []).length, MAX_IDEAS]] as [string, number, number][]) {
    if (sz > lim) throw new ReportError(`${k}: at most ${lim} items, got ${sz}`);
  }
}

export function subject(report: Record<string, any>, facts: Record<string, any>): string {
  const wk = String(facts.week).split("-").pop()!;
  const team = facts.team?.name;
  const prefix = team ? `${team}: ` : "";
  let tag = "";
  if (facts.start_week && facts.week_tag_until) {
    const last = parseIsoDate(facts.window[1]);
    if (last.getTime() <= parseIsoDate(facts.week_tag_until).getTime()) {
      const [sy, sw] = String(facts.start_week).split("-W").map(Number);
      const [yr, w] = String(facts.week).split("-W").map(Number);
      tag = ` (${report.from} week ${isoCalMonday(yr!, w!) - isoCalMonday(sy!, sw!) === 0 ? 1 : Math.floor((isoCalMonday(yr!, w!) - isoCalMonday(sy!, sw!)) / 7) + 1})`;
    }
  }
  return `${prefix}${wk}${tag} Recap`;
}
function renderPlain(report: Record<string, any>, facts: Record<string, any>): string {
  const first = parseIsoDate(facts.window[0]), last = parseIsoDate(facts.window[1]);
  const lines = [subject(report, facts), `${weekRange(first, last)}, ${last.getUTCFullYear()} | ${report.from} -> ${facts.manager}`, "", "DECISIONS NEEDED"];
  if (report.decisions.length) {
    report.decisions.forEach((it: any, idx: number) => {
      const n = idx + 1; lines.push(`${n}. ${it.ask}`);
      it.options.forEach((o: any, i: number) => {
        const code = `${n}${String.fromCharCode(65 + i)}`;
        lines.push(o.picked ? `   ${code} ${o.label}${o.detail ? ` ${o.detail}` : ""} [My pick]` : `   ${code} ${o.label}`);
      });
      lines.push(`   Why: ${it.why}`);
    });
  } else lines.push("None this week.");
  const shipped = shippedOf(report);
  if (shipped) {
    lines.push("", "SHIPPED THIS WEEK");
    for (const g of shipped) { lines.push(`${g.theme.toUpperCase()}: ${g.headline}`); for (const f of g.features) lines.push(`- ${f.text} (${f.refs.map((r: any) => r.ref).join(", ")})`); }
  } else if (report.done?.length) {
    lines.push("", "DONE");
    for (const g of report.done) { lines.push(g.theme.toUpperCase()); for (const it of g.items || []) lines.push(`- ${it.text}${it.ref ? ` (${it.ref})` : ""}`); }
  }
  if (report.in_flight?.length) {
    lines.push("", "IN FLIGHT");
    for (const it of report.in_flight) { lines.push(`${it.title}${it.ref ? ` (${it.ref})` : ""}`); for (const t of it.lines) lines.push(`- ${t}`); if (it.url) lines.push(`  ${it.url}`); }
    if (report.diagrams_url) lines.push(`Diagrams: ${report.diagrams_url}`);
  }
  if (report.next.length) { lines.push("", "NEXT"); for (const t of report.next) lines.push(`- ${t}`); }
  if (report.blocked?.length) { lines.push("", "BLOCKED"); for (const it of report.blocked) lines.push(`- ${it.text}${it.waiting_on ? ` (waiting on ${it.waiting_on})` : ""}`); }
  if (report.ideas?.length) { lines.push("", "IDEAS (BACKLOG, NOT COMMITTED)"); for (const t of report.ideas) lines.push(`- ${t}`); }
  if (facts.team != null && report.team?.length) {
    const tn = String(facts.team.name || "").toUpperCase();
    lines.push("", tn ? `TEAM: ${tn}` : "TEAM");
    for (const it of report.team) lines.push(`- ${it.text}${it.ref ? ` (${it.ref})` : ""}`);
  }
  return lines.join("\n");
}
function buildParts(report: Record<string, any>, facts: Record<string, any>, template = "light"): [Email, string, string, number] {
  check(report, facts);
  const email = new Email(loadBlocks(template));
  const first = parseIsoDate(facts.window[0]), last = parseIsoDate(facts.window[1]);
  const rangeText = esc(weekRange(first, last));
  const cards: string[] = [], codes: string[] = [];
  report.decisions.forEach((it: any, idx: number) => { const [card, code] = email.decision(idx + 1, it); cards.push(card); codes.push(code); });
  const shipped = shippedOf(report), done = report.done || [];
  const doneCount = shipped ? shipped.reduce((s, g) => s + g.features.length, 0) : done.reduce((s: number, g: any) => s + (g.items || []).length, 0);
  const blocked = report.blocked || [];
  const doneSection = email.done(done);
  const intro = codes.length ? email.fill("decisions_codes", { codes: esc(codes.join(" ")) }) : email.fill("decisions_none");
  const sections = [
    email.fill("header", { week_short: esc(String(facts.week).split("-").pop()), range: rangeText, year: last.getUTCFullYear(), from_name: esc(report.from), manager: esc(facts.manager), n_decisions: cards.length, n_done: doneCount, n_blocked: blocked.length }),
    email.fill("decisions_head", { intro }), ...cards,
    ...(shipped ? [email.stats(report.from, facts), email.shipped(shipped)] : [doneSection]),
  ];
  if (report.in_flight?.length) sections.push(email.inFlight(report.in_flight, report.diagrams_url));
  if (report.next.length) sections.push(email.fill("next", { rows: report.next.map((t: string) => email.fill("next_item", { text: esc(t) })).join("\n") }));
  if (blocked.length) sections.push(email.blocked(blocked));
  if (report.ideas?.length) sections.push(email.ideas(report.ideas));
  const team = facts.team;
  if (team != null) {
    const jira = shipped ? email.jira(team.jira ?? null, team) : "";
    if (jira) sections.push(jira);
    sections.push(email.team(report, team, first, Boolean(shipped)));
  }
  sections.push(email.footer(facts, team ?? null, rangeText));
  return [email, email.fill("card", { content: sections.join("\n") }), rangeText, last.getUTCFullYear()];
}
export function render(report: Record<string, any>, facts: Record<string, any>, template = "light"): string {
  const [email, card] = buildParts(report, facts, template);
  return xmlAscii(email.fill("frame", { style: email.block("dark_style"), preview: esc(report.preview), card }));
}
export function renderArtifact(report: Record<string, any>, facts: Record<string, any>, template = "light"): string {
  const [email, card, rangeText, year] = buildParts(report, facts, template);
  const cardAscii = xmlAscii(card), subj = subject(report, facts);
  const payload = { outlook_email: { subject: subj, html: cardAscii, plain: renderPlain(report, facts) } };
  return email.fill("artifact_frame", { subject: esc(subj), range: rangeText, year, card: cardAscii, payload_json: safeJsonForScript(payload), viewer_style: email.block("artifact_style"), viewer_script: email.block("artifact_script") });
}
async function openDraft(filePath: string, subj: string): Promise<void> {
  const proc = Bun.spawn(["osascript", "-", filePath, subj], { stdin: new Blob([DRAFT_SCRIPT]), stdout: "pipe", stderr: "pipe" });
  const [, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr.trim() || `osascript exited ${code}`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let reportPath: string | undefined, factsPath: string | undefined, outPath: string | undefined, artPath: string | undefined, template = "light", draft = false;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { process.stdout.write(HELP); return 0; }
    if (a === "--draft") { draft = true; continue; }
    const key = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (["--report", "--facts", "--out", "--out-artifact", "--template"].includes(key)) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (i + 1 < argv.length ? argv[++i]! : die(`argument ${key}: expected one argument`));
      if (key === "--report") reportPath = v; else if (key === "--facts") factsPath = v;
      else if (key === "--out") outPath = v; else if (key === "--out-artifact") artPath = v; else template = v;
    } else unknown.push(a);
  }
  const missing: string[] = [];
  if (reportPath === undefined) missing.push("--report");
  if (factsPath === undefined) missing.push("--facts");
  if (missing.length) die(`the following arguments are required: ${missing.join(", ")}`);
  if (unknown.length) die(`unrecognized arguments: ${unknown.join(" ")}`);
  if (!outPath && !artPath) { process.stderr.write("render_email: pass at least one of --out or --out-artifact\n"); return 2; }
  if (draft && !outPath) { process.stderr.write("render_email: --draft requires --out\n"); return 2; }
  let report: any, facts: any, out: string | null = null, artifact: string | null = null;
  try {
    report = JSON.parse(readFileSync(reportPath!, "utf8"));
    facts = JSON.parse(readFileSync(factsPath!, "utf8"));
    if (!isObj(report) || !isObj(facts)) throw new ReportError("report and facts must be JSON objects");
    if (outPath) out = render(report, facts, template);
    if (artPath) artifact = renderArtifact(report, facts, template);
  } catch (e) { process.stderr.write(`render_email: ${(e as Error).message}\n`); return 2; }
  for (const [target, content] of [[outPath, out], [artPath, artifact]] as [string | undefined, string | null][]) {
    if (!target || content === null) continue;
    try { mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, content, "utf8"); }
    catch (e) { process.stderr.write(`render_email: cannot write ${target}: ${(e as Error).message}\n`); return 2; }
  }
  if (draft) {
    try { await openDraft(outPath!, subject(report, facts)); }
    catch (e) { process.stderr.write(`render_email: Outlook draft failed: ${(e as Error).message}\n`); return 1; }
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
