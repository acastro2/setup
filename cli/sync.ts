import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultRepoRoot, isDir, isRegularFile, runGit } from "./common";

let currentLockDir = "";
let signalsRegistered = false;

function stateRoot(): string {
  const xdg = process.env.XDG_STATE_HOME || path.join(process.env.HOME || "", ".local/state");
  return path.join(xdg, "setup-sync/locks");
}

function usage(stderr: (s: string) => void): void {
  stderr("Usage: setup-sync [--check] [<repo-dir>...]\n");
}

function releaseLock(): void {
  if (currentLockDir && isDir(currentLockDir)) {
    try {
      unlinkSync(path.join(currentLockDir, "pid"));
    } catch {
      // Ignore missing pid file.
    }
    try {
      rmdirSync(currentLockDir);
    } catch {
      // Ignore rmdir errors on cleanup.
    }
  }
  currentLockDir = "";
}

function registerSignalHandlers(): void {
  if (signalsRegistered) return;
  signalsRegistered = true;
  process.on("exit", () => {
    releaseLock();
  });
  process.on("SIGINT", () => {
    releaseLock();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    releaseLock();
    process.exit(143);
  });
}

function repoLockKey(repoPath: string): string {
  return createHash("sha256").update(repoPath).digest("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function tryMkdirLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      return false;
    }
    throw err;
  }
  writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`, "utf8");
  currentLockDir = lockDir;
  return true;
}

function acquireLock(repoPath: string, stdout: (s: string) => void): boolean {
  const root = stateRoot();
  mkdirSync(root, { recursive: true });
  const key = repoLockKey(repoPath);
  const lockDir = path.join(root, `${key}.lock`);

  if (tryMkdirLock(lockDir)) {
    return true;
  }

  let stalePid = "";
  const pidFile = path.join(lockDir, "pid");
  if (isRegularFile(pidFile)) {
    try {
      stalePid = (readFileSync(pidFile, "utf8").split(/\r?\n/, 1)[0] ?? "").trim();
    } catch {
      stalePid = "";
    }
  }

  if (!/^[0-9]+$/.test(stalePid)) {
    stdout(`${repoPath}: LOCKED (held by pid unknown)\n`);
    return false;
  }

  if (!isPidAlive(Number(stalePid))) {
    try {
      unlinkSync(pidFile);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      rmdirSync(lockDir);
    } catch {
      // Ignore cleanup errors.
    }
    if (tryMkdirLock(lockDir)) {
      return true;
    }
  }

  stdout(`${repoPath}: LOCKED (held by pid ${stalePid})\n`);
  return false;
}

function syncRepo(checkOnly: boolean, rawDir: string, stdout: (s: string) => void): boolean {
  if (!isDir(rawDir)) {
    stdout(`${rawDir}: ERROR (directory not found)\n`);
    return false;
  }

  const repoPath = realpathSync(rawDir);

  const inside = runGit(["-C", repoPath, "rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode !== 0) {
    stdout(`${repoPath}: ERROR (not a git repository)\n`);
    return false;
  }

  if (!acquireLock(repoPath, stdout)) {
    return false;
  }

  try {
    const hasOrigin = runGit(["-C", repoPath, "remote", "get-url", "origin"]);
    if (hasOrigin.exitCode === 0) {
      const fetched = runGit(["-C", repoPath, "fetch", "--prune", "origin"]);
      if (fetched.exitCode !== 0) {
        stdout(`${repoPath}: ERROR (git fetch --prune origin failed)\n`);
        return false;
      }
    }

    const dirty = runGit(["-C", repoPath, "status", "--porcelain", "--untracked-files=no"]);
    const dirtyOut = dirty.stdout.replace(/\n+$/, "");
    if (dirtyOut.length > 0) {
      stdout(`${repoPath}: DIRTY (uncommitted tracked changes; merge skipped)\n`);
      return checkOnly;
    }

    const upRes = runGit(["-C", repoPath, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    const upstream = upRes.exitCode === 0 ? upRes.stdout.trim() : "";
    if (!upstream) {
      stdout(`${repoPath}: NO_UPSTREAM (skipped)\n`);
      return false;
    }

    const countRes = runGit(["-C", repoPath, "rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    if (countRes.exitCode !== 0) {
      stdout(`${repoPath}: ERROR (failed to compare HEAD with ${upstream})\n`);
      return false;
    }

    const parts = countRes.stdout.trim().split(/[ \t]+/);
    const ahead = Number.parseInt(parts[0] ?? "0", 10);
    const behind = Number.parseInt(parts[1] ?? "0", 10);

    if (ahead > 0) {
      stdout(`${repoPath}: DIVERGED (${ahead} ahead, ${behind} behind ${upstream}; merge skipped)\n`);
      return false;
    }

    if (behind === 0) {
      stdout(`${repoPath}: UP_TO_DATE (${upstream})\n`);
      return true;
    }

    if (checkOnly) {
      stdout(`${repoPath}: BEHIND (${behind} commit(s) behind ${upstream})\n`);
      return true;
    }

    const oldSha = runGit(["-C", repoPath, "rev-parse", "--short", "HEAD"]).stdout.trim();
    const mergeRes = runGit(["-C", repoPath, "merge", "--ff-only", "@{u}"]);
    if (mergeRes.exitCode !== 0) {
      stdout(`${repoPath}: ERROR (git merge --ff-only failed)\n`);
      return false;
    }
    const newSha = runGit(["-C", repoPath, "rev-parse", "--short", "HEAD"]).stdout.trim();

    stdout(`${repoPath}: UPDATED ${oldSha}..${newSha} (reload required)\n`);
    return true;
  } finally {
    releaseLock();
  }
}

export function runSync(
  args: string[],
  io?: { stdout?: (s: string) => void; stderr?: (s: string) => void },
): number {
  const stdout = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io?.stderr ?? ((s: string) => process.stderr.write(s));

  registerSignalHandlers();

  let checkOnly = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--check") {
      checkOnly = true;
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      usage(stderr);
      return 0;
    } else if (arg === "--") {
      i += 1;
      break;
    } else if (arg.startsWith("-")) {
      stderr(`Unknown option: ${arg}\n`);
      usage(stderr);
      return 2;
    } else {
      break;
    }
  }

  const targets = i < args.length ? args.slice(i) : [defaultRepoRoot()];
  let overallRc = 0;
  for (const target of targets) {
    if (!syncRepo(checkOnly, target, stdout)) {
      overallRc = 1;
    }
  }
  return overallRc;
}
