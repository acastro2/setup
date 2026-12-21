import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [questions, out, sessionArg] = process.argv.slice(2);
if (!questions || !out) { process.stderr.write("usage: ask.ts QUESTIONS_FILE OUT_DIR [SESSION]\n"); process.exit(1); }
const session = sessionArg || "oreilly";
const [here, rawDir, cacheDir] = [import.meta.dir, path.join(out, "raw"), path.join(process.env.HOME ?? "", ".cache/oreilly-answers")];
mkdirSync(rawDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });
try { Bun.spawnSync(["browser-control", "session", "new", session], { stdout: "ignore", stderr: "ignore" }); } catch {}

let i = 0;
for (const q of readFileSync(questions, "utf8").split("\n")) {
  if (!q) continue;
  writeFileSync(path.join(cacheDir, "q.txt"), q);
  const [jf, ef] = [path.join(rawDir, `q${++i}.json`), path.join(rawDir, `q${i}.err`)];
  try {
    const res = Bun.spawnSync(["browser-control", "execute", "--json", "--session", session, "--file", path.join(here, "ask.js")], { stdout: "pipe", stderr: "pipe" });
    writeFileSync(jf, res.stdout);
    writeFileSync(ef, res.stderr);
  } catch (e) { writeFileSync(jf, ""); writeFileSync(ef, `browser-control: ${(e as Error).message}\n`); }
  Bun.spawnSync([process.execPath, path.join(here, "to_md.ts"), "--check", jf, q], { stdout: "inherit", stderr: "inherit" });
}
const md = Bun.spawnSync([process.execPath, path.join(here, "to_md.ts"), rawDir], { stdout: "pipe", stderr: "inherit" });
writeFileSync(path.join(out, "answers.md"), md.stdout);
if (md.exitCode !== 0) process.exit(md.exitCode ?? 1);
process.stdout.write(`wrote ${out}/answers.md (${i} questions)\n`);
