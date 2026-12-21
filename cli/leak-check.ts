import { readFileSync } from "node:fs";
import path from "node:path";
import { isRegularFile, resolveGitRepoRoot, runGit } from "./common";

const SECRET_REGEX =
  /(gh[posur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|ATATT[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9_])ops_eyJ[A-Za-z0-9+/=_-]{20,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/;

const AWS_ACCOUNT_REGEX = /(arn:aws:[a-z0-9-]+:[a-z0-9-]*:[0-9]{12}:|amazonaws\.com\/[0-9]{12}\/)/;

const BARE_AWS_ACCOUNT_REGEX = /(^|[^A-Za-z0-9.])[0-9]{12}([^A-Za-z0-9.]|\.[^0-9]|\.$|$)/;

const PRIVATE_IP_REGEX =
  /(^|[^0-9.])(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3})([^0-9.]|$)/;

const INTERNAL_EMAIL_REGEX = /(myqops|chamberlain)\.com/;

const AWS_PLACEHOLDER_SCRUB = /([:/])(123456789012|000000000000|111122223333)([:/])/g;
const BARE_AWS_PLACEHOLDER_SCRUB =
  /(^|[^A-Za-z0-9.])(123456789012|000000000000|111122223333)([^A-Za-z0-9.]|\.[^0-9]|\.$|$)/g;

const SELF_EXCLUDE = new Set(["cli/leak-check.ts", ".gitleaks.toml"]);

const SECRET_ALLOWLIST = new Set([
  "bootstrap/vm/transfer.py",
  "harness/src/ledger/journal.ts",
  "harness/src/policies/egress.ts",
  "skills/archify/explainer/sources.mjs",
  "skills/autoresearch/tests/test_screen_cmd.sh",
  "clients/opencode/evals/strong-lane/tf/provider.tf",
  "harness/tests/agents-roster.test.ts",
  "harness/tests/sec-l08-jobs.test.ts",
  "harness/tests/sec-l09-serve.test.ts",
]);

const BARE_AWS_ALLOWLIST = new Set(["bootstrap/vm/burn.sh", "bootstrap/vm/ec2-replace.test.sh"]);

const EMAIL_ALLOWLIST = new Set(["docs/CONTRACT.md"]);

const IP_ALLOWLIST = new Set([
  "bootstrap/docs/den/JAILBREAK.md",
  "bootstrap/vm/README.md",
  "bootstrap/vm/ec2-port-mirror.test.sh",
  "bootstrap/vm/ec2-replace.test.sh",
  "skills/autoresearch/tests/test_screen_cmd.sh",
  "skills/security-audit/advise.test.cjs",
]);

function isForbiddenSecretPath(file: string): boolean {
  const base = path.basename(file);
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (file.startsWith(".secrets/") || file.includes("/.secrets/")) {
    return true;
  }
  if (
    base === "service.json" ||
    base === "cookies.json" ||
    base === ".cookies.json" ||
    base === ".credentials.json"
  ) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12")) {
    return true;
  }
  if (
    base === "id_rsa" ||
    base.startsWith("id_rsa.") ||
    base === "id_ed25519" ||
    base.startsWith("id_ed25519.")
  ) {
    return true;
  }
  return false;
}

type ReadLinesResult =
  | { kind: "lines"; lines: string[] }
  | { kind: "binary" }
  | { kind: "error"; file: string };

function readTextLines(
  repoRoot: string,
  relFile: string,
  cache: Map<string, ReadLinesResult>,
): ReadLinesResult {
  const cached = cache.get(relFile);
  if (cached) {
    return cached;
  }
  let buf: Buffer;
  try {
    buf = readFileSync(path.join(repoRoot, relFile));
  } catch {
    const errRes: ReadLinesResult = { kind: "error", file: relFile };
    cache.set(relFile, errRes);
    return errRes;
  }
  if (buf.includes(0)) {
    const binRes: ReadLinesResult = { kind: "binary" };
    cache.set(relFile, binRes);
    return binRes;
  }
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const okRes: ReadLinesResult = { kind: "lines", lines };
  cache.set(relFile, okRes);
  return okRes;
}

function usage(stderr: (s: string) => void): void {
  stderr("Usage: setup-leak-check [<repo-dir>]\n");
}

export function runLeakCheck(
  args: string[],
  io?: { stdout?: (s: string) => void; stderr?: (s: string) => void },
): number {
  const stdout = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io?.stderr ?? ((s: string) => process.stderr.write(s));

  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    usage(stderr);
    return 0;
  }

  if (args.length > 1) {
    usage(stderr);
    return 2;
  }

  const repoRoot = resolveGitRepoRoot(args[0]);
  if (!repoRoot) {
    stderr("ERROR: must run inside a git repository\n");
    return 2;
  }

  const lsRes = runGit(["-C", repoRoot, "ls-files", "-z"]);
  if (lsRes.exitCode !== 0) {
    stderr("ERROR: git ls-files failed\n");
    return 2;
  }

  const files = lsRes.stdout.split("\0").filter((f) => f.length > 0);
  let leakFound = false;

  const secretFiles: string[] = [];
  const awsFiles: string[] = [];
  const bareAwsFiles: string[] = [];
  const ipFiles: string[] = [];
  const emailFiles: string[] = [];

  for (const file of files) {
    if (SELF_EXCLUDE.has(file)) {
      continue;
    }
    if (isForbiddenSecretPath(file)) {
      stdout(`${file}:0: forbidden tracked secret file\n`);
      leakFound = true;
      continue;
    }
    if (!isRegularFile(path.join(repoRoot, file))) {
      continue;
    }

    if (!SECRET_ALLOWLIST.has(file)) {
      secretFiles.push(file);
    }
    awsFiles.push(file);
    if (!BARE_AWS_ALLOWLIST.has(file)) {
      bareAwsFiles.push(file);
    }
    if (!EMAIL_ALLOWLIST.has(file)) {
      emailFiles.push(file);
    }
    if (!IP_ALLOWLIST.has(file)) {
      ipFiles.push(file);
    }
  }

  const lineCache = new Map<string, ReadLinesResult>();

  for (const file of secretFiles) {
    const res = readTextLines(repoRoot, file, lineCache);
    if (res.kind === "error") {
      stderr(`ERROR: cannot read ${file} while scanning tracked files\n`);
      return 2;
    }
    if (res.kind === "binary") continue;
    for (let idx = 0; idx < res.lines.length; idx++) {
      if (SECRET_REGEX.test(res.lines[idx]!)) {
        stdout(`${file}:${idx + 1}: forbidden secret pattern\n`);
        leakFound = true;
      }
    }
  }

  for (const file of awsFiles) {
    const res = readTextLines(repoRoot, file, lineCache);
    if (res.kind === "error") {
      stderr(`ERROR: cannot read ${file} while scanning tracked files\n`);
      return 2;
    }
    if (res.kind === "binary") continue;
    for (let idx = 0; idx < res.lines.length; idx++) {
      const line = res.lines[idx]!;
      if (!AWS_ACCOUNT_REGEX.test(line)) continue;
      const scrubbed = line.replace(AWS_PLACEHOLDER_SCRUB, "$1PLACEHOLDER$3");
      if (AWS_ACCOUNT_REGEX.test(scrubbed)) {
        stdout(`${file}:${idx + 1}: real AWS account ID in ARN or service URL\n`);
        leakFound = true;
      }
    }
  }

  for (const file of bareAwsFiles) {
    const res = readTextLines(repoRoot, file, lineCache);
    if (res.kind === "error") {
      stderr(`ERROR: cannot read ${file} while scanning tracked files\n`);
      return 2;
    }
    if (res.kind === "binary") continue;
    for (let idx = 0; idx < res.lines.length; idx++) {
      const line = res.lines[idx]!;
      if (!BARE_AWS_ACCOUNT_REGEX.test(line)) continue;
      const scrubbed = line
        .replace(BARE_AWS_PLACEHOLDER_SCRUB, "$1PLACEHOLDER$3")
        .replace(BARE_AWS_PLACEHOLDER_SCRUB, "$1PLACEHOLDER$3");
      if (BARE_AWS_ACCOUNT_REGEX.test(scrubbed)) {
        stdout(`${file}:${idx + 1}: bare AWS account ID\n`);
        leakFound = true;
      }
    }
  }

  for (const file of ipFiles) {
    const res = readTextLines(repoRoot, file, lineCache);
    if (res.kind === "error") {
      stderr(`ERROR: cannot read ${file} while scanning tracked files\n`);
      return 2;
    }
    if (res.kind === "binary") continue;
    for (let idx = 0; idx < res.lines.length; idx++) {
      if (PRIVATE_IP_REGEX.test(res.lines[idx]!)) {
        stdout(`${file}:${idx + 1}: private IPv4 address\n`);
        leakFound = true;
      }
    }
  }

  for (const file of emailFiles) {
    const res = readTextLines(repoRoot, file, lineCache);
    if (res.kind === "error") {
      stderr(`ERROR: cannot read ${file} while scanning tracked files\n`);
      return 2;
    }
    if (res.kind === "binary") continue;
    for (let idx = 0; idx < res.lines.length; idx++) {
      if (INTERNAL_EMAIL_REGEX.test(res.lines[idx]!)) {
        stdout(`${file}:${idx + 1}: internal colleague email/domain\n`);
        leakFound = true;
      }
    }
  }

  if (leakFound) {
    stderr("FAIL: secrets, internal data, or forbidden files found in tracked files\n");
    return 1;
  }

  stdout("OK: no leaks found\n");
  return 0;
}
