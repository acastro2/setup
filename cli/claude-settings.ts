import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { isExecutableFile, isPidAlive, isRegularFile } from "./common";

interface HookMigration {
  name: string;
  oldCommand: string;
  newCommand: string;
  kind: "bun-hook" | "setup-bin";
}

const HOOK_MIGRATIONS: readonly HookMigration[] = [
  {
    name: "mermaid-render-guard",
    oldCommand: "python3 ~/.claude/hooks/mermaid-render-guard.py",
    newCommand: 'bash "$HOME/.claude/hooks/run" mermaid-render-guard',
    kind: "bun-hook",
  },
  {
    name: "herdr-tab-label",
    oldCommand: 'python3 "$HOME/.claude/hooks/herdr-tab-label.py"',
    newCommand: 'bash "$HOME/.claude/hooks/run" herdr-tab-label',
    kind: "bun-hook",
  },
  {
    name: "rex-tab-label",
    oldCommand: 'python3 "$HOME/.claude/hooks/rex-tab-label.py"',
    newCommand: 'bash "$HOME/.claude/hooks/run" rex-tab-label',
    kind: "bun-hook",
  },
  {
    name: "statusline",
    oldCommand: 'python3 "$HOME/.claude/hooks/statusline.py"',
    newCommand: 'bash "$HOME/.claude/hooks/run" statusline',
    kind: "bun-hook",
  },
  {
    name: "sync-agents-skills",
    oldCommand: 'bash "$HOME/.claude/hooks/sync-agents-skills.sh"',
    newCommand:
      'S="$HOME/.local/share/setup/bin"; ( "$S/setup-sync"; "$S/setup-apply" ) </dev/null >/dev/null 2>&1 &',
    kind: "setup-bin",
  },
];

type PathSegment = string | number;

interface CommandReplacement {
  start: number;
  end: number;
  path: PathSegment[];
  pathKey: string;
  hookName: string;
  oldCommand: string;
  newCommand: string;
}

export interface MigrateClaudeSettingsOptions {
  homeDir: string;
  repoDir: string;
  dryRun: boolean;
  logChange: (msg: string) => void;
  logWarn: (msg: string) => void;
  /** Test seam for deterministic TOCTOU verification between read and rename. */
  beforeRename?: () => void;
}

function pathKey(segments: readonly PathSegment[]): string {
  return JSON.stringify(segments);
}

function formatUtcStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

function sleepMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function eligibleMigrations(homeDir: string, repoDir: string): Map<string, HookMigration> {
  const eligible = new Map<string, HookMigration>();

  const repoHooksDir = path.join(repoDir, "clients/claude/hooks");
  const homeHooksDir = path.join(homeDir, ".claude/hooks");
  let hooksLinked = false;
  try {
    hooksLinked = realpathSync(homeHooksDir) === realpathSync(repoHooksDir);
  } catch {
    hooksLinked = false;
  }
  const hasRunner = hooksLinked && isRegularFile(path.join(repoHooksDir, "run"));

  const setupBinDir = path.join(homeDir, ".local/share/setup/bin");
  const hasSetupBins =
    isExecutableFile(path.join(setupBinDir, "setup-sync")) &&
    isExecutableFile(path.join(setupBinDir, "setup-apply"));

  for (const m of HOOK_MIGRATIONS) {
    if (m.kind === "bun-hook") {
      if (hasRunner && isRegularFile(path.join(repoHooksDir, `${m.name}.ts`))) {
        eligible.set(m.oldCommand, m);
      }
    } else if (m.kind === "setup-bin") {
      if (hasSetupBins) {
        eligible.set(m.oldCommand, m);
      }
    }
  }
  return eligible;
}

/**
 * Exact RFC 8259 JSON scanner that locates string value spans at Claude hook
 * and statusLine command paths without reformatting any other bytes.
 */
class JsonCommandScanner {
  private pos = 0;
  readonly replacements: CommandReplacement[] = [];

  constructor(
    private readonly src: string,
    private readonly eligible: Map<string, HookMigration>,
  ) {}

  scanRoot(): void {
    this.skipWs();
    if (this.src[this.pos] !== "{") {
      throw new Error("Root JSON value is not an object");
    }
    this.pos += 1;
    this.skipWs();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return;
    }
    while (true) {
      this.skipWs();
      const key = this.readString().value;
      this.expectChar(":");
      this.skipWs();
      if (key === "statusLine" && this.src[this.pos] === "{") {
        this.scanCommandObject(["statusLine"]);
      } else if (key === "hooks" && this.src[this.pos] === "{") {
        this.scanHooksMap();
      } else {
        this.skipValue();
      }
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in root object at ${this.pos}`);
    }
  }

  private scanHooksMap(): void {
    this.expectChar("{");
    this.skipWs();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return;
    }
    while (true) {
      this.skipWs();
      const eventName = this.readString().value;
      this.expectChar(":");
      this.skipWs();
      if (this.src[this.pos] === "[") {
        this.scanMatcherArray(["hooks", eventName]);
      } else {
        this.skipValue();
      }
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in hooks object at ${this.pos}`);
    }
  }

  private scanMatcherArray(basePath: PathSegment[]): void {
    this.expectChar("[");
    this.skipWs();
    if (this.src[this.pos] === "]") {
      this.pos += 1;
      return;
    }
    let idx = 0;
    while (true) {
      this.skipWs();
      if (this.src[this.pos] === "{") {
        this.scanMatcherEntry([...basePath, idx]);
      } else {
        this.skipValue();
      }
      idx += 1;
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "]") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in hooks array at ${this.pos}`);
    }
  }

  private scanMatcherEntry(basePath: PathSegment[]): void {
    this.expectChar("{");
    this.skipWs();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return;
    }
    while (true) {
      this.skipWs();
      const key = this.readString().value;
      this.expectChar(":");
      this.skipWs();
      if (key === "command" && this.src[this.pos] === '"') {
        const str = this.readString();
        this.maybeRecord([...basePath, "command"], str);
      } else if (key === "hooks" && this.src[this.pos] === "[") {
        this.scanHookEntriesArray([...basePath, "hooks"]);
      } else {
        this.skipValue();
      }
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in matcher entry at ${this.pos}`);
    }
  }

  private scanHookEntriesArray(basePath: PathSegment[]): void {
    this.expectChar("[");
    this.skipWs();
    if (this.src[this.pos] === "]") {
      this.pos += 1;
      return;
    }
    let idx = 0;
    while (true) {
      this.skipWs();
      if (this.src[this.pos] === "{") {
        this.scanCommandObject([...basePath, idx]);
      } else {
        this.skipValue();
      }
      idx += 1;
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "]") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in hook entries array at ${this.pos}`);
    }
  }

  private scanCommandObject(basePath: PathSegment[]): void {
    this.expectChar("{");
    this.skipWs();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return;
    }
    while (true) {
      this.skipWs();
      const key = this.readString().value;
      this.expectChar(":");
      this.skipWs();
      if (key === "command" && this.src[this.pos] === '"') {
        const str = this.readString();
        this.maybeRecord([...basePath, "command"], str);
      } else {
        this.skipValue();
      }
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return;
      }
      throw new Error(`Unexpected char in command object at ${this.pos}`);
    }
  }

  private maybeRecord(
    segments: PathSegment[],
    str: { start: number; end: number; value: string },
  ): void {
    const migration = this.eligible.get(str.value);
    if (!migration) return;
    this.replacements.push({
      start: str.start,
      end: str.end,
      path: segments,
      pathKey: pathKey(segments),
      hookName: migration.name,
      oldCommand: migration.oldCommand,
      newCommand: migration.newCommand,
    });
  }

  private skipWs(): void {
    while (this.pos < this.src.length) {
      const c = this.src.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private expectChar(expected: string): void {
    this.skipWs();
    if (this.src[this.pos] !== expected) {
      throw new Error(`Expected '${expected}' at ${this.pos}`);
    }
    this.pos += 1;
  }

  private readString(): { start: number; end: number; value: string } {
    this.skipWs();
    const start = this.pos;
    if (this.src[this.pos] !== '"') {
      throw new Error(`Expected string at ${this.pos}`);
    }
    this.pos += 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (ch === '"') {
        this.pos += 1;
        const raw = this.src.slice(start, this.pos);
        return { start, end: this.pos, value: JSON.parse(raw) as string };
      }
      this.pos += 1;
    }
    throw new Error(`Unterminated string starting at ${start}`);
  }

  private skipValue(): void {
    this.skipWs();
    const ch = this.src[this.pos];
    if (ch === '"') {
      this.readString();
      return;
    }
    if (ch === "{") {
      this.pos += 1;
      this.skipWs();
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        return;
      }
      while (true) {
        this.skipWs();
        this.readString();
        this.expectChar(":");
        this.skipValue();
        this.skipWs();
        const next = this.src[this.pos];
        if (next === ",") {
          this.pos += 1;
          continue;
        }
        if (next === "}") {
          this.pos += 1;
          return;
        }
        throw new Error(`Unexpected char in object at ${this.pos}`);
      }
    }
    if (ch === "[") {
      this.pos += 1;
      this.skipWs();
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return;
      }
      while (true) {
        this.skipValue();
        this.skipWs();
        const next = this.src[this.pos];
        if (next === ",") {
          this.pos += 1;
          continue;
        }
        if (next === "]") {
          this.pos += 1;
          return;
        }
        throw new Error(`Unexpected char in array at ${this.pos}`);
      }
    }
    if (this.src.startsWith("true", this.pos)) {
      this.pos += 4;
      return;
    }
    if (this.src.startsWith("false", this.pos)) {
      this.pos += 5;
      return;
    }
    if (this.src.startsWith("null", this.pos)) {
      this.pos += 4;
      return;
    }
    // Number
    const numStart = this.pos;
    if (this.src[this.pos] === "-") this.pos += 1;
    while (this.pos < this.src.length && /[0-9.eE+-]/.test(this.src[this.pos]!)) {
      this.pos += 1;
    }
    if (this.pos === numStart) {
      throw new Error(`Unexpected token at ${this.pos}`);
    }
  }
}

function applyReplacements(src: string, replacements: readonly CommandReplacement[]): string {
  const sorted = [...replacements].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const rep of sorted) {
    if (rep.start < cursor) {
      throw new Error("Overlapping replacement spans");
    }
    out += src.slice(cursor, rep.start);
    out += JSON.stringify(rep.newCommand);
    cursor = rep.end;
  }
  out += src.slice(cursor);
  return out;
}

function verifyOnlyExpectedDiffs(
  oldVal: unknown,
  newVal: unknown,
  replacements: readonly CommandReplacement[],
): boolean {
  const expectedByPath = new Map<string, CommandReplacement>();
  for (const rep of replacements) {
    if (expectedByPath.has(rep.pathKey)) {
      // Duplicate JSON key at a target path would make structural verification ambiguous.
      return false;
    }
    expectedByPath.set(rep.pathKey, rep);
  }
  const seen = new Set<string>();

  const compare = (a: unknown, b: unknown, segments: PathSegment[]): boolean => {
    if (Object.is(a, b)) return true;

    if (typeof a === "string" && typeof b === "string") {
      const key = pathKey(segments);
      const expected = expectedByPath.get(key);
      if (!expected) return false;
      if (a !== expected.oldCommand || b !== expected.newCommand) return false;
      seen.add(key);
      return true;
    }

    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!compare(a[i], b[i], [...segments, i])) return false;
      }
      return true;
    }

    if (
      a !== null &&
      b !== null &&
      typeof a === "object" &&
      typeof b === "object" &&
      !Array.isArray(a) &&
      !Array.isArray(b)
    ) {
      const keysA = Object.keys(a as Record<string, unknown>);
      const keysB = Object.keys(b as Record<string, unknown>);
      if (keysA.length !== keysB.length) return false;
      for (let i = 0; i < keysA.length; i += 1) {
        if (keysA[i] !== keysB[i]) return false;
        const k = keysA[i]!;
        if (
          !compare(
            (a as Record<string, unknown>)[k],
            (b as Record<string, unknown>)[k],
            [...segments, k],
          )
        ) {
          return false;
        }
      }
      return true;
    }

    return false;
  };

  if (!compare(oldVal, newVal, [])) return false;
  return seen.size === expectedByPath.size;
}

type ReadSettingsResult =
  | { kind: "missing" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; buf: Buffer; text: string; parsed: Record<string, unknown>; stat: Stats };

function readRegularSettingsFile(settingsPath: string): ReadSettingsResult {
  let lstat: Stats;
  try {
    lstat = lstatSync(settingsPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "error", reason: `cannot inspect ${settingsPath} (${code ?? "error"})` };
  }

  if (lstat.isSymbolicLink()) {
    return { kind: "error", reason: `${settingsPath} is a symlink; leaving untouched` };
  }
  if (!lstat.isFile()) {
    return { kind: "error", reason: `${settingsPath} is not a regular file; leaving untouched` };
  }

  let fd: number;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(settingsPath, flags);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { kind: "error", reason: `cannot read ${settingsPath} (${code ?? "error"})` };
  }

  let st: Stats;
  let buf: Buffer;
  try {
    st = fstatSync(fd);
    if (!st.isFile()) {
      return { kind: "error", reason: `${settingsPath} is not a regular file; leaving untouched` };
    }
    buf = readFileSync(fd);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { kind: "error", reason: `cannot read ${settingsPath} (${code ?? "error"})` };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }

  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) {
    return { kind: "error", reason: `${settingsPath} contains invalid UTF-8; leaving untouched` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "error", reason: `${settingsPath} is not valid JSON; leaving untouched` };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "error", reason: `${settingsPath} root is not a JSON object; leaving untouched` };
  }

  return { kind: "ok", buf, text, parsed: parsed as Record<string, unknown>, stat: st };
}

function isFileUnchanged(settingsPath: string, initialStat: Stats, initialBuf: Buffer): boolean {
  let currentLstat: Stats;
  try {
    currentLstat = lstatSync(settingsPath);
  } catch {
    return false;
  }
  if (currentLstat.isSymbolicLink() || !currentLstat.isFile()) {
    return false;
  }
  if (
    currentLstat.dev !== initialStat.dev ||
    currentLstat.ino !== initialStat.ino ||
    currentLstat.size !== initialStat.size ||
    currentLstat.mtimeMs !== initialStat.mtimeMs ||
    currentLstat.ctimeMs !== initialStat.ctimeMs
  ) {
    return false;
  }
  try {
    const currentBuf = readFileSync(settingsPath);
    return currentBuf.equals(initialBuf);
  } catch {
    return false;
  }
}

function writeFileExclusiveWithMode(filePath: string, data: Buffer, mode: number): void {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  const fd = openSync(filePath, flags, mode);
  try {
    fchmodSync(fd, mode);
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function writeBackupFile(dir: string, data: Buffer, mode: number): string {
  const stamp = formatUtcStamp(new Date());
  const baseName = `settings.json.setup-bak-${stamp}`;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = path.join(dir, suffix === 0 ? baseName : `${baseName}-${suffix}`);
    try {
      writeFileExclusiveWithMode(candidate, data, mode);
      return candidate;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error("Could not allocate unique backup filename");
}

function acquireSettingsLock(lockDir: string): { ok: true } | { ok: false; reason: string } {
  const deadline = Date.now() + 5000;
  const pidFile = path.join(lockDir, "pid");

  while (true) {
    try {
      mkdirSync(lockDir);
      writeFileSync(pidFile, `${process.pid}\n`, "utf8");
      return { ok: true };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return { ok: false, reason: `cannot create lock in ${path.dirname(lockDir)} (${code ?? "error"})` };
      }
    }

    // Check if the lock holder is stale.
    try {
      const pidText = readFileSync(pidFile, "utf8").trim();
      if (/^[0-9]+$/.test(pidText) && !isPidAlive(Number(pidText))) {
        try {
          unlinkSync(pidFile);
        } catch {
          // Ignore race.
        }
        try {
          rmdirSync(lockDir);
        } catch {
          // Ignore race.
        }
        continue;
      }
    } catch {
      // Lock holder may not have written pid file yet; only treat as stale if old.
      try {
        const st = lstatSync(lockDir);
        if (Date.now() - st.mtimeMs > 5000) {
          rmdirSync(lockDir);
          continue;
        }
      } catch {
        // Lock disappeared; retry immediately.
        continue;
      }
    }

    if (Date.now() >= deadline) {
      return { ok: false, reason: `timed out waiting for lock on ${lockDir}` };
    }
    sleepMs(15);
  }
}

function releaseSettingsLock(lockDir: string): void {
  try {
    unlinkSync(path.join(lockDir, "pid"));
  } catch {
    // Ignore missing pid file.
  }
  try {
    rmdirSync(lockDir);
  } catch {
    // Ignore cleanup errors.
  }
}

function planReplacements(
  text: string,
  parsed: Record<string, unknown>,
  eligible: Map<string, HookMigration>,
):
  | { kind: "none" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; replacements: CommandReplacement[]; updatedBuf: Buffer } {
  let replacements: CommandReplacement[];
  try {
    const scanner = new JsonCommandScanner(text, eligible);
    scanner.scanRoot();
    replacements = scanner.replacements;
  } catch {
    return { kind: "error", reason: "failed to scan Claude settings.json; leaving untouched" };
  }

  if (replacements.length === 0) {
    return { kind: "none" };
  }

  let updatedText: string;
  try {
    updatedText = applyReplacements(text, replacements);
  } catch {
    return { kind: "error", reason: "failed to apply Claude settings.json replacements; leaving untouched" };
  }

  let updatedParsed: unknown;
  try {
    updatedParsed = JSON.parse(updatedText);
  } catch {
    return {
      kind: "error",
      reason: "migrated Claude settings.json failed JSON parse verification; leaving untouched",
    };
  }

  if (!verifyOnlyExpectedDiffs(parsed, updatedParsed, replacements)) {
    return {
      kind: "error",
      reason: "migrated Claude settings.json differed outside target commands; leaving untouched",
    };
  }

  return { kind: "ok", replacements, updatedBuf: Buffer.from(updatedText, "utf8") };
}

export function migrateClaudeSettings(opts: MigrateClaudeSettingsOptions): void {
  const settingsPath = path.join(opts.homeDir, ".claude/settings.json");

  try {
    const initial = readRegularSettingsFile(settingsPath);
    if (initial.kind === "missing") return;
    if (initial.kind === "error") {
      opts.logWarn(initial.reason);
      return;
    }

    const eligible = eligibleMigrations(opts.homeDir, opts.repoDir);
    if (eligible.size === 0) return;

    const firstPlan = planReplacements(initial.text, initial.parsed, eligible);
    if (firstPlan.kind === "none") return;
    if (firstPlan.kind === "error") {
      opts.logWarn(firstPlan.reason);
      return;
    }

    if (opts.dryRun) {
      for (const rep of firstPlan.replacements) {
        opts.logChange(`MIGRATE: claude settings hook ${rep.hookName}`);
      }
      return;
    }

    const dir = path.dirname(settingsPath);
    const lockDir = path.join(dir, ".settings.json.setup-lock");
    const lockRes = acquireSettingsLock(lockDir);
    if (!lockRes.ok) {
      opts.logWarn(`cannot update ${settingsPath}: ${lockRes.reason}`);
      return;
    }

    let tmpPath = "";
    let backupPath = "";
    try {
      // Re-read inside the lock so concurrent runs see the latest state.
      const locked = readRegularSettingsFile(settingsPath);
      if (locked.kind === "missing") return;
      if (locked.kind === "error") {
        opts.logWarn(locked.reason);
        return;
      }

      const plan = planReplacements(locked.text, locked.parsed, eligible);
      if (plan.kind === "none") return;
      if (plan.kind === "error") {
        opts.logWarn(plan.reason);
        return;
      }

      const mode = locked.stat.mode & 0o777;
      if (!isFileUnchanged(settingsPath, locked.stat, locked.buf)) {
        opts.logWarn(`${settingsPath} changed during migration; leaving untouched`);
        return;
      }

      backupPath = writeBackupFile(dir, locked.buf, mode);
      tmpPath = path.join(
        dir,
        `.settings.json.setup-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      writeFileExclusiveWithMode(tmpPath, plan.updatedBuf, mode);

      if (opts.beforeRename) {
        opts.beforeRename();
      }

      if (!isFileUnchanged(settingsPath, locked.stat, locked.buf)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup errors.
        }
        tmpPath = "";
        try {
          unlinkSync(backupPath);
        } catch {
          // Ignore cleanup errors.
        }
        backupPath = "";
        opts.logWarn(`${settingsPath} changed between read and rename; leaving untouched`);
        return;
      }

      renameSync(tmpPath, settingsPath);
      tmpPath = "";

      for (const rep of plan.replacements) {
        opts.logChange(`MIGRATE: claude settings hook ${rep.hookName}`);
      }
    } catch (err: unknown) {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      opts.logWarn(`cannot write ${settingsPath} (${code ?? "error"}); leaving untouched`);
    } finally {
      releaseSettingsLock(lockDir);
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    opts.logWarn(`cannot migrate ${settingsPath} (${code ?? "error"}); leaving untouched`);
  }
}
