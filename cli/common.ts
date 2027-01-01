import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

export const SKILLS_BUILD_CHILD_COMMAND = "__skills_build";

export function isCompiledBinary(): boolean {
  return import.meta.dir.includes("$bunfs");
}

function isSetupCheckout(dir: string): boolean {
  return (
    isRegularFile(path.join(dir, "upstreams.json")) &&
    isDir(path.join(dir, "skills")) &&
    isRegularFile(path.join(dir, "scripts/skills_build.ts"))
  );
}

export function defaultRepoRoot(): string {
  if (!isCompiledBinary()) {
    return realpathSync(path.resolve(import.meta.dir, ".."));
  }
  // A compiled binary runs from Bun's virtual filesystem, so import.meta.dir is not on disk.
  // Only a checkout build at <repo>/dist/<command> resolves; a copied binary fails clearly.
  const executable = realpathSync(process.execPath);
  const binDir = path.dirname(executable);
  const candidate = path.dirname(binDir);
  if (path.basename(binDir) !== "dist" || !isSetupCheckout(candidate)) {
    throw new Error(
      `cannot resolve the setup checkout from ${process.execPath}; use a build at <checkout>/dist/setup or pass --repo <dir>`,
    );
  }
  return candidate;
}

export function stripTrailingSlash(p: string): string {
  let out = p;
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function resolveDir(p: string): string {
  const cleaned = stripTrailingSlash(p);
  try {
    if (statSync(cleaned).isDirectory()) {
      return realpathSync(cleaned);
    }
  } catch {
    // Fall through to cleaned path when directory does not exist yet.
  }
  return cleaned;
}

export function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function existsOrSymlink(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isRealDir(p: string): boolean {
  try {
    return !lstatSync(p).isSymbolicLink() && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function linkPointsInto(link: string, prefix: string): boolean {
  if (!isSymlink(link)) {
    return false;
  }
  let target: string;
  try {
    target = readlinkSync(link);
  } catch {
    return false;
  }
  if (target === prefix || target.startsWith(`${prefix}/`)) {
    return true;
  }
  if (!target.startsWith("/")) {
    target = `${path.dirname(link)}/${target}`;
  }
  const targetDir = path.dirname(target);
  const targetBase = path.basename(target);
  if (isDir(targetDir)) {
    const resolvedDir = realpathSync(targetDir);
    const full = `${resolvedDir}/${targetBase}`;
    if (full === prefix || full.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function listDirAllEntries(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  // Match bash glob order: "$dir"/* "$dir"/.[!.]* "$dir"/..?*
  const regular = names.filter((n) => !n.startsWith(".")).sort();
  const dotSingle = names.filter((n) => n.startsWith(".") && n.length >= 2 && n[1] !== ".").sort();
  const dotDouble = names.filter((n) => n.startsWith("..") && n.length >= 3).sort();
  return [...regular, ...dotSingle, ...dotDouble].map((n) => path.join(dir, n));
}

export function listDirNonDotEntries(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => !n.startsWith("."))
    .sort()
    .map((n) => path.join(dir, n));
}

export function resolveProfileAuto(homeDir: string): "home" | "work" {
  const savedFile = path.join(homeDir, ".config/setup/profile");
  let saved = "";
  if (isRegularFile(savedFile)) {
    try {
      const content = readFileSync(savedFile, "utf8");
      // Same as bash `read`: a first line with no newline is ignored, and a CR is kept (so CRLF never matches).
      const newline = content.indexOf("\n");
      saved = newline === -1 ? "" : content.slice(0, newline);
    } catch {
      saved = "";
    }
  }
  if (saved === "home" || saved === "work") {
    return saved;
  }
  if (
    existsOrSymlink(path.join(homeDir, ".opencode/opencode.jsonc")) ||
    existsOrSymlink(path.join(homeDir, ".config/setup/work-policy.json"))
  ) {
    return "work";
  }
  return "home";
}

export interface CmdResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runGit(args: string[], cwd?: string): CmdResult {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function resolveGitRepoRoot(arg?: string): string | null {
  if (arg !== undefined) {
    const res = runGit(["-C", arg, "rev-parse", "--show-toplevel"]);
    if (res.exitCode === 0) {
      return res.stdout.trim();
    }
    return null;
  }
  const cwdRes = runGit(["rev-parse", "--show-toplevel"]);
  if (cwdRes.exitCode === 0) {
    return cwdRes.stdout.trim();
  }
  const candidate = defaultRepoRoot();
  if (existsSync(candidate)) {
    const fallbackRes = runGit(["-C", candidate, "rev-parse", "--show-toplevel"]);
    if (fallbackRes.exitCode === 0) {
      return fallbackRes.stdout.trim();
    }
  }
  return null;
}
