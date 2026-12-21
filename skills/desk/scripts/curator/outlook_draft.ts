#!/usr/bin/env bun
/**
 * Draft-only Microsoft Graph Outlook helper for desk (project management).
 *
 * Creates unsent HTML drafts in the signed-in user's mailbox via Microsoft Graph.
 * Draft-only by construction: requests only Mail.ReadWrite + offline_access,
 * writes only to POST /v1.0/me/messages, and never transmits or removes messages.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCOPES = ["Mail.ReadWrite", "offline_access"] as const;
export const CLIENT_ID = process.env.OUTLOOK_DRAFT_CLIENT_ID ?? "14d82eec-204b-4c2f-b7e8-296a70dab67e";
export const DEFAULT_TENANT = "organizations";
export const DEFAULT_CACHE_PATH =
  process.env.OUTLOOK_DRAFT_CACHE ?? path.join(process.env.HOME || os.homedir(), ".projects-curator", "outlook-draft-token.json");
export const GRAPH_DRAFTS_URL = "https://graph.microsoft.com/v1.0/me/mailFolders/drafts";
export const GRAPH_MESSAGES_URL = "https://graph.microsoft.com/v1.0/me/messages";

const TENANT_RE = /^[A-Za-z0-9.-]{1,128}$/;
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+$/;

export class OutlookDraftError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "OutlookDraftError";
    this.code = code;
  }
}

type JsonObject = Record<string, unknown>;
export type PostFormFn = (url: string, form: Record<string, string>) => Promise<JsonObject>;
export type HttpJsonFn = (method: string, url: string, token: string, body?: JsonObject | null) => Promise<[number, JsonObject]>;

const isObj = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function pyRepr(v: unknown): string {
  if (typeof v !== "string") return v == null ? "None" : typeof v === "boolean" ? (v ? "True" : "False") : String(v);
  const q = v.includes("'") && !v.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of v) {
    const c = ch.charCodeAt(0);
    out += ch === "\\" ? "\\\\" : ch === q ? `\\${q}` : ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t"
      : (c < 0x20 || c === 0x7f) ? `\\x${c.toString(16).padStart(2, "0")}` : ch;
  }
  return out + q;
}

const pyJsonStr = (s: string): string =>
  JSON.stringify(s).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function pyJsonDumps(val: unknown, indent: number | null, level = 0): string {
  if (val == null) return "null";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") return pyJsonStr(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    if (indent === null) return `[${val.map((x) => pyJsonDumps(x, null)).join(", ")}]`;
    const pad = " ".repeat(indent * (level + 1)), close = " ".repeat(indent * level);
    return `[\n${val.map((x) => `${pad}${pyJsonDumps(x, indent, level + 1)}`).join(",\n")}\n${close}]`;
  }
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    if (indent === null) return `{${entries.map(([k, v]) => `${pyJsonStr(k)}: ${pyJsonDumps(v, null)}`).join(", ")}}`;
    const pad = " ".repeat(indent * (level + 1)), close = " ".repeat(indent * level);
    return `{\n${entries.map(([k, v]) => `${pad}${pyJsonStr(k)}: ${pyJsonDumps(v, indent, level + 1)}`).join(",\n")}\n${close}}`;
  }
  return "null";
}

function hasBadChars(s: string, checkSpace: boolean): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127 || (checkSpace && /\s/.test(s[i]!))) return true;
  }
  return false;
}

function validateTenant(value: unknown): string {
  if (typeof value !== "string" || !TENANT_RE.test(value) || value.includes("..")) {
    throw new OutlookDraftError("invalid_tenant", `invalid tenant ${pyRepr(value)} (expected domain, UUID, or 'organizations')`);
  }
  if (value.startsWith(".") || value.startsWith("-") || value.endsWith(".") || value.endsWith("-")) {
    throw new OutlookDraftError("invalid_tenant", `invalid tenant ${pyRepr(value)}`);
  }
  return value;
}

export function resolveTenant(opts: { tenant?: string | null; ledgerPath?: string | null } = {}): string {
  if (opts.tenant !== undefined && opts.tenant !== null) return validateTenant(opts.tenant);
  const envTenant = process.env.OUTLOOK_DRAFT_TENANT;
  if (envTenant !== undefined && envTenant !== "") return validateTenant(envTenant);
  if (opts.ledgerPath !== undefined && opts.ledgerPath !== null) {
    const lp = path.normalize(opts.ledgerPath);
    if (existsSync(lp)) {
      let ledger: unknown;
      try { ledger = JSON.parse(readFileSync(lp, "utf8")); }
      catch (exc) { throw new OutlookDraftError("invalid_ledger", `cannot read ledger ${lp}: ${errMsg(exc)}`); }
      if (isObj(ledger) && isObj(ledger.config) && isObj(ledger.config.outlook) && "tenant" in ledger.config.outlook) {
        const raw = ledger.config.outlook.tenant;
        if (raw !== null && raw !== undefined && raw !== "") return validateTenant(raw);
      }
    }
  }
  return DEFAULT_TENANT;
}

export function validateRecipients(addrs?: string[] | null): Array<{ emailAddress: { address: string } }> {
  if (addrs === undefined || addrs === null) return [];
  if (!Array.isArray(addrs)) throw new OutlookDraftError("invalid_recipient", "recipients must be a list of email addresses");
  const out: Array<{ emailAddress: { address: string } }> = [];
  for (const addr of addrs) {
    if (typeof addr !== "string" || !addr || addr.length > 254) {
      throw new OutlookDraftError("invalid_recipient", `invalid email address: ${pyRepr(addr)}`);
    }
    if (hasBadChars(addr, true)) {
      throw new OutlookDraftError("invalid_recipient", `email address contains illegal characters: ${pyRepr(addr)}`);
    }
    if (!EMAIL_RE.test(addr) || addr.includes("..")) {
      throw new OutlookDraftError("invalid_recipient", `invalid email syntax: ${pyRepr(addr)}`);
    }
    out.push({ emailAddress: { address: addr } });
  }
  return out;
}

const authorityUrl = (tenant: string): string => `https://login.microsoftonline.com/${validateTenant(tenant)}/oauth2/v2.0`;

// ---------------------------------------------------------------- token cache

export class TokenCache {
  readonly path: string;
  constructor(cachePath: string = DEFAULT_CACHE_PATH) {
    this.path = path.normalize(cachePath);
  }

  read(): JsonObject | null {
    if (!existsSync(this.path)) return null;
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.path, "utf8")); }
    catch (exc) { throw new OutlookDraftError("corrupt_cache", `cannot read token cache ${this.path}: ${errMsg(exc)}`); }
    if (!isObj(data)) throw new OutlookDraftError("corrupt_cache", `token cache ${this.path} is not a JSON object`);
    return data;
  }

  write(tokens: JsonObject): void {
    const parent = path.dirname(this.path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    try { chmodSync(parent, 0o700); } catch {}
    const expiresAt = "expires_at" in tokens ? tokens.expires_at : Date.now() / 1000 + Math.trunc(Number(tokens.expires_in ?? 3600)) - 120;
    const payload = pyJsonDumps({ refresh_token: tokens.refresh_token ?? null, access_token: tokens.access_token, expires_at: expiresAt }, 2);
    const tmpPath = path.join(parent, `.${path.basename(this.path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    let fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, payload, null, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      renameSync(tmpPath, this.path);
    } catch (exc) {
      if (fd >= 0) { try { closeSync(fd); } catch {} }
      try { unlinkSync(tmpPath); } catch {}
      throw exc;
    }
  }
}

// -------------------------------------------------------------------- network

export async function postForm(url: string, form: Record<string, string>): Promise<JsonObject> {
  let resp: Response, rawText: string;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(45_000),
    });
    rawText = await resp.text();
  } catch (exc) {
    throw new OutlookDraftError("network_error", `OAuth request failed: ${errMsg(exc)}`);
  }
  if (!resp.ok) {
    try {
      const parsedErr = rawText ? JSON.parse(rawText) : {};
      return isObj(parsedErr) ? { __status: resp.status, ...parsedErr } : { __status: resp.status, error: "http_error" };
    } catch {
      return { __status: resp.status, error: "http_error" };
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); }
  catch (exc) { throw new OutlookDraftError("invalid_response", `OAuth returned invalid JSON: ${errMsg(exc)}`); }
  if (!isObj(parsed)) throw new OutlookDraftError("invalid_response", "OAuth returned non-object JSON");
  return parsed;
}

export async function httpJson(method: string, url: string, token: string, body?: JsonObject | null): Promise<[number, JsonObject]> {
  if (method !== "GET" && method !== "POST") {
    throw new OutlookDraftError("unsupported_method", `disallowed HTTP method: ${pyRepr(method)}`);
  }
  const init: RequestInit = {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(60_000),
  };
  if (body !== undefined && body !== null) init.body = JSON.stringify(body);
  let resp: Response, rawText: string;
  try {
    resp = await fetch(url, init);
    rawText = await resp.text();
  } catch (exc) {
    throw new OutlookDraftError("network_error", `Graph request failed: ${errMsg(exc)}`);
  }
  if (!resp.ok) {
    let parsed: unknown;
    try { parsed = rawText ? JSON.parse(rawText) : {}; }
    catch { parsed = { raw: rawText.slice(0, 200) }; }
    return [resp.status, isObj(parsed) ? parsed : { raw: String(parsed).slice(0, 200) }];
  }
  let parsed: unknown;
  try { parsed = rawText ? JSON.parse(rawText) : {}; }
  catch (exc) { throw new OutlookDraftError("invalid_response", `Graph returned invalid JSON: ${errMsg(exc)}`); }
  if (!isObj(parsed)) throw new OutlookDraftError("invalid_response", "Graph returned non-object JSON");
  return [resp.status, parsed];
}

// ----------------------------------------------------------------------- auth

export async function accessToken(
  cache: TokenCache,
  opts: { tenant?: string; now?: () => number; post?: PostFormFn } = {},
): Promise<string> {
  const authority = authorityUrl(opts.tenant ?? DEFAULT_TENANT);
  const now = opts.now ?? (() => Date.now() / 1000);
  const post = opts.post ?? postForm;
  const cached = cache.read();
  if (cached === null) {
    throw new OutlookDraftError("no_token", "not signed in - run: python3 desk/scripts/curator/outlook_draft.py login --device-code");
  }
  if (cached.access_token && now() < Number(cached.expires_at ?? 0)) return String(cached.access_token);
  const refreshTok = cached.refresh_token;
  if (!refreshTok) {
    throw new OutlookDraftError("no_refresh_token", "cached token expired with no refresh token - sign in again");
  }
  let resp = await post(`${authority}/token`, {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: String(refreshTok),
    scope: SCOPES.join(" "),
  });
  if (!("access_token" in resp)) {
    throw new OutlookDraftError("refresh_failed", String(resp.error_description || resp.error || "token refresh failed"));
  }
  if (!resp.refresh_token) resp = { ...resp, refresh_token: refreshTok };
  cache.write(resp);
  return String(resp.access_token);
}

function pkcePair(): [string, string] {
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return [verifier, challenge];
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8"), bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function openBrowser(url: string): void {
  try {
    const envBrowser = process.env.BROWSER;
    const [cmd, args]: [string, string[]] = envBrowser
      ? [envBrowser.split(":")[0] || envBrowser, [url]]
      : process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export async function loginPkce(cache: TokenCache, opts: { tenant?: string; post?: PostFormFn } = {}): Promise<void> {
  const authority = authorityUrl(opts.tenant ?? DEFAULT_TENANT);
  const post = opts.post ?? postForm;
  let resolveCb: ((p: Record<string, string>) => void) | null = null;
  const cbPromise = new Promise<Record<string, string>>((r) => { resolveCb = r; });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const params: Record<string, string> = {};
      for (const [k, v] of new URL(req.url).searchParams.entries()) {
        if (!(k in params)) params[k] = v;
      }
      if ("code" in params) {
        resolveCb?.(params); resolveCb = null;
        return new Response("<html><body style='font-family:system-ui;padding:40px'><h2>Signed in (draft-only).</h2></body></html>", { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if ("error" in params) {
        resolveCb?.(params); resolveCb = null;
        return new Response("<html><body style='font-family:system-ui;padding:40px'><h2>Sign-in failed. Check the terminal for details.</h2></body></html>", { status: 400, headers: { "Content-Type": "text/html" } });
      }
      return new Response("", { status: 404, headers: { "Content-Type": "text/html" } });
    },
  });

  const redirectUri = `http://localhost:${server.port}`;
  const [verifier, challenge] = pkcePair();
  const state = randomBytes(16).toString("base64url");
  const qs = new URLSearchParams({
    client_id: CLIENT_ID, response_type: "code", redirect_uri: redirectUri, response_mode: "query",
    scope: SCOPES.join(" "), state, code_challenge: challenge, code_challenge_method: "S256",
  });
  const url = `${authority}/authorize?${qs.toString()}`;
  process.stdout.write(`\nOpening browser for draft-only Outlook sign-in. If it does not open, paste:\n\n${url}\n\n`);
  openBrowser(url);

  let got: Record<string, string> = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    got = await Promise.race([cbPromise, new Promise<Record<string, string>>((r) => { timer = setTimeout(() => r({}), 240_000); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    server.stop(true);
  }

  if (typeof got.state !== "string" || !safeEqual(got.state, state)) {
    throw new OutlookDraftError("login_failed", "state mismatch or no callback received");
  }
  if (!("code" in got)) {
    throw new OutlookDraftError("login_failed", got.error_description || got.error || "no auth code");
  }
  const tokens = await post(`${authority}/token`, {
    grant_type: "authorization_code", client_id: CLIENT_ID, code: got.code!, redirect_uri: redirectUri, code_verifier: verifier,
  });
  if (!("access_token" in tokens)) {
    throw new OutlookDraftError("login_failed", String(tokens.error_description || tokens.error || "token exchange failed"));
  }
  cache.write(tokens);
  console.log(`Signed in (draft-only) - token cached at ${cache.path}`);
}

export async function loginDeviceCode(
  cache: TokenCache,
  opts: { tenant?: string; post?: PostFormFn; sleep?: (sec: number) => Promise<void> } = {},
): Promise<void> {
  const authority = authorityUrl(opts.tenant ?? DEFAULT_TENANT);
  const post = opts.post ?? postForm;
  const sleep = opts.sleep ?? ((sec: number) => new Promise<void>((r) => setTimeout(r, sec * 1000)));
  const dc = await post(`${authority}/devicecode`, { client_id: CLIENT_ID, scope: SCOPES.join(" ") });
  if (!("device_code" in dc)) {
    throw new OutlookDraftError("device_code_failed", String(dc.error_description || dc.error || "device code request failed"));
  }
  const msg = dc.message || `Open ${dc.verification_uri ?? "https://microsoft.com/devicelogin"} and enter code: ${dc.user_code ?? ""}`;
  process.stdout.write(`\n${String(msg)}\n\n`);

  let interval = Math.max(1, Math.trunc(Number(dc.interval ?? 5)));
  const deadline = Date.now() + Math.max(30, Math.trunc(Number(dc.expires_in ?? 900))) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const resp = await post(`${authority}/token`, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: CLIENT_ID, device_code: String(dc.device_code),
    });
    if ("access_token" in resp) {
      cache.write(resp);
      console.log(`Signed in (draft-only) - token cached at ${cache.path}`);
      return;
    }
    if (resp.error === "authorization_pending") continue;
    if (resp.error === "slow_down") { interval += 5; continue; }
    throw new OutlookDraftError("login_failed", String(resp.error_description || resp.error || "device code authentication failed"));
  }
  throw new OutlookDraftError("login_timeout", "device code expired before sign-in completed");
}

// --------------------------------------------------------------- draft writes

function validateSubject(subject: unknown): string {
  if (typeof subject !== "string" || !subject.trim()) throw new OutlookDraftError("invalid_subject", "subject must be a non-empty string");
  if (hasBadChars(subject, false)) throw new OutlookDraftError("invalid_subject", "subject must not contain control characters or newlines");
  return subject.trim();
}

function validateHtmlBody(htmlBody: unknown): string {
  if (typeof htmlBody !== "string" || !htmlBody.trim()) throw new OutlookDraftError("invalid_body", "html_body must be a non-empty string");
  return htmlBody;
}

function validateWebLink(webLink: unknown): string {
  if (typeof webLink !== "string" || !webLink.startsWith("https://")) {
    throw new OutlookDraftError("unsafe_web_link", `Graph response missing safe https:// webLink: ${pyRepr(webLink)}`);
  }
  if (hasBadChars(webLink, true)) throw new OutlookDraftError("unsafe_web_link", "Graph response webLink contains illegal characters");
  let parsed: URL;
  try { parsed = new URL(webLink); }
  catch { throw new OutlookDraftError("unsafe_web_link", `Graph response returned malformed webLink: ${pyRepr(webLink)}`); }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new OutlookDraftError("unsafe_web_link", `Graph response returned malformed webLink: ${pyRepr(webLink)}`);
  }
  return webLink;
}

export async function createDraft(
  subject: string,
  html: string,
  opts: { to?: string[]; cc?: string[]; tenant?: string; cache?: TokenCache; now?: () => number; postFormFn?: PostFormFn; httpJsonFn?: HttpJsonFn } = {},
): Promise<{ id: unknown; web_link: string; subject: string }> {
  const cleanTenant = validateTenant(opts.tenant ?? DEFAULT_TENANT);
  const cleanSubject = validateSubject(subject);
  const cleanBody = validateHtmlBody(html);
  const toRecipients = validateRecipients(opts.to ?? null);
  const ccRecipients = validateRecipients(opts.cc ?? null);

  const token = await accessToken(opts.cache ?? new TokenCache(), { tenant: cleanTenant, now: opts.now, post: opts.postFormFn ?? postForm });
  const payload: JsonObject = { subject: cleanSubject, body: { contentType: "HTML", content: cleanBody } };
  if (toRecipients.length > 0) payload.toRecipients = toRecipients;
  if (ccRecipients.length > 0) payload.ccRecipients = ccRecipients;

  const [status, resp] = await (opts.httpJsonFn ?? httpJson)("POST", GRAPH_MESSAGES_URL, token, payload);
  if (status >= 400) {
    const err = (isObj(resp) && isObj(resp.error) ? resp.error : {}) as JsonObject;
    throw new OutlookDraftError(String(err.code || `http_${status}`), String(err.message || JSON.stringify(resp).slice(0, 200)));
  }
  if (!isObj(resp)) throw new OutlookDraftError("invalid_response", "Graph returned non-object response");
  return { id: resp.id ?? null, web_link: validateWebLink(resp.webLink), subject: String(resp.subject || cleanSubject) };
}

export async function doctor(opts: { tenant?: string; cache?: TokenCache; now?: () => number; postFormFn?: PostFormFn; httpJsonFn?: HttpJsonFn } = {}): Promise<JsonObject> {
  const cleanTenant = validateTenant(opts.tenant ?? DEFAULT_TENANT);
  const now = opts.now ?? (() => Date.now() / 1000);
  const tokCache = opts.cache ?? new TokenCache();
  const cached = tokCache.read();
  const out: JsonObject = {
    cache: tokCache.path, tenant: cleanTenant, scopes: [...SCOPES],
    cache_present: cached !== null, has_refresh_token: Boolean(cached && cached.refresh_token),
    access_token: "none", auth: "missing",
  };
  if (cached !== null) {
    const left = Math.trunc(Number(cached.expires_at ?? 0) - now());
    out.access_token = left > 0 ? `valid ${left}s` : "expired (refreshes on use)";
    try {
      const tok = await accessToken(tokCache, { tenant: cleanTenant, now, post: opts.postFormFn ?? postForm });
      const [status, body] = await (opts.httpJsonFn ?? httpJson)("GET", `${GRAPH_DRAFTS_URL}?$select=id,displayName,totalItemCount`, tok);
      if (status >= 400) {
        const err = (isObj(body) && isObj(body.error) ? body.error : {}) as JsonObject;
        out.auth = `fail: ${err.code || `http_${status}`}`;
      } else {
        out.auth = "ok";
        if (isObj(body)) { out.drafts_folder = body.displayName ?? null; out.drafts_count = body.totalItemCount ?? null; }
      }
    } catch (exc) {
      if (exc instanceof OutlookDraftError) out.auth = `fail: ${exc.code}`;
      else throw exc;
    }
  }
  return out;
}

// ------------------------------------------------------------------------ CLI

export function splitAddrs(value?: string | string[] | null): string[] {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) for (const part of item.split(",")) out.push(part.trim());
  return out;
}

interface ParsedCli {
  cmd: "login" | "doctor" | "create";
  tenant: string | null; ledger: string | null; deviceCode: boolean; json: boolean;
  subject: string | null; htmlFile: string | null; to: string[]; cc: string[];
}

function parseCli(argv: string[]): ParsedCli | number {
  if (argv.length === 0) { process.stderr.write("usage: outlook_draft.py [-h] {login,doctor,create} ...\n"); return 2; }
  if (argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write("usage: outlook_draft.py [-h] {login,doctor,create} ...\n\nDraft-only Microsoft Graph Outlook helper (Mail.ReadWrite).\n");
    return 0;
  }
  const cmd = argv[0];
  if (cmd !== "login" && cmd !== "doctor" && cmd !== "create") {
    process.stderr.write(`usage: outlook_draft.py [-h] {login,doctor,create} ...\noutlook_draft.py: error: argument cmd: invalid choice: ${pyRepr(cmd)} (choose from login, doctor, create)\n`);
    return 2;
  }
  const res: ParsedCli = { cmd, tenant: null, ledger: null, deviceCode: false, json: false, subject: null, htmlFile: null, to: [], cc: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === "-h" || raw === "--help") { process.stdout.write(`usage: outlook_draft.py ${cmd} [options]\n`); return 0; }
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq !== -1 ? raw.slice(0, eq) : raw;
    const nextVal = (): string | null => {
      if (eq !== -1) return raw.slice(eq + 1);
      if (i + 1 < argv.length) { i += 1; return argv[i]!; }
      process.stderr.write(`outlook_draft.py ${cmd}: error: argument ${flag}: expected one argument\n`);
      return null;
    };
    if (flag === "--tenant") { const v = nextVal(); if (v === null) return 2; res.tenant = v; }
    else if (flag === "--ledger") { const v = nextVal(); if (v === null) return 2; res.ledger = v; }
    else if (flag === "--device-code" && cmd === "login") res.deviceCode = true;
    else if (flag === "--json" && (cmd === "doctor" || cmd === "create")) res.json = true;
    else if (flag === "--subject" && cmd === "create") { const v = nextVal(); if (v === null) return 2; res.subject = v; }
    else if (flag === "--html-file" && cmd === "create") { const v = nextVal(); if (v === null) return 2; res.htmlFile = v; }
    else if (flag === "--to" && cmd === "create") { const v = nextVal(); if (v === null) return 2; res.to.push(v); }
    else if (flag === "--cc" && cmd === "create") { const v = nextVal(); if (v === null) return 2; res.cc.push(v); }
    else { process.stderr.write(`outlook_draft.py ${cmd}: error: unrecognized arguments: ${raw}\n`); return 2; }
  }
  if (cmd === "create") {
    const missing = [...(res.subject === null ? ["--subject"] : []), ...(res.htmlFile === null ? ["--html-file"] : [])];
    if (missing.length > 0) {
      process.stderr.write(`outlook_draft.py create: error: the following arguments are required: ${missing.join(", ")}\n`);
      return 2;
    }
  }
  return res;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseCli(argv);
  if (typeof parsed === "number") return parsed;
  const cache = new TokenCache();
  let data: JsonObject;
  try {
    const tenant = resolveTenant({ tenant: parsed.tenant, ledgerPath: parsed.ledger });
    if (parsed.cmd === "login") {
      if (parsed.deviceCode) await loginDeviceCode(cache, { tenant });
      else await loginPkce(cache, { tenant });
      return 0;
    }
    if (parsed.cmd === "doctor") {
      data = await doctor({ tenant, cache });
    } else {
      const hf = path.normalize(parsed.htmlFile!);
      let htmlBody: string;
      try { htmlBody = readFileSync(hf, "utf8"); }
      catch (exc) { throw new OutlookDraftError("read_failed", `cannot read ${hf}: ${errMsg(exc)}`); }
      data = await createDraft(parsed.subject!, htmlBody, { to: splitAddrs(parsed.to), cc: splitAddrs(parsed.cc), tenant, cache });
    }
  } catch (exc) {
    if (exc instanceof OutlookDraftError) {
      if (parsed.json) console.log(pyJsonDumps({ ok: false, error: { code: exc.code, message: exc.message } }, null));
      else console.error(`outlook_draft: ${exc.code}: ${exc.message}`);
      return 1;
    }
    throw exc;
  }
  console.log(pyJsonDumps(parsed.json ? { ok: true, data } : data, 2));
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}
