import { chmodSync, lstatSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

const here = import.meta.dir;
const dest = process.argv[2] || path.join(process.env.HOME ?? "", ".local/bin");
mkdirSync(dest, { recursive: true });

for (const f of ["jev", "jev-mcp"]) {
  const src = path.join(here, f);
  const link = `${dest}/${f}`;
  chmodSync(src, statSync(src).mode | (0o111 & ~process.umask()));
  // ln -sfn replaces a symlink to a dir, but links inside a real dir.
  const dst = lstatSync(link, { throwIfNoEntry: false })?.isDirectory() ? path.join(link, f) : link;
  rmSync(dst, { force: true });
  symlinkSync(src, dst);
  process.stdout.write(`linked ${link} -> ${src}\n`);
}

if (!`:${process.env.PATH ?? ""}:`.includes(`:${dest}:`))
  process.stderr.write(`WARN: ${dest} is not on PATH. Add it to your shell profile.\n`);
if (!Bun.which("jev-mcp"))
  process.stderr.write("WARN: jev-mcp not found on PATH in this shell.\n");
