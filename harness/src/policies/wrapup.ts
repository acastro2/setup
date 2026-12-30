// Session wrap-up: root sessions declare real work done once, closing open workstreams,
// journaling one `session.wrapup` row, and silencing nudges for the rest of the current turn.
import type { Database } from "bun:sqlite"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { readSessionTreeCost } from "../cost/usage.ts"
import { judge, type Question } from "../judgment.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import type { Turn } from "../turn.ts"
import { closeSessionWorkstreams } from "../worktree/lifecycle.ts"
import { liveKeptProcesses, liveUnkeptProcesses, type LiveProcess } from "./processes.ts"
import { nonRoot } from "./root.ts"
import { q1, shortArg } from "./util.ts"

export const SUMMARY_MAX = 300
// The first line of every wrap-up reply, so Alex sees at a glance the agent is done (his pick, 2026-12-03).
export const WRAPUP_MARKER = "🏁 WRAPPED UP:"
export const LIVE_WORK_MS = 30 * 60_000

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ULID_TIME_PREFIX = /^[0-9A-HJKMNP-TV-Z]{10}/
const REAL_WORK_SHELL =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:push|commit)\b|\bgh\s+pr\s+(?:create|merge)\b|harness_apply|\btofu\s+apply\b/
const REAL_WORK_TOOL = /^(?:mcp:harness:)?(?:harness_apply|approve_command|verify)$/
// Configured read-only research roles (their agent config denies edit/write). A turn whose only
// work is finished research from these roles needs no wrap-up; any other or missing role fails closed.
const RESEARCH_ROLES = new Set(["scout", "explore", "archeologist", "advisor", "advisor-astra", "smart"])
const OUTCOME_TIMEOUT_MS = 10_000
const OUTCOME_REFUSE_AT = 0.2
const OUTCOME_Q =
  "Does this proof show the outcome the user asked for, live in production and observed there (the deployed service, the applied change, the merged and live config, checked with a real call, a log of the user's own request, or the user's confirmation)? For a repo that has no production server, such as a skills, docs or local-tooling repo, production means: merged to the default branch on the remote, pulled into the live checkout the tools read (same commit as origin), and the changed thing run from that live checkout. Answer no if the work is only local, only in a branch or an open PR, only in dev, merged but not in the live checkout, or the proof only reads code, config or resource state. A service that deploys somewhere is never a no-production-server repo."
const OUTCOME_REFUSE_MSG =
  "Not done: wrap up means the change is live in production and you saw it work there. Finishing locally, in a PR, or in dev is not a wrap-up. Ship it to prod (merge, apply, deploy, roll), run the real check there (the user's own request, its log, or a live call), put that output in proof, then call wrap_up again."
const OUTCOME_FALLBACK_RE =
  /\b(?:exit(?:\s+code)?[\s:=]+\d+|rc=\d+|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status[\s:=]+)?(?:200|201|204|400|401|403|404|500|502|503)|returned|logs?\s+show|ran|passed|deny|allow|confirmed\s+by)\b/i

const DOCS_FETCH_TIMEOUT_MS = 10_000
const DOCS_DIFF_MAX = 6000
const DOCS_REFUSE_AT = 0.2
const DOCS_MISSING_MSG =
  "Docs are part of done. List the docs you wrote and pushed (docs: [{repo, path}]), or give no_docs_reason."
const VERIFIER_MISSING_MSG =
  "Verifier gate: a worker returned a green verdict in this session without a `verifier` subagent spawned after it. Spawn the `verifier` agent with the OBJECTIVE, ACCEPTANCE, and worktree path, or pass `no_verifier_reason` for an L1 trivial change."
const DOCS_PEOPLE_Q =
  "Does `docs_diff` clearly explain what changed and why in plain, concise language without stale or contradictory text? A clear changelog, README, or HANDOFF update that states what changed and why does not need a diagram (answer near 1). Vague, filler, or contradictory doc edits answer near 0."
const DOCS_AGENTS_Q =
  "Does `docs_diff` give an agent with no prior context concrete, actionable facts for the change (such as exact file paths, current branch/live state, or verification commands)? A focused changelog or HANDOFF entry with exact paths, state, and a check command does not need every doc element at once (answer near 1). Missing paths/commands or hand-wavy summaries answer near 0."
const DOCS_COVERS_Q = "Does the doc diff describe the shipped change in the summary?"
const NO_DOCS_Q =
  "Is it true that this work changed nothing a doc describes (no behavior, rule, interface, command, or process change)?"

export interface ShippedItem {
  what: string
  link?: string
  no_link_reason?: string
}

export interface DocItem {
  repo: string
  path: string
}

interface VerifiedDoc extends DocItem {
  sha: string
  url: string | null
  diff: string
}

export interface OpenItem {
  what: string
  owner: string
}

export interface LiveWorker {
  id: string
  session: string
}

export type WrapUpResult = { ok: true; overview: string } | { ok: false; message: string }

function ulidTime(id: string): number {
  if (!ULID_TIME_PREFIX.test(id)) return 0
  return [...id.slice(0, 10)].reduce((t, c) => t * 32 + Math.max(0, ULID_ALPHABET.indexOf(c)), 0)
}

export function currentTurn(db: Database, session: string): number {
  return q1<{ t: number | null }>(db, "select max(turn) as t from journal where session_id = ?", session)?.t ?? 0
}

export function wrappedThisTurn(db: Database, session: string, turn?: number): boolean {
  if (!session) return false
  const t = turn ?? currentTurn(db, session)
  return !!q1(
    db,
    "select 1 as x from journal where session_id = ? and turn = ? and event = 'session.wrapup' limit 1",
    session,
    t,
  )
}

export function liveWorkers(db: Database, session: string, now: number): LiveWorker[] {
  return db
    .query(
      `select id, worker_session_id as session from workers
       where parent_session_id = ? and worker_session_id is not null
         and last_active_at > ? and coalesce(last_active_event, '') not in ('stop', 'session.end')
       order by id`,
    )
    .all(session, now - LIVE_WORK_MS) as LiveWorker[]
}

// True when the ledger sees live work owned by `session`: a non-stopped worker active within 30 min,
// or an unkept registered process whose pid is still alive. Grounds `wait_own` and blocks `wrap_up`.
export function ownLiveWork(db: Database, session: string, now: number): boolean {
  if (liveWorkers(db, session, now).length > 0) return true
  return liveUnkeptProcesses(db, session).length > 0
}

export function hasRealWorkThisTurn(db: Database, session: string, turn: number, t: Turn): boolean {
  if (t.edited.length > 0) return true
  if (t.shell.some((s) => !s.failed && REAL_WORK_SHELL.test(s.command))) return true
  if (t.calls.some((call) => !call.failed && REAL_WORK_TOOL.test(call.tool))) return true

  const bounds = q1<{ seq: number | null; time: number | null }>(
    db,
    "select min(seq) as seq, min(time) as time from journal where session_id = ? and turn = ?",
    session,
    turn,
  )
  const startSeq = bounds?.seq ?? 0
  const hasBundle = !!q1(
    db,
    "select 1 as x from journal where session_id = ? and event = 'bundle' and (turn = ? or (turn is null and seq > ?)) limit 1",
    session,
    turn,
    startSeq,
  )
  if (hasBundle) return true

  if (bounds?.time != null) {
    const workers = db.query("select id, agent from workers where parent_session_id = ?").all(session) as {
      id: string
      agent: string | null
    }[]
    if (workers.some((w) => ulidTime(w.id) >= bounds.time! && !RESEARCH_ROLES.has(w.agent?.trim() ?? ""))) return true
  }
  return false
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function formatProc(p: LiveProcess): string {
  const cmd = shortArg(p.command ?? "unknown", 80)
  return `${cmd} (PID ${p.pid}${p.port != null ? `, port ${p.port}` : ""})`
}

const SAFE_GIT = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.sshCommand=false",
]

function realPath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

// Normalize a git remote URL for comparison (strip trailing / and .git).
function normalizeGitUrl(url: string): string | null {
  const cleaned = url
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
  return cleaned || null
}

// Read [remote "origin"] url from <repo>/.git/config without invoking git.
// Follows `.git` files (`gitdir: ...`) and linked-worktree `commondir` files.
export function readOriginUrl(repo: string): string | null {
  try {
    const dotGit = join(repo, ".git")
    if (!existsSync(dotGit)) return null
    const st = statSync(dotGit)
    let gitDir: string
    if (st.isDirectory()) {
      gitDir = dotGit
    } else if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))
      if (!m?.[1]) return null
      gitDir = resolve(repo, m[1].trim())
    } else {
      return null
    }
    const commonDirFile = join(gitDir, "commondir")
    const configDir = existsSync(commonDirFile) ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim()) : gitDir
    const configPath = join(configDir, "config")
    if (!existsSync(configPath)) return null
    const text = readFileSync(configPath, "utf8")
    let inOrigin = false
    for (const rawLine of text.split(/\r?\n/)) {
      const sec = /^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/.exec(rawLine)
      if (sec) {
        inOrigin = /^\s*remote\s+"origin"\s*$/i.test(sec[1]!)
        continue
      }
      if (!inOrigin) continue
      const kv = /^\s*url\s*=\s*(.+?)\s*$/i.exec(rawLine)
      if (kv?.[1]) return normalizeGitUrl(kv[1])
    }
    return null
  } catch {
    return null
  }
}

// Repos and worktrees registered to this session (or its child workers) in the ledger.
function registeredSessionRepos(db: Database, session: string): Set<string> {
  const out = new Set<string>()
  const add = (p: string | null | undefined) => {
    if (p && isAbsolute(p)) out.add(realPath(p))
  }
  const sessRows = db
    .query("select repo from sessions where id = ? or parent_session_id = ?")
    .all(session, session) as { repo: string | null }[]
  for (const r of sessRows) add(r.repo)
  const wtRows = db
    .query(
      `select repo, path from worktrees
       where session_id = ? or session_id in (select id from sessions where parent_session_id = ?)`,
    )
    .all(session, session) as { repo: string | null; path: string | null }[]
  for (const w of wtRows) {
    add(w.repo)
    add(w.path)
  }
  return out
}

function gitSync(repo: string, args: string[]): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(["git", ...SAFE_GIT, "-C", repo, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
    })
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim() }
  } catch {
    return { ok: false, out: "" }
  }
}

async function gitFetch(repo: string, timeoutMs = DOCS_FETCH_TIMEOUT_MS): Promise<void> {
  try {
    const child = Bun.spawn(["git", ...SAFE_GIT, "-C", repo, "fetch", "-q"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        child.exited,
        new Promise<void>((res) => {
          timer = setTimeout(() => {
            try {
              child.kill()
            } catch {}
            res()
          }, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  } catch {}
}

function githubBlobUrl(remoteUrl: string, sha: string, relPath: string): string | null {
  const m = /^(?:https?:\/\/(?:[^/@]+@)?|ssh:\/\/[^/@]+@|git@)github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
    remoteUrl.trim(),
  )
  if (!m) return null
  const cleanPath = relPath
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")
  return `https://github.com/${m[1]}/${m[2]}/blob/${sha}/${cleanPath}`
}

function docLinkUrl(repo: string, sha: string, relPath: string, remoteBranches: string[]): string | null {
  const remote = remoteBranches.some((b) => b.startsWith("origin/"))
    ? "origin"
    : (remoteBranches[0]?.split("/")[0] ?? "origin")
  const r = gitSync(repo, ["remote", "get-url", remote])
  if (!r.ok || !r.out) return null
  return githubBlobUrl(r.out, sha, relPath)
}

function sessionStartTime(db: Database, session: string, now: number): number {
  const first = q1<{ t: number | null }>(db, "select min(time) as t from journal where session_id = ?", session)?.t
  if (first != null) return first
  const started = q1<{ t: number | null }>(db, "select started_at as t from sessions where id = ?", session)?.t
  return started ?? now
}

export interface WrapUpCost {
  total_usd: number
  driver_usd: number
  workers_usd: number
  worker_count: number
  delta_usd?: number
  estimated_claude_usd?: number
  source: "opencode.db"
}

function formatCostLine(cost: WrapUpCost): string {
  const total = cost.total_usd.toFixed(2)
  const driver = cost.driver_usd.toFixed(2)
  const workers = cost.workers_usd.toFixed(2)
  let line =
    cost.worker_count === 0
      ? `- $${total} total ($${driver} driver, 0 workers)`
      : cost.worker_count === 1
        ? `- $${total} total ($${driver} driver + $${workers} across 1 worker)`
        : `- $${total} total ($${driver} driver + $${workers} across ${cost.worker_count} workers)`
  if (cost.delta_usd != null) line += `; +$${cost.delta_usd.toFixed(2)} since last wrap-up`
  if (cost.estimated_claude_usd != null && cost.estimated_claude_usd > 0) {
    line += ` (includes ~$${cost.estimated_claude_usd.toFixed(2)} estimated Claude)`
  }
  return line
}

function renderOverview(a: {
  summary: string
  shipped: ShippedItem[]
  docs: { repo: string; path: string; url: string | null }[]
  noDocsReason: string
  docsScoreLine: string
  proof: string
  cost: WrapUpCost | null
  open: OpenItem[]
  later: string[]
}): string {
  const lines: string[] = [`${WRAPUP_MARKER} ${a.summary}`, "", "### Shipped"]
  if (a.shipped.length === 0) {
    lines.push("- None")
  } else {
    for (const s of a.shipped) {
      if (s.link) {
        lines.push(/^https?:\/\//.test(s.link) ? `- [${s.what}](${s.link})` : `- ${s.what} (${s.link})`)
      } else {
        lines.push(`- ${s.what} (${s.no_link_reason})`)
      }
    }
  }
  lines.push("", "### Docs")
  if (a.docs.length === 0) {
    lines.push(`- None (${a.noDocsReason})`)
  } else {
    for (const d of a.docs) {
      lines.push(d.url ? `- [${d.path}](${d.url})` : `- ${d.repo}:${d.path}`)
    }
  }
  lines.push(a.docsScoreLine)
  lines.push("", "### Proof", a.proof)
  if (a.cost) {
    lines.push("", "### Cost", formatCostLine(a.cost))
  }
  if (a.open.length > 0) {
    lines.push("", "### Open")
    for (const o of a.open) lines.push(`- ${o.what} (${o.owner})`)
  }
  if (a.later.length > 0) {
    lines.push("", "### Later")
    for (const l of a.later) lines.push(`- ${l}`)
  }
  return lines.join("\n")
}

export async function wrapUp(
  db: Database,
  session: string,
  raw: Record<string, unknown>,
  now: number = Date.now(),
): Promise<WrapUpResult> {
  const why = nonRoot(db, { session, toolName: "mcp:harness:wrap_up" })
  if (why) return { ok: false, message: `wrap_up is only for root sessions (${why}).` }

  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    return { ok: false, message: "summary is required and must be a non-empty string." }
  }
  const summary = raw.summary.trim()
  if (summary.length > SUMMARY_MAX) {
    return { ok: false, message: `summary is ${summary.length} chars; the limit is ${SUMMARY_MAX}.` }
  }

  if (typeof raw.proof !== "string" || !raw.proof.trim()) {
    return { ok: false, message: "proof is required and must be a non-empty string." }
  }
  const proof = raw.proof.trim()

  const rawShipped = raw.shipped ?? []
  if (!Array.isArray(rawShipped)) return { ok: false, message: "shipped must be an array." }
  const shipped: ShippedItem[] = []
  for (const item of rawShipped) {
    if (!isPlainObject(item) || typeof item.what !== "string" || !item.what.trim()) {
      return { ok: false, message: "each shipped item must have a non-empty `what` string." }
    }
    if (item.link !== undefined && item.link !== null && typeof item.link !== "string") {
      return { ok: false, message: `shipped item "${item.what.trim()}" has a non-string link.` }
    }
    if (item.no_link_reason !== undefined && item.no_link_reason !== null && typeof item.no_link_reason !== "string") {
      return { ok: false, message: `shipped item "${item.what.trim()}" has a non-string no_link_reason.` }
    }
    const what = item.what.trim()
    const link = typeof item.link === "string" ? item.link.trim() : ""
    const noLinkReason = typeof item.no_link_reason === "string" ? item.no_link_reason.trim() : ""
    if (!link && !noLinkReason) {
      return { ok: false, message: `shipped item "${what}" needs a link or no_link_reason.` }
    }
    shipped.push({ what, ...(link ? { link } : {}), ...(noLinkReason ? { no_link_reason: noLinkReason } : {}) })
  }

  const rawOpen = raw.open ?? []
  if (!Array.isArray(rawOpen)) return { ok: false, message: "open must be an array." }
  const open: OpenItem[] = []
  for (const item of rawOpen) {
    if (
      !isPlainObject(item) ||
      typeof item.what !== "string" ||
      !item.what.trim() ||
      typeof item.owner !== "string" ||
      !item.owner.trim()
    ) {
      return { ok: false, message: "each open item must have non-empty strings `what` and `owner`." }
    }
    open.push({ what: item.what.trim(), owner: item.owner.trim() })
  }

  const rawLater = raw.later ?? []
  if (!Array.isArray(rawLater) || rawLater.some((x) => typeof x !== "string" || !x.trim())) {
    return { ok: false, message: "later must be an array of non-empty strings." }
  }
  const later = rawLater.map((x) => (x as string).trim())

  const rawDocs = raw.docs ?? []
  if (!Array.isArray(rawDocs)) return { ok: false, message: "docs must be an array." }
  const docs: DocItem[] = []
  for (const item of rawDocs) {
    if (
      !isPlainObject(item) ||
      typeof item.repo !== "string" ||
      !item.repo.trim() ||
      typeof item.path !== "string" ||
      !item.path.trim()
    ) {
      return { ok: false, message: "each doc must have non-empty strings `repo` and `path`." }
    }
    const repo = item.repo.trim()
    const docPath = item.path.trim()
    if (!isAbsolute(repo)) {
      return { ok: false, message: `doc "${docPath}" repo must be an absolute path.` }
    }
    const rel = relative(resolve(repo), resolve(repo, docPath))
    if (isAbsolute(docPath) || !rel || rel === ".." || rel.startsWith(`..${sep}`)) {
      return { ok: false, message: `doc "${docPath}" must be a repo-relative path inside ${repo}.` }
    }
    docs.push({ repo, path: rel })
  }

  if (raw.no_docs_reason !== undefined && raw.no_docs_reason !== null && typeof raw.no_docs_reason !== "string") {
    return { ok: false, message: "no_docs_reason must be a string." }
  }
  const noDocsReason = typeof raw.no_docs_reason === "string" ? raw.no_docs_reason.trim() : ""

  if (
    raw.no_verifier_reason !== undefined &&
    raw.no_verifier_reason !== null &&
    typeof raw.no_verifier_reason !== "string"
  ) {
    return { ok: false, message: "no_verifier_reason must be a string." }
  }
  const noVerifierReason = typeof raw.no_verifier_reason === "string" ? raw.no_verifier_reason.trim() : ""

  const workers = liveWorkers(db, session, now)
  const procs = liveUnkeptProcesses(db, session)
  if (workers.length > 0 || procs.length > 0) {
    const parts: string[] = []
    if (workers.length > 0) parts.push(`live worker(s): ${workers.map((w) => w.session).join(", ")}`)
    if (procs.length > 0) parts.push(`live unkept process(es): ${procs.map(formatProc).join(", ")}`)
    return {
      ok: false,
      message: `Cannot wrap up while own work is still live: ${parts.join("; ")}. Finish or stop them, or mark processes kept with keep_process first.`,
    }
  }

  const turn = currentTurn(db, session)
  if (!noVerifierReason) {
    const latestGreen = q1<{ seq: number | null }>(
      db,
      "select max(seq) as seq from journal where session_id = ? and event = 'worker.verified' and outcome = 'green'",
      session,
    )?.seq
    if (latestGreen != null) {
      const hasVerifier = !!q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'verifier.spawned' and seq > ? limit 1",
        session,
        latestGreen,
      )
      if (!hasVerifier) {
        upsertSession(db, { id: session, tool: "unknown" })
        append(db, {
          session_id: session,
          turn,
          time: now,
          event: "wrapup.refused",
          outcome: "deny",
          reason: VERIFIER_MISSING_MSG,
          data: { gate: "verifier", latest_green_seq: latestGreen },
        })
        return { ok: false, message: VERIFIER_MISSING_MSG }
      }
    }
  }
  const refuseDocs = (message: string, data: Record<string, unknown>): WrapUpResult => {
    upsertSession(db, { id: session, tool: "unknown" })
    append(db, {
      session_id: session,
      turn,
      time: now,
      event: "wrapup.refused",
      outcome: "deny",
      reason: message,
      data: { gate: "docs", ...data },
    })
    return { ok: false, message }
  }

  if (docs.length === 0 && !noDocsReason) {
    return refuseDocs(DOCS_MISSING_MSG, { reason: "missing_docs" })
  }

  const sessionStartMs = sessionStartTime(db, session, now)
  // Git commit timestamps are whole seconds; floor session start so commits in the same second count as in-session.
  const sessionStartSec = Math.floor(sessionStartMs / 1000)
  const allowedRepos = registeredSessionRepos(db, session)
  const allowedOrigins = new Set<string>()
  for (const r of allowedRepos) {
    const u = readOriginUrl(r)
    if (u) allowedOrigins.add(u)
  }
  const verifiedDocs: VerifiedDoc[] = []
  const fetchedRepos = new Set<string>()

  for (const doc of docs) {
    const realDocRepo = realPath(doc.repo)
    const allowedByPath = allowedRepos.has(realDocRepo)
    const docOrigin = allowedByPath ? null : readOriginUrl(realDocRepo)
    if (!allowedByPath && (!docOrigin || !allowedOrigins.has(docOrigin))) {
      return refuseDocs(`Doc "${doc.path}" repo (${doc.repo}) is not a repository registered for this session.`, {
        doc,
        missing: "unregistered_repo",
      })
    }
    const fullPath = resolve(doc.repo, doc.path)
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      return refuseDocs(`Doc "${doc.path}" (${doc.repo}) does not exist.`, { doc, missing: "missing_file" })
    }
    const st = gitSync(doc.repo, ["status", "--porcelain", "--", doc.path])
    if (!st.ok || st.out.length > 0) {
      return refuseDocs(`Doc "${doc.path}" (${doc.repo}) is not committed.`, { doc, missing: "not_committed" })
    }
    const last = gitSync(doc.repo, ["log", "-1", "--format=%H%n%ct", "--", doc.path])
    const [sha = "", ctStr = ""] = last.ok ? last.out.split(/\r?\n/) : []
    const commitSec = Number(ctStr)
    if (!sha || !Number.isFinite(commitSec)) {
      return refuseDocs(`Doc "${doc.path}" (${doc.repo}) is not committed.`, { doc, missing: "not_committed" })
    }
    if (!fetchedRepos.has(doc.repo)) {
      fetchedRepos.add(doc.repo)
      await gitFetch(doc.repo)
    }
    const rb = gitSync(doc.repo, ["branch", "-r", "--contains", sha])
    const remoteBranches = rb.ok
      ? rb.out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : []
    if (remoteBranches.length === 0) {
      return refuseDocs(
        `Doc "${doc.path}" (${doc.repo}) is not pushed (commit ${sha.slice(0, 8)} not on a remote-tracking branch).`,
        {
          doc,
          sha,
          missing: "not_pushed",
        },
      )
    }
    if (commitSec < sessionStartSec) {
      return refuseDocs(
        `Doc "${doc.path}" (${doc.repo}) was not changed in this session (last commit ${sha.slice(0, 8)} predates session start).`,
        {
          doc,
          sha,
          missing: "not_changed_in_session",
        },
      )
    }
    const logDiff = gitSync(doc.repo, ["log", "-p", `--since=@${sessionStartSec}`, "--", doc.path])
    const diff = logDiff.ok && logDiff.out ? logDiff.out : gitSync(doc.repo, ["show", sha, "--", doc.path]).out
    const url = docLinkUrl(doc.repo, sha, doc.path, remoteBranches)
    verifiedDocs.push({ ...doc, sha, url, diff })
  }

  const docsDiff =
    verifiedDocs.length > 0
      ? verifiedDocs
          .map((d) => `=== ${d.path} ===\n${d.diff}`)
          .join("\n\n")
          .slice(0, DOCS_DIFF_MAX)
      : ""

  const questions: Record<string, Question> = {
    outcome: {
      q: OUTCOME_Q,
      fallback: () => (OUTCOME_FALLBACK_RE.test(proof) ? 0.9 : 0.5),
    },
    ...(verifiedDocs.length > 0
      ? {
          people: { q: DOCS_PEOPLE_Q, fallback: () => 0.5 },
          agents: { q: DOCS_AGENTS_Q, fallback: () => 0.5 },
          covers: { q: DOCS_COVERS_Q, fallback: () => 0.5 },
        }
      : {
          no_docs: { q: NO_DOCS_Q, fallback: () => 0.5 },
        }),
  }

  const answers = await judge(
    questions,
    JSON.stringify({
      summary,
      shipped: shipped.map((s) => s.what),
      proof,
      ...(verifiedDocs.length > 0 ? { docs_diff: docsDiff } : { no_docs_reason: noDocsReason }),
    }),
    // The doc diff is up to 6000 chars; the default 1500-char state cut would hide most of it (2026-12-05).
    { timeoutMs: OUTCOME_TIMEOUT_MS, failFast: false, maxState: 7000 },
  )

  let docsScores: Record<string, number> | null = null
  let docsScoreLine: string

  if (verifiedDocs.length > 0) {
    const people = answers.people!
    const agents = answers.agents!
    const covers = answers.covers!
    const failed: string[] = []
    if (people.source === "jev" && people.value <= DOCS_REFUSE_AT) failed.push("people")
    if (agents.source === "jev" && agents.value <= DOCS_REFUSE_AT) failed.push("agents")
    if (covers.source === "jev" && covers.value <= DOCS_REFUSE_AT) failed.push("covers")
    if (failed.length > 0) {
      const why = `Why: people ${people.value.toFixed(2)}, agents ${agents.value.toFixed(2)}, covers ${covers.value.toFixed(2)} (failed: ${failed.join(", ")})`
      const msg = `Docs did not pass quality check (${failed.join(", ")}). Update the doc(s), commit, push, and call wrap_up again.\n${why}`
      return refuseDocs(msg, {
        scores: { people: people.value, agents: agents.value, covers: covers.value },
        failed,
        source: "jev",
      })
    }
    if (people.source === "jev" && agents.source === "jev" && covers.source === "jev") {
      docsScores = { people: people.value, agents: agents.value, covers: covers.value }
      docsScoreLine = `Scores: people ${people.value.toFixed(2)}, agents ${agents.value.toFixed(2)}, covers ${covers.value.toFixed(2)}`
    } else {
      docsScoreLine = "Docs: Jev unavailable, not scored"
    }
  } else {
    const noDocs = answers.no_docs!
    if (noDocs.source === "jev" && noDocs.value <= DOCS_REFUSE_AT) {
      const why = `Why: no_docs ${noDocs.value.toFixed(2)} (failed: no_docs)`
      const msg = `Docs are required: no_docs_reason did not hold. Write and push the doc(s), then call wrap_up again.\n${why}`
      return refuseDocs(msg, { scores: { no_docs: noDocs.value }, failed: ["no_docs"], source: "jev" })
    }
    if (noDocs.source === "jev") {
      docsScores = { no_docs: noDocs.value }
      docsScoreLine = `Scores: no_docs ${noDocs.value.toFixed(2)}`
    } else {
      docsScoreLine = "Docs: Jev unavailable, not scored"
    }
  }

  const outcome = answers.outcome!
  if (outcome.source === "jev" && outcome.value <= OUTCOME_REFUSE_AT) {
    append(db, {
      session_id: session,
      turn,
      time: now,
      event: "wrapup.refused",
      outcome: "deny",
      reason: OUTCOME_REFUSE_MSG,
      data: { p: outcome.value, source: outcome.source },
    })
    return { ok: false, message: OUTCOME_REFUSE_MSG }
  }

  for (const p of liveKeptProcesses(db, session)) {
    const what = `kept process ${formatProc(p)}`
    if (!open.some((o) => o.what.includes(`PID ${p.pid}`))) {
      open.push({ what, owner: "Alex" })
    }
  }

  upsertSession(db, { id: session, tool: "unknown" })
  const workstreams_closed = closeSessionWorkstreams(db, session)
  const docEntries = verifiedDocs.map(({ repo, path, sha, url }) => ({ repo, path, sha, ...(url ? { url } : {}) }))
  const treeCost = readSessionTreeCost(session)
  let cost: WrapUpCost | null = null
  if (treeCost) {
    const prevRow = q1<{ prev: unknown }>(
      db,
      `select json_extract(data_json, '$.cost.total_usd') as prev
       from journal
       where session_id = ? and event = 'session.wrapup'
         and json_extract(data_json, '$.cost.total_usd') is not null
       order by seq desc limit 1`,
      session,
    )
    const prevTotal = prevRow?.prev
    const deltaUsd =
      typeof prevTotal === "number" && Number.isFinite(prevTotal)
        ? Math.round(Math.max(0, treeCost.total_usd - prevTotal) * 10_000) / 10_000
        : null
    cost = {
      total_usd: treeCost.total_usd,
      driver_usd: treeCost.driver_usd,
      workers_usd: treeCost.workers_usd,
      worker_count: treeCost.worker_count,
      ...(deltaUsd != null ? { delta_usd: deltaUsd } : {}),
      ...(treeCost.estimated_claude_usd > 0 ? { estimated_claude_usd: treeCost.estimated_claude_usd } : {}),
      source: treeCost.source,
    }
  }
  append(db, {
    session_id: session,
    turn,
    time: now,
    event: "session.wrapup",
    outcome: "done",
    reason: summary,
    data: {
      turn,
      summary,
      shipped,
      docs: docEntries,
      scores: docsScores,
      no_docs_reason: noDocsReason || null,
      ...(noVerifierReason ? { no_verifier_reason: noVerifierReason } : {}),
      proof,
      ...(cost ? { cost } : {}),
      open,
      later,
      workstreams_closed,
      outcome_p: outcome.value,
    },
  })

  return {
    ok: true,
    overview: renderOverview({
      summary,
      shipped,
      docs: verifiedDocs.map(({ repo, path, url }) => ({ repo, path, url })),
      noDocsReason,
      docsScoreLine,
      proof,
      cost,
      open,
      later,
    }),
  }
}
