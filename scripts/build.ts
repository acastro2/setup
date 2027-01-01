/**
 * Compile the setup and kb commands into ignored native binaries under dist/.
 *
 * Bun compiles for the host platform only. The standalone binaries disable ambient dotenv and
 * bunfig loading so a user file in the working directory cannot change a built command.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..");
const distDir = path.join(repoRoot, "dist");

const targets = [
  { entry: "apps/setup/main.ts", outfile: "setup" },
  { entry: "apps/kb/main.ts", outfile: "kb" },
];

mkdirSync(distDir, { recursive: true });

for (const target of targets) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "build",
      path.join(repoRoot, target.entry),
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      path.join(distDir, target.outfile),
    ],
    { cwd: repoRoot, stdout: "inherit", stderr: "inherit" },
  );
  if (result.exitCode !== 0) {
    process.stderr.write(`build: failed to compile ${target.entry}\n`);
    process.exit(result.exitCode ?? 1);
  }
}
