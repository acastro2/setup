import { chmodSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

const skillDir = path.resolve(import.meta.dir, "..");
const target = path.join(process.env.HOME ?? "", ".local/bin");
const script = path.join(skillDir, "scripts/m365.py");
const link = path.join(target, "m365");
chmodSync(script, statSync(script).mode | (0o111 & ~process.umask()));
mkdirSync(target, { recursive: true });
// ln -sf follows a symlink to a dir and links inside it using basename(script).
const dst = statSync(link, { throwIfNoEntry: false })?.isDirectory() ? path.join(link, path.basename(script)) : link;
rmSync(dst, { force: true });
symlinkSync(script, dst);
if (!`:${process.env.PATH ?? ""}:`.includes(`:${target}:`))
  process.stderr.write(`warning: ${target} is not on PATH - add it to your shell profile\n`);
process.stdout.write(`installed: ${target}/m365 -> ${script}\n`);
const resolved = Bun.which("m365");
if (!resolved) process.exit(1);
process.stdout.write(`resolves to: ${resolved}\n`);
