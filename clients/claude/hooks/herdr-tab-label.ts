import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { isPlainObject, pyStrip, pyTruthy, readStdinJson, UTF8_DECODER } from "./lib/hook";
import {
  cacheDir,
  lastAiTitle,
  normalise,
  readState,
  shortLabel,
  writeState,
} from "./lib/tab-label";

const SOCKET_TIMEOUT_MS = 500;
const STATE_DIR = cacheDir("herdr");
const DEFAULT_LABELS = /^\p{Nd}+\n?$/u;

const paneId = process.env.HERDR_PANE_ID;
const socketPath = process.env.HERDR_SOCKET_PATH;

function rpc(
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (!socketPath) return Promise.resolve(null);
  const request = {
    id: `herdr:claude-tab-label:${process.pid}:${method}`,
    method,
    params,
  };
  return new Promise((resolve) => {
    let settled = false;
    let client: Socket | undefined;
    const chunks: Buffer[] = [];
    const finish = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client?.destroy();
      resolve(value);
    };
    const parseBuffer = (): Record<string, unknown> | null => {
      try {
        const text = pyStrip(UTF8_DECODER.decode(Buffer.concat(chunks)));
        const parsed: unknown = JSON.parse(text);
        return isPlainObject(parsed) ? parsed : null;
      } catch {
        return null;
      }
    };
    const timer = setTimeout(() => finish(null), SOCKET_TIMEOUT_MS);
    try {
      client = createConnection({ path: socketPath });
    } catch {
      finish(null);
      return;
    }
    client.on("connect", () => {
      try {
        client?.write(`${JSON.stringify(request)}\n`);
      } catch {
        finish(null);
      }
    });
    client.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        finish(parseBuffer());
      }
    });
    client.on("end", () => finish(parseBuffer()));
    client.on("error", () => finish(null));
    client.on("close", () => finish(null));
  });
}

function statePath(id: string): string {
  return path.join(STATE_DIR, `${id.replaceAll(":", "_")}.json`);
}

function recordedLabel(id: string, tabId: string): string | null {
  const record = readState(statePath(id));
  if (!record || record.tabID !== tabId) return null;
  return typeof record.label === "string" ? record.label : null;
}

function recordLabel(id: string, tabId: string, label: string): void {
  writeState(STATE_DIR, statePath(id), { tabID: tabId, label });
}

function isUserLabel(current: string, recorded: string | null, title: string): boolean {
  if (current === "") return false;
  if (DEFAULT_LABELS.test(current)) return false;
  if (recorded !== null && current === recorded) return false;
  // Labels from an older build carried the raw title; let those heal.
  return current !== normalise(title);
}

async function main(): Promise<void> {
  const hookInput = await readStdinJson();
  if (!hookInput) return;
  if (pyTruthy(hookInput.agent_id)) return;
  if (process.env.HERDR_ENV !== "1" || !paneId || !socketPath) return;

  const title = lastAiTitle(hookInput.transcript_path);
  const label = title ? shortLabel(title) : null;
  if (!label || !title) return;

  const paneRes = await rpc("pane.get", { pane_id: paneId });
  const paneResult = paneRes && isPlainObject(paneRes.result) ? paneRes.result : {};
  const pane = isPlainObject(paneResult.pane) ? paneResult.pane : {};
  const tabId = pane.tab_id;
  if (typeof tabId !== "string" || !tabId) return;

  const tabRes = await rpc("tab.get", { tab_id: tabId });
  const tabResult = tabRes && isPlainObject(tabRes.result) ? tabRes.result : {};
  const tab = isPlainObject(tabResult.tab) ? tabResult.tab : {};
  const current = tab.label;
  if (typeof current !== "string") return;

  if (current === label) return;
  if (isUserLabel(current, recordedLabel(paneId, tabId), title)) return;

  const renamed = await rpc("tab.rename", { tab_id: tabId, label });
  const renamedResult = renamed && isPlainObject(renamed.result) ? renamed.result : {};
  if (pyTruthy(renamedResult.tab)) {
    recordLabel(paneId, tabId, label);
  }
}

try {
  await main();
} catch {
  // Silence is the contract: never block Claude.
}
