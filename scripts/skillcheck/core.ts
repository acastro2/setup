/** One skill in, its findings out. */
import { existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import type { Finding, Rule } from "./model";
import type { Policy } from "./policy";
import {
  checkBackticks,
  checkCountedLists,
  checkDuplicateSentences,
  checkFrontmatter,
  checkGuidTypos,
  checkLinks,
  checkRepoPaths,
  checkTables,
  checkToolPaths,
  checkWeakModals,
} from "./rules";
import { builtSkillFiles, loadYaml } from "../../apps/skills/readiness";
import { loadSkill, pyCmp, resolvePath, splitLines } from "./text";

export const RULES: readonly Rule[] = [
  { id: "frontmatter", check: checkFrontmatter, why: "the host reads this before it loads the skill" },
  { id: "links", check: checkLinks, why: "a dead link is a dead end for the reader" },
  { id: "repo-paths", check: checkRepoPaths, why: "a backticked path is an instruction to read that file" },
  { id: "tables", check: checkTables, why: "rows that disagree on columns do not render as a table" },
  { id: "backticks", check: checkBackticks, why: "an unclosed span swallows the paragraph" },
  { id: "counted-lists", check: checkCountedLists, why: "a stated count that is wrong costs trust" },
  { id: "duplicate-sentences", check: checkDuplicateSentences, why: "two copies drift, one gets fixed" },
  { id: "weak-modals", check: checkWeakModals, why: "a hedge turns an instruction into a suggestion" },
  { id: "tool-paths", check: checkToolPaths, why: "an install instruction that works in one host only" },
  { id: "guid-typos", check: checkGuidTypos, why: "a near-miss GUID is a dead request ID" },
];

export function checkSkill(
  skillDir: string,
  root?: string,
  extraRules: readonly Rule[] = [],
  policy?: Policy,
): Finding[] {
  loadYaml();
  const resolved = resolvePath(skillDir);
  const ctx = loadSkill(resolved, root ?? path.dirname(resolved));
  if (policy !== undefined) ctx.policy = policy;
  const findings: Finding[] = [];
  for (const rule of [...RULES, ...extraRules]) findings.push(...rule.check(ctx));
  findings.sort((a, b) => pyCmp(a.rule, b.rule) || pyCmp(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0));
  return findings;
}

function ignoredDirs(root: string, dirs: string[]): Set<string> {
  if (dirs.length === 0) return new Set();
  try {
    const res = Bun.spawnSync(["git", "-C", root, "check-ignore", "--", ...dirs.map((d) => `${d}/`)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = res.stdout.toString("utf-8");
    return new Set(splitLines(out).map((line) => line.replace(/\/+$/, "")));
  } catch {
    return new Set();
  }
}

export function discoverSkills(root: string): string[] {
  loadYaml();
  const resolved = resolvePath(root);
  const found: string[] = [];
  for (const entry of readdirSync(resolved, { withFileTypes: true })) {
    const candidate = path.join(resolved, entry.name, "SKILL.md");
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) found.push(candidate);
    } catch {
      // Unreadable or broken symlink entry.
    }
  }
  const ignored = ignoredDirs(resolved, found.map((p) => path.basename(path.dirname(p))));
  const skills = found.filter((p) => !ignored.has(path.basename(path.dirname(p))));
  const localByName = new Map(skills.map((p) => [path.basename(path.dirname(p)), path.dirname(p)]));
  for (const built of builtSkillFiles(resolved)) {
    const name = path.basename(path.dirname(built));
    const local = localByName.get(name);
    if (local !== undefined) {
      if (resolvePath(local) !== resolvePath(path.dirname(built))) {
        throw new Error(`skill "${name}" exists both locally at ${local} and as a manifest-built skill at ${path.dirname(built)}; remove one`);
      }
      continue;
    }
    localByName.set(name, path.dirname(built));
    skills.push(built);
  }
  return skills.sort(pyCmp);
}

export function checkRepo(root: string, extraRules: readonly Rule[] = []): Finding[] {
  const findings: Finding[] = [];
  for (const skillMd of discoverSkills(root)) {
    findings.push(...checkSkill(path.dirname(skillMd), root, extraRules));
  }
  return findings;
}
