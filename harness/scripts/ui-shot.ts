// Screenshots of the dashboard (`#/`) from a SEEDED temp ledger, never the real one.
// It starts the page server in this process on 127.0.0.1 (port 0), mints a session with `Auth.mintSession()`
// (no auth bypass in the server), and drives a headless Chromium over the DevTools protocol. No new dependency.
// Usage: bun scripts/ui-shot.ts [--out <dir>] [--chrome <path>] [--hash <#/route>]
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { seedLedger } from "../src/serve/seed.ts";
import { startServer } from "../src/serve/server.ts";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const out = (arg("out") ?? join(homedir(), ".agents", "skill-workspace", "alex-skills", "harness", "ui-shots")).replace(/^~/, homedir());
const hash = arg("hash") ?? "#/";

interface Shot {
  name: string;
  width: number;
  height: number;
  theme: "dark" | "light";
}
const SHOTS: Shot[] = [
  { name: "dashboard-dark-2560x1440", width: 2560, height: 1440, theme: "dark" },
  { name: "dashboard-light-2560x1440", width: 2560, height: 1440, theme: "light" },
  { name: "dashboard-dark-1440x900", width: 1440, height: 900, theme: "dark" },
];

/** The newest Playwright headless shell that starts on this machine. */
async function findChrome(): Promise<string> {
  const given = arg("chrome");
  if (given) return given;
  const base = join(homedir(), ".cache", "ms-playwright");
  const found: string[] = [];
  for (const pat of ["chromium_headless_shell-*/*/chrome-headless-shell", "chromium_headless_shell-*/*/headless_shell"]) {
    for await (const p of new Bun.Glob(pat).scan({ cwd: base, absolute: true })) found.push(p);
  }
  found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const p of found) {
    const r = Bun.spawnSync([p, "--version"]);
    if (r.exitCode === 0) return p;
  }
  throw new Error(`no runnable headless chromium under ${base}; pass --chrome <path>`);
}

/** A minimal DevTools client: one WebSocket to the browser, one flat session per page. */
class Cdp {
  private id = 0;
  private waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data));
      const w = msg.id !== undefined ? this.waiting.get(msg.id) : undefined;
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.fail(new Error(`${msg.error.message}`));
      else w.ok(msg.result);
    });
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((ok, fail) => {
      ws.addEventListener("open", () => ok());
      ws.addEventListener("error", () => fail(new Error("devtools socket failed")));
    });
    return new Cdp(ws);
  }
  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  close(): void {
    this.ws.close();
  }
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "harness-ui-shot-"));
  const profile = mkdtempSync(join(tmpdir(), "harness-ui-chrome-"));
  const db = new Database(seedLedger(dir), { readwrite: true });
  const server = await startServer({ db, port: 0 });
  const chromePath = await findChrome();
  const chrome = Bun.spawn(
    [chromePath, "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdout: "ignore", stderr: "pipe" },
  );
  let cdp: Cdp | null = null;
  try {
    // Chrome prints "DevTools listening on ws://..." on stderr.
    const wsUrl = await (async () => {
      const reader = chrome.stderr.getReader();
      let text = "";
      const end = Date.now() + 15_000;
      while (Date.now() < end) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(text);
        if (m) {
          reader.releaseLock();
          return m[1];
        }
      }
      throw new Error(`chromium did not report a devtools address:\n${text}`);
    })();
    cdp = await Cdp.open(wsUrl);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = <T = any>(method: string, params: object = {}) => cdp!.send<T>(method, params, sessionId);
    await page("Page.enable");
    await page("Network.enable");
    const origin = new URL(server.url);
    const token = server.app.auth.mintSession().token;
    await page("Network.setCookie", { name: `harness_session_${origin.port}`, value: token, url: server.url, httpOnly: true, sameSite: "Strict" });

    mkdirSync(out, { recursive: true });
    for (const shot of SHOTS) {
      await page("Emulation.setDeviceMetricsOverride", { width: shot.width, height: shot.height, deviceScaleFactor: 1, mobile: false });
      await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: shot.theme }] });
      await page("Page.navigate", { url: `${server.url}/` });
      await waitFor("the page", async () => (await page("Runtime.evaluate", { expression: "document.readyState === 'complete'", returnByValue: true })).result.value);
      await page("Runtime.evaluate", { expression: `localStorage.setItem("harness-theme", ${JSON.stringify(shot.theme)}); location.hash = ${JSON.stringify(hash)}; location.reload();` });
      await waitFor("the dashboard", async () => {
        const r = await page("Runtime.evaluate", { expression: "document.querySelectorAll('.strata .st-kpi').length > 0 && document.querySelectorAll('.strata .gn').length > 0", returnByValue: true });
        return r.result.value === true;
      });
      await Bun.sleep(400); // fonts and the first paint settle
      const m = await page("Runtime.evaluate", {
        expression: `JSON.stringify({ theme: document.documentElement.dataset.theme, w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight, vh: innerHeight })`,
        returnByValue: true,
      });
      const info = JSON.parse(m.result.value) as { theme: string; w: number; h: number; vh: number };
      const png = await page<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: shot.width, height: Math.max(info.h, shot.height), scale: 1 } });
      const file = join(out, `${shot.name}.png`);
      writeFileSync(file, Buffer.from(png.data, "base64"));
      const scrolls = info.h > info.vh;
      console.log(`${file}  theme=${info.theme} page=${info.w}x${info.h}${scrolls ? " (page scrolls)" : ""}`);
    }
  } finally {
    cdp?.close();
    chrome.kill();
    await chrome.exited;
    server.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
