// Local OpenCode CLI plugin. Not managed by herdr: safe from integration updates.
//
// Renames this pane's herdr tab to the title of the session the pane shows, so
// the herdr tab bar says what each agent pane is working on.
//
// Loaded from cli.json ("plugins": ["./herdr-opencode-tab-label"]).
// It runs in the TUI process, the only place where HERDR_PANE_ID and
// HERDR_TAB_ID belong to this pane. The shared OpenCode server must not own
// this: its environment does not identify the pane.
//
// Ownership: a label the user typed is never overwritten. A tab is claimed
// only while its label is a herdr default (a number), empty, or the exact
// label this plugin wrote last, which it records per pane under
// ~/.cache/herdr/tab-label/. The Claude Code hook that does the same job writes
// the same record, so a pane keeps working when you switch between agents.
// Once a tab looks user-owned the plugin leaves it alone for the rest of the
// process.
//
// Talks to the herdr socket directly and never spawns a process.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const POLL_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 500;
const MAX_WORDS = 3;
const MAX_LABEL_CHARS = 30;
const FALLBACK_TITLE_TTL_MS = 30_000;
const DEFAULT_LABEL = /^\d+$/;

const SOCKET_PATH = process.env.HERDR_SOCKET_PATH;
const PANE_ID = process.env.HERDR_PANE_ID;
const STATE_FILE = PANE_ID
  ? path.join(
      os.homedir(),
      ".cache",
      "herdr",
      "tab-label",
      `${PANE_ID.replace(/[^A-Za-z0-9_-]/g, "_")}.json`,
    )
  : undefined;

interface HerdrResponse {
  result?: {
    pane?: {
      tab_id?: string;
    };
    tab?: {
      label?: string;
    };
  };
}

interface HerdrRoute {
  type?: string;
  sessionID?: string;
}

interface HerdrSessionResponse {
  data?: {
    title?: string;
  };
  title?: string;
}

interface HerdrPluginApi {
  ui?: {
    router?: {
      current?: () => HerdrRoute | undefined;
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
      ) => Promise<HerdrSessionResponse | undefined>;
    };
  };
  lifecycle?: {
    onDispose?: (dispose: () => void) => void;
  };
}

function socketRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<HerdrResponse | undefined> {
  const endpoint =
    process.platform === "win32" ? `\\\\.\\pipe\\${SOCKET_PATH}` : SOCKET_PATH!;
  const request = {
    id: `herdr:tab-label:${Date.now()}:${Math.floor(Math.random() * 1e6)}`,
    method,
    params,
  };

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (value: HerdrResponse | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(value);
    };
    const client = net.createConnection(endpoint, () => {
      client.write(`${JSON.stringify(request)}\n`);
    });

    timer = setTimeout(() => settle(undefined), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    client.on("data", (data) => {
      try {
        settle(JSON.parse(String(data).trim()));
      } catch {
        settle(undefined);
      }
    });
    client.on("error", () => settle(undefined));
    client.on("end", () => settle(undefined));
    client.on("close", () => settle(undefined));
  });
}

// Tab bars are narrow, so a label is the first three words of the title, lower
// case and hyphen separated: "Environment visibility check" becomes
// "environment-visibility-check". Any punctuation separates words, so
// "Helm_release in Terraform" becomes "helm-release-in".
function normaliseTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function shortLabel(value: unknown): string | undefined {
  const words = normaliseTitle(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  if (!words.length) return undefined;

  // Keep whole words: drop trailing words before cutting one in half.
  while (words.length > 1 && words.join("-").length > MAX_LABEL_CHARS) {
    words.pop();
  }
  const label = words.join("-");
  return label.length > MAX_LABEL_CHARS ? label.slice(0, MAX_LABEL_CHARS) : label;
}

// The label this plugin wrote for this tab last time it ran. Reading it back is
// the only way to tell a stale plugin label from a label the user typed.
function recordedLabel(tabID: string): string | undefined {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE!, "utf8"));
    return state?.tabID === tabID && typeof state.label === "string"
      ? state.label
      : undefined;
  } catch {
    return undefined;
  }
}

function recordLabel(tabID: string, label: string): void {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE!), { recursive: true });
    fs.writeFileSync(STATE_FILE!, JSON.stringify({ tabID, label }));
  } catch {}
}

// A tab belongs to the user as soon as it carries a name this plugin did not
// write. Anything else is fair game: herdr's numeric default, an empty label,
// this plugin's own label from an earlier run, or the whole title an earlier
// build of this plugin wrote before labels were shortened.
function ownedByUser(currentLabel: string, tabID: string, titleText: unknown): boolean {
  if (currentLabel === "") return false;
  if (DEFAULT_LABEL.test(currentLabel)) return false;
  if (currentLabel === recordedLabel(tabID)) return false;
  return currentLabel !== normaliseTitle(titleText);
}

export default {
  id: "herdr.opencode.tab-label",
  setup(api: HerdrPluginApi): (() => void) | undefined {
    if (process.env.HERDR_ENV !== "1" || !SOCKET_PATH || !PANE_ID) return;

    let disposed = false;
    let running = false;
    let lastRouteID: string | undefined;
    let appliedLabel: string | undefined;
    let fallbackCache: { sessionID: string; title: string | undefined; at: number } | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const yieldedTabs = new Set<string>();

    function dispose(): void {
      disposed = true;
      clearInterval(timer);
    }

    // Route first: the label belongs to the session this pane shows, not to
    // every session the client knows about. Child sessions report their root,
    // because the pane's tab describes the whole tree.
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
        let response: HerdrSessionResponse | undefined;
        try {
          response = await api.client.session.get(
            { sessionID },
            { throwOnError: true },
          );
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
        }

        const titleText = await title(selected.sessionID);
        const label = shortLabel(titleText);
        if (disposed || !label || label === appliedLabel) return;

        // Resolve the tab each time instead of trusting an earlier id: a pane
        // can be moved into another tab while this plugin keeps running.
        const pane = await socketRequest("pane.get", { pane_id: PANE_ID });
        const tabID = pane?.result?.pane?.tab_id;
        if (disposed || typeof tabID !== "string" || !tabID) return;
        if (yieldedTabs.has(tabID)) return;

        const tab = await socketRequest("tab.get", { tab_id: tabID });
        const currentLabel = tab?.result?.tab?.label;
        if (disposed) return;
        // Unknown tab state is transient, not user intent: retry next poll.
        if (typeof currentLabel !== "string") return;
        if (ownedByUser(currentLabel, tabID, titleText)) {
          yieldedTabs.add(tabID);
          return;
        }

        const renamed = await socketRequest("tab.rename", {
          tab_id: tabID,
          label,
        });
        if (!disposed && renamed?.result?.tab) {
          appliedLabel = label;
          recordLabel(tabID, label);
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
