/**
 * Build every upstream-backed skill into skills/.build/<skill>.
 *
 * Each manifest entry copies its immutable submodule folder (minus its `exclude` globs) into
 * skills/.build/<skill>/ (or its `into` subfolder), then each skill's local steering overlay
 * (add/ overrides first, then patch/*.patch in lexical order) is applied once. The build fails
 * loudly on any missing submodule, missing source, unmatched exclude or patch error.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

interface UpstreamEntry {
  skill: string;
  repo: string;
  submodule: string;
  path: string;
  exclude?: string[];
  into?: string;
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const skillsRoot = path.join(repoRoot, "skills");
const manifestPath = path.join(skillsRoot, "upstreams.json");
const buildRoot = path.join(skillsRoot, ".build");

function fail(message: string): never {
  process.stderr.write(`skills_build: ${message}\n`);
  process.exit(1);
}

function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

function copyTree(src: string, dst: string, excludedFiles: ReadonlySet<string> = new Set()): void {
  const keepDirs = new Set<string>();
  if (excludedFiles.size > 0) {
    for (const file of listFiles(src)) {
      if (excludedFiles.has(file)) continue;
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i += 1) keepDirs.add(parts.slice(0, i).join("/"));
    }
  }
  cpSync(src, dst, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (source) => {
      if (path.basename(source) === ".git") return false;
      if (excludedFiles.size === 0) return true;
      const rel = path.relative(src, source).split(path.sep).join("/");
      if (rel === "") return true;
      if (lstatSync(source).isDirectory()) return keepDirs.has(rel);
      return !excludedFiles.has(rel);
    },
  });
}

const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as UpstreamEntry[];
if (!Array.isArray(entries)) fail(`${manifestPath} must be a JSON array`);

function needsSubmoduleUpdate(): boolean {
  if (!existsSync(path.join(repoRoot, ".gitmodules"))) return false;
  if (entries.some((entry) => !existsSync(path.join(repoRoot, entry.submodule, entry.path, "SKILL.md")))) return true;
  const status = Bun.spawnSync(["git", "-C", repoRoot, "submodule", "status"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (status.exitCode !== 0) return true;
  const lines = new TextDecoder().decode(status.stdout).split("\n").filter(Boolean);
  return lines.some((line) => !line.startsWith(" "));
}

if (needsSubmoduleUpdate()) {
  const update = Bun.spawnSync(["git", "-C", repoRoot, "submodule", "update", "--init"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (update.exitCode !== 0) {
    const stderr = new TextDecoder().decode(update.stderr).trim();
    fail(`submodule update --init failed${stderr ? `: ${stderr}` : ""}`);
  }
}

if (existsSync(buildRoot)) rmSync(buildRoot, { recursive: true, force: true });
mkdirSync(buildRoot, { recursive: true });

const skillOrder: string[] = [];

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
    fail(`${entry.skill}: submodule directory missing at ${entry.submodule} (run git submodule update --init)`);
  }
  const sourceDir = path.join(submoduleDir, entry.path);
  if (!existsSync(path.join(sourceDir, "SKILL.md"))) {
    fail(`${entry.skill}: source skill not found at ${entry.submodule}/${entry.path}`);
  }

  let targetDir = path.join(buildRoot, entry.skill);
  if (entry.into !== undefined) {
    if (typeof entry.into !== "string" || entry.into.length === 0) {
      fail(`${entry.skill}: "into" must be a non-empty relative path`);
    }
    if (path.isAbsolute(entry.into) || /(^|[\\/])\.\.([\\/]|$)/.test(entry.into)) {
      fail(`${entry.skill}: invalid "into" path "${entry.into}"`);
    }
    targetDir = path.join(targetDir, entry.into);
  }

  const excludes = entry.exclude ?? [];
  if (!Array.isArray(excludes) || excludes.some((glob) => typeof glob !== "string" || glob.length === 0)) {
    fail(`${entry.skill}: "exclude" must be an array of path globs`);
  }
  const files = listFiles(sourceDir);
  const excludedFiles = new Set<string>();
  for (const glob of excludes) {
    const re = globToRegExp(glob);
    const matched = files.filter((rel) => re.test(rel));
    if (matched.length === 0) {
      fail(`${entry.skill}: exclude glob "${glob}" matched nothing in ${entry.submodule}/${entry.path}`);
    }
    for (const rel of matched) excludedFiles.add(rel);
  }

  copyTree(sourceDir, targetDir, excludedFiles);
  if (!skillOrder.includes(entry.skill)) skillOrder.push(entry.skill);
}

for (const skill of skillOrder) {
  const targetDir = path.join(buildRoot, skill);
  const steeringDir = path.join(skillsRoot, "steering", skill);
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
        fail(`${skill}: patch ${patchName} failed${stderr ? `: ${stderr}` : ""}`);
      }
    }
  }
  process.stdout.write(`built ${skill}\n`);
}

process.stdout.write(`skills_build: built ${skillOrder.length} skill(s) in ${path.relative(repoRoot, buildRoot)}\n`);
