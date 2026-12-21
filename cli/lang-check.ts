import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { isRegularFile, isSymlink, resolveGitRepoRoot, runGit } from "./common";

const FORBIDDEN_EXTENSIONS = new Set([".py", ".sh", ".bash", ".zsh"]);

const VENDORED_SKILLS = new Set([
  "anatomy",
  "archify",
  "cad",
  "fea",
  "mcp-builder",
  "peekaboo",
  "personal-finance-advisor",
  "prune-tests",
  "security-audit",
  "skill-creator",
  "unslop",
  "xlsx",
]);

const ALLOWED_SHIMS = new Set([
  "bin/setup-sync",
  "bin/setup-apply",
  "bin/setup-doctor",
  "clients/claude/hooks/run",
]);

// Vendored files installed and overwritten by upstream tools.
const VENDORED_FILES = new Set([
  // Herdr installs and overwrites this hook script.
  "clients/claude/hooks/herdr-agent-state.sh",
]);

const ALLOWED_PREFIXES = [
  "clients/opencode/evals/strong-lane/tasks/",
  "clients/opencode/evals/promptfoo/fixtures/",
];

const SHEBANG_REGEX =
  /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?|\/[^\s]*\/)(bash|sh|zsh|python3?|python[0-9.]+)(?:\s|$)/;

function isAllowedPath(file: string, baselineSet: Set<string>): boolean {
  if (baselineSet.has(file)) return true;
  if (ALLOWED_SHIMS.has(file)) return true;
  if (VENDORED_FILES.has(file)) return true;
  for (const prefix of ALLOWED_PREFIXES) {
    if (file.startsWith(prefix)) return true;
  }
  if (file.startsWith("skills/")) {
    const secondSlash = file.indexOf("/", "skills/".length);
    if (secondSlash !== -1) {
      const skillName = file.slice("skills/".length, secondSlash);
      if (VENDORED_SKILLS.has(skillName)) return true;
    }
  }
  return false;
}

type ShebangResult =
  | { kind: "match"; interpreter: string }
  | { kind: "none" }
  | { kind: "error" };

function readShebangInterpreter(fullPath: string): ShebangResult {
  if (isSymlink(fullPath) || !isRegularFile(fullPath)) {
    return { kind: "none" };
  }
  let fd: number;
  try {
    fd = openSync(fullPath, "r");
  } catch {
    return { kind: "error" };
  }
  try {
    const buf = Buffer.alloc(256);
    const bytesRead = readSync(fd, buf, 0, 256, 0);
    if (bytesRead === 0) return { kind: "none" };
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return { kind: "none" };
    const firstLine = slice.toString("utf8").split(/\r?\n/, 1)[0] ?? "";
    const match = SHEBANG_REGEX.exec(firstLine);
    return match && match[1] ? { kind: "match", interpreter: match[1] } : { kind: "none" };
  } catch {
    return { kind: "error" };
  } finally {
    closeSync(fd);
  }
}

function usage(): void {
  process.stderr.write("Usage: setup-lang-check [<repo-dir>]\n");
}

export function runLangCheck(args: string[]): number {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    usage();
    return 0;
  }
  if (args.length > 1) {
    usage();
    return 2;
  }

  const repoRoot = resolveGitRepoRoot(args[0]);
  if (!repoRoot) {
    process.stderr.write("ERROR: must run inside a git repository\n");
    return 2;
  }

  const lsRes = runGit(["-C", repoRoot, "ls-files", "-z"]);
  if (lsRes.exitCode !== 0) {
    process.stderr.write("ERROR: git ls-files failed\n");
    return 2;
  }

  const trackedFiles = lsRes.stdout.split("\0").filter((f) => f.length > 0);
  const trackedSet = new Set(trackedFiles);

  const baselineFile = path.join(repoRoot, "scripts/lang-baseline.txt");
  const baselineEntries: string[] = [];
  if (existsSync(baselineFile)) {
    const raw = readFileSync(baselineFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      baselineEntries.push(trimmed);
    }
  }
  const baselineSet = new Set(baselineEntries);

  let violations = 0;

  for (const entry of baselineEntries) {
    if (!trackedSet.has(entry) || !existsSync(path.join(repoRoot, entry))) {
      process.stdout.write(`${entry}: in lang-baseline.txt but gone; remove the line\n`);
      violations += 1;
    }
  }

  for (const file of trackedFiles) {
    if (isAllowedPath(file, baselineSet)) {
      continue;
    }
    const base = path.basename(file);
    const ext = path.extname(base);
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      process.stdout.write(
        `${file}: new ${ext} script; write it in Bun+TS (see docs/CONTRACT.md "Script language")\n`,
      );
      violations += 1;
      continue;
    }
    if (ext === "") {
      const shebang = readShebangInterpreter(path.join(repoRoot, file));
      if (shebang.kind === "error") {
        process.stderr.write(`ERROR: cannot read ${file} while scanning tracked files\n`);
        return 2;
      }
      if (shebang.kind === "match") {
        process.stdout.write(
          `${file}: new ${shebang.interpreter} script; write it in Bun+TS (see docs/CONTRACT.md "Script language")\n`,
        );
        violations += 1;
      }
    }
  }

  if (violations > 0) {
    process.stderr.write(`FAIL: ${violations} non-Bun script violation(s) found\n`);
    return 1;
  }

  process.stdout.write("OK: no new non-Bun scripts\n");
  return 0;
}
