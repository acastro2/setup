/**
 * Build every upstream-backed skill into skills/.build/<skill>.
 *
 * Each manifest entry copies its immutable submodule folder, applies the local steering
 * overlay (add/ overrides first, then patch/*.patch in lexical order), and fails loudly on
 * any missing submodule, missing source or patch error.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

interface UpstreamEntry {
  skill: string;
  repo: string;
  submodule: string;
  path: string;
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const skillsRoot = path.join(repoRoot, "skills");
const manifestPath = path.join(skillsRoot, "upstreams.json");
const buildRoot = path.join(skillsRoot, ".build");

function fail(message: string): never {
  process.stderr.write(`skills_build: ${message}\n`);
  process.exit(1);
}

function copyTree(src: string, dst: string): void {
  cpSync(src, dst, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (source) => path.basename(source) !== ".git",
  });
}

const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as UpstreamEntry[];
if (!Array.isArray(entries)) fail(`${manifestPath} must be a JSON array`);

function needsSubmoduleUpdate(): boolean {
  if (!existsSync(path.join(repoRoot, ".gitmodules"))) return false;
  if (entries.some((entry) => !existsSync(path.join(repoRoot, entry.submodule, entry.path, "SKILL.md")))) return true;
  const status = Bun.spawnSync(["git", "-C", repoRoot, "submodule", "status", "--recursive"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (status.exitCode !== 0) return true;
  const lines = new TextDecoder().decode(status.stdout).split("\n").filter(Boolean);
  return lines.some((line) => !line.startsWith(" "));
}

if (needsSubmoduleUpdate()) {
  const update = Bun.spawnSync(["git", "-C", repoRoot, "submodule", "update", "--init", "--recursive"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (update.exitCode !== 0) {
    const stderr = new TextDecoder().decode(update.stderr).trim();
    fail(`submodule update --init --recursive failed${stderr ? `: ${stderr}` : ""}`);
  }
}

if (existsSync(buildRoot)) rmSync(buildRoot, { recursive: true, force: true });
mkdirSync(buildRoot, { recursive: true });

for (const entry of entries) {
  for (const field of ["skill", "repo", "submodule", "path"] as const) {
    if (!entry?.[field] || typeof entry[field] !== "string") {
      fail(`manifest entry is missing "${field}": ${JSON.stringify(entry)}`);
    }
  }
  if (entry.skill.includes("/") || entry.skill.startsWith(".")) {
    fail(`invalid skill name "${entry.skill}"`);
  }

  const submoduleDir = path.join(repoRoot, entry.submodule);
  if (!existsSync(submoduleDir)) {
    fail(`${entry.skill}: submodule directory missing at ${entry.submodule} (run git submodule update --init --recursive)`);
  }
  const sourceDir = path.join(submoduleDir, entry.path);
  if (!existsSync(path.join(sourceDir, "SKILL.md"))) {
    fail(`${entry.skill}: source skill not found at ${entry.submodule}/${entry.path}`);
  }

  const targetDir = path.join(buildRoot, entry.skill);
  copyTree(sourceDir, targetDir);

  const steeringDir = path.join(skillsRoot, "steering", entry.skill);
  const addDir = path.join(steeringDir, "add");
  if (existsSync(addDir)) {
    copyTree(addDir, targetDir);
  }

  const patchDir = path.join(steeringDir, "patch");
  if (existsSync(patchDir)) {
    const patches = readdirSync(patchDir).filter((name) => name.endsWith(".patch")).sort();
    for (const patchName of patches) {
      const patchPath = path.join(patchDir, patchName);
      const ceilings = [path.dirname(targetDir), process.env.GIT_CEILING_DIRECTORIES].filter(Boolean).join(path.delimiter);
      const result = Bun.spawnSync(["git", "apply", "--whitespace=nowarn", patchPath], {
        cwd: targetDir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_CEILING_DIRECTORIES: ceilings },
      });
      if (result.exitCode !== 0) {
        const stderr = new TextDecoder().decode(result.stderr).trim();
        fail(`${entry.skill}: patch ${patchName} failed${stderr ? `: ${stderr}` : ""}`);
      }
    }
  }
  process.stdout.write(`built ${entry.skill}\n`);
}

process.stdout.write(`skills_build: built ${entries.length} skill(s) in ${path.relative(repoRoot, buildRoot)}\n`);
