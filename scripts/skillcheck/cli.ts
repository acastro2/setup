/**
 * The command the gate calls.
 *
 *   bun scripts/skillcheck/cli.ts              # every skill in the repo
 *   bun scripts/skillcheck/cli.ts path/to/skill
 *   bun scripts/skillcheck/cli.ts --list-rules
 */
import * as path from "node:path";
import { RULES, checkRepo, checkSkill, discoverSkills } from "./core";
import type { Finding } from "./model";

export const REPO_ROOT = path.resolve(import.meta.dir, "../../skills");

export function main(argv: string[] = process.argv.slice(2), root: string = REPO_ROOT): number {
  if (argv.includes("--list-rules")) {
    for (const rule of RULES) console.log(`${rule.id}\t${rule.why}`);
    return 0;
  }

  const targets = argv.filter((arg) => !arg.startsWith("-"));
  let findings: Finding[];
  try {
    if (targets.length > 0) {
      findings = [];
      for (const target of targets) findings.push(...checkSkill(target, root));
    } else {
      findings = checkRepo(root);
    }
  } catch (error) {
    console.error(`skillcheck: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  for (const finding of findings) console.log(finding.text());
  if (findings.length > 0) {
    const skills = new Set(findings.map((f) => f.skill)).size;
    console.log(`\n${findings.length} finding(s) in ${skills} skill(s)`);
    return 1;
  }

  const checked = targets.length || discoverSkills(root).length;
  console.log(`Checked ${checked} skills: PASS`);
  return 0;
}

if (import.meta.main) process.exit(main());
