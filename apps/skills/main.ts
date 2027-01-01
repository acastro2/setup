/**
 * Build the upstream-backed skills, then run skillcheck.
 *
 *   bun apps/skills/main.ts check
 *
 * Runs both steps from the checkout root with the running Bun executable. Extra arguments are
 * ignored.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const SCRIPTS = ["scripts/skills_build.ts", "scripts/skillcheck/cli.ts"] as const;
const USAGE = "Usage: bun apps/skills/main.ts check\n";

interface RunResult {
  readonly exitCode: number;
  readonly error?: string;
}

interface CheckDeps {
  readonly root: string;
  readonly bun: string;
  readonly run: (command: string, args: string[], cwd: string) => RunResult;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

function spawnInherited(command: string, args: string[], cwd: string): RunResult {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) return { exitCode: 1, error: `${command}: ${result.error.message}\n` };
  if (result.signal) return { exitCode: 1, error: `${command}: terminated by signal ${result.signal}\n` };
  return { exitCode: result.status ?? 1 };
}

function defaultDeps(): CheckDeps {
  return {
    root: path.resolve(import.meta.dir, "../.."),
    bun: process.execPath,
    run: spawnInherited,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  };
}

function runCheck(deps: CheckDeps): number {
  let failures = 0;
  for (const script of SCRIPTS) {
    deps.out(`\n== bun ${script}\n`);
    const result = deps.run(deps.bun, [path.join(deps.root, script)], deps.root);
    if (result.error) deps.err(result.error);
    if (result.exitCode !== 0) failures++;
  }

  deps.out("\n");
  if (failures !== 0) {
    deps.out(`FAIL: ${failures} of ${SCRIPTS.length} step(s) failed\n`);
    return 1;
  }
  deps.out(`PASS: ${SCRIPTS.length} step(s)\n`);
  return 0;
}

export function main(argv: string[] = process.argv.slice(2), deps: CheckDeps = defaultDeps()): number {
  if (argv[0] !== "check") {
    deps.err(USAGE);
    return 2;
  }
  return runCheck(deps);
}

if (import.meta.main) process.exit(main());
