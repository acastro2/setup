#!/usr/bin/env bun

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface CliOptions {
  ssoSession?: string;
  profile?: string;
  check: boolean;
  force: boolean;
  timeoutSec: number;
  help: boolean;
}

interface AwsConfig {
  ssoSessions: Map<string, Record<string, string>>;
  profiles: Map<string, Record<string, string>>;
}

interface CallerIdentity {
  Account: string;
  Arn: string;
  UserId?: string;
}

interface BrowseResult {
  status: "approved" | "error" | "timeout";
  url?: string;
  reason?: string;
  steps?: string[];
}

function usage(): string {
  return [
    "Usage: login.ts [options]",
    "",
    "Renew an AWS IAM Identity Center (SSO) session via the connected browse Edge session.",
    "",
    "Options:",
    "  --sso-session <name>  SSO session name from ~/.aws/config (default: myqops or first found)",
    "  --profile <name>      AWS profile name from ~/.aws/config (overrides verify profile)",
    "  --check               Check current token validity only; exit 0 if valid, 1 if expired/missing",
    "  --force               Skip validity pre-check and force a fresh device-code login",
    "  --timeout <seconds>   Overall timeout for browser approval flow (default: 180)",
    "  -h, --help            Print this usage and exit 0",
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    check: false,
    force: false,
    timeoutSec: 180,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--sso-session" || arg.startsWith("--sso-session=")) {
      const val = arg.includes("=") ? arg.slice("--sso-session=".length) : argv[++i];
      if (!val) throw new Error("--sso-session requires a value");
      opts.ssoSession = val;
    } else if (arg === "--profile" || arg.startsWith("--profile=")) {
      const val = arg.includes("=") ? arg.slice("--profile=".length) : argv[++i];
      if (!val) throw new Error("--profile requires a value");
      opts.profile = val;
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const val = arg.includes("=") ? arg.slice("--timeout=".length) : argv[++i];
      const parsed = Number(val);
      if (!val || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--timeout requires a positive number of seconds");
      }
      opts.timeoutSec = Math.floor(parsed);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function parseAwsConfig(configPath: string): AwsConfig {
  const ssoSessions = new Map<string, Record<string, string>>();
  const profiles = new Map<string, Record<string, string>>();

  if (!fs.existsSync(configPath)) {
    return { ssoSessions, profiles };
  }

  const lines = fs.readFileSync(configPath, "utf8").split(/\r?\n/);
  let current: Record<string, string> | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }

    const sectionMatch = line.match(/^\[(.+)\]$/);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      const ssoMatch = header.match(/^sso-session\s+(.+)$/);
      const profileMatch = header.match(/^profile\s+(.+)$/);
      if (ssoMatch) {
        const name = ssoMatch[1].trim();
        current = {};
        ssoSessions.set(name, current);
      } else if (profileMatch) {
        const name = profileMatch[1].trim();
        current = {};
        profiles.set(name, current);
      } else if (header === "default") {
        current = {};
        profiles.set("default", current);
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key) current[key] = val;
  }

  return { ssoSessions, profiles };
}

function resolveTarget(opts: CliOptions, cfg: AwsConfig): {
  loginArgs: string[];
  ssoSession: string | null;
  verifyProfile: string;
  ssoRegion: string | null;
  portalHost: string | null;
  allowedHosts: string[];
} {
  const buildHosts = (ssoSessionName: string | null, profileName: string) => {
    const ssoSection = ssoSessionName ? cfg.ssoSessions.get(ssoSessionName) : undefined;
    const profSection = cfg.profiles.get(profileName);
    const rawRegion = (ssoSection?.sso_region || profSection?.sso_region || "").trim().toLowerCase();
    const ssoRegion = /^[a-z0-9-]+$/.test(rawRegion) ? rawRegion : null;
    const rawStartUrl = (ssoSection?.sso_start_url || profSection?.sso_start_url || "").trim();
    let portalHost: string | null = null;
    if (rawStartUrl) {
      try {
        const u = new URL(rawStartUrl);
        const h = u.hostname.toLowerCase();
        if (u.protocol === "https:" && (h.endsWith(".awsapps.com") || h.endsWith(".amazonaws.com"))) {
          portalHost = h;
        }
      } catch {}
    }
    const allowedHosts: string[] = [];
    if (ssoRegion) {
      allowedHosts.push(`device.sso.${ssoRegion}.amazonaws.com`);
      allowedHosts.push(`${ssoRegion}.signin.aws`);
    }
    if (portalHost && !allowedHosts.includes(portalHost)) allowedHosts.push(portalHost);
    return { ssoRegion, portalHost, allowedHosts };
  };

  if (opts.profile) {
    const prof = cfg.profiles.get(opts.profile);
    const ssoSession = opts.ssoSession ?? prof?.sso_session ?? null;
    const loginArgs = ssoSession
      ? ["--sso-session", ssoSession]
      : ["--profile", opts.profile];
    return {
      loginArgs,
      ssoSession,
      verifyProfile: opts.profile,
      ...buildHosts(ssoSession, opts.profile),
    };
  }

  let ssoSession = opts.ssoSession;
  if (!ssoSession) {
    if (cfg.ssoSessions.has("myqops")) {
      ssoSession = "myqops";
    } else {
      const first = cfg.ssoSessions.keys().next().value;
      ssoSession = first ?? "myqops";
    }
  }

  let verifyProfile: string | undefined;
  const btools = cfg.profiles.get("btools-ro");
  if (btools?.sso_session === ssoSession) {
    verifyProfile = "btools-ro";
  } else {
    for (const [name, fields] of cfg.profiles.entries()) {
      if (fields.sso_session === ssoSession) {
        verifyProfile = name;
        break;
      }
    }
  }

  if (!verifyProfile) {
    throw new Error(
      `No AWS profile in ~/.aws/config references sso_session "${ssoSession}". Pass --profile <name>.`,
    );
  }

  return {
    loginArgs: ["--sso-session", ssoSession],
    ssoSession,
    verifyProfile,
    ...buildHosts(ssoSession, verifyProfile),
  };
}

// The browse relay runs on the Mac and stops a call when it cannot find the caller's PID there.
// A Linux PID never exists on the Mac, so run browse in a new PID namespace: its PID is 1,
// which is launchd on the Mac and always alive. Needs unprivileged user namespaces (unshare -Ur).
const BROWSE_PREFIX: string[] =
  process.platform === "linux" && Bun.which("unshare") ? ["unshare", "-Urpf"] : [];

async function runCapture(cmd: string[], stdinText?: string): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  if (cmd[0] === "browse") cmd = [...BROWSE_PREFIX, ...cmd];
  const proc = Bun.spawn(cmd, {
    stdin: stdinText !== undefined ? new Blob([stdinText]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function checkCallerIdentity(profile: string): Promise<
  | { ok: true; identity: CallerIdentity }
  | { ok: false; error: string }
> {
  const res = await runCapture([
    "aws",
    "sts",
    "get-caller-identity",
    "--profile",
    profile,
    "--output",
    "json",
  ]);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || "aws sts get-caller-identity failed").trim(),
    };
  }
  try {
    const identity = JSON.parse(res.stdout) as CallerIdentity;
    return { ok: true, identity };
  } catch {
    return { ok: false, error: "Failed to parse aws sts get-caller-identity JSON output" };
  }
}

async function ensureBrowseConnected(): Promise<void> {
  const res = await runCapture(["browse", "status", "--json"]);
  if (res.exitCode !== 0) {
    throw new Error(
      `browse status failed: ${(res.stderr || res.stdout || `exit ${res.exitCode}`).trim()}`,
    );
  }
  let status: {
    connected?: boolean;
    nextStep?: string | null;
    extension?: { browserConnected?: boolean };
  };
  try {
    status = JSON.parse(res.stdout);
  } catch {
    throw new Error("browse status --json returned invalid JSON");
  }

  if (status.connected !== true || status.extension?.browserConnected !== true) {
    const hint = status.nextStep || "Open Edge on the Mac and ensure the browse extension is connected.";
    throw new Error(`browse is not connected to a browser: ${hint}`);
  }
}

export function extractDeviceCode(
  text: string,
  expectedRegion?: string | null,
  expectedPortalHost?: string | null,
): { verificationUrl: string; userCode: string } | null {
  const isAllowedUrl = (raw: string): boolean => {
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:") return false;
      const host = u.hostname.toLowerCase();
      if (expectedRegion) {
        const reg = expectedRegion.toLowerCase();
        if (host === `device.sso.${reg}.amazonaws.com` || host === `${reg}.signin.aws`) return true;
      } else if (
        /^device\.sso\.[a-z0-9-]+\.amazonaws\.com$/.test(host) ||
        /^[a-z0-9-]+\.signin\.aws$/.test(host)
      ) {
        return true;
      }
      if (
        expectedPortalHost &&
        host === expectedPortalHost.toLowerCase() &&
        (host.endsWith(".awsapps.com") || host.endsWith(".amazonaws.com"))
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const directMatch = text.match(
    /https:\/\/device\.sso\.[a-z0-9-]+\.amazonaws\.com\/\?user_code=([A-Z0-9-]+)/,
  );
  if (directMatch && isAllowedUrl(directMatch[0])) {
    return { verificationUrl: directMatch[0], userCode: directMatch[1] };
  }

  const fallbackUrlMatch = text.match(/https:\/\/[^\s]+user_code=([A-Z0-9-]+)/);
  if (fallbackUrlMatch && isAllowedUrl(fallbackUrlMatch[0])) {
    return { verificationUrl: fallbackUrlMatch[0], userCode: fallbackUrlMatch[1] };
  }

  const lineCodeMatch = text.match(/^\s*([A-Z]{4}-[A-Z]{4})\s*$/m);
  if (lineCodeMatch) {
    const signinMatch = text.match(/https:\/\/[a-z0-9-]+\.signin\.aws\/platform\/authorize[^\s]*/);
    if (signinMatch && isAllowedUrl(signinMatch[0])) {
      return { verificationUrl: signinMatch[0], userCode: lineCodeMatch[1] };
    }
    const urls = text.match(/https:\/\/[^\s]+/g) ?? [];
    for (const url of urls) {
      if (isAllowedUrl(url)) {
        return { verificationUrl: url, userCode: lineCodeMatch[1] };
      }
    }
  }

  return null;
}

interface PollState {
  state: "approved" | "error" | "confirm" | "allow" | "entra" | "waiting";
  url?: string;
  reason?: string;
  action?: "clicked" | "throttled";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPollExpr(userCode: string, canConfirm: boolean, canAllow: boolean, allowedHosts: string[] = []): string {
  return `(() => {
  const userCode = ${JSON.stringify(userCode)};
  const canConfirm = ${JSON.stringify(canConfirm)};
  const canAllow = ${JSON.stringify(canAllow)};
  const allowedHosts = ${JSON.stringify(allowedHosts.map((h) => h.toLowerCase()))};
  const url = location.href || "";
  const text = (document.body && document.body.innerText) ? document.body.innerText : "";

  let host = "";
  let protocol = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    protocol = parsed.protocol;
  } catch {}

  if (
    host === "login.microsoftonline.com" ||
    host.endsWith(".microsoftonline.com") ||
    host === "login.live.com" ||
    host.endsWith(".live.com")
  ) {
    return { state: "entra", url };
  }

  const isSigninHost = /^[a-z0-9-]+\\.signin\\.aws$/.test(host);
  const isDeviceHost = /^device\\.sso\\.[a-z0-9-]+\\.amazonaws\\.com$/.test(host);
  const regionPinned = allowedHosts.some((h) => h.startsWith("device.sso.") || h.endsWith(".signin.aws"));
  const isAwsOrigin =
    protocol === "https:" &&
    (host === "awsapps.com" ||
      host.endsWith(".awsapps.com") ||
      host.endsWith(".amazonaws.com") ||
      isSigninHost) &&
    (allowedHosts.length === 0 ||
      allowedHosts.includes(host) ||
      (!regionPinned && (isSigninHost || isDeviceHost)) ||
      /^d-[0-9a-f]+\\.awsapps\\.com$/.test(host));

  if (!isAwsOrigin) {
    if (/pick an account|sign in|approve sign in|verify your identity|enter password|security key|passkey/i.test(text)) {
      return { state: "entra", url };
    }
    return { state: "waiting", url };
  }

  if (/request denied|code has expired|invalid.*code|expired.*code/i.test(text)) {
    return { state: "error", url, reason: text.slice(0, 300) };
  }
  if (/request approved|you can (?:now )?close this (?:window|tab)|you have been logged in/i.test(text)) {
    return { state: "approved", url };
  }

  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const isEnabledButton = (el) => {
    if (!el || !isVisible(el)) return false;
    if (el.disabled) return false;
    if (el.getAttribute("aria-disabled") === "true") return false;
    return true;
  };

  const findButton = (selectors, textRe) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (isEnabledButton(el)) return el;
    }
    const candidates = document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]');
    for (const el of candidates) {
      if (!isEnabledButton(el)) continue;
      const label = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "").trim();
      if (textRe.test(label)) return el;
    }
    return null;
  };

  const norm = (s) => String(s || "").trim().toUpperCase();
  const expectedCode = norm(userCode);

  const confirmBtn = findButton(["#cli_verification_btn"], /confirm and continue/i);
  if (confirmBtn) {
    if (!canConfirm) return { state: "confirm", url, action: "throttled" };
    const codeInput = document.querySelector("#verification_code");
    if (codeInput && isVisible(codeInput)) {
      const current = norm(codeInput.value);
      if (current && current !== expectedCode) {
        return { state: "error", url, reason: "verification code mismatch: expected " + expectedCode + ", found " + current };
      }
      if (!current) {
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(codeInput, userCode);
        } else {
          codeInput.value = userCode;
        }
        codeInput.dispatchEvent(new Event("input", { bubbles: true }));
        codeInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    } else if (
      !text.toUpperCase().includes(expectedCode) &&
      !url.toUpperCase().includes("USER_CODE=" + encodeURIComponent(expectedCode))
    ) {
      return { state: "error", url, reason: "user_code not present on confirmation page" };
    }
    confirmBtn.click();
    return { state: "confirm", url, action: "clicked" };
  }

  const allowBtn = findButton(
    ["#cli_login_button", 'button[data-testid="allow-access-button"]'],
    /^allow(\\s+access)?$/i,
  );
  if (allowBtn) {
    if (!canAllow) return { state: "allow", url, action: "throttled" };
    allowBtn.click();
    return { state: "allow", url, action: "clicked" };
  }

  return { state: "waiting", url };
})()`;
}

function parsePollOutput(stdout: string): PollState | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const raw = JSON.parse(trimmed) as PollState | { value?: PollState };
    const candidate =
      raw && typeof raw === "object" && "value" in raw && raw.value && typeof raw.value === "object"
        ? raw.value
        : (raw as PollState);
    if (candidate && typeof candidate.state === "string") {
      return candidate;
    }
  } catch {}
  return null;
}

async function driveBrowserApproval(
  verificationUrl: string,
  userCode: string,
  timeoutSec: number,
  isAwsApproved?: () => boolean,
  allowedHosts: string[] = [],
): Promise<BrowseResult> {
  let parsedVerification: URL;
  try {
    parsedVerification = new URL(verificationUrl);
  } catch {
    throw new Error(`Refusing invalid verification URL: ${verificationUrl}`);
  }
  const verifyHost = parsedVerification.hostname.toLowerCase();
  const isSigninHost = /^[a-z0-9-]+\.signin\.aws$/.test(verifyHost);
  const isDeviceHost = /^device\.sso\.[a-z0-9-]+\.amazonaws\.com$/.test(verifyHost);
  const regionPinned = allowedHosts.some((h) => h.startsWith("device.sso.") || h.endsWith(".signin.aws"));
  const isAwsVerifyOrigin =
    parsedVerification.protocol === "https:" &&
    (isSigninHost || verifyHost.endsWith(".awsapps.com") || verifyHost.endsWith(".amazonaws.com")) &&
    (allowedHosts.length === 0 ||
      allowedHosts.includes(verifyHost) ||
      (!regionPinned && (isSigninHost || isDeviceHost)));
  if (!isAwsVerifyOrigin) {
    throw new Error(`Refusing to navigate to untrusted SSO verification URL: ${verificationUrl}`);
  }

  // Open about:blank first (< 300ms) and trigger navigation via eval so no browse CLI call
  // waits > 1s on AWS redirects (the Mac relay kills Linux CLI calls whose PID check fires).
  // browse CLI 0.1.5 requires `--flag=value` syntax (space-separated option values are rejected).
  const navRes = await runCapture([
    "browse",
    "navigate",
    "about:blank",
    "--group=aws-sso-login",
    "--waitUntil=commit",
    "--timeout=10000",
  ]);
  if (navRes.exitCode !== 0) {
    throw new Error(
      `browse navigate failed (exit ${navRes.exitCode}): ${(navRes.stderr || navRes.stdout).trim()}`,
    );
  }

  let tab: number | string | undefined;
  let lastUrl = verificationUrl;
  try {
    const navJson = JSON.parse(navRes.stdout) as { tab?: number | string; url?: string };
    tab = navJson.tab;
    if (navJson.url) lastUrl = navJson.url;
  } catch {
    throw new Error(`Unexpected browse navigate output: ${navRes.stdout.trim().slice(0, 300)}`);
  }
  if (tab === undefined || tab === null || String(tab).trim() === "") {
    throw new Error(`browse navigate did not return a tab id: ${navRes.stdout.trim().slice(0, 300)}`);
  }

  const goRes = await runCapture([
    "browse",
    "eval",
    String(tab),
    `location.href = ${JSON.stringify(verificationUrl)}; "ok"`,
    "--timeout=5000",
  ]);
  if (goRes.exitCode !== 0) {
    await runCapture(["browse", "tabs", "close", `--tab=${String(tab)}`]).catch(() => {});
    throw new Error(
      `browse eval navigation failed (exit ${goRes.exitCode}): ${(goRes.stderr || goRes.stdout).trim()}`,
    );
  }

  const deadlineMs = Date.now() + timeoutSec * 1000;
  const steps: string[] = [];
  let lastConfirmAt = 0;
  let lastAllowAt = 0;
  let entraTicks = 0;
  let entraFirstSeenAt = 0;
  let entraNotified = false;

  try {
    while (Date.now() < deadlineMs) {
      if (isAwsApproved?.()) {
        return { status: "approved", url: lastUrl, steps };
      }

      const now = Date.now();
      const canConfirm = now - lastConfirmAt >= 3000;
      const canAllow = now - lastAllowAt >= 3000;
      const expr = buildPollExpr(userCode, canConfirm, canAllow, allowedHosts);

      const evalRes = await runCapture([
        "browse",
        "eval",
        String(tab),
        expr,
        "--timeout=10000",
      ]);

      let waitMs = 800;
      if (evalRes.exitCode === 0) {
        const poll = parsePollOutput(evalRes.stdout);
        if (poll) {
          if (poll.url) lastUrl = poll.url;

          if (poll.state === "approved") {
            return { status: "approved", url: lastUrl, steps };
          }
          if (poll.state === "error") {
            return { status: "error", url: lastUrl, reason: poll.reason, steps };
          }
          if (poll.state === "confirm") {
            entraTicks = 0;
            entraFirstSeenAt = 0;
            if (poll.action === "clicked") {
              steps.push("confirm");
              lastConfirmAt = Date.now();
            }
          } else if (poll.state === "allow") {
            entraTicks = 0;
            entraFirstSeenAt = 0;
            if (poll.action === "clicked") {
              steps.push("allow");
              lastAllowAt = Date.now();
            }
          } else if (poll.state === "entra") {
            entraTicks++;
            if (entraFirstSeenAt === 0) entraFirstSeenAt = Date.now();
            if (!entraNotified && entraTicks >= 2 && Date.now() - entraFirstSeenAt >= 3000) {
              const remaining = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
              console.error(
                `Entra ID sign-in/2FA required in Mac Edge (tab ${tab}); waiting up to ${remaining}s for you to finish...`,
              );
              entraNotified = true;
              steps.push("entra");
            }
            waitMs = 1500;
          } else {
            entraTicks = 0;
            entraFirstSeenAt = 0;
          }
        }
      }

      if (isAwsApproved?.()) {
        return { status: "approved", url: lastUrl, steps };
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(waitMs, remainingMs));
    }

    if (isAwsApproved?.()) {
      return { status: "approved", url: lastUrl, steps };
    }

    return { status: "timeout", url: lastUrl, steps };
  } finally {
    await runCapture(["browse", "tabs", "close", `--tab=${tab}`]).catch(() => {});
  }
}

async function waitForExit(proc: ReturnType<typeof Bun.spawn>, timeoutMs: number): Promise<number | null> {
  return await Promise.race([
    proc.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(usage());
    process.exit(1);
  }

  if (opts.help) {
    console.log(usage());
    process.exit(0);
  }

  const configPath = process.env.AWS_CONFIG_FILE || path.join(os.homedir(), ".aws", "config");
  const cfg = parseAwsConfig(configPath);
  const { loginArgs, ssoSession, verifyProfile, ssoRegion, portalHost, allowedHosts } = resolveTarget(opts, cfg);

  if (!opts.force) {
    const check = await checkCallerIdentity(verifyProfile);
    if (check.ok) {
      console.log(
        JSON.stringify({
          status: "valid",
          sso_session: ssoSession,
          profile: verifyProfile,
          account: check.identity.Account,
          arn: check.identity.Arn,
        }),
      );
      process.exit(0);
    }
    if (opts.check) {
      console.error(check.error);
      process.exit(1);
    }
  } else if (opts.check) {
    const check = await checkCallerIdentity(verifyProfile);
    if (check.ok) {
      console.log(
        JSON.stringify({
          status: "valid",
          sso_session: ssoSession,
          profile: verifyProfile,
          account: check.identity.Account,
          arn: check.identity.Arn,
        }),
      );
      process.exit(0);
    }
    console.error(check.error);
    process.exit(1);
  }

  await ensureBrowseConnected();

  const awsProc = Bun.spawn(
    ["aws", "sso", "login", "--no-browser", "--use-device-code", ...loginArgs],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // AWS CLI v2 (Python) block-buffers stdout on a pipe, so the device URL and code
      // stay in its buffer until it exits. Unbuffered output makes them arrive at once.
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    },
  );

  let awsExited = false;
  let awsExitCode: number | null = null;
  awsProc.exited.then((code) => {
    awsExited = true;
    awsExitCode = code;
  });

  let combinedOutput = "";
  let stderrOutput = "";
  let found: { verificationUrl: string; userCode: string } | null = null;
  let resolveDevice: ((value: { verificationUrl: string; userCode: string } | null) => void) | null = null;

  const devicePromise = new Promise<{ verificationUrl: string; userCode: string } | null>((resolve) => {
    resolveDevice = resolve;
  });

  const pumpStream = async (stream: ReadableStream<Uint8Array>, isErr: boolean): Promise<void> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        combinedOutput += chunk;
        if (isErr) stderrOutput += chunk;
        if (!found) {
          const match = extractDeviceCode(combinedOutput, ssoRegion, portalHost);
          if (match) {
            found = match;
            resolveDevice?.(match);
          }
        }
      }
    } catch {}
  };

  try {
    const outPump = pumpStream(awsProc.stdout, false);
    const errPump = pumpStream(awsProc.stderr, true);

    // Resolve with null if aws exits before emitting a device verification URL.
    awsProc.exited.then(async () => {
      await Promise.allSettled([outPump, errPump]);
      if (!found) resolveDevice?.(null);
    });

    // aws CLI v2.41 can take 10-12 s just to start, so 15 s was too short (2026-12-13).
    const timeoutHandle = setTimeout(() => {
      if (!found) resolveDevice?.(null);
    }, 60000);

    const device = await devicePromise;
    clearTimeout(timeoutHandle);

    if (!device) {
      const detail = (stderrOutput || combinedOutput).trim();
      throw new Error(
        detail
          ? `aws sso login did not produce a device verification URL: ${detail}`
          : "aws sso login timed out before producing a device verification URL",
      );
    }

    console.error("opening AWS SSO device verification...");
    const parsed = await driveBrowserApproval(
      device.verificationUrl,
      device.userCode,
      opts.timeoutSec,
      () => awsExitCode === 0,
      allowedHosts,
    );

    if (parsed.status !== "approved") {
      throw new Error(
        `AWS SSO browser approval failed (${parsed.status}): ${parsed.reason || parsed.url || "no details"}`,
      );
    }

    const awsCode = await waitForExit(awsProc, 15000);
    if (awsCode === null) {
      throw new Error("aws sso login did not exit within 15s after browser approval");
    }
    if (awsCode !== 0) {
      throw new Error(
        `aws sso login exited with code ${awsCode}: ${(stderrOutput || combinedOutput).trim()}`,
      );
    }

    const verified = await checkCallerIdentity(verifyProfile);
    if (!verified.ok) {
      throw new Error(`Login approved, but STS verification failed: ${verified.error}`);
    }

    console.log(
      JSON.stringify({
        status: "ok",
        sso_session: ssoSession,
        profile: verifyProfile,
        account: verified.identity.Account,
        arn: verified.identity.Arn,
        steps: parsed.steps ?? [],
      }),
    );
  } finally {
    if (!awsExited) {
      try {
        awsProc.kill();
      } catch {}
    }
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
