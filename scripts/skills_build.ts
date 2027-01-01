/**
 * Build every upstream-backed skill into skills/.build/<skill>.
 *
 * Each manifest entry copies its immutable submodule folder (minus its `exclude` globs) into
 * skills/.build/<skill>/ (or its `into` subfolder), then each skill's local steering overlay
 * (add/ overrides first, then patch/*.patch in lexical order) is applied once. The build fails
 * loudly on any missing submodule, missing source, unmatched exclude or patch error.
 *
 * Live sessions read skills/.build/<skill> through ~/.agents/skills links while this script can
 * run from several session starts at once. So everything builds and patches in a private staging
 * folder first, and only a changed skill is swapped into place with two renames.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";

interface UpstreamEntry {
  skill: string;
  repo: string;
  submodule: string;
  path: string;
  exclude?: string[];
  into?: string;
}

// When bundled into a compiled setup child, import.meta.dir is Bun's virtual filesystem.
// The child runs with cwd at the target checkout so repoRoot resolves to it.
const repoRoot = import.meta.dir.includes("$bunfs")
  ? process.cwd()
  : path.resolve(import.meta.dir, "..");
const skillsRoot = path.join(repoRoot, "skills");
const manifestPath = path.join(repoRoot, "upstreams.json");
const buildRoot = path.join(skillsRoot, ".build");

function fail(message: string): never {
  process.stderr.write(`skills_build: ${message}\n`);
  process.exit(1);
}
process.on("uncaughtException", (error) => fail(error.message));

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

function copyTree(src: string, dst: string, excludedFiles: ReadonlySet<string> = new Set()): void {
  mkdirSync(dst, { recursive: true });
  for (const rel of listFiles(src)) {
    if (excludedFiles.has(rel)) continue;
    const source = path.join(src, ...rel.split("/"));
    const dest = path.join(dst, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), dest);
    } else {
      copyFileSync(source, dest);
      chmodSync(dest, stat.mode & 0o777);
    }
  }
}

const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as UpstreamEntry[];
if (!Array.isArray(entries)) fail(`${manifestPath} must be a JSON array`);

const staleCutoff = Date.now() - 60 * 60 * 1000;
for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
  if (!entry.name.startsWith(".build-")) continue;
  const full = path.join(skillsRoot, entry.name);
  try {
    if (lstatSync(full).mtimeMs < staleCutoff) rmSync(full, { recursive: true, force: true });
  } catch {
    // another build may be removing it at the same time
  }
}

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

// .gitmodules sets `update = none` on the big repos, so a plain update skips them: git would fetch every branch
// (2.6 GB). `--checkout` overrides that, and the blob filter downloads only the pinned files (about 190 MB).
if (needsSubmoduleUpdate()) {
  const update = Bun.spawnSync(["git", "-C", repoRoot, "submodule", "update", "--init", "--checkout", "--filter=blob:none"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (update.exitCode !== 0) {
    const stderr = new TextDecoder().decode(update.stderr).trim();
    fail(`submodule update failed${stderr ? `: ${stderr}` : ""}`);
  }
}

mkdirSync(buildRoot, { recursive: true });
const stagingRoot = mkdtempSync(path.join(skillsRoot, ".build-"));
process.on("exit", () => rmSync(stagingRoot, { recursive: true, force: true }));
// From here the script is synchronous, so a signal waits until the build ends: never between two renames.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));

function signature(dir: string): Map<string, string> | null {
  try {
    if (!existsSync(dir)) return null;
    const out = new Map<string, string>();
    const walk = (abs: string, prefix: string): void => {
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(abs, entry.name);
        if (entry.isDirectory()) walk(full, rel);
        else if (entry.isSymbolicLink()) out.set(rel, `L${readlinkSync(full)}`);
        else out.set(rel, `${lstatSync(full).mode & 0o777}:${readFileSync(full).toString("base64")}`);
      }
    };
    walk(dir, "");
    return out;
  } catch {
    // another build moved the live tree while we read it
    return null;
  }
}

function sameTree(a: string, b: string): boolean {
  const left = signature(a);
  const right = signature(b);
  if (!left || !right || left.size !== right.size) return false;
  for (const [rel, sig] of left) if (right.get(rel) !== sig) return false;
  return true;
}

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
    fail(`${entry.skill}: submodule directory missing at ${entry.submodule} (run bun scripts/skills_build.ts)`);
  }
  const sourceDir = path.join(submoduleDir, entry.path);
  if (!existsSync(path.join(sourceDir, "SKILL.md"))) {
    fail(`${entry.skill}: source skill not found at ${entry.submodule}/${entry.path}`);
  }

  let targetDir = path.join(stagingRoot, entry.skill);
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
    const pattern = new Bun.Glob(glob);
    const matched = files.filter((rel) => pattern.match(rel));
    if (matched.length === 0) {
      fail(`${entry.skill}: exclude glob "${glob}" matched nothing in ${entry.submodule}/${entry.path}`);
    }
    for (const rel of matched) excludedFiles.add(rel);
  }

  copyTree(sourceDir, targetDir, excludedFiles);
  if (!skillOrder.includes(entry.skill)) skillOrder.push(entry.skill);
}

for (const skill of skillOrder) {
  const targetDir = path.join(stagingRoot, skill);
  const steeringDir = path.join(skillsRoot, "upstream-steering", skill);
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

for (const skill of skillOrder) {
  const staged = path.join(stagingRoot, skill);
  const live = path.join(buildRoot, skill);
  const old = path.join(stagingRoot, `.old-${skill}`);
  let done = false;
  let lastError = "";
  for (let attempt = 0; attempt < 10 && !done; attempt++) {
    if (sameTree(staged, live)) {
      done = true;
      break;
    }
    rmSync(old, { recursive: true, force: true });
    let hadLive = true;
    try {
      renameSync(live, old);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        lastError = String(error);
        continue;
      }
      hadLive = false;
    }
    try {
      renameSync(staged, live);
      done = true;
    } catch (error) {
      lastError = String(error);
      if (hadLive) {
        try {
          renameSync(old, live);
        } catch (restoreError) {
          lastError = `${lastError}; restore failed: ${String(restoreError)}`;
        }
      }
    }
  }
  if (!done) fail(`${skill}: could not swap staged skill into place: ${lastError}`);
}

for (const entry of readdirSync(buildRoot, { withFileTypes: true })) {
  if (!skillOrder.includes(entry.name)) rmSync(path.join(buildRoot, entry.name), { recursive: true, force: true });
}

process.stdout.write(`skills_build: built ${skillOrder.length} skill(s) in ${path.relative(repoRoot, buildRoot)}\n`);
