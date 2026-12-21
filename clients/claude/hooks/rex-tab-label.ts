import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import {
  isPlainObject,
  PY_NON_WS,
  PY_WS,
  pySplitlines,
  pyTruthy,
  readStdinJson,
  runCmd,
} from "./lib/hook";
import { cacheDir, lastAiTitle, readState, shortLabel, writeState } from "./lib/tab-label";

const REX_TIMEOUT_MS = 3000;
const STATE_DIR = cacheDir("rex");
const DEFAULT_LABELS = /^Window [0-9a-f]{8}\n?$/;
const ATTACH_CMD = new RegExp(
  `^${PY_WS}*(\\p{Nd}+)${PY_WS}+${PY_NON_WS}*claude${PY_WS}+attach${PY_WS}+(${PY_NON_WS}+)${PY_WS}*$`,
  "u",
);
const ENV_BLOCK = new RegExp(`(?:^|${PY_WS})REX_BLOCK=(${PY_NON_WS}+)`);

function codePointLen(value: string): number {
  return [...value].length;
}

function ps(args: string[]): string {
  return runCmd(["ps", ...args], REX_TIMEOUT_MS) ?? "";
}

function attachBlock(sessionId: unknown): string | null {
  if (typeof sessionId !== "string" || codePointLen(sessionId) < 8) {
    return null;
  }
  for (const line of pySplitlines(ps(["-axww", "-o", "pid=,command="]))) {
    const match = ATTACH_CMD.exec(line);
    if (!match) continue;
    const pid = match[1];
    const target = match[2];
    if (!pid || !target || codePointLen(target) < 8 || !sessionId.startsWith(target)) {
      continue;
    }
    const found = ENV_BLOCK.exec(ps(["eww", "-p", pid, "-o", "command="]));
    if (found?.[1]) return found[1];
  }
  return null;
}

function rexBin(): string | null {
  const binDir = process.env.REX_BIN_DIR;
  if (binDir) {
    const candidate = path.join(binDir, "rex");
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Fall through to PATH lookup.
    }
  }
  return Bun.which("rex");
}

function rex(args: string[], wantJson: true): unknown;
function rex(args: string[], wantJson: false): boolean;
function rex(args: string[], wantJson: boolean): unknown {
  const binary = rexBin();
  if (!binary) return wantJson ? null : false;
  const stdout = runCmd([binary, "--autostart=false", ...args], REX_TIMEOUT_MS);
  if (stdout === null) return wantJson ? null : false;
  if (!wantJson) return true;
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function statePath(blockId: string): string {
  return path.join(STATE_DIR, `${blockId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

function recordedLabel(blockId: string, windowId: string): string | null {
  const record = readState(statePath(blockId));
  if (!record || record.windowID !== windowId) return null;
  return typeof record.label === "string" ? record.label : null;
}

function recordLabel(blockId: string, windowId: string, label: string): void {
  writeState(STATE_DIR, statePath(blockId), { windowID: windowId, label });
}

function isUserLabel(current: string, recorded: string | null): boolean {
  if (current === "") return false;
  if (DEFAULT_LABELS.test(current)) return false;
  return !(recorded !== null && current === recorded);
}

async function main(): Promise<void> {
  const hookInput = await readStdinJson();
  if (!hookInput) return;
  if (pyTruthy(hookInput.agent_id)) return;
  if (process.env.HERDR_ENV === "1") return;

  const blockId = attachBlock(hookInput.session_id) || process.env.REX_BLOCK;
  if (!blockId) return;

  const label = shortLabel(lastAiTitle(hookInput.transcript_path));
  if (!label) return;

  const blockRes = rex(["block", "inspect", blockId, "--json"], true);
  const block = isPlainObject(blockRes) ? blockRes : {};
  const innerBlock = isPlainObject(block.block) ? block.block : {};
  const windowId = innerBlock.window_id;
  if (typeof windowId !== "string" || !windowId) return;

  const windowRes = rex(["window", "inspect", windowId, "--json"], true);
  const win = isPlainObject(windowRes) ? windowRes : {};
  const current = win.label;
  if (typeof current !== "string") return;

  if (current === label) {
    recordLabel(blockId, windowId, label);
    return;
  }
  if (isUserLabel(current, recordedLabel(blockId, windowId))) {
    return;
  }
  if (rex(["window", "rename", windowId, label], false)) {
    recordLabel(blockId, windowId, label);
  }
}

try {
  await main();
} catch {
  // Silence is the contract: never block Claude.
}
