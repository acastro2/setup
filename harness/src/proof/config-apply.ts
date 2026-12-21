import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { consume, holds } from "../ledger/authority.ts"
import { getMeta, setMeta } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"
import { confirmOrOffer, sanitizeLine, type QuestionOfferResponse } from "../mcp/confirm.ts"

const FETCH_TIMEOUT_MS = 10_000
const GIT_TIMEOUT_MS = 30_000
const HARNESS_RE = /harness/i
const OPENCODE_FILE_RE = /^opencode\.jsonc?$/
const CLAUDE_FILE_RE = /^settings[^/\s"\\]*\.json$/
const REGULAR_MODE_RE = /^100[0-7]{3}$/

type RepoKind = "opencode" | "claude" | "either"

interface AllowedRepo {
  expectedReal: string
  kind: RepoKind
}

interface StoredConfigRequest {
  id: string
  session: string
  repo: string
  repoKind: RepoKind
  files: string[]
  why: string
  patch: string
  review: string
  digest: string
  reviewSeq: number
  state: "open" | "applied" | "failed"
  createdAt: number
}

export type ConfigRequestResult =
  { ok: true; requestId: string; digest8: string; review: string } | { ok: false; reason: string }

export type ConfigApplyResult = { ok: true; sha: string; url: string | null } | { ok: false; reason: string }

export type ConfigApplyToolResult = ConfigApplyResult | QuestionOfferResponse

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")
export const configRequestKey = (id: string) => `config_request:${id}`
export const configTarget = (id: string, digest: string) => `config-apply ${id} ${digest}`

export function formatReview(why: string, patch: string): string {
  const cleanWhy = why.trim().replace(/\r?\n/g, " ")
  return `Why: ${cleanWhy}\n\n${patch}`
}

export function githubCommitUrl(remoteUrl: string, sha: string): string | null {
  const trimmed = remoteUrl.trim()
  const m =
    /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      trimmed,
    )
  return m ? `https://github.com/${m[1]}/commit/${sha}` : null
}

function expandHome(p: string): string {
  if (p === "~") return homedir()
  if (p.startsWith("~/")) return join(homedir(), p.slice(2))
  return p
}

function runGit(
  cwd: string,
  args: string[],
  opts?: { input?: string; timeout?: number },
): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: opts?.input !== undefined ? Buffer.from(opts.input, "utf8") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts?.timeout ?? GIT_TIMEOUT_MS,
  })
  const err = r.stderr.toString()
  return {
    code: r.exitCode ?? 1,
    out: r.stdout.toString(),
    err: err || (r.signalCode ? `killed by ${r.signalCode}` : ""),
  }
}

function allowedRepos(): AllowedRepo[] {
  const env = process.env.HARNESS_CONFIG_REPOS?.trim()
  const rawList: { path: string; kind: RepoKind }[] = env
    ? env
        .split(delimiter)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => {
          const abs = resolve(expandHome(p))
          const base = basename(abs)
          const kind: RepoKind =
            base === ".claude" || base === "claude"
              ? "claude"
              : base === "opencode" || base === ".opencode"
                ? "opencode"
                : "either"
          return { path: abs, kind }
        })
    : [
        { path: resolve(join(homedir(), ".config", "opencode")), kind: "opencode" },
        { path: resolve(join(homedir(), ".claude")), kind: "claude" },
      ]

  const out: AllowedRepo[] = []
  for (const item of rawList) {
    const parent = dirname(item.path)
    if (!existsSync(parent)) continue
    try {
      // Canonical parent + exact leaf name: tolerates OS parent symlinks (e.g. /tmp -> /private/tmp)
      // while refusing an allowed repo path that was replaced by a symlink pointing elsewhere.
      out.push({ expectedReal: join(realpathSync(parent), basename(item.path)), kind: item.kind })
    } catch {
      continue
    }
  }
  return out
}

function resolveAllowedRepo(
  repo: string,
): { ok: true; realRepo: string; kind: RepoKind } | { ok: false; reason: string } {
  const expanded = resolve(expandHome(repo.trim()))
  if (!existsSync(expanded)) return { ok: false, reason: `repo does not exist: ${repo}` }
  let realRepo: string
  try {
    realRepo = realpathSync(expanded)
    if (!statSync(realRepo).isDirectory()) return { ok: false, reason: `repo is not a directory: ${repo}` }
  } catch (e) {
    return { ok: false, reason: `cannot resolve repo ${repo}: ${e instanceof Error ? e.message : String(e)}` }
  }

  const matched = allowedRepos().find((a) => a.expectedReal === realRepo)
  if (!matched) {
    return {
      ok: false,
      reason: `repo is not an allowed config repo (must resolve to ~/.config/opencode or ~/.claude): ${repo}`,
    }
  }

  const top = runGit(realRepo, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0 || !top.out.trim()) return { ok: false, reason: `not a git repository: ${repo}` }
  let realTop: string
  try {
    realTop = realpathSync(top.out.trim())
  } catch {
    return { ok: false, reason: `cannot resolve git root for ${repo}` }
  }
  if (realTop !== realRepo)
    return { ok: false, reason: `repo must be the git root itself, not a subdirectory: ${repo}` }

  return { ok: true, realRepo, kind: matched.kind }
}

function isAllowedTarget(file: string, kind: RepoKind): boolean {
  if (!file || file.includes("/") || file.includes("\\") || file.includes("..") || file.startsWith(".")) return false
  if (kind === "opencode") return OPENCODE_FILE_RE.test(file)
  if (kind === "claude") return CLAUDE_FILE_RE.test(file)
  return OPENCODE_FILE_RE.test(file) || CLAUDE_FILE_RE.test(file)
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  return raw.startsWith(prefix) ? raw.slice(2) : raw
}

function validatePatch(patch: string, kind: RepoKind): { ok: true; files: string[] } | { ok: false; reason: string } {
  if (!patch || !patch.trim()) return { ok: false, reason: "patch must not be empty" }
  if (patch.includes("\0")) return { ok: false, reason: "patch contains NUL byte" }

  const normalized = patch.replace(/\r\n/g, "\n")
  const rawLines = normalized.split("\n")
  if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop()

  const files = new Set<string>()
  const addTarget = (file: string): string | null => {
    if (!isAllowedTarget(file, kind)) {
      const expected =
        kind === "opencode"
          ? "opencode.json or opencode.jsonc at repo root"
          : kind === "claude"
            ? "settings*.json at repo root"
            : "opencode.json/opencode.jsonc or settings*.json at repo root"
      return `disallowed target file '${file}' (only ${expected} allowed)`
    }
    files.add(file)
    return null
  }

  let oldRem = 0
  let newRem = 0
  let sawFileHeader = false
  let hunkCount = 0
  let changeCount = 0

  for (const line of rawLines) {
    if (oldRem > 0 || newRem > 0) {
      if (line === "\\ No newline at end of file") continue
      if (line.startsWith("+")) {
        if (newRem <= 0) return { ok: false, reason: "malformed hunk: unexpected added line" }
        newRem--
        changeCount++
        if (HARNESS_RE.test(line.slice(1))) {
          return {
            ok: false,
            reason:
              "patch adds or removes a line containing 'harness'; the harness hooks and plugin entry are installed by install.ts and must not change through this path",
          }
        }
      } else if (line.startsWith("-")) {
        if (oldRem <= 0) return { ok: false, reason: "malformed hunk: unexpected removed line" }
        oldRem--
        changeCount++
        if (HARNESS_RE.test(line.slice(1))) {
          return {
            ok: false,
            reason:
              "patch adds or removes a line containing 'harness'; the harness hooks and plugin entry are installed by install.ts and must not change through this path",
          }
        }
      } else if (line.startsWith(" ") || line === "") {
        if (oldRem <= 0 || newRem <= 0) return { ok: false, reason: "malformed hunk: unexpected context line" }
        oldRem--
        newRem--
      } else {
        return { ok: false, reason: `malformed hunk line: ${line.slice(0, 60)}` }
      }
      continue
    }

    if (/^GIT binary patch\b/.test(line) || /^Binary files .+ differ$/.test(line)) {
      return { ok: false, reason: "binary patches are refused" }
    }

    if (/^deleted file mode\s+/.test(line)) {
      return { ok: false, reason: "deleting config files is refused" }
    }

    const modeMatch = /^(?:new file mode|old mode|new mode)\s+(\S+)$/.exec(line)
    if (modeMatch) {
      if (!REGULAR_MODE_RE.test(modeMatch[1]!)) {
        return { ok: false, reason: `disallowed file mode ${modeMatch[1]} (only regular files allowed)` }
      }
      continue
    }

    const indexMatch = /^index\s+[0-9a-f]+\.\.[0-9a-f]+(?:\s+(\S+))?$/.exec(line)
    if (indexMatch) {
      if (indexMatch[1] && !REGULAR_MODE_RE.test(indexMatch[1])) {
        return { ok: false, reason: `disallowed index file mode ${indexMatch[1]}` }
      }
      continue
    }

    if (line.startsWith("diff --git ")) {
      const m = /^diff --git (\S+) (\S+)$/.exec(line)
      if (!m || m[1]!.includes('"') || m[2]!.includes('"')) {
        return { ok: false, reason: `unsupported diff header: ${line}` }
      }
      const fileA = stripDiffPrefix(m[1]!, "a/")
      const fileB = stripDiffPrefix(m[2]!, "b/")
      if (fileA !== fileB) {
        return { ok: false, reason: `renaming config files is refused (${fileA} -> ${fileB})` }
      }
      const errA = addTarget(fileA)
      if (errA) return { ok: false, reason: errA }
      sawFileHeader = true
      continue
    }

    if (/^(?:rename|copy) (?:from|to) /.test(line)) {
      return { ok: false, reason: "renaming or copying config files is refused" }
    }

    if (line.startsWith("--- ")) {
      const raw = line.slice(4).split("\t", 1)[0]!
      if (raw !== "/dev/null") {
        if (raw.includes('"')) return { ok: false, reason: `quoted path refused: ${raw}` }
        const err = addTarget(stripDiffPrefix(raw, "a/"))
        if (err) return { ok: false, reason: err }
      }
      sawFileHeader = true
      continue
    }

    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).split("\t", 1)[0]!
      if (raw === "/dev/null") {
        return { ok: false, reason: "deleting config files is refused" }
      }
      if (raw.includes('"')) return { ok: false, reason: `quoted path refused: ${raw}` }
      const err = addTarget(stripDiffPrefix(raw, "b/"))
      if (err) return { ok: false, reason: err }
      sawFileHeader = true
      continue
    }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      if (!sawFileHeader || files.size === 0) return { ok: false, reason: "hunk appears before any valid file header" }
      oldRem = hunk[2] === undefined ? 1 : Number(hunk[2])
      newRem = hunk[4] === undefined ? 1 : Number(hunk[4])
      hunkCount++
      continue
    }
  }

  if (oldRem !== 0 || newRem !== 0) return { ok: false, reason: "truncated hunk in patch" }
  if (files.size === 0) return { ok: false, reason: "patch contains no target files" }
  if (hunkCount === 0 || changeCount === 0) return { ok: false, reason: "patch contains no changes" }
  return { ok: true, files: [...files].sort() }
}

function checkNumstatAndSymlinks(
  realRepo: string,
  patch: string,
  kind: RepoKind,
  parsedFiles: string[],
): { ok: true } | { ok: false; reason: string } {
  const num = runGit(realRepo, ["apply", "--numstat", "-z"], { input: patch })
  if (num.code !== 0) return { ok: false, reason: `invalid patch: ${num.err.trim() || "git apply --numstat failed"}` }

  const parts = num.out.split("\0")
  if (parts.length && parts[parts.length - 1] === "") parts.pop()
  const gitFiles = new Set<string>()
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!
    const tab1 = entry.indexOf("\t")
    const tab2 = tab1 >= 0 ? entry.indexOf("\t", tab1 + 1) : -1
    if (tab1 < 0 || tab2 < 0) return { ok: false, reason: "unexpected git apply --numstat output" }
    const add = entry.slice(0, tab1)
    const del = entry.slice(tab1 + 1, tab2)
    if (add === "-" || del === "-") return { ok: false, reason: "binary patches are refused" }
    const file = entry.slice(tab2 + 1)
    if (file === "") {
      return { ok: false, reason: "renaming or copying config files is refused" }
    }
    gitFiles.add(file)
  }
  if (gitFiles.size === 0) return { ok: false, reason: "patch touches no files" }
  const parsedSet = new Set(parsedFiles)
  for (const f of gitFiles) {
    if (!isAllowedTarget(f, kind) || !parsedSet.has(f)) {
      return { ok: false, reason: `disallowed target file '${f}'` }
    }
  }

  for (const f of parsedFiles) {
    const full = join(realRepo, f)
    if (existsSync(full) && lstatSync(full).isSymbolicLink()) {
      return { ok: false, reason: `target file '${f}' is a symlink` }
    }
  }
  return { ok: true }
}

function parseJsonc(raw: string): unknown {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  let stripped = ""
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inStr) {
      stripped += ch
      if (ch === "\\" && i + 1 < text.length) {
        stripped += text[++i]!
      } else if (ch === '"') {
        inStr = false
      }
      continue
    }
    if (ch === '"') {
      inStr = true
      stripped += ch
    } else if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2)
      if (nl === -1) break
      stripped += "\n"
      i = nl
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end === -1) throw new SyntaxError("unterminated block comment")
      i = end + 1
    } else {
      stripped += ch
    }
  }
  let cleaned = ""
  inStr = false
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!
    if (inStr) {
      cleaned += ch
      if (ch === "\\" && i + 1 < stripped.length) {
        cleaned += stripped[++i]!
      } else if (ch === '"') {
        inStr = false
      }
      continue
    }
    if (ch === '"') {
      inStr = true
      cleaned += ch
    } else if (ch === ",") {
      let j = i + 1
      while (j < stripped.length && /\s/.test(stripped[j]!)) j++
      if (stripped[j] === "}" || stripped[j] === "]") continue
      cleaned += ch
    } else {
      cleaned += ch
    }
  }
  return JSON.parse(cleaned)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`
  const obj = v as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`
}

function mentionsHarness(v: unknown): boolean {
  if (typeof v === "string") return HARNESS_RE.test(v)
  if (Array.isArray(v)) return v.some(mentionsHarness)
  if (isPlainObject(v)) return Object.entries(v).some(([k, val]) => HARNESS_RE.test(k) || mentionsHarness(val))
  return false
}

function harnessEntriesOf(obj: unknown, excludeKeys?: Set<string>): string {
  if (!isPlainObject(obj)) return "[]"
  const items: [string, string][] = []
  for (const [k, v] of Object.entries(obj)) {
    if (excludeKeys?.has(k)) continue
    if (HARNESS_RE.test(k) || mentionsHarness(v)) items.push([k, canonicalJson(v)])
  }
  items.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify(items)
}

function harnessListSignature(v: unknown): string {
  if (Array.isArray(v)) {
    return JSON.stringify(v.filter(mentionsHarness).map(canonicalJson).sort())
  }
  if (isPlainObject(v)) return harnessEntriesOf(v)
  return mentionsHarness(v) ? canonicalJson(v) : "null"
}

function verifyFileStructure(
  file: string,
  beforeText: string | null,
  afterText: string,
): { ok: true } | { ok: false; reason: string } {
  let afterParsed: unknown
  try {
    afterParsed = parseJsonc(afterText)
  } catch (e) {
    return { ok: false, reason: `post-patch '${file}' is not valid JSON/JSONC: ${(e as Error).message}` }
  }
  if (!isPlainObject(afterParsed)) {
    return { ok: false, reason: `post-patch '${file}' must be a JSON object` }
  }

  let beforeObj: Record<string, unknown> = {}
  if (beforeText !== null && beforeText.trim()) {
    try {
      const parsed = parseJsonc(beforeText)
      if (!isPlainObject(parsed)) return { ok: false, reason: `existing '${file}' is not a JSON object` }
      beforeObj = parsed
    } catch (e) {
      return { ok: false, reason: `existing '${file}' is not valid JSON/JSONC: ${(e as Error).message}` }
    }
  }

  if (afterParsed.disableAllHooks === true && beforeObj.disableAllHooks !== true) {
    return { ok: false, reason: `patch sets disableAllHooks: true in '${file}', which disables harness hooks` }
  }
  if (afterParsed.allowManagedHooksOnly === true && beforeObj.allowManagedHooksOnly !== true) {
    return { ok: false, reason: `patch sets allowManagedHooksOnly: true in '${file}', which disables harness hooks` }
  }
  for (const key of ["disabledMcpjsonServers", "disabledMcpServers"] as const) {
    if (harnessListSignature(beforeObj[key]) !== harnessListSignature(afterParsed[key])) {
      return { ok: false, reason: `patch alters harness entry in '${key}' of '${file}'` }
    }
  }

  // Claude hooks: every harness hook group before must remain identically configured under the same event, and none added.
  const beforeHooks = beforeObj.hooks
  const afterHooks = afterParsed.hooks
  if (mentionsHarness(beforeHooks) || mentionsHarness(afterHooks)) {
    if (!isPlainObject(beforeHooks) || !isPlainObject(afterHooks)) {
      if (canonicalJson(beforeHooks) !== canonicalJson(afterHooks)) {
        return { ok: false, reason: `patch alters harness hooks in '${file}'` }
      }
    } else {
      const events = new Set([...Object.keys(beforeHooks), ...Object.keys(afterHooks)])
      for (const ev of events) {
        if (harnessListSignature(beforeHooks[ev]) !== harnessListSignature(afterHooks[ev])) {
          return { ok: false, reason: `patch alters harness hook entry under hooks.${ev} in '${file}'` }
        }
      }
    }
  }

  // Plugin and MCP entries (OpenCode plugin/plugins, mcp.harness, mcp.servers.harness; Claude mcpServers.harness).
  for (const pk of ["plugin", "plugins"] as const) {
    if (harnessListSignature(beforeObj[pk]) !== harnessListSignature(afterParsed[pk])) {
      return { ok: false, reason: `patch alters harness entry in '${pk}' of '${file}'` }
    }
  }
  const mcpExclude = new Set(["servers"])
  if (harnessEntriesOf(beforeObj.mcp, mcpExclude) !== harnessEntriesOf(afterParsed.mcp, mcpExclude)) {
    return { ok: false, reason: `patch alters harness MCP entry in '${file}'` }
  }
  const beforeMcpServers = isPlainObject(beforeObj.mcp) ? beforeObj.mcp.servers : undefined
  const afterMcpServers = isPlainObject(afterParsed.mcp) ? afterParsed.mcp.servers : undefined
  if (harnessEntriesOf(beforeMcpServers) !== harnessEntriesOf(afterMcpServers)) {
    return { ok: false, reason: `patch alters harness entry in mcp.servers of '${file}'` }
  }
  if (harnessEntriesOf(beforeObj.mcpServers) !== harnessEntriesOf(afterParsed.mcpServers)) {
    return { ok: false, reason: `patch alters harness entry in mcpServers of '${file}'` }
  }

  // Catch-all for any other top-level keys (catches JSON Unicode escapes like \u0068arness).
  const checkedKeys = new Set([
    "hooks",
    "plugin",
    "plugins",
    "mcp",
    "mcpServers",
    "disabledMcpjsonServers",
    "disabledMcpServers",
  ])
  if (harnessEntriesOf(beforeObj, checkedKeys) !== harnessEntriesOf(afterParsed, checkedKeys)) {
    return { ok: false, reason: `patch alters harness configuration in '${file}'` }
  }

  return { ok: true }
}

function verifyPostPatchStructure(
  realRepo: string,
  patch: string,
  files: string[],
): { ok: true } | { ok: false; reason: string } {
  const tmp = mkdtempSync(join(tmpdir(), "config-apply-check-"))
  try {
    const beforeTexts = new Map<string, string | null>()
    for (const f of files) {
      const src = join(realRepo, f)
      if (existsSync(src)) {
        beforeTexts.set(f, readFileSync(src, "utf8"))
        copyFileSync(src, join(tmp, f))
      } else {
        beforeTexts.set(f, null)
      }
    }
    const applied = runGit(tmp, ["apply"], { input: patch })
    if (applied.code !== 0) {
      return { ok: false, reason: `patch dry-run apply failed: ${applied.err.trim() || `exit ${applied.code}`}` }
    }
    for (const f of files) {
      const dst = join(tmp, f)
      if (!existsSync(dst)) {
        return { ok: false, reason: `deleting config file '${f}' is refused` }
      }
      const res = verifyFileStructure(f, beforeTexts.get(f) ?? null, readFileSync(dst, "utf8"))
      if (!res.ok) return res
    }
    return { ok: true }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function checkRepoAndPatch(
  realRepo: string,
  patch: string,
  files: string[],
): { ok: true } | { ok: false; reason: string } {
  const fetched = runGit(realRepo, ["fetch", "-q"], { timeout: FETCH_TIMEOUT_MS })
  if (fetched.code !== 0) {
    return { ok: false, reason: `git fetch failed: ${fetched.err.trim() || `exit ${fetched.code}`}` }
  }

  const originMain = runGit(realRepo, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"])
  if (originMain.code !== 0 || !originMain.out.trim()) {
    return { ok: false, reason: "origin/main not found; cannot verify repo is up to date" }
  }

  const upToDate = runGit(realRepo, ["merge-base", "--is-ancestor", "origin/main", "HEAD"])
  if (upToDate.code !== 0) {
    return { ok: false, reason: "HEAD is behind origin/main; pull or rebase before proposing a config change" }
  }

  const head = runGit(realRepo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
  if (head.code !== 0 || !head.out.trim()) {
    return { ok: false, reason: "HEAD commit not found; cannot verify repo state" }
  }
  if (head.out.trim() !== originMain.out.trim()) {
    return {
      ok: false,
      reason:
        "HEAD has unpushed local commits ahead of origin/main; push or reset so HEAD matches origin/main before proposing a config change",
    }
  }

  const dirty = runGit(realRepo, ["status", "--porcelain", "--", ...files])
  if (dirty.code !== 0) return { ok: false, reason: `git status failed: ${dirty.err.trim()}` }
  if (dirty.out.trim()) {
    return { ok: false, reason: `working tree is dirty for target file(s): ${files.join(", ")}` }
  }

  const check = runGit(realRepo, ["apply", "--check"], { input: patch })
  if (check.code !== 0) {
    return { ok: false, reason: `patch does not apply cleanly: ${check.err.trim() || `exit ${check.code}`}` }
  }

  return verifyPostPatchStructure(realRepo, patch, files)
}

function journalRefused(
  db: Database,
  session: string,
  reason: string,
  data: Record<string, unknown>,
  now = Date.now(),
): void {
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, { session_id: session, event: "config.refused", outcome: "deny", reason, data, time: now })
}

function loadRequest(db: Database, requestId: string): StoredConfigRequest | null {
  const raw = getMeta(db, configRequestKey(requestId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as StoredConfigRequest
  } catch {
    return null
  }
}

function verifyRequestDigest(db: Database, req: StoredConfigRequest): { ok: true } | { ok: false; reason: string } {
  const expectedReview = formatReview(req.why, req.patch)
  const actualDigest = sha256(expectedReview)
  if (actualDigest !== req.digest || req.review !== expectedReview) {
    return { ok: false, reason: "digest mismatch: patch or review changed after request was created" }
  }
  const jRow = db.query("select event, prompt_text, data_json from journal where seq = ?").get(req.reviewSeq) as {
    event: string
    prompt_text: string | null
    data_json: string | null
  } | null
  if (!jRow || jRow.event !== "config.requested" || jRow.prompt_text !== expectedReview) {
    return { ok: false, reason: "digest mismatch: stored request does not match journaled review" }
  }
  try {
    const data = JSON.parse(jRow.data_json ?? "{}") as { digest?: string; request_id?: string }
    if (data.digest !== actualDigest || data.request_id !== req.id) {
      return { ok: false, reason: "digest mismatch: journal digest does not match request" }
    }
  } catch {
    return { ok: false, reason: "digest mismatch: invalid journal record" }
  }
  return { ok: true }
}

function restoreTargetFiles(realRepo: string, files: string[], existedBefore: Map<string, boolean>): void {
  runGit(realRepo, ["reset", "-q", "HEAD", "--", ...files])
  const toCheckout = files.filter((f) => existedBefore.get(f))
  if (toCheckout.length) runGit(realRepo, ["checkout", "-q", "--", ...toCheckout])
  for (const f of files) {
    if (!existedBefore.get(f)) rmSync(join(realRepo, f), { force: true })
  }
}

export function requestConfig(
  db: Database,
  o: { session: string; repo: string; patch: string; why: string; now?: number },
): ConfigRequestResult {
  const now = o.now ?? Date.now()
  const cleanWhy = o.why.trim().replace(/\r?\n/g, " ")
  if (!cleanWhy) {
    const reason = "why must not be empty"
    journalRefused(db, o.session, reason, { phase: "request", repo: o.repo }, now)
    return { ok: false, reason }
  }

  const resolved = resolveAllowedRepo(o.repo)
  if (!resolved.ok) {
    journalRefused(db, o.session, resolved.reason, { phase: "request", repo: o.repo }, now)
    return resolved
  }

  const parsed = validatePatch(o.patch, resolved.kind)
  if (!parsed.ok) {
    journalRefused(db, o.session, parsed.reason, { phase: "request", repo: resolved.realRepo }, now)
    return parsed
  }

  const numstat = checkNumstatAndSymlinks(resolved.realRepo, o.patch, resolved.kind, parsed.files)
  if (!numstat.ok) {
    journalRefused(
      db,
      o.session,
      numstat.reason,
      { phase: "request", repo: resolved.realRepo, files: parsed.files },
      now,
    )
    return numstat
  }

  const checked = checkRepoAndPatch(resolved.realRepo, o.patch, parsed.files)
  if (!checked.ok) {
    journalRefused(
      db,
      o.session,
      checked.reason,
      { phase: "request", repo: resolved.realRepo, files: parsed.files },
      now,
    )
    return checked
  }

  const review = formatReview(cleanWhy, o.patch)
  const digest = sha256(review)
  const requestId = ulid(now)

  db.transaction(() => {
    upsertSession(db, { id: o.session, tool: "unknown" })
    const reviewSeq = append(db, {
      session_id: o.session,
      event: "config.requested",
      outcome: "allow",
      prompt_text: review,
      verbatim: true,
      data: {
        request_id: requestId,
        repo: resolved.realRepo,
        files: parsed.files,
        digest,
        why: cleanWhy,
      },
      time: now,
    })
    const stored: StoredConfigRequest = {
      id: requestId,
      session: o.session,
      repo: resolved.realRepo,
      repoKind: resolved.kind,
      files: parsed.files,
      why: cleanWhy,
      patch: o.patch,
      review,
      digest,
      reviewSeq,
      state: "open",
      createdAt: now,
    }
    setMeta(db, configRequestKey(requestId), JSON.stringify(stored))
  }).immediate()

  return { ok: true, requestId, digest8: digest.slice(0, 8), review }
}

export function applyConfig(db: Database, o: { requestId: string; session: string; now?: number }): ConfigApplyResult {
  const now = o.now ?? Date.now()
  const req = loadRequest(db, o.requestId)
  if (!req) {
    const reason = "unknown request"
    journalRefused(db, o.session, reason, { phase: "apply", request_id: o.requestId }, now)
    return { ok: false, reason }
  }
  if (req.state !== "open") {
    const reason = `request is ${req.state}`
    journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id, state: req.state }, now)
    return { ok: false, reason }
  }

  const verified = verifyRequestDigest(db, req)
  if (!verified.ok) {
    journalRefused(db, o.session, verified.reason, { phase: "apply", request_id: req.id }, now)
    return verified
  }

  const target = configTarget(req.id, req.digest)
  const tokenId = holds(db, { kind: "merge", session: o.session, target, now })
  if (!tokenId) {
    const reason = "no valid grant for this request"
    journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id, digest: req.digest }, now)
    return { ok: false, reason }
  }

  const resolved = resolveAllowedRepo(req.repo)
  if (!resolved.ok) {
    journalRefused(db, o.session, resolved.reason, { phase: "apply", request_id: req.id }, now)
    return resolved
  }

  const parsed = validatePatch(req.patch, resolved.kind)
  if (!parsed.ok) {
    journalRefused(db, o.session, parsed.reason, { phase: "apply", request_id: req.id }, now)
    return parsed
  }

  const numstat = checkNumstatAndSymlinks(resolved.realRepo, req.patch, resolved.kind, parsed.files)
  if (!numstat.ok) {
    journalRefused(db, o.session, numstat.reason, { phase: "apply", request_id: req.id }, now)
    return numstat
  }

  const checked = checkRepoAndPatch(resolved.realRepo, req.patch, parsed.files)
  if (!checked.ok) {
    journalRefused(db, o.session, checked.reason, { phase: "apply", request_id: req.id }, now)
    return checked
  }

  if (!consume(db, tokenId, now)) {
    const reason = "grant already used or expired"
    journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id, token_id: tokenId }, now)
    return { ok: false, reason }
  }

  const fail = (reason: string): ConfigApplyResult => {
    setMeta(db, configRequestKey(req.id), JSON.stringify({ ...req, state: "failed" }))
    journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id, token_id: tokenId }, now)
    return { ok: false, reason }
  }

  const prevHead = runGit(resolved.realRepo, ["rev-parse", "HEAD"]).out.trim()
  const existedBefore = new Map(parsed.files.map((f) => [f, existsSync(join(resolved.realRepo, f))]))

  const applied = runGit(resolved.realRepo, ["apply"], { input: req.patch })
  if (applied.code !== 0) {
    restoreTargetFiles(resolved.realRepo, parsed.files, existedBefore)
    return fail(`git apply failed: ${applied.err.trim() || `exit ${applied.code}`}`)
  }

  const staged = runGit(resolved.realRepo, ["add", "-A", "--", ...parsed.files])
  if (staged.code !== 0) {
    restoreTargetFiles(resolved.realRepo, parsed.files, existedBefore)
    return fail(`git add failed: ${staged.err.trim() || `exit ${staged.code}`}`)
  }

  const digest8 = req.digest.slice(0, 8)
  const shortWhy = req.why.trim().replace(/\s+/g, " ").slice(0, 60).trim()
  const commitMsg = `config: ${shortWhy} (approved by Alex via config_apply ${digest8})`

  const hasName = runGit(resolved.realRepo, ["config", "user.name"]).out.trim().length > 0
  const hasEmail = runGit(resolved.realRepo, ["config", "user.email"]).out.trim().length > 0
  const identityArgs = hasName && hasEmail ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"]

  const committed = runGit(resolved.realRepo, [...identityArgs, "commit", "-q", "-m", commitMsg, "--", ...parsed.files])
  if (committed.code !== 0) {
    restoreTargetFiles(resolved.realRepo, parsed.files, existedBefore)
    return fail(`git commit failed: ${committed.err.trim() || `exit ${committed.code}`}`)
  }

  const sha = runGit(resolved.realRepo, ["rev-parse", "HEAD"]).out.trim()
  const pushed = runGit(resolved.realRepo, ["push", "origin", "HEAD:main"])
  if (pushed.code !== 0) {
    if (prevHead) runGit(resolved.realRepo, ["reset", "--soft", prevHead])
    restoreTargetFiles(resolved.realRepo, parsed.files, existedBefore)
    return fail(`git push failed: ${pushed.err.trim() || `exit ${pushed.code}`}`)
  }

  const remote = runGit(resolved.realRepo, ["remote", "get-url", "origin"]).out.trim()
  const url = githubCommitUrl(remote, sha)

  db.transaction(() => {
    setMeta(db, configRequestKey(req.id), JSON.stringify({ ...req, state: "applied" }))
    upsertSession(db, { id: o.session, tool: "unknown" })
    append(db, {
      session_id: o.session,
      event: "config.applied",
      outcome: "allow",
      data: {
        action_kind: "harness",
        request_id: req.id,
        repo: resolved.realRepo,
        branch: "main",
        files: parsed.files,
        digest: req.digest,
        sha,
        url,
        token_id: tokenId,
      },
      time: now,
    })
  }).immediate()

  return { ok: true, sha, url }
}

export async function handleConfigApply(
  server: Server | undefined,
  db: Database,
  o: { session: string; requestId: string; now?: number },
): Promise<ConfigApplyToolResult> {
  const now = o.now ?? Date.now()
  const req = loadRequest(db, o.requestId)
  if (!req) {
    const reason = "unknown request"
    journalRefused(db, o.session, reason, { phase: "apply", request_id: o.requestId }, now)
    return { ok: false, reason }
  }
  if (req.state !== "open") {
    const reason = `request is ${req.state}`
    journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id, state: req.state }, now)
    return { ok: false, reason }
  }

  const verified = verifyRequestDigest(db, req)
  if (!verified.ok) {
    journalRefused(db, o.session, verified.reason, { phase: "apply", request_id: req.id }, now)
    return verified
  }

  const target = configTarget(req.id, req.digest)
  const digest8 = req.digest.slice(0, 8)
  const filesLabel = req.files.join(", ")
  const cleanWhy = sanitizeLine(req.why, 300) ?? ""
  const question = `🔧 WHAT: Apply config change ${digest8} to ${filesLabel}\n${req.patch.trimEnd()}\n\n💡 WHY: ${cleanWhy}`

  const out = await confirmOrOffer(server, db, o.session, {
    kind: "merge",
    action: "config-apply",
    header: "Apply config",
    yesLabel: "Yes, apply",
    yesDescription: "Applies, commits, and pushes this config change once, now.",
    toolName: "config_apply",
    retryArg: "request_id",
    now,
    checkGrant: () => holds(db, { kind: "merge", session: o.session, target, now }),
    prepare: () => ({
      status: "ready",
      target,
      message: question,
      meta: { action_kind: "harness", branch: "main" },
    }),
    revalidate: (gNow) => {
      const latest = loadRequest(db, req.id)
      if (!latest || latest.state !== "open") {
        const reason = `request is ${latest?.state ?? "unknown"}`
        journalRefused(db, o.session, reason, { phase: "apply", request_id: req.id }, gNow)
        return { ok: false, reason }
      }
      const latestVerified = verifyRequestDigest(db, latest)
      if (!latestVerified.ok) {
        journalRefused(db, o.session, latestVerified.reason, { phase: "apply", request_id: req.id }, gNow)
        return latestVerified
      }
      return { ok: true }
    },
  })

  if (out.status === "offer") return out.response
  if (out.status === "unsupported") {
    return { ok: false, reason: "no grant for this request: client does not support elicitation" }
  }
  if (out.status === "declined") {
    journalRefused(db, o.session, "declined", { phase: "apply", request_id: req.id })
    return { ok: false, reason: "Alex said No. Nothing was done." }
  }
  if (out.status === "failed") {
    journalRefused(db, o.session, out.error, { phase: "apply", request_id: req.id })
    return { ok: false, reason: out.error }
  }
  if (out.status === "invalid") {
    return { ok: false, reason: out.message }
  }

  return applyConfig(db, { requestId: req.id, session: o.session, now: o.now })
}
