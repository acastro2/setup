/** Validate every skill in this repository (adapter over `skillcheck/`). */
import * as path from "node:path";
import { checkSkill, discoverSkills } from "./skillcheck/index";

export const REPO_ROOT = path.resolve(import.meta.dir, "..", "skills");

export interface ValidationResult {
  readonly checked: number;
  readonly errors: readonly string[];
  readonly passed: boolean;
}

export function validateRepo(root: string = REPO_ROOT): ValidationResult {
  const resolved = path.resolve(root);
  const skillFiles = discoverSkills(resolved);
  const errors: string[] = [];
  for (const skillMd of skillFiles) {
    for (const finding of checkSkill(path.dirname(skillMd), resolved)) {
      errors.push(`${finding.skill}/${finding.file}: ${finding.message}`);
    }
  }
  return { checked: skillFiles.length, errors, passed: errors.length === 0 };
}

export function main(root: string = REPO_ROOT): number {
  let result: ValidationResult;
  try {
    result = validateRepo(root);
  } catch (error) {
    console.error(`skillcheck: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  if (result.passed) {
    console.log(`Checked ${result.checked} skills: PASS`);
    return 0;
  }

  console.log(`Checked ${result.checked} skills: ${result.errors.length} error(s)`);
  for (const error of result.errors) console.log(`  ${error}`);
  return 1;
}

if (import.meta.main) process.exit(main());
