/** The rules. Each one is a pure function over a skill's text bundle. */
import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Finding } from "./model";
import { pyCmp, splitLines, type SkillText } from "./text";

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

function pyRepr(value: unknown): string {
  if (typeof value !== "string") {
    if (value === true) return "True";
    if (value === false) return "False";
    if (value === null || value === undefined) return "None";
    return String(value);
  }
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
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

// --- YAML 1.1 compatibility wrapper over Bun.YAML.parse -----------------------

const BOOL_TRUE = /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const BOOL_FALSE = /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const YAML_NULL = /^(?:null|Null|NULL|~)$/;
const YAML_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const YAML_OCT_0O = /^[-+]?0[oO][0-7]+$/;
const YAML_BAD_OCT = /^[-+]?0[0-7]*[89]\d*$/;
const YAML_OCT = /^([-+]?)0([0-7]+)$/;
const YAML_BIN = /^([-+]?)0b([01_]+)$/;
const YAML_HEX = /^([-+]?)0x([0-9a-fA-F_]+)$/;
const YAML_SEXA = /^([-+]?)(\d+(?::[0-5]?\d)+)$/;
const BLOCK_HEADER = /^[|>][+-]?\d*$|^[|>]\d*[+-]?$/;
const TOP_KV = /^([A-Za-z0-9_.-]+|"[^"]*"|'[^']*')[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;

function stripYamlComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function hasUnquotedTab(line: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return false;
    } else if (ch === "\t") {
      return true;
    }
  }
  return false;
}

function parsePlainScalar11(raw: string): { override: boolean; value: unknown } {
  if (BOOL_TRUE.test(raw)) return { override: true, value: true };
  if (BOOL_FALSE.test(raw)) return { override: true, value: false };
  if (YAML_NULL.test(raw)) return { override: true, value: null };
  if (YAML_DATE.test(raw)) return { override: true, value: new Date(raw) };
  if (YAML_OCT_0O.test(raw) || YAML_BAD_OCT.test(raw)) return { override: true, value: raw };
  let m = YAML_OCT.exec(raw);
  if (m) return { override: true, value: (m[1] === "-" ? -1 : 1) * parseInt(m[2], 8) };
  m = YAML_BIN.exec(raw);
  if (m) return { override: true, value: (m[1] === "-" ? -1 : 1) * parseInt(m[2].replaceAll("_", ""), 2) };
  m = YAML_HEX.exec(raw);
  if (m) return { override: true, value: (m[1] === "-" ? -1 : 1) * parseInt(m[2].replaceAll("_", ""), 16) };
  m = YAML_SEXA.exec(raw);
  if (m) {
    const n = m[2].split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
    return { override: true, value: m[1] === "-" ? -n : n };
  }
  return { override: false, value: raw };
}

function parseFrontmatterYaml(raw: string): { data: unknown; keyReprs: Map<string, string> } {
  const lines = splitLines(raw);
  let blockIndent: number | null = null;
  let afterDocEnd = false;
  const scalarOverrides = new Map<string, unknown>();
  const keyReprs = new Map<string, string>();

  for (const line of lines) {
    if (blockIndent !== null) {
      const trimmed = line.trimStart();
      const indent = line.length - trimmed.length;
      if (trimmed === "" || indent > blockIndent) continue;
      blockIndent = null;
    }
    if (/^---(?:[ \t]|$)/.test(line)) {
      throw new Error("expected a single document in the stream");
    }
    if (afterDocEnd && line.trim() !== "" && !line.trimStart().startsWith("#")) {
      throw new Error("expected '<document start>', but found '<block mapping start>'");
    }
    if (/^\.\.\.(?:[ \t]|$)/.test(line)) {
      afterDocEnd = true;
      continue;
    }
    if (hasUnquotedTab(line)) {
      throw new Error("while scanning for the next token");
    }
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const anyKv = /^(?:[A-Za-z0-9_.-]+|"[^"]*"|'[^']*')[ \t]*:[ \t]+(.*)$/.exec(trimmed);
    if (anyKv && BLOCK_HEADER.test(stripYamlComment(anyKv[1]))) {
      blockIndent = indent;
    }
    const m = TOP_KV.exec(line);
    if (!m) continue;
    const rawKey = m[1];
    const unquotedKey = !(rawKey.startsWith('"') || rawKey.startsWith("'"));
    const key = unquotedKey ? rawKey : rawKey.slice(1, -1);
    if (unquotedKey) {
      const ks = parsePlainScalar11(rawKey);
      if (ks.override && typeof ks.value !== "string") keyReprs.set(key, pyRepr(ks.value));
      else if (/^[-+]?\d+$/.test(rawKey)) keyReprs.set(key, String(Number(rawKey)));
    }
    const rhs = stripYamlComment(m[2] ?? "");
    if (BLOCK_HEADER.test(rhs)) {
      blockIndent = 0;
      continue;
    }
    if (rhs === "") continue;
    if (rhs.startsWith('"') || rhs.startsWith("'") || rhs.startsWith("[") || rhs.startsWith("{")) {
      scalarOverrides.delete(key);
      continue;
    }
    const norm = parsePlainScalar11(rhs);
    if (norm.override) scalarOverrides.set(key, norm.value);
    else scalarOverrides.delete(key);
  }

  const parsed: unknown = Bun.YAML.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    for (const [k, v] of scalarOverrides) {
      if (Object.hasOwn(obj, k)) obj[k] = v;
    }
  }
  return { data: parsed, keyReprs };
}

// --- frontmatter ---------------------------------------------------------------

export function checkFrontmatter(ctx: SkillText): Finding[] {
  const text = ctx.texts.get("SKILL.md");
  if (text === undefined) return [found(ctx, "frontmatter", "SKILL.md", null, "SKILL.md is missing")];

  const match = FRONTMATTER_RE.exec(text);
  if (!match) return [found(ctx, "frontmatter", "SKILL.md", 1, "missing or malformed frontmatter")];

  let parsed: unknown;
  let keyReprs: Map<string, string>;
  try {
    ({ data: parsed, keyReprs } = parseFrontmatterYaml(match[1]));
  } catch (error) {
    const detail = splitLines(error instanceof Error ? error.message : String(error))[0] ?? "";
    return [found(ctx, "frontmatter", "SKILL.md", 1, `invalid YAML: ${detail}`)];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [found(ctx, "frontmatter", "SKILL.md", 1, "frontmatter must be a mapping")];
  }

  const fm = parsed as Record<string, unknown>;
  const out: Finding[] = [];
  const keyStr = (k: string) => keyReprs.get(k) ?? k;
  const seenKeys = new Set<string>();
  for (const key of Object.keys(fm).sort((a, b) => pyCmp(keyStr(a), keyStr(b)))) {
    const shown = keyReprs.get(key) ?? pyRepr(key);
    if (seenKeys.has(shown)) continue;
    seenKeys.add(shown);
    if (ALLOWED_KEYS.has(key)) continue;
    const close = getCloseMatch(keyStr(key), ALLOWED_KEYS_SORTED);
    const hint = close ? `, did you mean ${pyRepr(close)}?` : "";
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `unknown frontmatter key ${shown}${hint}`));
  }

  const name = fm["name"];
  const description = fm["description"];
  if (typeof name !== "string" || !name.trim()) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, "name must be a non-empty string"));
  } else if (name !== ctx.skill) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name ${pyRepr(name)} must equal directory ${pyRepr(ctx.skill)}`));
  } else if (Array.from(name).length > NAME_MAX_LENGTH) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name is ${Array.from(name).length} characters, the maximum is ${NAME_MAX_LENGTH}`));
  } else if (!NAME_RE.test(name)) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 2, `name ${pyRepr(name)} must be lowercase letters and digits, joined by single hyphens`));
  }

  if (typeof description !== "string" || !description.trim()) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 3, "description must be a non-empty string"));
  } else if (Array.from(description).length > DESCRIPTION_MAX_LENGTH) {
    out.push(found(ctx, "frontmatter", "SKILL.md", 3, `description is ${Array.from(description).length} characters, the maximum is ${DESCRIPTION_MAX_LENGTH}`));
  }

  if (Object.hasOwn(fm, "disable-model-invocation") && typeof fm["disable-model-invocation"] !== "boolean") {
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
        const resolved = pathPart ? path.resolve(base, pathPart) : path.resolve(filePath);
        if (pathPart && !existsSync(resolved)) {
          out.push(found(ctx, "links", name, lineno, `link target does not exist: ${target}`));
          continue;
        }
        if (fragment && path.extname(resolved) === ".md" && existsSync(resolved)) {
          const targetText = readFileSync(resolved, "utf-8");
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
    const expanded = base === "~" ? os.homedir() : base.startsWith("~/") ? path.join(os.homedir(), base.slice(2)) : base;
    return [base, path.resolve(ctx.skillDir, expanded)];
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
        const candidates = [
          path.join(baseDir, span),
          path.join(ctx.skillDir, span),
          path.join(ctx.root, span),
          ...bases.map(([, p]) => path.join(p, span)),
        ];
        if (!candidates.some((c) => existsSync(c))) {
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
