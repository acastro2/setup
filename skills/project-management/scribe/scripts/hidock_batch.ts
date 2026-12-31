import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const [since, minArg, jobsArg] = process.argv.slice(2);
if (!since) { process.stderr.write("usage: hidock_batch.sh <since YYYY-MM-DD> [min-seconds] [jobs]\n"); process.exit(1); }
const minSeconds = minArg || "120";
const jobsRaw = jobsArg || "1";
if (!/^\d+$/.test(jobsRaw)) { process.stderr.write(`error: jobs must be a positive integer, got '${jobsRaw}'\n`); process.exit(2); }
let jobs = Number.parseInt(jobsRaw, 10);
if (jobs < 1) { process.stderr.write(`error: jobs must be >= 1, got '${jobsRaw}'\n`); process.exit(2); }
if (jobs > 4) { process.stderr.write("note: capping jobs at 4 (each transcription needs several GB of memory)\n"); jobs = 4; }

const here = import.meta.dir;
const audio = path.join(process.env.HOME ?? "", ".scribe/audio");
const done = path.join(process.env.HOME ?? "", ".scribe/transcripts");
const run = async (args: string[]): Promise<number> => {
  try {
    return await Bun.spawn(["uv", ...args], { cwd: here, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
  } catch (e) {
    process.stderr.write(`hidock_batch: uv: ${(e as Error).message}\n`);
    return 127;
  }
};

const syncRc = await run(["run", "--with", "pyusb", "python", "hidock_pull.py", "sync", "-o", audio, "--done-dir", done, "--since", since, "--min-seconds", minSeconds]);
if (syncRc !== 0) process.exit(syncRc);
const warmRc = await run(["run", "--with", "mlx-audio", "python", "-c", "pass"]);
if (warmRc !== 0) process.exit(warmRc);

const entries = statSync(audio, { throwIfNoEntry: false })?.isDirectory()
  ? readdirSync(audio).filter((n) => !n.startsWith(".")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  : [];
const files = [...entries.filter((n) => n.endsWith(".mp3")), ...entries.filter((n) => n.endsWith(".ogg"))].map((n) => path.join(audio, n));
const running: Promise<number>[] = [];
let failed = false;
for (const f of files) {
  if (!existsSync(f)) continue;
  const stem = path.basename(f, path.extname(f));
  const out = path.join(done, `${stem}.json`);
  if (statSync(out, { throwIfNoEntry: false })?.isFile()) { rmSync(f, { force: true }); continue; }
  process.stderr.write(`=== transcribing ${stem} ===\n`);
  const job = (async () => {
    const start = Math.floor(Date.now() / 1000);
    const rc = await run(["run", "--with", "mlx-audio", "python", "transcribe.py", f, "-o", out]);
    const wall = Math.floor(Date.now() / 1000) - start;
    if (rc === 0) { rmSync(f, { force: true }); process.stderr.write(`=== done ${stem} rc=0 wall=${wall}s ===\n`); return 0; }
    process.stderr.write(`=== failed ${stem} rc=${rc} wall=${wall}s (audio kept) ===\n`);
    return 1;
  })();
  running.push(job);
  while (running.length >= jobs) if ((await running.shift()!) !== 0) failed = true;
}
for (const job of running) if ((await job) !== 0) failed = true;
if (failed) { process.stderr.write(`FAILED: at least one recording was not transcribed; its MP3 stays in ${audio}\n`); process.exit(1); }
process.stderr.write("DONE\n");
