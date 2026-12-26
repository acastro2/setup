// Agent-config audit for clients/ and profiles/: hidden Unicode and unpinned MCP runners.
// Fails only on findings not listed in scripts/config-audit-baseline.txt.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { defaultRepoRoot, runGit } from "./common";

const root = process.argv[2] ? path.resolve(process.argv[2]) : defaultRepoRoot();
const baselinePath = process.env.CONFIG_AUDIT_BASELINE ?? path.join(root, "scripts", "config-audit-baseline.txt");
const MCP_FILES = new Set(["clients/opencode/opencode.jsonc", "profiles/work/opencode.jsonc"]);

const LS_FAILURE = runGit(["-C", root, "ls-files", "-z", "--", "clients", "profiles"]);
if (LS_FAILURE.exitCode !== 0) {
  process.stderr.write(`config-audit: git ls-files failed in ${root}\n`);
  process.exit(1);
}
const files = LS_FAILURE.stdout.split("\0").filter((f) => f.length > 0);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isHiddenCodePoint(cp: number, index: number): boolean {
  if (cp >= 0x202a && cp <= 0x202e) return true;
  if (cp >= 0x2066 && cp <= 0x2069) return true;
  if (cp === 0x200b || cp === 0x2060) return true;
  if (cp >= 0xe0000 && cp <= 0xe007f) return true;
  if (cp === 0xfeff && index !== 0) return true;
  return false;
}

function formatCodePoint(cp: number): string {
  return `U+${cp.toString(16).toUpperCase()}`;
}

function stripTrailingCommas(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') {
      const start = i;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += src.slice(start, i);
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      if (src[j] === "}" || src[j] === "]") {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function stripJsonc(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') {
      const start = i;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += src.slice(start, i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return stripTrailingCommas(out);
}

function detectRunner(cmd: string[]): { runner: string; args: string[] } | null {
  const exe = path.posix.basename(cmd[0]!);
  if (exe === "npx") return { runner: "npx", args: cmd.slice(1) };
  if (exe === "bunx") return { runner: "bunx", args: cmd.slice(1) };
  if (exe === "uvx") return { runner: "uvx", args: cmd.slice(1) };
  if (exe === "pnpm" && cmd[1] === "dlx") return { runner: "pnpm dlx", args: cmd.slice(2) };
  if (exe === "bun" && cmd[1] === "x") return { runner: "bun x", args: cmd.slice(2) };
  return null;
}

function extractPackage(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-p" || arg === "--package" || arg === "--from") {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith("--package=")) {
      return arg.slice("--package=".length);
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

function isLocalOrUrl(spec: string): boolean {
  return ["./", "../", "/", "file:", "git+", "http://", "https://"].some((p) => spec.startsWith(p));
}

const JS_PINNED = /@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UVX_PINNED = /==\d+\.\d+\.\d+$/;

function collectMcpEntries(parsed: unknown): Array<[string, unknown]> {
  if (typeof parsed !== "object" || parsed === null) return [];
  const mcp = (parsed as { mcp?: unknown }).mcp;
  if (typeof mcp !== "object" || mcp === null) return [];
  const entries: Array<[string, unknown]> = [];
  const servers = (mcp as { servers?: unknown }).servers;
  if (typeof servers === "object" && servers !== null) {
    for (const [name, entry] of Object.entries(servers)) entries.push([name, entry]);
  }
  for (const [name, entry] of Object.entries(mcp)) {
    if (name === "servers") continue;
    entries.push([name, entry]);
  }
  return entries;
}

const findings = new Set<string>();
const parseErrors: string[] = [];

for (const rel of files) {
  let buf: Buffer;
  try {
    buf = readFileSync(path.join(root, rel));
  } catch {
    continue;
  }

  let text: string;
  try {
    text = utf8.decode(buf);
  } catch {
    continue;
  }

  const flagged = new Set<number>();
  let index = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isHiddenCodePoint(cp, index)) flagged.add(cp);
    index += ch.length;
  }
  if (flagged.size > 0) {
    const detail = [...flagged].sort((a, b) => a - b).map(formatCodePoint).join(",");
    findings.add(`CRITICAL\tHIDDEN_UNICODE\t${rel}\t${detail}`);
  }

  if (!MCP_FILES.has(rel)) continue;
  let parsed: unknown;
  try {
    const json = text.startsWith("\uFEFF") ? text.slice(1) : text;
    parsed = JSON.parse(stripJsonc(json));
  } catch (err) {
    parseErrors.push(`config-audit: failed to parse ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    continue;
  }
  for (const [server, entry] of collectMcpEntries(parsed)) {
    if (typeof entry !== "object" || entry === null) continue;
    const command = (entry as { command?: unknown }).command;
    if (!Array.isArray(command) || command.length === 0) continue;
    if (!command.every((token): token is string => typeof token === "string")) continue;
    const runner = detectRunner(command);
    if (!runner) continue;
    const pkg = extractPackage(runner.args);
    if (!pkg || isLocalOrUrl(pkg)) continue;
    const pattern = runner.runner === "uvx" ? UVX_PINNED : JS_PINNED;
    if (pattern.test(pkg)) continue;
    findings.add(`HIGH\tMCP_UNPINNED\t${rel}\t${server}: ${runner.runner} ${pkg}`);
  }
}

let baseline = new Set<string>();
if (existsSync(baselinePath)) {
  baseline = new Set(
    readFileSync(baselinePath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#")),
  );
}

const allKeys = [...findings].sort();
const newKeys = allKeys.filter((k) => !baseline.has(k));
const baselined = allKeys.length - newKeys.length;
process.stdout.write(
  `config-audit: scanned ${files.length} files, ${allKeys.length} findings (${baselined} baselined, ${newKeys.length} new)\n`,
);
if (newKeys.length > 0) {
  process.stderr.write("FAIL: new config audit findings detected:\n");
  for (const key of newKeys) process.stderr.write(`  ${key}\n`);
}
for (const err of parseErrors) process.stderr.write(`${err}\n`);
if (newKeys.length > 0 || parseErrors.length > 0) process.exit(1);
