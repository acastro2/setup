import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

export function main(): void {
  const root = path.resolve(import.meta.dir, "../..");
  const repo = path.join(root, "skills");
  const home = process.env.HOME;
  if (!home) {
    process.stderr.write("HOME is not set\n");
    process.exit(1);
  }
  const dest = path.join(home, ".claude/skills");
  if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) {
    process.stderr.write(`${dest} is still a symlink to the whole folder; remove it first (unlink "${dest}").\n`);
    process.exit(1);
  }
  const buildScript = path.join(root, "scripts/skills_build.ts");
  const build = Bun.spawnSync([process.execPath, buildScript], { stdout: "ignore", stderr: "inherit" });
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
  mkdirSync(dest, { recursive: true });
  const list = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith(".")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of list(dest)) {
    const link = path.join(dest, name);
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(link)) { unlinkSync(link); process.stdout.write(`removed dangling ${name}\n`); }
  }
  const linkSkill = (src: string, name: string): void => {
    if (!statSync(src, { throwIfNoEntry: false })?.isDirectory() || !statSync(path.join(src, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) return;
    const target = path.join(dest, name);
    if (!existsSync(target)) { symlinkSync(src, target); process.stdout.write(`linked ${name}\n`); }
  };
  for (const name of list(repo)) {
    if (name.startsWith("_")) continue;
    linkSkill(path.join(repo, name), name);
  }
  const buildRoot = path.join(repo, ".build");
  if (statSync(buildRoot, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of list(buildRoot)) linkSkill(path.join(buildRoot, name), name);
  }
}

if (import.meta.main) main();
