import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "..");
const dest = path.join(process.env.HOME ?? "", ".claude/skills");
if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) {
  process.stderr.write(`${dest} is still a symlink to the whole folder; remove it first (unlink "${dest}").\n`);
  process.exit(1);
}
mkdirSync(dest, { recursive: true });
const list = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith(".")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
for (const name of list(dest)) {
  const link = path.join(dest, name);
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(link)) { unlinkSync(link); process.stdout.write(`removed dangling ${name}\n`); }
}
for (const name of list(repo)) {
  const src = path.join(repo, name);
  if (!statSync(src, { throwIfNoEntry: false })?.isDirectory() || !statSync(path.join(src, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) continue;
  const target = path.join(dest, name);
  if (!existsSync(target)) { symlinkSync(src, target); process.stdout.write(`linked ${name}\n`); }
}
