/** The text bundle every rule reads. */
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { Policy } from "./policy";

// ignoreBOM keeps a leading BOM in the text, like Python's utf-8 decode.
const UTF8_REPLACE = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** Resolve symlinks like Python's Path.resolve(); missing paths resolve as far as they exist. */
export function resolvePath(target: string, directory = process.cwd()): string {
  // Let the filesystem follow links before interpreting a subsequent "..".
  const abs = path.isAbsolute(target) ? target : directory + path.sep + target;
  try {
    return realpathSync.native(abs);
  } catch {
    // A dangling link still determines the skill name and where ".." leads.
    const active = new Set<string>();
    function walk(base: string, input: string): string {
      if (path.isAbsolute(input)) base = path.parse(input).root;
      for (const part of input.split(path.sep)) {
        if (!part || part === ".") continue;
        if (part === "..") {
          base = path.dirname(base);
          continue;
        }
        const candidate = path.join(base, part);
        let link: string;
        try {
          link = readlinkSync(candidate);
        } catch {
          base = candidate;
          continue;
        }
        if (active.has(candidate)) throw new Error(`Symlink loop from '${candidate}'`);
        active.add(candidate);
        base = walk(base, link);
        active.delete(candidate);
      }
      return base;
    }
    return walk("", abs);
  }
}

/** Match Python's `str.splitlines()` separators and trailing-newline handling. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Compare strings by Unicode code point, matching Python's `str` ordering. */
export function pyCmp(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function cmpPathParts(a: string, b: string): number {
  const pa = a.split(path.sep);
  const pb = b.split(path.sep);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const c = pyCmp(pa[i], pb[i]);
    if (c !== 0) return c;
  }
  return pa.length - pb.length;
}

function walkMarkdown(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
    else if (entry.isSymbolicLink() && entry.name.endsWith(".md")) {
      try {
        if (statSync(full).isFile()) out.push(full);
      } catch {
        // Broken symlink; ignore like Path.rglob + is_file.
      }
    }
  }
  return out;
}

export class SkillText {
  skill: string;
  skillDir: string;
  root: string;
  policy: Policy;
  files = new Map<string, string>();
  texts = new Map<string, string>();
  lines = new Map<string, string[]>();
  fenced = new Map<string, boolean[]>();

  constructor(skill: string, skillDir: string, root: string, policy: Policy) {
    this.skill = skill;
    this.skillDir = skillDir;
    this.root = root;
    this.policy = policy;
  }

  add(name: string, filePath: string): void {
    const text = UTF8_REPLACE.decode(readFileSync(filePath));
    this.files.set(name, filePath);
    this.texts.set(name, text);
    const lines = splitLines(text);
    this.lines.set(name, lines);
    const flags: boolean[] = [];
    let inFence = false;
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        flags.push(true);
        inFence = !inFence;
      } else {
        flags.push(inFence);
      }
    }
    this.fenced.set(name, flags);
  }

  *proseLines(name: string): Generator<[number, string]> {
    const lines = this.lines.get(name)!;
    const flags = this.fenced.get(name)!;
    for (let i = 0; i < lines.length; i++) {
      if (!flags[i]) yield [i + 1, lines[i]];
    }
  }

  blockFor(name: string, lineno: number): string {
    const lines = this.lines.get(name)!;
    let start = lineno - 1;
    let end = lineno - 1;
    while (start > 0 && lines[start - 1].trim() !== "") start--;
    while (end + 1 < lines.length && lines[end + 1].trim() !== "") end++;
    return lines.slice(start, end + 1).join("\n");
  }
}

export function loadSkill(skillDir: string, root: string): SkillText {
  const resolvedDir = resolvePath(skillDir);
  const name = path.basename(resolvedDir);
  const ctx = new SkillText(
    name,
    resolvedDir,
    resolvePath(root),
    Policy.forSkill(name),
  );
  const skillMd = path.join(resolvedDir, "SKILL.md");
  if (existsSync(skillMd) && statSync(skillMd).isFile()) ctx.add("SKILL.md", skillMd);
  const refs = path.join(resolvedDir, "references");
  if (existsSync(refs) && statSync(refs).isDirectory()) {
    const found = walkMarkdown(refs).sort(cmpPathParts);
    for (const full of found) ctx.add(path.relative(resolvedDir, full), full);
  }
  return ctx;
}
