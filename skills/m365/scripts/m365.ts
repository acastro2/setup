#!/usr/bin/env bun
/**
 * m365 — read-only CLI for your own mail, calendar, Teams and SharePoint.
 *
 * Read-only by construction: there is no command that writes, sends or deletes.
 * Auth: authorization code + PKCE with a loopback redirect, refresh token cached on disk.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e"; // Microsoft Graph Command Line Tools (public client)
export const TENANT = "2dc14abb-7941-4377-a7d2-59f436e42867";
export const SCOPES = [
  "User.Read", "Chat.Read", "ChannelMessage.Read.All", "Sites.Read.All",
  "Team.ReadBasic.All", "TeamMember.Read.All", "Channel.ReadBasic.All",
  "Mail.Read", "Calendars.Read", "OnlineMeetings.Read", "offline_access",
];
export const AUTHORITY = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0`;
export const GRAPH = "https://graph.microsoft.com/v1.0";
export const CACHE_PATH = process.env.M365_CACHE ?? join(homedir(), ".m365-readonly", "token.json");

type JsonObj = Record<string, any>;
export type Transport = (
  method: string,
  url: string,
  token: string,
  body?: JsonObj | null,
) => Promise<[number, JsonObj]> | [number, JsonObj];
export type PostFormFn = (url: string, form: Record<string, string>) => Promise<JsonObj> | JsonObj;

export class CliError extends Error {
  code: string;
  override message: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "CliError";
    this.code = code;
    this.message = message;
  }
  override toString(): string {
    return `${this.code}: ${this.message}`;
  }
}

// ------------------------------------------------------------ Python helpers

const sliceCp = (s: string, n: number): string => (n <= 0 ? "" : [...s].slice(0, n).join(""));
const pyStrip = (s: string, chars: string): string => {
  const set = new Set([...chars]);
  const arr = [...s];
  let i = 0, j = arr.length;
  while (i < j && set.has(arr[i]!)) i++;
  while (j > i && set.has(arr[j - 1]!)) j--;
  return arr.slice(i, j).join("");
};
const escAscii = (s: string): string =>
  s.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Match Python json.dumps (ensure_ascii=True, ", "/": " compact or ","/": " indented). */
export function pyJsonDumps(val: unknown, opts: { indent?: number | null; sortKeys?: boolean; defaultStr?: boolean } = {}): string {
  const indent = opts.indent ?? null;
  const itemSep = indent === null ? ", " : ",";
  const pad = (lvl: number) => (indent === null ? "" : " ".repeat(indent * lvl));
  const nl = indent === null ? "" : "\n";
  const fmt = (v: unknown, lvl: number): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return Number.isNaN(v) ? "NaN" : Number.isFinite(v) ? JSON.stringify(v) : v > 0 ? "Infinity" : "-Infinity";
    if (typeof v === "string") return escAscii(JSON.stringify(v));
    if (Array.isArray(v)) {
      if (v.length === 0) return "[]";
      return `[${nl}${v.map((x) => `${pad(lvl + 1)}${fmt(x, lvl + 1)}`).join(`${itemSep}${nl}`)}${nl}${pad(lvl)}]`;
    }
    if (typeof v === "object") {
      const keys = Object.keys(v as JsonObj);
      if (opts.sortKeys) keys.sort();
      if (keys.length === 0) return "{}";
      return `{${nl}${keys.map((k) => `${pad(lvl + 1)}${escAscii(JSON.stringify(k))}: ${fmt((v as JsonObj)[k], lvl + 1)}`).join(`${itemSep}${nl}`)}${nl}${pad(lvl)}}`;
    }
    if (opts.defaultStr) return escAscii(JSON.stringify(String(v)));
    throw new TypeError(`Object of type ${typeof v} is not JSON serializable`);
  };
  return fmt(val, 0);
}

/** Match Python urllib.parse.quote_plus (safe: A-Za-z0-9-._~, space as +, uppercase %XX). */
export function pyUrlencode(params: Record<string, unknown>): string {
  const enc = (s: string): string => {
    let out = "";
    for (const byte of Buffer.from(s, "utf8")) {
      if (byte === 0x20) out += "+";
      else if (
        (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) ||
        (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x2e ||
        byte === 0x5f || byte === 0x7e
      ) out += String.fromCharCode(byte);
      else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    return out;
  };
  return Object.entries(params).map(([k, v]) => `${enc(String(k))}=${enc(v === null ? "None" : String(v))}`).join("&");
}

/** Match Python repr()/str() on decoded JSON values (used for fallback HTTP error messages). */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    let s = "";
    for (const ch of v) {
      const cp = ch.codePointAt(0)!;
      if (ch === "\\") s += "\\\\";
      else if (ch === q) s += `\\${q}`;
      else if (ch === "\n") s += "\\n";
      else if (ch === "\r") s += "\\r";
      else if (ch === "\t") s += "\\t";
      else if (cp < 0x20 || cp === 0x7f) s += `\\x${cp.toString(16).padStart(2, "0")}`;
      else s += ch;
    }
    return `${q}${s}${q}`;
  }
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (typeof v === "object") {
    return `{${Object.entries(v as JsonObj).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  }
  return String(v);
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

// Minimal difflib.get_close_matches(n=1, cutoff=0.6) for Python 3.15 argparse suggestions.
function closeMatch(word: string, choices: string[], cutoff = 0.6): string | null {
  const matches = (a: string, a0: number, a1: number, b: string, b0: number, b1: number): number => {
    let bi = a0, bj = b0, bs = 0;
    const prev = new Map<number, number>();
    for (let i = a0; i < a1; i++) {
      const next = new Map<number, number>();
      for (let j = b0; j < b1; j++) {
        if (a[i] === b[j]) {
          const k = (prev.get(j - 1) ?? 0) + 1;
          next.set(j, k);
          if (k > bs) { bi = i - k + 1; bj = j - k + 1; bs = k; }
        }
      }
      prev.clear();
      for (const [k, v] of next) prev.set(k, v);
    }
    if (bs === 0) return 0;
    return bs + matches(a, a0, bi, b, b0, bj) + matches(a, bi + bs, a1, b, bj + bs, b1);
  };
  let best: string | null = null, bestR = cutoff;
  for (const c of choices) {
    const r = word.length + c.length === 0 ? 1 : (2 * matches(word, 0, word.length, c, 0, c.length)) / (word.length + c.length);
    if (r >= bestR) {
      if (r > bestR || best === null) { bestR = r; best = c; }
    }
  }
  return best;
}

// --------------------------------------------------------------- token cache

/** Filesystem seam. Owns one file, mode 0600. */
export class TokenCache {
  path: string;
  constructor(path: string = CACHE_PATH) {
    this.path = path;
  }
  read(): JsonObj | null {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as JsonObj) : null;
  }
  write(tokens: JsonObj): void {
    const parent = dirname(this.path);
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
    if (!existsSync(this.path)) writeFileSync(this.path, "", { mode: 0o600 });
    if (!("access_token" in tokens)) throw new Error("KeyError: 'access_token'");
    const body = pyJsonDumps({
      refresh_token: tokens.refresh_token ?? null,
      access_token: tokens.access_token,
      expires_at: Date.now() / 1000 + Math.trunc(Number(tokens.expires_in ?? 3600)) - 120,
    }, { indent: 2 });
    writeFileSync(this.path, body, "utf8");
    chmodSync(this.path, 0o600);
  }
  clear(): boolean {
    if (existsSync(this.path)) { unlinkSync(this.path); return true; }
    return false;
  }
}

// ---------------------------------------------------------------------- auth

/** Network seam. */
export async function post_form(url: string, form: Record<string, string>): Promise<JsonObj> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: pyUrlencode(form),
    signal: AbortSignal.timeout(45_000),
  });
  const raw = await res.text();
  if (res.ok) return JSON.parse(raw) as JsonObj;
  try {
    return { __status: res.status, ...(JSON.parse(raw || "{}") as JsonObj) };
  } catch {
    return { __status: res.status, error: "http_error" };
  }
}

export async function access_token(
  cache: { read(): JsonObj | null; write(tokens: JsonObj): void },
  now: () => number = () => Date.now() / 1000,
  post: PostFormFn = post_form,
): Promise<string> {
  const cached = cache.read();
  if (cached === null) throw new CliError("no_token", "not signed in - run: m365 login");
  if (cached.access_token && now() < (cached.expires_at ?? 0)) return cached.access_token as string;
  const r = await post(`${AUTHORITY}/token`, {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: cached.refresh_token as string,
    scope: SCOPES.join(" "),
  });
  if (!("access_token" in r)) {
    throw new CliError("refresh_failed", (r.error_description || r.error || "unknown") as string);
  }
  cache.write(r);
  return r.access_token as string;
}

function pkcePair(): [string, string] {
  const verifier = b64url(randomBytes(64));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return [verifier, challenge];
}

function openBrowser(url: string): void {
  try {
    const cmd = process.env.BROWSER || (process.platform === "darwin" ? "open" : "xdg-open");
    const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export async function login(cache: TokenCache): Promise<void> {
  let got: Record<string, string> = {};
  let resolveGot!: () => void;
  const gotPromise = new Promise<void>((r) => { resolveGot = r; });
  const body = Buffer.from("<html><body style='font-family:system-ui;padding:40px'><h2>Signed in.</h2></body></html>");
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    got = {};
    for (const [k, v] of u.searchParams) { if (!(k in got)) got[k] = v; }
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": String(body.length) });
    res.end(body);
    resolveGot();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://localhost:${port}`;
  const [verifier, challenge] = pkcePair();
  const state = b64url(randomBytes(16));
  const url = `${AUTHORITY}/authorize?${pyUrlencode({
    client_id: CLIENT_ID, response_type: "code", redirect_uri: redirectUri,
    response_mode: "query", scope: SCOPES.join(" "), state,
    code_challenge: challenge, code_challenge_method: "S256",
  })}`;
  process.stdout.write(`\nOpening your browser. If it does not open, paste this:\n\n${url}\n\n`);
  openBrowser(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    gotPromise,
    new Promise<void>((r) => { timer = setTimeout(r, 240_000); }),
  ]);
  if (timer) clearTimeout(timer);
  server.close();
  if (got.state !== state) throw new CliError("login_failed", "state mismatch or no callback");
  if (!("code" in got)) throw new CliError("login_failed", got.error_description || got.error || "no code");
  const tokens = await post_form(`${AUTHORITY}/token`, {
    grant_type: "authorization_code", client_id: CLIENT_ID, code: got.code!,
    redirect_uri: redirectUri, code_verifier: verifier,
  });
  if (!("access_token" in tokens)) {
    throw new CliError("login_failed", (tokens.error_description || "token exchange failed") as string);
  }
  cache.write(tokens);
  process.stdout.write(`signed in - token cached at ${cache.path}\n`);
}

// --------------------------------------------------------------------- graph

function validateGraphUrl(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    throw new CliError("invalid_url", "only https://graph.microsoft.com URLs are allowed");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "graph.microsoft.com" ||
    (parsed.port !== "" && parsed.port !== "443") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new CliError("invalid_url", "only https://graph.microsoft.com URLs are allowed");
  }
  return url;
}

function graphUrl(p: string): string {
  return validateGraphUrl(p.startsWith("/") && !p.startsWith("//") ? `${GRAPH}${p}` : p);
}

/** Network seam. Returns [status, parsed]. */
export async function http_json(
  method: string,
  url: string,
  token: string,
  body: JsonObj | null = null,
): Promise<[number, JsonObj]> {
  validateGraphUrl(url);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body !== null ? pyJsonDumps(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.ok) return [res.status, buf.length ? (JSON.parse(new TextDecoder().decode(buf)) as JsonObj) : {}];
  if (buf.length === 0) return [res.status, {}];
  const txt = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  try { return [res.status, JSON.parse(txt) as JsonObj]; } catch {
    return [res.status, { raw: sliceCp(txt, 200) }];
  }
}

export class Graph {
  private _token: () => Promise<string> | string;
  private _transport: Transport;
  constructor(tokenFn: () => Promise<string> | string, transport: Transport = http_json) {
    this._token = tokenFn;
    this._transport = transport;
  }
  async get(path: string, params: Record<string, unknown> | null = null): Promise<JsonObj> {
    let url = graphUrl(path);
    if (params && Object.keys(params).length > 0) {
      url += (url.includes("?") ? "&" : "?") + pyUrlencode(params);
    }
    const [status, body] = await this._transport("GET", url, await this._token());
    if (status >= 400) {
      const err = (body.error || {}) as JsonObj;
      throw new CliError((err.code || `http_${status}`) as string, (err.message || sliceCp(pyRepr(body), 200)) as string);
    }
    return body;
  }
  async post(path: string, payload: JsonObj): Promise<JsonObj> {
    const url = graphUrl(path);
    const [status, body] = await this._transport("POST", url, await this._token(), payload);
    if (status >= 400) {
      const err = (body.error || {}) as JsonObj;
      throw new CliError((err.code || `http_${status}`) as string, (err.message || sliceCp(pyRepr(body), 200)) as string);
    }
    return body;
  }
  async search(entity: string, query: string, limit: number): Promise<JsonObj[]> {
    const out = await this.post("/search/query", {
      requests: [{ entityTypes: [entity], query: { queryString: query }, from: 0, size: limit }],
    });
    const container = out.value?.[0]?.hitsContainers?.[0];
    return Array.isArray(container?.hits) ? container.hits : [];
  }
}

export const _runtime = { Graph };

// ------------------------------------------------------------------ commands

export function _trim_message(m: JsonObj): JsonObj {
  return {
    id: m.id ?? null, subject: m.subject ?? null,
    from: m.from?.emailAddress?.address ?? null,
    received: m.receivedDateTime ?? null, preview: sliceCp(m.bodyPreview || "", 300),
    unread: m.isRead === false, webLink: m.webLink ?? null,
  };
}

export function _trim_event(e: JsonObj): JsonObj {
  return {
    id: e.id ?? null, subject: e.subject ?? null,
    start: e.start?.dateTime ?? null, end: e.end?.dateTime ?? null,
    organizer: e.organizer?.emailAddress?.name ?? null,
    online: Boolean(e.onlineMeeting),
  };
}

export async function cmd_mail_search(g: Graph, a: JsonObj): Promise<JsonObj> {
  const params: Record<string, unknown> = {
    $top: a.limit, $select: "id,subject,from,receivedDateTime,bodyPreview,isRead,webLink",
  };
  if (a.query) params.$search = `"${a.query}"`;
  else params.$orderby = "receivedDateTime desc";
  if (a.sender) params.$filter = `contains(from/emailAddress/address,'${a.sender}')`;
  if (a.after) {
    delete params.$search;
    params.$filter = pyStrip(`${String(params.$filter ?? "")} and receivedDateTime ge ${a.after}`, " and");
  }
  const value = (await g.get("/me/messages", params)).value ?? [];
  return { messages: (value as JsonObj[]).map(_trim_message) };
}

export async function cmd_mail_read(g: Graph, a: JsonObj): Promise<JsonObj> {
  const m = await g.get(`/me/messages/${a.id}`, {
    $select: "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,webLink",
  });
  m.body = sliceCp((m.body || {}).content || "", a.max_chars);
  return { message: m };
}

export async function cmd_calendar_search(g: Graph, a: JsonObj): Promise<JsonObj> {
  const params: Record<string, unknown> = {
    $top: a.limit, $select: "id,subject,start,end,organizer,onlineMeeting", $orderby: "start/dateTime",
  };
  if (a.after) params.$filter = `start/dateTime ge '${a.after}'`;
  if (a.before) {
    params.$filter = pyStrip(`${String(params.$filter ?? "")} and start/dateTime le '${a.before}'`, " and");
  }
  const value = (await g.get("/me/events", params)).value ?? [];
  return { events: (value as JsonObj[]).map(_trim_event) };
}

export async function cmd_teams_chats(g: Graph, a: JsonObj): Promise<JsonObj> {
  const chats = (await g.get("/me/chats", {
    $top: a.limit, $select: "id,topic,chatType,lastUpdatedDateTime",
  })).value ?? [];
  return { chats };
}

export async function cmd_teams_messages(g: Graph, a: JsonObj): Promise<JsonObj> {
  const raw = ((await g.get(`/me/chats/${a.chat}/messages`, { $top: a.limit })).value ?? []) as JsonObj[];
  return {
    messages: raw
      .filter((m) => Boolean((m.body || {}).content))
      .map((m) => ({
        from: m.from?.user?.displayName ?? null,
        when: m.createdDateTime ?? null,
        text: sliceCp((m.body || {}).content || "", a.max_chars),
      })),
  };
}

export async function cmd_teams_search(g: Graph, a: JsonObj): Promise<JsonObj> {
  const hits = await g.search("chatMessage", a.query, a.limit);
  return { hits: hits.map((h) => ({ id: h.hitId ?? null, summary: h.summary ?? null })) };
}

export async function cmd_sharepoint_search(g: Graph, a: JsonObj): Promise<JsonObj> {
  if (a.sites) {
    const sites = (await g.get("/sites", { search: a.query, $select: "id,displayName,webUrl", $top: a.limit })).value ?? [];
    return { sites };
  }
  const hits = await g.search("driveItem", a.query, a.limit);
  return {
    documents: hits.map((h) => ({
      name: h.resource?.name ?? null,
      webUrl: h.resource?.webUrl ?? null,
      site: h.resource?.parentReference?.siteId ?? null,
    })),
  };
}

export async function cmd_sharepoint_read(g: Graph, a: JsonObj): Promise<JsonObj> {
  const target = String(a.target);
  const item = target.startsWith("http") && target.includes("sharepoint.com") && !target.includes("/:")
    ? await g.get(`/shares/u!${b64url(Buffer.from(target, "utf8"))}/driveItem`)
    : await g.get(`/drives/${a.drive ?? "None"}/items/${target}`);
  return {
    item: {
      name: item.name ?? null, size: item.size ?? null, webUrl: item.webUrl ?? null,
      downloadUrl: item["@microsoft.graph.downloadUrl"] ?? null,
      lastModified: item.lastModifiedDateTime ?? null,
    },
  };
}

export async function cmd_doctor(g: Graph, _a: JsonObj): Promise<JsonObj> {
  const cache = new TokenCache();
  const cached = cache.read();
  const out: JsonObj = {
    cache: cache.path, cache_present: cached !== null,
    has_refresh_token: Boolean(cached && cached.refresh_token),
    access_token: "none", auth: "missing",
  };
  if (cached && Object.keys(cached).length > 0) {
    const left = Math.trunc((cached.expires_at ?? 0) - Date.now() / 1000);
    out.access_token = left > 0 ? `valid ${left}s` : "expired (refreshes on use)";
    try {
      const me = await g.get("/me", { $select: "displayName,userPrincipalName" });
      out.auth = "ok";
      out.user = me.userPrincipalName ?? null;
      const checks: [string, string, Record<string, unknown>][] = [
        ["mail", "/me/messages", { $top: 1 }],
        ["calendar", "/me/events", { $top: 1 }],
        ["teams", "/me/chats", { $top: 1 }],
        ["sharepoint", "/sites", { search: "a", $top: 1 }],
      ];
      for (const [label, path, params] of checks) {
        try { await g.get(path, params); out[label] = "ok"; }
        catch (e) { if (e instanceof CliError) out[label] = `fail: ${e.code}`; else throw e; }
      }
    } catch (e) {
      if (e instanceof CliError) out.auth = `fail: ${e.code}`; else throw e;
    }
  }
  return out;
}

// -------------------------------------------------------------------- parser

const HELP: Record<string, string> = {
  root: [
    "usage: m365 [-h] [--json]",
    "            {login,logout,whoami,doctor,mail,calendar,teams,sharepoint,request} ...",
    "",
    "Read your own mail, calendar, Teams and SharePoint.",
    "",
    "positional arguments:",
    "  {login,logout,whoami,doctor,mail,calendar,teams,sharepoint,request}",
    "    login               sign in and cache a refresh token",
    "    logout              delete the cached token",
    "    whoami              show the signed-in account",
    "    doctor              check auth and which surfaces respond",
    "    mail                mail",
    "    calendar            calendar",
    "    teams               Teams",
    "    sharepoint          SharePoint",
    "    request             raw read-only Graph GET",
    "",
    "options:",
    "  -h, --help            show this help message and exit",
    "  --json                machine-readable output",
  ].join("\n"),
  login: "usage: m365 login [-h]\n\noptions:\n  -h, --help  show this help message and exit",
  logout: "usage: m365 logout [-h]\n\noptions:\n  -h, --help  show this help message and exit",
  whoami: "usage: m365 whoami [-h]\n\noptions:\n  -h, --help  show this help message and exit",
  doctor: "usage: m365 doctor [-h]\n\noptions:\n  -h, --help  show this help message and exit",
  mail: "usage: m365 mail [-h] {search,read} ...\n\npositional arguments:\n  {search,read}\n\noptions:\n  -h, --help     show this help message and exit",
  "mail search": "usage: m365 mail search [-h] [--sender SENDER] [--after AFTER] [--limit LIMIT]\n                        [query]\n\npositional arguments:\n  query\n\noptions:\n  -h, --help       show this help message and exit\n  --sender SENDER\n  --after AFTER\n  --limit LIMIT",
  "mail read": "usage: m365 mail read [-h] [--max-chars MAX_CHARS] id\n\npositional arguments:\n  id\n\noptions:\n  -h, --help            show this help message and exit\n  --max-chars MAX_CHARS",
  calendar: "usage: m365 calendar [-h] {search} ...\n\npositional arguments:\n  {search}\n\noptions:\n  -h, --help  show this help message and exit",
  "calendar search": "usage: m365 calendar search [-h] [--after AFTER] [--before BEFORE]\n                            [--limit LIMIT]\n\noptions:\n  -h, --help       show this help message and exit\n  --after AFTER\n  --before BEFORE\n  --limit LIMIT",
  teams: "usage: m365 teams [-h] {chats,messages,search} ...\n\npositional arguments:\n  {chats,messages,search}\n\noptions:\n  -h, --help            show this help message and exit",
  "teams chats": "usage: m365 teams chats [-h] [--limit LIMIT]\n\noptions:\n  -h, --help     show this help message and exit\n  --limit LIMIT",
  "teams messages": "usage: m365 teams messages [-h] [--limit LIMIT] [--max-chars MAX_CHARS] chat\n\npositional arguments:\n  chat\n\noptions:\n  -h, --help            show this help message and exit\n  --limit LIMIT\n  --max-chars MAX_CHARS",
  "teams search": "usage: m365 teams search [-h] [--limit LIMIT] query\n\npositional arguments:\n  query\n\noptions:\n  -h, --help     show this help message and exit\n  --limit LIMIT",
  sharepoint: "usage: m365 sharepoint [-h] {search,read} ...\n\npositional arguments:\n  {search,read}\n\noptions:\n  -h, --help     show this help message and exit",
  "sharepoint search": "usage: m365 sharepoint search [-h] [--sites] [--limit LIMIT] query\n\npositional arguments:\n  query\n\noptions:\n  -h, --help     show this help message and exit\n  --sites\n  --limit LIMIT",
  "sharepoint read": "usage: m365 sharepoint read [-h] [--drive DRIVE] target\n\npositional arguments:\n  target\n\noptions:\n  -h, --help     show this help message and exit\n  --drive DRIVE",
  request: "usage: m365 request [-h] [--param PARAM] path\n\npositional arguments:\n  path\n\noptions:\n  -h, --help     show this help message and exit\n  --param PARAM",
};

const USAGE: Record<string, string> = Object.fromEntries(
  Object.entries(HELP).map(([k, v]) => [k, v.split("\n\n")[0]!]),
);

const CMDS = ["login", "logout", "whoami", "doctor", "mail", "calendar", "teams", "sharepoint", "request"];
const SUBS: Record<string, string[]> = {
  mail: ["search", "read"], calendar: ["search"], teams: ["chats", "messages", "search"], sharepoint: ["search", "read"],
};

interface OptSpec { key: string; type?: "int" | "bool" | "append"; def?: unknown }
interface CmdSpec { opts: Record<string, OptSpec>; pos: { key: string; optional?: boolean }[] }
const SPECS: Record<string, CmdSpec> = {
  login: { opts: {}, pos: [] },
  logout: { opts: {}, pos: [] },
  whoami: { opts: {}, pos: [] },
  doctor: { opts: {}, pos: [] },
  "mail search": { opts: { "--sender": { key: "sender" }, "--after": { key: "after" }, "--limit": { key: "limit", type: "int", def: 20 } }, pos: [{ key: "query", optional: true }] },
  "mail read": { opts: { "--max-chars": { key: "max_chars", type: "int", def: 4000 } }, pos: [{ key: "id" }] },
  "calendar search": { opts: { "--after": { key: "after" }, "--before": { key: "before" }, "--limit": { key: "limit", type: "int", def: 20 } }, pos: [] },
  "teams chats": { opts: { "--limit": { key: "limit", type: "int", def: 25 } }, pos: [] },
  "teams messages": { opts: { "--limit": { key: "limit", type: "int", def: 50 }, "--max-chars": { key: "max_chars", type: "int", def: 400 } }, pos: [{ key: "chat" }] },
  "teams search": { opts: { "--limit": { key: "limit", type: "int", def: 25 } }, pos: [{ key: "query" }] },
  "sharepoint search": { opts: { "--sites": { key: "sites", type: "bool", def: false }, "--limit": { key: "limit", type: "int", def: 20 } }, pos: [{ key: "query" }] },
  "sharepoint read": { opts: { "--drive": { key: "drive" } }, pos: [{ key: "target" }] },
  request: { opts: { "--param": { key: "param", type: "append", def: [] } }, pos: [{ key: "path" }] },
};

type ParseOut = { help?: string; error?: string; args?: JsonObj };

function argErr(key: string, msg: string): ParseOut {
  const prog = key === "root" ? "m365" : `m365 ${key}`;
  return { error: `${USAGE[key]}\n${prog}: error: ${msg}` };
}

function invalidChoice(key: string, dest: string, val: string, choices: string[]): ParseOut {
  const closest = closeMatch(val, choices);
  const hint = closest ? `, maybe you meant ${pyRepr(closest)}?` : "";
  return argErr(key, `argument ${dest}: invalid choice: ${pyRepr(val)}${hint} (choose from ${choices.map(pyRepr).join(", ")})`);
}

const isNegNum = (s: string): boolean => /^-\d+(?:\.\d+)?$/.test(s);
const parsePyInt = (s: string): number | null => {
  const t = s.trim();
  if (!/^[+-]?\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
};

export function parse_args(argv: string[]): ParseOut {
  const out: JsonObj = { json: false };
  const rootExtras: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const t = argv[i]!;
    if (t === "-h" || t === "--help") return { help: HELP.root };
    if (t === "--json") { out.json = true; i++; continue; }
    if (t === "--") { i++; break; }
    if (t.startsWith("-") && t !== "-") { rootExtras.push(t); i++; continue; }
    break;
  }
  const cmd = argv[i];
  if (cmd === undefined) return argErr("root", "the following arguments are required: cmd");
  if (!CMDS.includes(cmd)) return invalidChoice("root", "cmd", cmd, CMDS);
  out.cmd = cmd;
  i++;
  let specKey = cmd;
  if (cmd in SUBS) {
    const choices = SUBS[cmd]!;
    if (i < argv.length && (argv[i] === "-h" || argv[i] === "--help")) return { help: HELP[cmd] };
    const sub = argv[i];
    if (sub === undefined) return argErr(cmd, "the following arguments are required: sub");
    if (!choices.includes(sub)) return invalidChoice(cmd, "sub", sub, choices);
    out.sub = sub;
    specKey = `${cmd} ${sub}`;
    i++;
  }
  const spec = SPECS[specKey]!;
  for (const s of Object.values(spec.opts)) {
    out[s.key] = s.type === "append" ? [] : (s.def ?? null);
  }
  for (const p of spec.pos) out[p.key] = null;
  const extras: string[] = [];
  const positionals: string[] = [];
  let stopOpts = false;
  while (i < argv.length) {
    const t = argv[i]!;
    if (!stopOpts && t === "--") { stopOpts = true; i++; continue; }
    if (!stopOpts && (t === "-h" || t === "--help")) return { help: HELP[specKey] };
    if (!stopOpts && t.startsWith("-") && t !== "-") {
      const eq = t.indexOf("=");
      const name = eq >= 0 ? t.slice(0, eq) : t;
      const opt = spec.opts[name];
      if (!opt) {
        if (name === "--json" && eq < 0) { extras.push(t); i++; continue; }
        extras.push(t);
        i++;
        continue;
      }
      if (opt.type === "bool") {
        if (eq >= 0) return argErr(specKey, `argument ${name}: ignored explicit argument ${pyRepr(t.slice(eq + 1))}`);
        out[opt.key] = true;
        i++;
        continue;
      }
      let raw: string | undefined;
      if (eq >= 0) { raw = t.slice(eq + 1); i++; }
      else {
        const next = argv[i + 1];
        if (next === undefined || (next.startsWith("-") && next !== "-" && !isNegNum(next))) {
          return argErr(specKey, `argument ${name}: expected one argument`);
        }
        raw = next;
        i += 2;
      }
      if (opt.type === "int") {
        const n = parsePyInt(raw);
        if (n === null) return argErr(specKey, `argument ${name}: invalid int value: ${pyRepr(raw)}`);
        out[opt.key] = n;
      } else if (opt.type === "append") {
        (out[opt.key] as string[]).push(raw);
      } else {
        out[opt.key] = raw;
      }
      continue;
    }
    positionals.push(t);
    i++;
  }
  const missing: string[] = [];
  for (let p = 0; p < spec.pos.length; p++) {
    const def = spec.pos[p]!;
    if (p < positionals.length) out[def.key] = positionals[p];
    else if (!def.optional) missing.push(def.key);
  }
  if (missing.length > 0) return argErr(specKey, `the following arguments are required: ${missing.join(", ")}`);
  const rest = [...rootExtras, ...positionals.slice(spec.pos.length), ...extras];
  if (rest.length > 0) return argErr("root", `unrecognized arguments: ${rest.join(" ")}`);
  return { args: out };
}

export const HANDLERS: Record<string, (g: Graph, a: JsonObj) => Promise<JsonObj>> = {
  "mail search": cmd_mail_search, "mail read": cmd_mail_read,
  "calendar search": cmd_calendar_search,
  "teams chats": cmd_teams_chats, "teams messages": cmd_teams_messages, "teams search": cmd_teams_search,
  "sharepoint search": cmd_sharepoint_search, "sharepoint read": cmd_sharepoint_read,
};

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parse_args(argv);
  if (parsed.help) { process.stdout.write(`${parsed.help}\n`); return 0; }
  if (parsed.error) { process.stderr.write(`${parsed.error}\n`); return 2; }
  const args = parsed.args!;
  const cache = new TokenCache();
  let data: JsonObj;
  try {
    if (args.cmd === "login") { await login(cache); return 0; }
    if (args.cmd === "logout") { process.stdout.write(`${cache.clear() ? "token deleted" : "no token to delete"}\n`); return 0; }
    const g = new _runtime.Graph(() => access_token(cache));
    if (args.cmd === "doctor") data = await cmd_doctor(g, args);
    else if (args.cmd === "whoami") data = { user: await g.get("/me", { $select: "displayName,userPrincipalName" }) };
    else if (args.cmd === "request") {
      const params: Record<string, string> = {};
      for (const p of args.param as string[]) {
        const eq = p.indexOf("=");
        if (eq < 0) throw new Error(`ValueError: dictionary update sequence element #${Object.keys(params).length} has length 1; 2 is required`);
        params[p.slice(0, eq)] = p.slice(eq + 1);
      }
      data = { response: await g.get(args.path as string, Object.keys(params).length ? params : null) };
    } else {
      data = await HANDLERS[`${args.cmd} ${args.sub}`]!(g, args);
    }
  } catch (e) {
    if (e instanceof CliError) {
      if (args.json) process.stdout.write(`${pyJsonDumps({ ok: false, error: { code: e.code, message: e.message } })}\n`);
      else process.stderr.write(`error: ${e.code}: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  const out = args.json ? { ok: true, data } : data;
  process.stdout.write(`${pyJsonDumps(out, { indent: 2, defaultStr: true })}\n`);
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
