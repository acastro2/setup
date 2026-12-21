#!/usr/bin/env bun
/**
 * Move a Claude Code session into OpenCode as a resumable OpenCode session.
 *   cc_restore.ts <uuid> [--directory DIR] [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_PROVIDER = "opencode-go";
const DEFAULT_MODEL = "deepseek-v4.1-flash";
const NOISE_PREFIXES = [
  "<", "Caveat:", "Base directory for this skill", "This session is being continued",
  "[Request interrupted", "Another Claude session sent", "Unknown command:",
];
// Matches Python's Unicode whitespace set for str.strip() and \s in re.
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const INLINE_NOISE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const IMAGE_ONLY = new RegExp(`^(?:\\[Image[^\\]]*\\][${WS}]*)+$`);
const pyStrip = (s: string): string => s.replace(PY_STRIP_RE, "");
const pyTruthy = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v);
// Python json.dump(..., indent=1) uses ensure_ascii=True (escapes U+007F..U+FFFF as lowercase \uXXXX), no trailing newline.
export const pyJsonDump = (obj: unknown, indent = 1): string =>
  JSON.stringify(obj, null, indent).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const claudeRoot = (): string => path.join(homedir(), ".claude", "projects");
const importsDir = (): string => path.join(homedir(), ".local", "share", "opencode", "imports");
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
function die(msg: string, code = 1): never {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}
// Emulates glob.glob(root + "/**/*.jsonl", recursive=True) (skips dotfiles/dotdirs inside root).
function globJsonl(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(root);
  return out;
}
function codePointCompare(a: string, b: string): number {
  const [as, bs] = [[...a], [...b]];
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const diff = as[i]!.codePointAt(0)! - bs[i]!.codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return as.length - bs.length;
}
export function findTranscript(uuid: string): string {
  if (isFile(uuid)) return uuid;
  const root = claudeRoot();
  const all = globJsonl(root);
  const exact = all.filter((f) => path.basename(f) === `${uuid}.jsonl`);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) die("id matches more than one transcript:\n  " + exact.join("\n  "), 2);
  const prefix = all.filter((f) => path.basename(f).startsWith(uuid));
  if (!prefix.length) die(`no Claude Code transcript matches '${uuid}' under ${root}`, 2);
  if (prefix.length > 1) die("short id matches more than one transcript; give more characters:\n  " + [...prefix].sort(codePointCompare).join("\n  "), 2);
  return prefix[0]!;
}
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Record<string, unknown> => b !== null && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>).type === "text")
    .map((b) => (pyTruthy(b.text) ? String(b.text) : ""))
    .join("");
}
export function epochMs(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([+-])(\d{2}):?(\d{2})(?::(\d{2}))?)?)?$/.exec(iso.replace(/Z/g, "+00:00"));
  if (!m) return fallback;
  const [y, mo, d, hh, mm, ss] = [Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const frac = m[7] ? Number(`0.${m[7].slice(0, 6)}`) * 1000 : 0;
  const ms = m[8]
    ? Date.UTC(y, mo, d, hh, mm, ss) + frac - (m[8] === "+" ? 1 : -1) * (Number(m[9]) * 3600 + Number(m[10]) * 60 + Number(m[11] ?? 0)) * 1000
    : new Date(y, mo, d, hh, mm, ss).getTime() + frac;
  return Number.isFinite(ms) ? Math.trunc(ms) : fallback;
}
function pyUtcIso(ms: number): string {
  const iso = new Date(ms).toISOString();
  const sub = iso.slice(20, 23);
  return sub === "000" ? `${iso.slice(0, 19)}+00:00` : `${iso.slice(0, 19)}.${sub}000+00:00`;
}
export type Turn = [number, "user" | "assistant", string];
export interface ParsedTranscript {
  turns: Turn[]; title: string; cwd: string | null; lines: number; dropped: number; users: number; assistants: number;
}
export function parse(filePath: string): ParsedTranscript {
  const turns: Turn[] = [];
  let [title, cwd, prev] = [null, null, null] as [string | null, string | null, string | null];
  let [dropped, lines, users, assistants] = [0, 0, 0, 0];
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r\n|\r|\n/)) {
    const raw = pyStrip(rawLine);
    if (!raw) continue;
    lines += 1;
    let o: Record<string, unknown>;
    try { o = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
    if (cwd === null && pyTruthy(o.cwd)) cwd = o.cwd as string;
    if (o.type === "ai-title" && pyTruthy(o.aiTitle)) title = title || (o.aiTitle as string);
    if (pyTruthy(o.isSidechain)) continue;
    const role = o.type;
    if (role !== "user" && role !== "assistant") continue;
    const msg = (pyTruthy(o.message) ? o.message : {}) as Record<string, unknown>;
    let txt = textOf(msg.content);
    if (role === "user") {
      txt = pyStrip(txt.replace(INLINE_NOISE, ""));
      if (!txt || NOISE_PREFIXES.some((p) => txt.startsWith(p)) || IMAGE_ONLY.test(txt)) { dropped += 1; continue; }
      users += 1;
    } else {
      txt = pyStrip(txt);
      if (!txt) { dropped += 1; continue; }
      assistants += 1;
    }
    // Intentionally matches Python where users/assistants increment before duplicate check.
    if (txt === prev) { dropped += 1; continue; }
    prev = txt;
    turns.push([epochMs(o.timestamp as string | null | undefined, 0), role, txt]);
  }
  return {
    turns,
    title: title || (turns.length ? [...turns[0]![2]].slice(0, 60).join("").replaceAll("\n", " ") : "Claude Code import"),
    cwd, lines, dropped, users, assistants,
  };
}
export function newSessionId(): string {
  const [hex, alpha, b] = ["0123456789abcdef", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", randomBytes(26)];
  let out = "ses_";
  for (let i = 0; i < 12; i++) out += hex[b[i]! % 16];
  for (let i = 12; i < 26; i++) out += alpha[b[i]! % 62];
  return out;
}
export function buildMessages(turns: Turn[], base: number): Record<string, unknown>[] {
  return turns.map(([stamp, role, txt], i) => {
    const when = stamp || base + i * 1000;
    const mid = `msg_cc${String(i).padStart(5, "0")}${randomBytes(6).toString("hex")}`;
    return role === "user"
      ? { id: mid, time: { created: when }, text: txt, type: "user" }
      : {
          id: mid, time: { created: when, completed: when + 1 }, type: "assistant", agent: "build",
          model: { providerID: DEFAULT_PROVIDER, id: DEFAULT_MODEL }, content: [{ type: "text", text: txt }],
          cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        };
  });
}
const usageLine = (prog: string): string => `usage: ${prog} [-h] [--directory DIRECTORY] [--dry-run] uuid`;
function printHelp(prog: string): void {
  process.stdout.write(
    `${usageLine(prog)}\n\nMove a Claude Code session into OpenCode.\n\npositional arguments:\n` +
      "  uuid                  Claude Code session id (full, or an unambiguous\n                        prefix)\n\n" +
      "options:\n  -h, --help            show this help message and exit\n  --directory DIRECTORY\n" +
      "                        Override the target directory (default: the session's\n                        own cwd)\n" +
      "  --dry-run             Write the JSON but do not import\n",
  );
}
function parseArgs(argv: string[], prog: string): { uuid: string; directory?: string; dryRun: boolean } {
  function err(msg: string): never {
    process.stderr.write(`${usageLine(prog)}\n${prog}: error: ${msg}\n`);
    process.exit(2);
  }
  let [uuid, directory, dryRun] = [undefined, undefined, false] as [string | undefined, string | undefined, boolean];
  const bad: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      for (let j = i + 1; j < argv.length; j++) if (uuid === undefined) uuid = argv[j]!; else bad.push(argv[j]!);
      break;
    } else if (a === "-h" || a === "--help") { printHelp(prog); process.exit(0); }
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--directory") { if (i + 1 >= argv.length) err("argument --directory: expected one argument"); directory = argv[++i]!; }
    else if (a.startsWith("--directory=")) directory = a.slice(12);
    else if (a.startsWith("-") && a !== "-") bad.push(a);
    else if (uuid === undefined) uuid = a;
    else bad.push(a);
  }
  if (bad.length > 0) err(`unrecognized arguments: ${bad.join(" ")}`);
  if (uuid === undefined) err("the following arguments are required: uuid");
  return { uuid, directory, dryRun };
}
export function main(argv = process.argv.slice(2), prog = path.basename(process.argv[1] ?? "cc_restore.ts")): void {
  const args = parseArgs(argv, prog);
  const filePath = findTranscript(args.uuid);
  const ccUuid = path.basename(filePath).slice(0, -6);
  const data = parse(filePath);
  const turns = data.turns;
  if (!turns.length) die("no usable turns found in the transcript (everything was filtered out)", 2);
  const cwd = args.directory || data.cwd;
  if (!cwd) die("the transcript has no .cwd; pass --directory", 2);
  if (!isDir(cwd)) die(`target directory does not exist: ${cwd}`);
  const base = turns[0]![0] || Math.trunc(Date.now());
  const last = turns[turns.length - 1]![0] || base + turns.length * 1000;
  const messages = buildMessages(turns, base);
  const title = `${data.title} (CC ${[...ccUuid].slice(0, 8).join("")})`;
  const exported = {
    info: {
      id: newSessionId(), projectID: createHash("sha1").update(cwd, "utf8").digest("hex"), agent: "build",
      model: { providerID: DEFAULT_PROVIDER, id: DEFAULT_MODEL }, cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: base, updated: last }, title, location: { directory: cwd },
    },
    messages,
  };
  const outDir = importsDir();
  mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `cc-${ccUuid}-session.json`);
  const mdPath = path.join(outDir, `cc-${ccUuid}-transcript.md`);
  writeFileSync(jsonPath, pyJsonDump(exported, 1), "utf8");
  let md = `# ${title}\n\nClaude Code session \`${ccUuid}\` · source \`${filePath}\` · cwd \`${cwd}\`\n\n`;
  for (const [stamp, role, txt] of turns) md += `## ${role === "user" ? "USER" : "ASSISTANT"} — ${stamp ? pyUtcIso(stamp) : "?"}\n\n${txt}\n\n`;
  writeFileSync(mdPath, md, "utf8");
  const subagents = globJsonl(path.join(path.dirname(filePath), ccUuid, "subagents"));
  process.stdout.write(
    `claude transcript : ${filePath}\nclaude id         : ${ccUuid}\ntitle             : ${title}\ndirectory         : ${cwd}\n` +
      `turns imported    : ${messages.length}  (user ${data.users}, assistant ${data.assistants})\n` +
      `lines dropped     : ${data.dropped} of ${data.lines} (tools, results, thinking, noise)\n` +
      (subagents.length ? `subagent files    : ${subagents.length} NOT imported (delegated work lives there if needed)\n` : "") +
      `json              : ${jsonPath}\ntranscript        : ${mdPath}\n`,
  );
  if (args.dryRun) { process.stdout.write("\ndry run: not imported.\n"); return; }
  const proc = spawnSync("opencode", ["session", "import", "--directory", cwd, jsonPath], { encoding: "utf8" });
  const out = (proc.stdout ?? "") + (proc.stderr ?? "");
  const match = /Imported session:\s*(\S+)/.exec(out);
  if (proc.status !== 0 || !match) { process.stderr.write(`\nimport failed:\n${pyStrip(out)}\n`); process.exit(1); }
  const imported = match[1]!;
  process.stdout.write(`\nimported session  : ${imported}\nopen it           : opencode --session ${imported}\n\nAgent turns are reconstructed text, so they read as history. Continue from there.\n`);
}
if (import.meta.main) main();
