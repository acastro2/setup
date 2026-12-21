// Local OpenCode CLI plugin.
//
// Renames this pane's Rex tab (a Rex "window") to the title of the session the
// pane shows, so the Rex sidebar says what each agent pane is working on.
//
// Loaded from cli.json ("plugins": ["./rex-opencode-tab-label"]).
// It runs in the TUI process, the only place where REX_BLOCK belongs to this
// pane. The shared OpenCode server must not own this: its environment does not
// identify the pane.
//
// Ownership: a label the user typed is never overwritten. A tab is claimed only
// while its label is a Rex default ("Window 1a2b3c4d"), empty, or the exact
// label this plugin wrote last, which it records per pane under
// ~/.cache/rex/tab-label/. Once a tab looks user-owned the plugin leaves it
// alone for the rest of the process.
//
// Uses the rex CLI (the supported interface). It polls the session title in
// process every second and spawns rex only when the label it wants changes.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POLL_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_WORDS = 3;
const MAX_LABEL_CHARS = 30;
const FALLBACK_TITLE_TTL_MS = 30_000;
const RETRY_BACKOFF_MS = 30_000;
const DEFAULT_LABEL = /^Window [0-9a-f]{8}$/;

const BLOCK_ID = process.env.REX_BLOCK;
const REX_BIN = process.env.REX_BIN_DIR
  ? path.join(process.env.REX_BIN_DIR, "rex")
  : "rex";
const STATE_FILE = BLOCK_ID
  ? path.join(
      os.homedir(),
      ".cache",
      "rex",
      "tab-label",
      `${BLOCK_ID.replace(/[^A-Za-z0-9_-]/g, "_")}.json`,
    )
  : undefined;

interface RexInspectResult {
  block?: {
    window_id?: string;
  };
  label?: string;
}

interface RexRoute {
  type?: string;
  sessionID?: string;
}

interface RexSessionResponse {
  data?: {
    title?: string;
  };
  title?: string;
}

interface RexPluginApi {
  ui?: {
    router?: {
      current?: () => RexRoute | undefined;
    };
  };
  data: {
    session: {
      root?: (sessionID: string) => string | undefined;
      get?: (sessionID: string) => { title?: string } | undefined;
    };
  };
  client: {
    session: {
      get: (
        input: { sessionID: string },
        options?: { throwOnError?: boolean },
      ) => Promise<RexSessionResponse | undefined>;
    };
  };
  lifecycle?: {
    onDispose?: (dispose: () => void) => void;
  };
}

function rex(args: string[], options: { json: false }): Promise<boolean | undefined>;
function rex(args: string[], options?: { json?: true }): Promise<RexInspectResult | undefined>;
function rex(
  args: string[],
  { json = true }: { json?: boolean } = {},
): Promise<RexInspectResult | boolean | undefined> {
  return new Promise((resolve) => {
    let bin = REX_BIN;
    if (bin !== "rex" && !fs.existsSync(bin)) bin = "rex";
    execFile(
      bin,
      ["--autostart=false", ...args],
      { timeout: REQUEST_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(undefined);
        if (!json) return resolve(true);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}

// Tab bars are narrow, so a label is the first three words of the title, lower
// case and hyphen separated: "Environment visibility check" becomes
// "environment-visibility-check".
function normaliseTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

// A leading emoji (from agents/title.md) stays in front: "🔧 Fix flaky CI"
// becomes "🔧 fix-flaky-ci", so tabs are easy to spot by picture.
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*/u;

function shortLabel(value: unknown): string | undefined {
  const title = normaliseTitle(value);
  const emoji = title.match(LEADING_EMOJI)?.[1];
  const words = shortWords(emoji ? title.slice(title.match(LEADING_EMOJI)![0].length) : title);
  if (!words) return emoji;
  return emoji ? `${emoji} ${words}` : words;
}

function shortWords(value: string): string | undefined {
  const words = value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  if (!words.length) return undefined;

  while (words.length > 1 && words.join("-").length > MAX_LABEL_CHARS) {
    words.pop();
  }
  const label = words.join("-");
  return label.length > MAX_LABEL_CHARS ? label.slice(0, MAX_LABEL_CHARS) : label;
}

function recordedLabel(windowID: string): string | undefined {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE!, "utf8"));
    return state?.windowID === windowID && typeof state.label === "string"
      ? state.label
      : undefined;
  } catch {
    return undefined;
  }
}

function recordLabel(windowID: string, label: string): void {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE!), { recursive: true });
    fs.writeFileSync(STATE_FILE!, JSON.stringify({ windowID, label }));
  } catch {}
}

function ownedByUser(currentLabel: string, windowID: string): boolean {
  if (currentLabel === "") return false;
  if (DEFAULT_LABEL.test(currentLabel)) return false;
  return currentLabel !== recordedLabel(windowID);
}

export default {
  id: "rex.opencode.tab-label",
  setup(api: RexPluginApi): (() => void) | undefined {
    if (!BLOCK_ID || process.env.HERDR_ENV === "1") return;

    let disposed = false;
    let running = false;
    let lastRouteID: string | undefined;
    let appliedLabel: string | undefined;
    let retryAt = 0;
    let fallbackCache: { sessionID: string; title: string | undefined; at: number } | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const yieldedWindows = new Set<string>();

    function dispose(): void {
      disposed = true;
      clearInterval(timer);
    }

    function selection(): { routeID: string; sessionID: string } | undefined {
      const route = api.ui?.router?.current?.();
      if (!route || route.type !== "session" || typeof route.sessionID !== "string") {
        return undefined;
      }
      return {
        routeID: route.sessionID,
        sessionID: api.data.session.root?.(route.sessionID) ?? route.sessionID,
      };
    }

    async function title(sessionID: string): Promise<string | undefined> {
      const cached = api.data.session.get?.(sessionID);
      if (cached?.title) return cached.title;

      if (
        !fallbackCache ||
        fallbackCache.sessionID !== sessionID ||
        Date.now() - fallbackCache.at > FALLBACK_TITLE_TTL_MS
      ) {
        let response: RexSessionResponse | undefined;
        try {
          response = await api.client.session.get({ sessionID }, { throwOnError: true });
        } catch {
          response = undefined;
        }
        fallbackCache = {
          sessionID,
          title: response?.data?.title ?? response?.title,
          at: Date.now(),
        };
      }
      return fallbackCache.title;
    }

    async function apply(): Promise<void> {
      if (disposed || running) return;
      running = true;
      try {
        const selected = selection();
        if (disposed || !selected) return;
        if (selected.routeID !== lastRouteID) {
          lastRouteID = selected.routeID;
          appliedLabel = undefined;
          retryAt = 0;
        }

        const label = shortLabel(await title(selected.sessionID));
        if (disposed || !label || label === appliedLabel) return;
        // Each rex call is a new 40 MB process. Every early return below must
        // settle appliedLabel or back off, or this spawns rex every second
        // forever (seen 2026-12-14: 17 panes, ~1 rex/s each, on a loaded VM).
        if (Date.now() < retryAt) return;

        // Resolve the window each time the label changes: a block can move to another tab.
        const block = await rex(["block", "inspect", BLOCK_ID!, "--json"]);
        const windowID = block?.block?.window_id;
        if (disposed) return;
        if (typeof windowID !== "string" || !windowID) {
          retryAt = Date.now() + RETRY_BACKOFF_MS;
          return;
        }
        if (yieldedWindows.has(windowID)) {
          appliedLabel = label;
          return;
        }

        const win = await rex(["window", "inspect", windowID, "--json"]);
        const currentLabel = win?.label;
        if (disposed) return;
        if (typeof currentLabel !== "string") {
          retryAt = Date.now() + RETRY_BACKOFF_MS;
          return;
        }
        if (currentLabel === label) {
          appliedLabel = label;
          recordLabel(windowID, label);
          return;
        }
        if (ownedByUser(currentLabel, windowID)) {
          yieldedWindows.add(windowID);
          appliedLabel = label;
          return;
        }

        const renamed = await rex(["window", "rename", windowID, label], { json: false });
        if (!disposed && renamed) {
          appliedLabel = label;
          recordLabel(windowID, label);
        } else if (!disposed) {
          retryAt = Date.now() + RETRY_BACKOFF_MS;
        }
      } finally {
        running = false;
      }
    }

    timer = setInterval(() => {
      void apply().catch(() => {});
    }, POLL_INTERVAL_MS);
    timer.unref?.();

    try {
      api.lifecycle?.onDispose?.(dispose);
    } catch {}

    void apply().catch(() => {});
    return dispose;
  },
};
