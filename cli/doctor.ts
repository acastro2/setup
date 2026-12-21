import { accessSync, constants, existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  defaultRepoRoot,
  existsOrSymlink,
  isDir,
  isRealDir,
  isRegularFile,
  isSymlink,
  linkPointsInto,
  listDirAllEntries,
  resolveDir,
  resolveProfileAuto,
} from "./common";
import { runLeakCheck } from "./leak-check";
import { runSync } from "./sync";

function usage(): void {
  process.stderr.write("Usage: setup-doctor [--profile home|work|auto] [--home <dir>] [--repo <dir>]\n");
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSecretPath(raw: string, baseDir: string, homeDir: string): string {
  if (raw.startsWith("~/")) {
    return `${homeDir}/${raw.slice(2)}`;
  }
  if (raw.startsWith("$HOME/")) {
    return `${homeDir}/${raw.slice(6)}`;
  }
  if (raw.startsWith("${HOME}/")) {
    return `${homeDir}/${raw.slice(8)}`;
  }
  if (raw.startsWith("/")) {
    return raw;
  }
  return `${baseDir}/${raw}`;
}

export function runDoctor(args: string[]): number {
  let profile = process.env.SETUP_PROFILE || "auto";
  let homeDir = process.env.HOME || "";
  let repoDir = "";
  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;

  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--profile") {
      if (i + 1 >= args.length) {
        process.stderr.write("Missing value for --profile\n");
        usage();
        return 2;
      }
      profile = args[i + 1]!;
      i += 2;
    } else if (arg === "--home") {
      if (i + 1 >= args.length) {
        process.stderr.write("Missing value for --home\n");
        usage();
        return 2;
      }
      homeDir = args[i + 1]!;
      i += 2;
    } else if (arg === "--repo") {
      if (i + 1 >= args.length) {
        process.stderr.write("Missing value for --repo\n");
        usage();
        return 2;
      }
      repoDir = args[i + 1]!;
      i += 2;
    } else if (arg === "-h" || arg === "--help") {
      usage();
      return 0;
    } else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      usage();
      return 2;
    }
  }

  if (!repoDir) {
    repoDir = defaultRepoRoot();
  } else {
    if (!isDir(repoDir)) {
      process.stderr.write(`ERROR: repo directory not found: ${repoDir}\n`);
      return 1;
    }
    repoDir = realpathSync(repoDir);
  }

  homeDir = resolveDir(homeDir);

  if (profile === "auto") {
    profile = resolveProfileAuto(homeDir);
  }

  if (profile !== "home" && profile !== "work") {
    process.stderr.write(`Invalid profile: ${profile} (expected home, work, or auto)\n`);
    usage();
    return 2;
  }

  const reportPass = (msg: string): void => {
    passCount += 1;
    process.stdout.write(`PASS: ${msg}\n`);
  };

  const reportWarn = (msg: string): void => {
    warnCount += 1;
    process.stdout.write(`WARN: ${msg}\n`);
  };

  const reportFail = (msg: string): void => {
    failCount += 1;
    process.stdout.write(`FAIL: ${msg}\n`);
  };

  const checkSync = (): void => {
    const syncBin = path.join(repoDir, "bin/setup-sync");
    if (!isExecutable(syncBin)) {
      reportWarn("repo-sync (bin/setup-sync not found or not executable)");
      return;
    }
    let out = "";
    const rc = runSync(["--check", repoDir], {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        out += s;
      },
    });
    const trimmed = out.replace(/\n+$/, "");
    if (rc !== 0) {
      reportFail(`repo-sync (${trimmed})`);
      return;
    }
    if (trimmed.includes(": DIRTY") || trimmed.includes(": BEHIND")) {
      reportWarn(`repo-sync (${trimmed})`);
    } else {
      reportPass(`repo-sync (${trimmed})`);
    }
  };

  const checkLeaks = (): void => {
    let out = "";
    const rc = runLeakCheck([repoDir], {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        out += s;
      },
    });
    const trimmed = out.replace(/\n+$/, "");
    if (rc !== 0) {
      reportFail(`leak-check (${trimmed})`);
    } else {
      reportPass(`leak-check (${trimmed})`);
    }
  };

  const checkSymlinks = (): void => {
    let broken = 0;
    let badWhole = 0;
    const workSrc = path.join(repoDir, "profiles/work");
    let staleWork = 0;

    for (const wholeDir of [
      path.join(homeDir, ".config/opencode"),
      path.join(homeDir, ".claude"),
      path.join(homeDir, ".agents/skills"),
    ]) {
      if (isSymlink(wholeDir)) {
        reportFail(`named-file-ownership (${wholeDir} must not be a symlink)`);
        badWhole = 1;
      }
    }

    for (const dir of [
      path.join(homeDir, ".config/opencode"),
      path.join(homeDir, ".config/opencode/plugins"),
      path.join(homeDir, ".claude"),
      path.join(homeDir, ".claude/skills"),
      path.join(homeDir, ".agents/skills"),
      path.join(homeDir, ".opencode"),
      path.join(homeDir, ".config/setup"),
    ]) {
      if (!isRealDir(dir)) continue;
      for (const entry of listDirAllEntries(dir)) {
        if (!isSymlink(entry)) continue;
        if (!existsSync(entry)) {
          reportFail(`broken-symlink (${entry} -> ${readlinkSync(entry)})`);
          broken += 1;
        }
      }
    }

    if (profile === "home") {
      const opencodeDir = path.join(homeDir, ".opencode");
      if (isRealDir(opencodeDir)) {
        for (const entry of listDirAllEntries(opencodeDir)) {
          if (!isSymlink(entry)) continue;
          if (linkPointsInto(entry, workSrc)) {
            reportWarn(`stale-work-link (${entry} still points into profiles/work)`);
            staleWork += 1;
          }
        }
      }
      const policyLink = path.join(homeDir, ".config/setup/work-policy.json");
      if (isSymlink(policyLink) && linkPointsInto(policyLink, workSrc)) {
        reportWarn(`stale-work-link (${policyLink} still points into profiles/work)`);
        staleWork += 1;
      }
    } else if (profile === "work") {
      for (const entry of [
        path.join(homeDir, ".opencode/opencode.jsonc"),
        path.join(homeDir, ".opencode/WORK.md"),
        path.join(homeDir, ".config/setup/work-policy.json"),
      ]) {
        if (!existsOrSymlink(entry)) {
          reportWarn(`work-profile-link (missing ${entry})`);
        }
      }
    }

    if (broken === 0 && badWhole === 0) {
      if (staleWork === 0) {
        reportPass("symlink-integrity (no broken links across managed dirs)");
      } else {
        reportPass(`symlink-integrity (no broken links; ${staleWork} stale work link warning(s))`);
      }
    }
  };

  const checkSecretTargets = (): void => {
    let total = 0;
    let missing = 0;

    for (const cfg of [
      path.join(homeDir, ".config/opencode/opencode.jsonc"),
      path.join(homeDir, ".opencode/opencode.jsonc"),
    ]) {
      if (!isRegularFile(cfg)) continue;
      const cfgDir = path.dirname(cfg);
      let content: string;
      try {
        content = readFileSync(cfg, "utf8");
      } catch {
        reportWarn(`secret-targets (grep failed on ${cfg})`);
        continue;
      }
      const lines = content.split("\n");
      for (const line of lines) {
        if (/^[ \t]*\/\//.test(line)) continue;
        const matches = line.match(/\{file:[^}]+\}/g);
        if (!matches) continue;
        for (const token of matches) {
          const rawPath = token.slice("{file:".length, -1);
          const resolved = resolveSecretPath(rawPath, cfgDir, homeDir);
          total += 1;
          if (!existsSync(resolved)) {
            reportWarn(`secret-target-missing (${resolved} referenced in ${cfg})`);
            missing += 1;
          }
        }
      }
    }

    if (missing === 0) {
      reportPass(`secret-targets (${total} {file:...} ref(s) verified)`);
    }
  };

  const checkHarnessCurrent = (): void => {
    const harnessCurrent = path.join(homeDir, ".local/state/harness/current");
    const harnessEntry = path.join(harnessCurrent, "harness/src/adapters/opencode-plugin.ts");
    const pluginFile = path.join(homeDir, ".config/opencode/plugins/harness.ts");

    if (!existsSync(harnessCurrent)) {
      if (isSymlink(harnessCurrent)) {
        reportWarn(`harness-current (dangling symlink at ${harnessCurrent}; not yet promoted)`);
      } else {
        reportWarn(`harness-current (missing ${harnessCurrent}; not yet promoted)`);
      }
      return;
    }

    if (!isRegularFile(harnessEntry)) {
      reportWarn(`harness-current (missing ${harnessEntry})`);
      return;
    }

    if (isRegularFile(pluginFile)) {
      const text = readFileSync(pluginFile, "utf8");
      if (!text.includes("harness/src/adapters/opencode-plugin.ts")) {
        reportFail(`harness-current (${pluginFile} does not load harness/src/adapters/opencode-plugin.ts)`);
        return;
      }
    }

    reportPass(`harness-current (${harnessCurrent})`);
  };

  checkSync();
  checkLeaks();
  checkSymlinks();
  checkSecretTargets();
  checkHarnessCurrent();

  process.stdout.write(`Summary (profile=${profile}): ${passCount} pass, ${warnCount} warn, ${failCount} fail\n`);
  return failCount > 0 ? 1 : 0;
}
