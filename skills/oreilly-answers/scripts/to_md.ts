#!/usr/bin/env bun
/** Turn ask.js results into Markdown.
 *   to_md.ts RAW_DIR                 print one Markdown document for every q*.json in RAW_DIR
 *   to_md.ts --check FILE QUESTION   print one status line; non-zero exit if the run failed
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const MARK = "Was this response helpful?";
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const pyStrip = (s: string): string => s.replace(new RegExp(`^[${WS}]+|[${WS}]+$`, "g"), "");
const pyRstrip = (s: string): string => s.replace(new RegExp(`[${WS}]+$`), "");
const pyTruthy = (v: unknown): boolean => Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v);
const pyFind = (s: string, sub: string, start = 0): number => s.indexOf(sub, start < 0 ? Math.max(0, s.length + start) : start);
const pyBool = (v: unknown): string => v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v);
const pyStemInt = (stem: string): number => Number.parseInt(stem.replace(/\D/g, "") || "0", 10);
const pyRepr = (s: string): string => {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  return q + [...s].map((c) => c === "\\" || c === q ? "\\" + c : c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : c.codePointAt(0)! < 0x20 || c === "\x7f" ? `\\x${c.codePointAt(0)!.toString(16).padStart(2, "0")}` : c).join("") + q;
};
const pySplitLines = (s: string): string[] => {
  if (!s) return [];
  const parts = s.split(/\r\n|[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/);
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
};
export function load(p: string): [Record<string, any>, Record<string, any>] {
  const d = JSON.parse(readFileSync(p, "utf8")) as Record<string, any>;
  const v: Record<string, any> = pyTruthy(d.value) ? d.value : {};
  if (pyTruthy(v)) {
    v.links = (v.links ?? []).map((l: Record<string, any>) => ({
      title: Object.hasOwn(l, "title") ? l.title : Object.hasOwn(l, "t") ? l.t : "",
      href: Object.hasOwn(l, "href") ? l.href : Object.hasOwn(l, "h") ? l.h : "",
    }));
    if (!Object.hasOwn(v, "complete")) v.complete = (v.text ?? "").includes(MARK);
  }
  return [v, d];
}
export function answerBody(text: string, _q: string): string {
  const start = pyFind(text, "”", text.indexOf("“")) + 1;
  const end = text.indexOf(MARK);
  const body = text.slice(start, end > 0 ? end : text.length);
  return pyStrip(pySplitLines(body).filter((l) => pyStrip(l) && !l.includes("Citation")).map(pyRstrip).join("\n\n"));
}
export function sources(links: Array<{ title: string; href: string }>): string {
  const [seen, out] = [new Set<string>(), [] as string[]];
  for (const l of links) {
    const key = l.href.split("#", 1)[0]!;
    if (!key || seen.has(key) || !l.title) continue;
    seen.add(key);
    out.push(`- [${l.title}](${key})`);
  }
  return out.join("\n");
}
export function check(p: string, q: string): number {
  const [v, d] = load(p);
  const ok = pyTruthy(d.ok) && pyStrip(v.q ?? "") === pyStrip(q) && pyTruthy(v.complete);
  const asked = pyRepr([...(v.q ?? "")].slice(0, 60).join(""));
  process.stdout.write(`${path.basename(p)}: ${ok ? "ok" : "FAILED"} | asked=${asked} | complete=${pyBool(v.complete)} | ${[...(v.text ?? "")].length} chars\n`);
  return ok ? 0 : 1;
}
export function render(rawDir: string): void {
  const entries = existsSync(rawDir) ? readdirSync(rawDir).filter((n) => n.startsWith("q") && n.endsWith(".json")) : [];
  const files = entries.map((n) => path.join(rawDir, n)).sort((a, b) => pyStemInt(path.basename(a, ".json")) - pyStemInt(path.basename(b, ".json")));
  process.stdout.write("# O'Reilly Answers\n\nAI answers over the O'Reilly library. Treat each as a lead: check any load-bearing claim against the cited book.\n\n");
  for (const p of files) {
    const [v] = load(p);
    if (!pyTruthy(v)) { process.stdout.write(`## ${path.basename(p, ".json")}: run failed\n\n`); continue; }
    process.stdout.write(`## Q: ${v.q}\n\n*Answers URL: ${v.url}*${pyTruthy(v.complete) ? "" : "  **(incomplete capture)**"}\n\n${answerBody(v.text, v.q)}\n\n`);
    const s = sources(v.links ?? []);
    if (s) process.stdout.write(`**Sources**\n\n${s}\n\n`);
  }
}
if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.length < 1 || (argv[0] === "--check" && argv.length < 3)) { process.stderr.write("IndexError: list index out of range\n"); process.exit(1); }
  try { if (argv[0] === "--check") process.exit(check(argv[1]!, argv[2]!)); render(argv[0]!); }
  catch (e) { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); }
}
