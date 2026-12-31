#!/usr/bin/env bun
// Track verified procedure slugs in private state and suggest one save per slug.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const SLUG_RE = /^[a-z]{2,12}(?:-[a-z]{2,12}){1,3}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const ROOT = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "procedures");
class CliError extends Error {}
const fail = (message: string): never => { throw new CliError(message); };
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code;
const validSlug = (slug: string) => slug.length <= 40 && SLUG_RE.test(slug);
const out = (line: string) => { process.stdout.write(`${line}\n`); };

function checkBase(): void {
  if (!path.isAbsolute(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"))) fail("XDG_STATE_HOME must be absolute");
}

function ensureRoot(create: boolean): boolean {
  let st;
  try { st = lstatSync(ROOT); } catch (error) {
    if (codeOf(error) !== "ENOENT") fail("state directory is unsafe");
    if (!create) return false;
    try { mkdirSync(ROOT, { recursive: true, mode: 0o700 }); st = lstatSync(ROOT); } catch { fail("cannot create state directory"); }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail("state directory is unsafe");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) fail("state directory is unsafe");
  try { chmodSync(ROOT, 0o700); } catch { fail("state directory is unsafe"); }
  return true;
}

function readFirst(slug: string): string | null {
  const file = path.join(ROOT, `${slug}.first`);
  let pre;
  try { pre = lstatSync(file); } catch (error) { if (codeOf(error) === "ENOENT") return null; fail("first digest is unsafe"); }
  if (pre.isSymbolicLink() || !pre.isFile()) fail("first digest is unsafe");
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { fail("first digest is unsafe"); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== pre.dev || st.ino !== pre.ino) fail("first digest is unsafe");
    const buffer = Buffer.alloc(65);
    const length = readSync(fd, buffer, 0, 65, 0);
    const text = buffer.subarray(0, length).toString("utf8");
    if (st.size !== 64 || length !== 64 || !DIGEST_RE.test(text)) fail("first digest is malformed");
    return text;
  } finally { closeSync(fd); }
}

function publishFirst(slug: string, digest: string): boolean {
  const temp = path.join(ROOT, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    let fd: number;
    try { fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); } catch { fail("cannot write state"); }
    try { writeSync(fd, digest); } finally { closeSync(fd); }
    try { linkSync(temp, path.join(ROOT, `${slug}.first`)); return true; }
    catch (error) { if (codeOf(error) === "EEXIST") return false; fail("cannot write state"); }
  } finally { try { unlinkSync(temp); } catch {} }
}

function markSuggested(slug: string): boolean {
  const marker = path.join(ROOT, `${slug}.suggested`);
  try { const fd = openSync(marker, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); closeSync(fd); return true; }
  catch (error) {
    if (codeOf(error) !== "EEXIST") fail("cannot write suggestion marker");
    let st;
    try { st = lstatSync(marker); } catch { fail("suggestion marker is unsafe"); }
    if (st.isSymbolicLink() || !st.isFile()) fail("suggestion marker is unsafe");
    return false;
  }
}

const fingerprint = (session: string) => createHash("sha256").update(`procedures-chat-v1:${session}`).digest("hex");

function record(slug: string): void {
  const session = (process.env.OPENCODE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || "").trim();
  if (!session) { out("seen"); return; }
  ensureRoot(true);
  const digest = fingerprint(session);
  let existing = readFirst(slug);
  if (existing === null) {
    if (publishFirst(slug, digest)) { out("first"); return; }
    existing = readFirst(slug);
    if (existing === null) fail("state changed while recording");
  }
  if (existing === digest) { out("seen"); return; }
  out(markSuggested(slug) ? "suggest" : "seen");
}

function list(): void {
  if (!ensureRoot(false)) return;
  const slugs: string[] = [];
  for (const name of readdirSync(ROOT).sort()) {
    if (!name.endsWith(".first")) continue;
    const slug = name.slice(0, -".first".length);
    if (!validSlug(slug) || readFirst(slug) === null) fail("state contains an unsafe entry");
    slugs.push(slug);
  }
  if (slugs.length > 0) out(slugs.join("\n"));
}

function main(): void {
  checkBase();
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "list") return list();
  if (args.length === 2 && args[0] === "record") {
    if (!validSlug(args[1])) fail("slug must be two to four short lowercase words joined by hyphens");
    return record(args[1]);
  }
  fail("usage: repeat.ts list | record <slug>");
}

try { main(); }
catch (error) {
  if (error instanceof CliError) {
    process.stderr.write(`repeat: ${error.message}\n`);
    process.exit(2);
  }
  throw error;
}
