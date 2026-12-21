// Exact Python 3 `\s` / `str.strip()` code points (includes \x1c-\x1f, \x85; excludes \ufeff).
export const PY_WS =
  "[ \\t\\n\\r\\f\\v\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
export const PY_NON_WS =
  "[^ \\t\\n\\r\\f\\v\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
export const PY_WS_RUN = new RegExp(`${PY_WS}+`, "g");
const PY_WS_TRIM = new RegExp(`^${PY_WS}+|${PY_WS}+$`, "g");
const PY_LINE_SPLIT = /\r\n|\n|\r|\v|\f|\x1c|\x1d|\x1e|\x85|\u2028|\u2029/;

// ignoreBOM keeps a leading \ufeff just like Python's encoding="utf-8".
export const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function pyStrip(value: string): string {
  return value.replace(PY_WS_TRIM, "");
}

export function pySplitlines(value: string): string[] {
  if (value === "") return [];
  const parts = value.split(PY_LINE_SPLIT);
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pyTruthy(value: unknown): boolean {
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === 0 ||
    value === ""
  ) {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

export async function readStdinJson(): Promise<Record<string, unknown> | null> {
  try {
    const bytes = await Bun.stdin.bytes();
    const text = UTF8_STRICT.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function runCmd(cmd: string[], timeoutMs: number): string | null {
  try {
    const result = Bun.spawnSync(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    if (result.exitCode !== 0) return null;
    return UTF8_DECODER.decode(result.stdout);
  } catch {
    return null;
  }
}
