/** The rules. Each one is a pure function over a skill's text bundle. */
import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Finding } from "./model";
import { Timestamp, negativeZero, parseFrontmatterYaml } from "../../apps/skills/frontmatter";
import { pyCmp, resolvePath, splitLines, type SkillText } from "./text";

const NAME_MAX_LENGTH = 64;
const DESCRIPTION_MAX_LENGTH = 1024;
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const ALLOWED_KEYS = new Set([
  "name", "description", "license", "compatibility", "metadata",
  "allowed-tools", "disable-model-invocation", "argument-hint", "version",
]);
const ALLOWED_KEYS_SORTED = [...ALLOWED_KEYS].sort(pyCmp);

const found = (ctx: SkillText, rule: string, name: string, line: number | null, msg: string) =>
  new Finding(rule, ctx.skill, name, line, msg);

const skipStyle = (ctx: SkillText, name: string) => ctx.policy.isUpstream(name);

// Python's str.strip includes the four separator controls but not the BOM.
const BLANK = /^[\p{White_Space}\x1c-\x1f]*$/u;

function pyRepr(value: unknown): string {
  if (value instanceof Uint8Array) return "b" + quoted(Array.from(value, (byte) => String.fromCharCode(byte)).join(""), true);
  if (typeof value !== "string") {
    if (value === true) return "True";
    if (value === false) return "False";
    if (value === null || value === undefined) return "None";
    if (value === negativeZero) return "-0.0";
    if (value instanceof Timestamp) return value.repr;
    // YAML integers are bigint, so a JS number here represents a Python float.
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value < 0 ? "-inf" : "inf";
      if (Math.abs(value) >= 1e16 || (value !== 0 && Math.abs(value) < 1e-4))
        return value.toExponential().replace(/e([+-])(\d)$/, "e$10$2");
      if (Number.isInteger(value)) return `${value}.0`;
    }
    return String(value);
  }
  return quoted(value, false);
}

function quoted(value: string, bytes: boolean): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    if (ch === "\\" || ch === quote) out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && (bytes ? /[^\x20-\x7e]/ : /[\p{C}\p{Z}]/u).test(ch)) {
      const code = ch.codePointAt(0)!;
      const width = code <= 0xff ? 2 : code <= 0xffff ? 4 : 8;
      out += (width === 2 ? "\\x" : width === 4 ? "\\u" : "\\U") + code.toString(16).padStart(width, "0");
    } else out += ch;
  }
  return out + quote;
}

/** Python difflib.SequenceMatcher(None, a, b).ratio() without junk. */
export function sequenceRatio(a: readonly string[], b: readonly string[]): number {
  const total = a.length + b.length;
  if (total === 0) return 1;
  const b2j = new Map<string, number[]>();
  for (let j = 0; j < b.length; j++) {
    const list = b2j.get(b[j]);
    if (list) list.push(j);
    else b2j.set(b[j], [j]);
  }
  let matches = 0;
  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  while (stack.length) {
    const [alo, ahi, blo, bhi] = stack.pop()!;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map<number, number>();
      const js = b2j.get(a[i]);
      if (js) {
        for (const j of js) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          newj2len.set(j, k);
          if (k > bestsize) {
            besti = i - k + 1;
            bestj = j - k + 1;
            bestsize = k;
          }
        }
      }
      j2len = newj2len;
    }
    if (bestsize > 0) {
      matches += bestsize;
      if (alo < besti && blo < bestj) stack.push([alo, besti, blo, bestj]);
      if (besti + bestsize < ahi && bestj + bestsize < bhi)
        stack.push([besti + bestsize, ahi, bestj + bestsize, bhi]);
    }
  }
  return (2 * matches) / total;
}

function getCloseMatch(word: string, possibilities: readonly string[], cutoff = 0.6): string | null {
  const wa = Array.from(word);
  let best: string | null = null;
  let bestScore = -1;
  for (const cand of possibilities) {
    const score = sequenceRatio(wa, Array.from(cand));
    if (score >= cutoff && (score > bestScore || (score === bestScore && best !== null && pyCmp(cand, best) > 0))) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

// --- frontmatter ---------------------------------------------------------------

export function checkFrontmatter(ctx: SkillText): Finding[] {
  const text = ctx.texts.get("SKILL.md");
  if (text === undefined) return [found(ctx, "frontmatter", "SKILL.md", null, "SKILL.md is missing")];

  const match = FRONTMATTER_RE.exec(text);
  if (!match) return [found(ctx, "frontmatter", "SKILL.md", 1, "missing or malformed frontmatter")];

  let parsed: unknown;
  try {
    parsed = parseFrontmatterYaml(match[1]);
  } catch (error) {
    const detail = splitLines(error instanceof Error ? error.message : String(error))[0] ?? "";
    return [found(ctx, "frontmatter", "SKILL.md", 1, `invalid YAML: ${detail}`)];
  }
  if (!(parsed instanceof Map)) {
    return [found(ctx, "frontmatter", "SKILL.md", 1, "frontmatter must be a mapping")];
  }

  const fm = parsed as Map<unknown, unknown>;
  const out: Finding[] = [];
  const keyStr = (k: unknown) => k instanceof Timestamp ? k.sortKey : typeof k === "string" ? k : pyRepr(k);
  // Retain the first equivalent key in this mapping, never a value from metadata.
  const keys = new Map<unknown, unknown>();
  for (const key of fm.keys()) {
    let id = key;
    if (key instanceof Timestamp) id = `timestamp:${key.id}`;
    else if (key instanceof Uint8Array) id = pyRepr(key);
    else if (typeof key === "string") id = `string:${key}`;
    else if (key === negativeZero) id = 0n;
    else if (typeof key === "boolean" || (typeof key === "number" && Number.isInteger(key))) id = BigInt(key);
    if (!keys.has(id)) keys.set(id, key);
  }
  for (const key of [...keys.values()].sort((a, b) => pyCmp(keyStr(a), keyStr(b)))) {
    if (typeof key === "string" && ALLOWED_KEYS.has(key)) continue;
    const shown = pyRepr(key);
    const close = getCloseMatch(keyStr(key), ALLOWED_KEYS_SORTED);
    const hint = close ? `, did you mean ${pyRepr(close)}?` : "";
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `unknown frontmatter key ${shown}${hint}`));
  }

  const name = fm.get("name");
  const description = fm.get("description");
  if (typeof name !== "string" || BLANK.test(name)) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, "name must be a non-empty string"));
  } else if (name !== ctx.skill) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name ${pyRepr(name)} must equal directory ${pyRepr(ctx.skill)}`));
  } else if (Array.from(name).length > NAME_MAX_LENGTH) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name is ${Array.from(name).length} characters, the maximum is ${NAME_MAX_LENGTH}`));
  } else if (!NAME_RE.test(name)) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name ${pyRepr(name)} must be lowercase letters and digits, joined by single hyphens`));
  }

  if (typeof description !== "string" || BLANK.test(description)) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 3, "description must be a non-empty string"));
  } else if (Array.from(description).length > DESCRIPTION_MAX_LENGTH) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 3, `description is ${Array.from(description).length} characters, the maximum is ${DESCRIPTION_MAX_LENGTH}`));
  }

  if (fm.has("disable-model-invocation") && typeof fm.get("disable-model-invocation") !== "boolean") {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, "disable-model-invocation must be true or false without quotes"));
  }
  return out;
}

// --- links and paths -----------------------------------------------------------

function headings(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of splitLines(text)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      fenced = !fenced;
      continue;
    }
    const m = /^#{1,6}\s+(.*?)\s*$/u.exec(line);
    if (m && !fenced) out.push(m[1]);
  }
  return out;
}

function anchor(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").replace(/\s/gu, "-");
}

function codeSpans(line: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let opened: number | null = null;
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "`") continue;
    if (opened === null) opened = i;
    else {
      spans.push([opened, i]);
      opened = null;
    }
  }
  return spans;
}

export function checkLinks(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const [name, filePath] of ctx.files) {
    const base = path.dirname(filePath);
    for (const [lineno, line] of ctx.proseLines(name)) {
      const spans = codeSpans(line);
      for (const match of line.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/gu)) {
        const idx = match.index ?? 0;
        if (spans.some(([s, e]) => s <= idx && idx < e)) continue;
        const target = match[2];
        if (/^[a-z][a-z0-9+.-]*:/.test(target) || target.startsWith("//")) continue;
        const hashIdx = target.indexOf("#");
        const pathPart = hashIdx === -1 ? target : target.slice(0, hashIdx);
        const fragment = hashIdx === -1 ? "" : target.slice(hashIdx + 1);
        const resolved = pathPart ? resolvePath(pathPart, base) : resolvePath(filePath);
        if (pathPart && !existsSync(resolved)) {
          out.push(found(ctx, "links", name, lineno, `link target does not exist: ${target}`));
          continue;
        }
        if (fragment && path.extname(resolved) === ".md" && existsSync(resolved)) {
          const targetText = readFileSync(resolved, "utf-8").replace(/\r\n?/g, "\n");
          const anchors = new Set(headings(targetText).map(anchor));
          for (const a of targetText.matchAll(/<a\s+(?:id|name)="([^"]+)"/gu)) anchors.add(a[1]);
          if (!anchors.has(fragment)) {
            out.push(found(ctx, "links", name, lineno, `anchor not found in ${path.basename(resolved)}: #${fragment}`));
          }
        }
      }
    }
  }
  return out;
}

const PATH_SPAN = /^(?:\.\/|\.\.\/|[a-z0-9][\p{L}\p{N}_.-]*\/)[\p{L}\p{N}_./%-]*\.(?:py|md|json|sh)$/u;

function resolveBases(ctx: SkillText): Array<[string, string]> {
  return ctx.policy.pathBases.map((base) => {
    const expanded = base === "~" || base.startsWith("~/") ? os.homedir() + base.slice(1) : base;
    return [base, resolvePath(expanded, ctx.skillDir)];
  });
}

export function checkRepoPaths(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  const bases = resolveBases(ctx);
  for (const [base, resolved] of bases) {
    if (!existsSync(resolved)) {
      out.push(found(ctx, "repo-paths", "SKILL.md", 1, `declared path base does not exist: ${base}`));
    }
  }
  for (const [name, filePath] of ctx.files) {
    const baseDir = path.dirname(filePath);
    for (const [lineno, line] of ctx.proseLines(name)) {
      for (const match of line.matchAll(/`([^`]+)`/g)) {
        const span = match[1].trim();
        if (/[<>~$* ]/.test(span) || !PATH_SPAN.test(span) || ctx.policy.externalPaths.has(span)) continue;
        // Check the literal path: a missing component before ".." must still fail.
        const dirs = [baseDir, ctx.skillDir, ctx.root, ...bases.map(([, p]) => p)];
        if (!dirs.some((dir) => existsSync(dir + path.sep + span))) {
          out.push(found(ctx, "repo-paths", name, lineno, `backticked path does not resolve: ${span}`));
        }
      }
    }
  }
  return out;
}

// --- prose shape ---------------------------------------------------------------

const COUNT_WORDS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const COUNT_LINE = /\b(two|three|four|five|six|seven|eight|nine|ten)\b\s+\S+[^:]{0,60}:(\*\*)?\s*$/iu;
const ITEM_RE = /^\s*(?:[-*]\s|\d+\.\s)/u;

export function checkCountedLists(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const name of ctx.texts.keys()) {
    if (skipStyle(ctx, name)) continue;
    const lines = ctx.lines.get(name)!;
    const flags = ctx.fenced.get(name)!;
    for (let i = 0; i < lines.length; i++) {
      if (flags[i]) continue;
      const match = COUNT_LINE.exec(lines[i]);
      if (!match) continue;
      const want = COUNT_WORDS[match[1].toLowerCase()];
      let cursor = i + 1;
      while (cursor < lines.length && !lines[cursor].trim()) cursor++;
      if (cursor >= lines.length || !ITEM_RE.test(lines[cursor])) continue;
      let count = 0;
      let probe = cursor;
      while (probe < lines.length) {
        if (ITEM_RE.test(lines[probe])) count++;
        else if (lines[probe].trim() && (lines[probe][0] === " " || lines[probe][0] === "\t")) {
          // wrapped continuation
        } else break;
        probe++;
      }
      if (count !== want) {
        out.push(found(ctx, "counted-lists", name, i + 1, `line says '${match[1]}' but the list has ${count} item(s)`));
      }
    }
  }
  return out;
}

const normalize = (sentence: string) =>
  sentence.toLowerCase().replace(/[`*_[\]]/g, "").replace(/\s+/gu, " ").trim();

export function checkDuplicateSentences(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<string, [string, number, string]>();
  for (const name of ctx.texts.keys()) {
    for (const [lineno, line] of ctx.proseLines(name)) {
      for (const raw of line.split(/(?<=[.!?])\s+/u)) {
        const norm = normalize(raw);
        if (Array.from(norm).length < 70) continue;
        const prev = seen.get(norm);
        if (!prev) {
          seen.set(norm, [name, lineno, raw]);
          continue;
        }
        const [otherFile, otherLine, otherRaw] = prev;
        if (otherFile === name || skipStyle(ctx, name) || skipStyle(ctx, otherFile)) continue;
        if (ctx.policy.standalone.has(otherFile) && ctx.policy.standalone.has(name)) continue;
        const head = Array.from(otherRaw).slice(0, 80).join("");
        out.push(found(ctx, "duplicate-sentences", name, lineno, `same sentence as ${otherFile}:${otherLine}: ${head}...`));
      }
    }
  }
  return out;
}

const WEAK = /\b(should probably|if possible|try to|maybe|perhaps|ideally|as appropriate|where possible|if convenient)\b/giu;
const NEGATED = /(?:not|never|don't|do not|n't)\s+[\p{L}\p{N}_]*\s*$/iu;
const NEGATED_NEAR = /\b(don't|do not|never)\b[^.]{0,15}$/u;

export function checkWeakModals(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const name of ctx.texts.keys()) {
    if (skipStyle(ctx, name)) continue;
    for (const [lineno, line] of ctx.proseLines(name)) {
      for (const match of line.matchAll(WEAK)) {
        const before = line.slice(0, match.index ?? 0);
        if (NEGATED.test(before) || NEGATED_NEAR.test(before)) continue;
        out.push(found(ctx, "weak-modals", name, lineno, `weak modal in an instruction: ${pyRepr(match[0])}`));
      }
    }
  }
  return out;
}

const PLACEMENT = /\b(put|puts|copy|copies|install|installs|place|places|save|saves|drop|drops|move|moves)\b/iu;
const HOST_TREES = ["~/.config/opencode"];

export function checkToolPaths(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const name of ctx.texts.keys()) {
    for (const [lineno, line] of ctx.proseLines(name)) {
      if (!line.includes("~/.claude/") || !PLACEMENT.test(line)) continue;
      const block = ctx.blockFor(name, lineno);
      if (HOST_TREES.some((tree) => block.includes(tree))) continue;
      out.push(found(ctx, "tool-paths", name, lineno, "instruction places content in one host's tree; name every host's tree"));
    }
  }
  return out;
}

export function checkTables(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const name of ctx.texts.keys()) {
    if (skipStyle(ctx, name)) continue;
    const lines = ctx.lines.get(name)!;
    const flags = ctx.fenced.get(name)!;
    let index = 0;
    while (index < lines.length) {
      if (flags[index] || !lines[index].trimStart().startsWith("|")) {
        index++;
        continue;
      }
      const block: number[] = [];
      let cursor = index;
      while (cursor < lines.length && !flags[cursor] && lines[cursor].includes("|") && lines[cursor].trim()) {
        block.push(cursor);
        cursor++;
      }
      if (block.length >= 3) {
        const widths = new Set(block.map((k) => lines[k].match(/(?<!\\)\|/g)?.length ?? 0));
        if (widths.size > 1) {
          const sorted = [...widths].sort((a, b) => a - b);
          out.push(found(ctx, "tables", name, index + 1, `table rows disagree on column count: [${sorted.join(", ")}]`));
        }
      }
      index = cursor > index ? cursor : index + 1;
    }
  }
  return out;
}

export function checkBackticks(ctx: SkillText): Finding[] {
  const out: Finding[] = [];
  for (const name of ctx.texts.keys()) {
    if (skipStyle(ctx, name)) continue;
    const lines = ctx.lines.get(name)!;
    const flags = ctx.fenced.get(name)!;
    let balance = 0;
    let openedAt = 0;
    for (let i = 0; i < lines.length; i++) {
      if (flags[i]) continue;
      for (const ch of lines[i]) {
        if (ch === "`") {
          if (balance === 0) openedAt = i + 1;
          balance ^= 1;
        }
      }
    }
    if (balance) out.push(found(ctx, "backticks", name, openedAt, "unbalanced inline-code backticks"));
  }
  return out;
}

const GUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;

function levenshtein(left: string, right: string): number {
  if (left === right) return 0;
  let prev = Array.from({ length: right.length + 1 }, (_, j) => j);
  for (let i = 0; i < left.length; i++) {
    const curr = [i + 1];
    for (let j = 0; j < right.length; j++) {
      curr.push(Math.min(prev[j + 1] + 1, curr[j] + 1, prev[j] + (left[i] === right[j] ? 0 : 1)));
    }
    prev = curr;
  }
  return prev[prev.length - 1];
}

export function checkGuidTypos(ctx: SkillText): Finding[] {
  const occurrences = new Map<string, Array<[string, number]>>();
  for (const name of ctx.texts.keys()) {
    for (const [lineno, line] of ctx.proseLines(name)) {
      for (const match of line.toLowerCase().matchAll(GUID)) {
        const list = occurrences.get(match[0]);
        if (list) list.push([name, lineno]);
        else occurrences.set(match[0], [[name, lineno]]);
      }
    }
  }
  const repeated: string[] = [];
  for (const [guid, sites] of occurrences) {
    if (sites.length >= 2) repeated.push(guid);
  }
  const out: Finding[] = [];
  for (const [guid, sites] of occurrences) {
    if (sites.length > 1) continue;
    for (const known of repeated) {
      if (levenshtein(guid, known) <= 2) {
        out.push(found(ctx, "guid-typos", sites[0][0], sites[0][1], `GUID ${guid} is one or two edits from the repeated ${known}; likely a typo`));
        break;
      }
    }
  }
  return out;
}
