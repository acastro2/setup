import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { migrateClaudeSettings } from "./claude-settings";
import {
  defaultRepoRoot,
  existsOrSymlink,
  isCompiledBinary,
  isDir,
  isRealDir,
  isRegularFile,
  isSymlink,
  linkPointsInto,
  listDirAllEntries,
  listDirNonDotEntries,
  resolveDir,
  resolveProfileAuto,
  runGit,
  SKILLS_BUILD_CHILD_COMMAND,
} from "./common";

const OPENCODE_ITEMS = [
  "opencode.jsonc",
  "AGENTS.md",
  "cli.json",
  "agents",
  "commands",
  "bin",
  ".github",
  ".gitignore",
  "REVIEW.md",
  "docs",
  "evals",
  "open-sessions",
  "plugin-extras",
  "rex-opencode-tab-label",
  "scripts",
];

const CLAUDE_ITEMS = ["CLAUDE.md", "agents", "commands", "hooks"];

function usage(): void {
  process.stderr.write(
    "Usage: setup-apply [--profile home|work|auto] [--home <dir>] [--repo <dir>] [--dry-run]\n",
  );
}

class FatalApplyError extends Error {}

export function runApply(args: string[]): number {
  let profile = process.env.SETUP_PROFILE || "auto";
  let homeDir = process.env.HOME || "";
  let repoDir = "";
  let dryRun = false;
  let changes = 0;
  let warnings = 0;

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
    } else if (arg === "--dry-run") {
      dryRun = true;
      i += 1;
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
    try {
      repoDir = defaultRepoRoot();
    } catch (err) {
      process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    if (!isDir(repoDir)) {
      process.stderr.write(`ERROR: repo directory not found: ${repoDir}\n`);
      return 1;
    }
    repoDir = realpathSync(repoDir);
  }

  const rawHomeDir = homeDir;
  homeDir = resolveDir(homeDir);

  if (profile === "auto") {
    profile = resolveProfileAuto(homeDir);
  }

  if (profile !== "home" && profile !== "work") {
    process.stderr.write(`Invalid profile: ${profile} (expected home, work, or auto)\n`);
    usage();
    return 2;
  }

  const logChange = (msg: string): void => {
    const prefix = dryRun ? "DRY-RUN " : "";
    changes += 1;
    process.stdout.write(`${prefix}${msg}\n`);
  };

  const logWarn = (msg: string): void => {
    warnings += 1;
    process.stderr.write(`WARN: ${msg}\n`);
  };

  const ensureRealDir = (dir: string): void => {
    if (isSymlink(dir)) {
      process.stderr.write(`ERROR: ${dir} is a symlink; refusing to write through whole-directory symlink\n`);
      throw new FatalApplyError();
    }
    if (existsSync(dir) && !isDir(dir)) {
      process.stderr.write(`ERROR: ${dir} exists and is not a directory\n`);
      throw new FatalApplyError();
    }
    if (!isDir(dir) && !dryRun) {
      mkdirSync(dir, { recursive: true });
    }
  };

  const ensureLink = (src: string, dst: string): void => {
    if (!existsOrSymlink(src)) {
      return;
    }
    const dstDir = path.dirname(dst);
    if (isSymlink(dstDir)) {
      process.stderr.write(`ERROR: ${dstDir} is a symlink; refusing to manage entries inside a symlinked directory\n`);
      throw new FatalApplyError();
    }

    if (isSymlink(dst)) {
      const current = readlinkSync(dst);
      if (current === src) {
        return;
      }
      if (!dryRun) {
        unlinkSync(dst);
        symlinkSync(src, dst);
      }
      logChange(`RELINK: ${dst} -> ${src} (was ${current})`);
      return;
    }

    if (existsSync(dst)) {
      logWarn(`${dst} exists and is not a symlink; leaving untouched`);
      return;
    }

    if (!dryRun) {
      ensureRealDir(dstDir);
      symlinkSync(src, dst);
    }
    logChange(`LINK: ${dst} -> ${src}`);
  };

  const migrateM365Link = (): void => {
    const link = path.join(homeDir, ".local/bin/m365");
    if (!isSymlink(link)) return;
    const rawCurrent = readlinkSync(link);
    const current = path.resolve(path.dirname(link), rawCurrent);
    const oldTargets = new Set<string>([path.join(repoDir, "skills/m365/scripts/m365.py")]);
    for (const home of new Set([homeDir, rawHomeDir])) {
      oldTargets.add(path.join(home, ".agents/skills/m365/scripts/m365.py"));
      oldTargets.add(path.join(home, ".claude/skills/m365/scripts/m365.py"));
    }
    if (!oldTargets.has(rawCurrent) && !oldTargets.has(current)) return;
    const target = path.join(repoDir, "skills/project-management/m365/scripts/m365.py");
    if (!isRegularFile(target)) return;
    ensureLink(target, link);
  };

  const copyIfMissing = (src: string, dst: string): void => {
    if (!isRegularFile(src)) {
      return;
    }
    if (existsOrSymlink(dst)) {
      return;
    }
    const dstDir = path.dirname(dst);
    ensureRealDir(dstDir);
    if (!dryRun) {
      copyFileSync(src, dst);
    }
    logChange(`COPY: ${dst} <- ${src}`);
  };

  const pruneDanglingSymlinks = (dir: string): void => {
    if (!isRealDir(dir)) {
      return;
    }
    for (const entry of listDirAllEntries(dir)) {
      if (!isSymlink(entry)) continue;
      if (!existsSync(entry)) {
        if (!dryRun) {
          unlinkSync(entry);
        }
        logChange(`PRUNE: ${entry} (dangling symlink)`);
      }
    }
  };

  const applyOpencodeClient = (): void => {
    const srcRoot = path.join(repoDir, "clients/opencode");
    const dstRoot = path.join(homeDir, ".config/opencode");
    if (!isDir(srcRoot)) return;

    ensureRealDir(dstRoot);

    for (const item of OPENCODE_ITEMS) {
      const src = path.join(srcRoot, item);
      if (existsSync(src)) {
        ensureLink(src, path.join(dstRoot, item));
      }
    }
    for (const item of ["herdr-opencode", "herdr-opencode-tab-label", "herdr-tui-session.js"]) {
      const stale = path.join(dstRoot, item);
      if (isSymlink(stale) && linkPointsInto(stale, srcRoot)) {
        if (!dryRun) unlinkSync(stale);
        logChange(`UNLINK: ${stale} (removed Herdr entry)`);
      }
    }

    const removedTests = path.join(srcRoot, "tests");
    const staleTests = path.join(dstRoot, "tests");
    if (
      isSymlink(staleTests) &&
      path.resolve(path.dirname(staleTests), readlinkSync(staleTests)) === removedTests &&
      !existsOrSymlink(removedTests)
    ) {
      if (!dryRun) unlinkSync(staleTests);
      logChange(`UNLINK: ${staleTests} (removed tests entry)`);
    }

    const pluginsSrc = path.join(srcRoot, "plugins");
    if (isDir(pluginsSrc)) {
      ensureRealDir(path.join(dstRoot, "plugins"));
      for (const plugin of listDirNonDotEntries(pluginsSrc)) {
        if (!existsSync(plugin) || !isRegularFile(plugin)) continue;
        ensureLink(plugin, path.join(dstRoot, "plugins", path.basename(plugin)));
      }
      const stalePlugin = path.join(dstRoot, "plugins", "herdr-agent-state.js");
      if (isSymlink(stalePlugin) && linkPointsInto(stalePlugin, pluginsSrc)) {
        if (!dryRun) unlinkSync(stalePlugin);
        logChange(`UNLINK: ${stalePlugin} (removed Herdr plugin)`);
      }
    }
  };

  const prepareUpstreamSkills = (): Set<string> => {
    const manifestPath = path.join(repoDir, "upstreams.json");
    if (!dryRun && existsSync(path.join(repoDir, ".gitmodules"))) {
      const submoduleUpdate = runGit(["-C", repoDir, "submodule", "update", "--init", "--checkout", "--filter=blob:none"]);
      if (submoduleUpdate.exitCode !== 0) {
        process.stderr.write(
          `ERROR: git submodule update failed: ${submoduleUpdate.stderr.trim() || "unknown error"}\n`,
        );
        throw new FatalApplyError();
      }
    }

    const buildScript = path.join(repoDir, "scripts/skills_build.ts");
    if (!dryRun && existsSync(buildScript)) {
      // A compiled binary dispatches its bundled builder as an internal child with cwd at the
      // target checkout. Source runs the target script itself, preserving its exit status.
      const args = isCompiledBinary() ? [SKILLS_BUILD_CHILD_COMMAND] : [buildScript];
      const build = Bun.spawnSync([process.execPath, ...args], {
        cwd: repoDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (build.exitCode !== 0) {
        const stderr = new TextDecoder().decode(build.stderr).trim();
        process.stderr.write(`ERROR: skills_build failed${stderr ? `: ${stderr}` : ""}\n`);
        throw new FatalApplyError();
      }
    }

    if (!isRegularFile(manifestPath)) return new Set();
    const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ skill?: unknown }>;
    if (!Array.isArray(entries)) return new Set();
    return new Set(
      entries
        .map((entry) => entry?.skill)
        .filter((name): name is string => typeof name === "string" && name.length > 0),
    );
  };

  const applySkills = (): void => {
    const srcRoot = path.join(repoDir, "skills");
    const buildRoot = path.join(srcRoot, ".build");
    const agentsDst = path.join(homeDir, ".agents/skills");
    const claudeDst = path.join(homeDir, ".claude/skills");

    if (isDir(srcRoot)) {
      const migrated = prepareUpstreamSkills();
      ensureRealDir(agentsDst);
      ensureRealDir(claudeDst);

      for (const skillDir of listDirNonDotEntries(srcRoot)) {
        if (!isDir(skillDir)) continue;
        const name = path.basename(skillDir);
        if (name.startsWith("_")) continue;
        if (migrated.has(name)) continue;
        if (!isRegularFile(path.join(skillDir, "SKILL.md"))) continue;
        ensureLink(skillDir, path.join(agentsDst, name));
        ensureLink(skillDir, path.join(claudeDst, name));
      }

      for (const name of [...migrated].sort()) {
        const skillDir = path.join(buildRoot, name);
        if (!isDir(skillDir)) continue;
        if (!isRegularFile(path.join(skillDir, "SKILL.md"))) continue;
        ensureLink(skillDir, path.join(agentsDst, name));
        ensureLink(skillDir, path.join(claudeDst, name));
      }
    }

    pruneDanglingSymlinks(agentsDst);
    pruneDanglingSymlinks(claudeDst);
  };

  const applyClaudeClient = (): void => {
    const srcRoot = path.join(repoDir, "clients/claude");
    const dstRoot = path.join(homeDir, ".claude");
    if (!isDir(srcRoot)) return;

    ensureRealDir(dstRoot);

    for (const item of CLAUDE_ITEMS) {
      const src = path.join(srcRoot, item);
      if (existsSync(src)) {
        ensureLink(src, path.join(dstRoot, item));
      }
    }

    const templateSrc = path.join(srcRoot, "settings.json.template");
    const plainSrc = path.join(srcRoot, "settings.json");
    if (isRegularFile(templateSrc)) {
      copyIfMissing(templateSrc, path.join(dstRoot, "settings.json"));
    } else if (isRegularFile(plainSrc)) {
      copyIfMissing(plainSrc, path.join(dstRoot, "settings.json"));
    }

    migrateClaudeSettings({
      homeDir,
      repoDir,
      dryRun,
      logChange,
      logWarn,
    });
  };

  const applyWorkProfile = (): void => {
    const workSrc = path.join(repoDir, "profiles/work");
    const opencodeDir = path.join(homeDir, ".opencode");
    const setupCfgDir = path.join(homeDir, ".config/setup");

    if (!isDir(workSrc)) {
      logWarn(`profiles/work not found at ${workSrc}`);
      return;
    }

    ensureRealDir(opencodeDir);
    ensureRealDir(setupCfgDir);

    ensureLink(path.join(workSrc, "opencode.jsonc"), path.join(opencodeDir, "opencode.jsonc"));
    ensureLink(path.join(workSrc, "WORK.md"), path.join(opencodeDir, "WORK.md"));
    ensureLink(path.join(workSrc, "work-policy.json"), path.join(setupCfgDir, "work-policy.json"));
  };

  const removeWorkProfile = (): void => {
    const workSrc = path.join(repoDir, "profiles/work");
    const opencodeDir = path.join(homeDir, ".opencode");
    const policyLink = path.join(homeDir, ".config/setup/work-policy.json");

    if (isRealDir(opencodeDir)) {
      for (const entry of listDirAllEntries(opencodeDir)) {
        if (!isSymlink(entry)) continue;
        if (linkPointsInto(entry, workSrc)) {
          if (!dryRun) {
            unlinkSync(entry);
          }
          logChange(`UNLINK: ${entry} (work profile removed on home profile)`);
        }
      }
    }

    if (isSymlink(policyLink) && linkPointsInto(policyLink, workSrc)) {
      if (!dryRun) {
        unlinkSync(policyLink);
      }
      logChange(`UNLINK: ${policyLink} (work profile removed on home profile)`);
    }
  };

  try {
    if (!dryRun) {
      const cfgDir = path.join(homeDir, ".config/setup");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(path.join(cfgDir, "profile"), `${profile}\n`, "utf8");
    }

    applyOpencodeClient();
    applySkills();
    migrateM365Link();
    applyClaudeClient();

    if (profile === "work") {
      applyWorkProfile();
    } else {
      removeWorkProfile();
    }
  } catch (err) {
    if (err instanceof FatalApplyError) {
      return 1;
    }
    throw err;
  }

  if (dryRun) {
    process.stdout.write(`Done (profile=${profile}, dry-run): ${changes} change(s), ${warnings} warning(s)\n`);
  } else {
    process.stdout.write(`Done (profile=${profile}): ${changes} change(s), ${warnings} warning(s)\n`);
  }
  return 0;
}
