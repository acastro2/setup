// Local OpenCode CLI plugin.
//
// Records which root session this TUI shows, so `harness open` does not open a
// second tab for a chat that is already open. A plain `opencode` (no `-s <id>`)
// does not name its session in the process args, and the server has no
// presence API, so the TUI process itself must say it.
//
// Loaded from cli.json ("plugins": ["./open-sessions"]).
// Writes ~/.cache/opencode/open-sessions/<pid>.json = { pid, sessionID, at }
// when the shown session changes, and deletes it on exit. Readers must also
// check that the pid is alive: a killed TUI cannot delete its file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POLL_INTERVAL_MS = 1_000;
const DIR = path.join(os.homedir(), ".cache", "opencode", "open-sessions");
const FILE = path.join(DIR, `${process.pid}.json`);

interface OpenSessionsRoute {
  type?: string;
  sessionID?: string;
}

interface OpenSessionsApi {
  ui?: {
    router?: {
      current?: () => OpenSessionsRoute | undefined;
    };
  };
  data: {
    session: {
      root?: (sessionID: string) => string | undefined;
    };
  };
  lifecycle?: {
    onDispose?: (dispose: () => void) => void;
  };
}

function write(sessionID: string): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, sessionID, at: Date.now() }));
    fs.renameSync(tmp, FILE);
  } catch {}
}

function remove(): void {
  try {
    fs.rmSync(FILE, { force: true });
  } catch {}
}

export default {
  id: "open-sessions",
  setup(api: OpenSessionsApi): () => void {
    let last: string | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    function tick() {
      const route = api.ui?.router?.current?.();
      const id =
        route && route.type === "session" && typeof route.sessionID === "string"
          ? (api.data.session.root?.(route.sessionID) ?? route.sessionID)
          : undefined;
      if (id === last) return;
      last = id;
      if (id) write(id);
      else remove();
    }

    function dispose() {
      clearInterval(timer);
      remove();
    }

    timer = setInterval(() => {
      try {
        tick();
      } catch {}
    }, POLL_INTERVAL_MS);
    timer.unref?.();
    process.once("exit", remove);
    try {
      api.lifecycle?.onDispose?.(dispose);
    } catch {}
    try {
      tick();
    } catch {}
    return dispose;
  },
};
