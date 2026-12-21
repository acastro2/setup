import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isPlainObject, PY_WS_RUN, pyStrip, UTF8_DECODER } from "./hook";

export const MAX_WORDS = 3;
export const MAX_LABEL_CHARS = 30;
const SEPARATORS = /[^0-9a-zA-Z]+/;
const UNIVERSAL_NEWLINE = /\r\n|\n|\r/;

export function cacheDir(subdir: string): string {
  const home = process.env.HOME || homedir();
  return path.join(home, ".cache", subdir, "tab-label");
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function readState(filePath: string): Record<string, unknown> | null {
  try {
    const raw = UTF8_DECODER.decode(readFileSync(filePath));
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeState(
  stateDir: string,
  filePath: string,
  record: Record<string, string>,
): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(filePath, JSON.stringify(record), "utf8");
  } catch {
    // Silent failure: tab-label hooks never block Claude.
  }
}

export function lastAiTitle(transcriptPath: unknown): string | null {
  if (typeof transcriptPath !== "string" || !transcriptPath || !isRegularFile(transcriptPath)) {
    return null;
  }
  let raw: string;
  try {
    raw = UTF8_DECODER.decode(readFileSync(transcriptPath));
  } catch {
    return null;
  }
  let latest: string | null = null;
  for (const line of raw.split(UNIVERSAL_NEWLINE)) {
    if (!line.includes('"ai-title"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(entry) || entry.type !== "ai-title") continue;
    const value = entry.aiTitle;
    if (typeof value === "string" && pyStrip(value).length > 0) {
      latest = value;
    }
  }
  return latest;
}

export function normalise(value: string | null | undefined): string {
  return pyStrip((value ?? "").replace(PY_WS_RUN, " "));
}

export function shortLabel(title: string | null | undefined): string | null {
  const text = normalise(title);
  if (!text) return null;
  const ascii = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const words = ascii
    .split(SEPARATORS)
    .filter((word) => word.length > 0)
    .slice(0, MAX_WORDS);
  if (words.length === 0) return null;
  while (words.length > 1 && words.join("-").length > MAX_LABEL_CHARS) {
    words.pop();
  }
  return words.join("-").slice(0, MAX_LABEL_CHARS);
}
