// Open every in-progress OpenCode root chat as its own Rex tab, sorted by harness roster status (waiting first).
// Read-only against both opencode.db and ledger.db.
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { judge, type Question } from "../judgment.ts"
import { listAgents, type AgentStatus } from "../mcp/roster.ts"

export type ChatStatus = AgentStatus | "unknown"

export interface ChatRow {
  id: string
  title: string
  status: ChatStatus
  open_question: boolean
  cwd: string
  done_p: number | null
}

export interface OpenChatsOpts {
  hours?: number
  dryRun?: boolean
  selfIds?: string[]
  opencodeDbPath?: string
  now?: number
  judgeDone?: typeof judge
  includeCompleted?: boolean
}

export interface OpenChatsResult {
  rex_session: string | null
  opened: ChatRow[]
  skipped_completed: ChatRow[]
  already_open: number
}

const HOUR_MS = 3600_000
const REX_SESSION = "opencode-chats"
const STATUS_RANK: Record<ChatStatus, number> = { waiting: 0, working: 1, idle: 2, off: 3, unknown: 4 }
const DONE_THRESHOLD = 0.6 // Alex 2026-12-15: "done" is broad; 0.80 kept finished chats open
const JEV_CONCURRENCY = 6
const DONE_Q =
  "Did the assistant's last reply fully answer or deliver what the user's last message asked (last_user vs last_assistant)? Count it as done when the question is answered, the report or draft is delivered, or the work is reported done or shipped, even if the reply also lists follow-ups, Later or Open items, suggestions, optional offers, or overdue items. Count it as not done only when the reply is mid-work progress, says the agent will do a next step itself, asks Alex a question it needs answered to continue, or says a step now waits on Alex (a merge, an approval, a secret, a decision). wrapped_up_after_last_prompt=true means the agent formally closed the task."

// Same style as ~/.config/opencode/rex-opencode-tab-label: keep a leading emoji
// (the title agent adds one), then 3 lowercase hyphen words, at most 30 chars.
// "? " marks a chat with an open question. "🔧 Fix flaky CI now" -> "🔧 ? fix-flaky-ci".
// The label never starts with "-", which rex would parse as a flag.
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*/u

export function tabLabel(title: string, openQuestion: boolean, id: string): string {
  const t = title.replace(/\s+/g, " ").trim()
  const m = t.match(LEADING_EMOJI)
  const words = (m ? t.slice(m[0].length) : t)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 3)
  while (words.length > 1 && words.join("-").length > 30) words.pop()
  const short = words.join("-").slice(0, 30) || (m ? "" : id)
  return [m?.[1], openQuestion ? "?" : "", short].filter(Boolean).join(" ")
}

type CandidateRow = { id: string; directory: string | null; title: string | null; time_updated: number }

function isDir(p: string | null | undefined): p is string {
  if (!p) return false
  try {
    return existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

function localOpenSessionIds(): Set<string> {
  const ids = new Set<string>()
  const p = Bun.spawnSync(["ps", "-eo", "args="], { stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) return ids
  const out = p.stdout.toString()
  const re = /(?:^|\s)(?:-s|--session)(?:\s+|=)([^\s'"]+)/g
  for (const m of out.matchAll(re)) {
    if (m[1]) ids.add(m[1])
  }
  return ids
}

// A plain `opencode` TUI does not name its session in its args. The `open-sessions` TUI plugin in
// ~/.config/opencode writes <dir>/<pid>.json = { pid, sessionID }. A killed TUI leaves its file, so keep live pids only.
function presenceSessionIds(dir = join(homedir(), ".cache", "opencode", "open-sessions")): Set<string> {
  const ids = new Set<string>()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return ids
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    try {
      const d = JSON.parse(readFileSync(join(dir, name), "utf8")) as { pid?: unknown; sessionID?: unknown }
      if (typeof d.pid !== "number" || typeof d.sessionID !== "string") continue
      process.kill(d.pid, 0)
      ids.add(d.sessionID)
    } catch {
      // Unreadable file or dead pid: not open.
    }
  }
  return ids
}

function activeWorktreePath(ledgerDb: Database, sessionId: string): string | null {
  const rows = ledgerDb
    .query("select path from worktrees where session_id = ? and state = 'active' order by created_at desc")
    .all(sessionId) as { path: string | null }[]
  return rows.find((w) => isDir(w.path))?.path ?? null
}

function runRex(args: string[]): string {
  const p = Bun.spawnSync(["rex", ...args], { stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) {
    const err = p.stderr.toString().trim()
    throw new Error(`rex ${args[0] ?? ""} failed: ${err || `exit ${p.exitCode}`}`)
  }
  return p.stdout.toString()
}

function extractText(data: unknown): string {
  if (typeof data !== "string" || !data) return ""
  try {
    const parsed = JSON.parse(data) as { text?: unknown } | null
    return typeof parsed?.text === "string" ? parsed.text : ""
  } catch {
    return ""
  }
}

function readLastUserText(ocDb: Database, sessionId: string): string {
  try {
    const rows = ocDb
      .query(
        "select data from session_message where session_id = ? and type = 'user' order by seq desc, time_created desc limit 5",
      )
      .all(sessionId) as { data: unknown }[]
    for (const r of rows) {
      const t = extractText(r.data).trim()
      if (t) return t.slice(0, 600)
    }
    return ""
  } catch {
    return ""
  }
}

// Keep the head (a wrap-up headline or summary) and the tail (a final ask), not the tail alone.
function headTail(t: string, max: number): string {
  if (t.length <= max) return t
  const half = Math.floor((max - 5) / 2)
  return `${t.slice(0, half)} ... ${t.slice(-half)}`
}

function readLastAssistantText(ocDb: Database, sessionId: string): string {
  try {
    const rows = ocDb
      .query(
        "select data from session_part where session_id = ? and type = 'text' order by time_created desc, ordinal desc limit 10",
      )
      .all(sessionId) as { data: unknown }[]
    for (const r of rows) {
      const t = extractText(r.data).trim()
      if (t) return headTail(t, 1500)
    }
    return ""
  } catch {
    return ""
  }
}

function hasWrappedUpAfterLastPrompt(ledgerDb: Database, sessionId: string): boolean {
  const wrap = ledgerDb
    .query("select max(seq) as seq from journal where session_id = ? and event = 'session.wrapup'")
    .get(sessionId) as { seq: number | null } | null
  if (wrap?.seq == null) return false
  const prompt = ledgerDb
    .query("select max(seq) as seq from journal where session_id = ? and event = 'prompt'")
    .get(sessionId) as { seq: number | null } | null
  return prompt?.seq == null || wrap.seq > prompt.seq
}

function buildDoneEvidence(
  ocDb: Database,
  ledgerDb: Database,
  row: { id: string; title: string; status: ChatStatus },
  timeUpdated: number,
  now: number,
): string {
  const lastUser = readLastUserText(ocDb, row.id)
  const lastAssistant = readLastAssistantText(ocDb, row.id)
  const evidence = {
    title: row.title.slice(0, 200),
    status: row.status,
    hours_since_update: Math.max(0, Math.round(((now - timeUpdated) / HOUR_MS) * 10) / 10),
    last_user: lastUser,
    last_assistant: lastAssistant,
    wrapped_up_after_last_prompt: hasWrappedUpAfterLastPrompt(ledgerDb, row.id),
  }
  const json = JSON.stringify(evidence)
  if (json.length < 4000) return json
  evidence.last_user = lastUser.slice(0, 300)
  evidence.last_assistant = headTail(lastAssistant, 800)
  return JSON.stringify(evidence)
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const idx = next++
      out[idx] = await fn(items[idx]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

export async function openChats(ledgerDb: Database, opts: OpenChatsOpts = {}): Promise<OpenChatsResult> {
  const hours = opts.hours ?? 24
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw new Error("hours must be a whole number between 1 and 720")
  }
  const now = opts.now ?? Date.now()
  const dryRun = opts.dryRun ?? false
  const judgeDone = opts.judgeDone ?? judge
  const includeCompleted = opts.includeCompleted ?? false
  const dbPath =
    opts.opencodeDbPath ?? (process.env.OPENCODE_DB || join(homedir(), ".local", "share", "opencode", "opencode.db"))
  if (!existsSync(dbPath)) {
    throw new Error(`OpenCode DB not found: ${dbPath}`)
  }

  let enrichedWithEvidence: { row: Omit<ChatRow, "done_p">; time_updated: number; evidence: string | null }[]
  let already_open = 0

  const ocDb = new Database(dbPath, { readonly: true })
  try {
    const candidates = ocDb
      .query(
        `select id, directory, coalesce(title, slug) as title, time_updated
         from session_v2
         where parent_id is null
           and time_archived is null
           and time_updated > ?
         order by time_updated desc`,
      )
      .all(now - hours * HOUR_MS) as CandidateRow[]

    const selfSet = new Set<string>()
    if (process.env.OPENCODE_SESSION_ID) selfSet.add(process.env.OPENCODE_SESSION_ID)
    for (const id of opts.selfIds ?? []) {
      if (id) selfSet.add(id)
    }

    const openIds = localOpenSessionIds()
    for (const id of presenceSessionIds()) openIds.add(id)
    const filtered: CandidateRow[] = []
    for (const c of candidates) {
      if (!c.id) continue
      if (selfSet.has(c.id) || openIds.has(c.id)) {
        already_open++
        continue
      }
      filtered.push(c)
    }

    const roster = listAgents(ledgerDb, { since_hours: hours, include_workers: false, limit: 200 }, now)
    const bySession = new Map(roster.rows.map((r) => [r.session, r]))
    const home = process.env.HOME || homedir()

    const enriched = filtered.map((c) => {
      const r = bySession.get(c.id)
      const status: ChatStatus = r?.status ?? "unknown"
      const open_question = r?.open_question ?? false
      // OpenCode attaches in the session's own directory (a session move updates it); a ledger worktree can be stale.
      const cwd = isDir(c.directory) ? c.directory : (activeWorktreePath(ledgerDb, c.id) ?? home)
      const title = (c.title ?? "").replace(/[\r\n\t]+/g, " ").trim() || c.id
      return {
        row: { id: c.id, title, status, open_question, cwd },
        time_updated: c.time_updated,
      }
    })

    enriched.sort((a, b) => STATUS_RANK[a.row.status] - STATUS_RANK[b.row.status] || b.time_updated - a.time_updated)

    enrichedWithEvidence = enriched.map((e) => {
      const mustOpen = e.row.status === "waiting" || e.row.open_question || e.row.status === "working"
      return {
        ...e,
        evidence: mustOpen ? null : buildDoneEvidence(ocDb, ledgerDb, e.row, e.time_updated, now),
      }
    })
  } finally {
    ocDb.close()
  }

  const doneQuestion: Record<string, Question> = {
    done: { type: "noul", q: DONE_Q, fallback: () => 0 },
  }
  const evaluated = await mapConcurrent(
    enrichedWithEvidence,
    JEV_CONCURRENCY,
    async ({ row, evidence }): Promise<ChatRow> => {
      if (evidence === null) return { ...row, done_p: null }
      let doneP: number | null = null
      try {
        const ans = (await judgeDone(doneQuestion, evidence, { timeoutMs: 8000, maxState: 4000 }))?.done
        if (ans?.source === "jev" && typeof ans.value === "number") doneP = ans.value
      } catch {
        doneP = null
      }
      return { ...row, done_p: doneP }
    },
  )

  const opened: ChatRow[] = []
  const skipped_completed: ChatRow[] = []
  for (const row of evaluated) {
    if (!includeCompleted && row.done_p !== null && row.done_p >= DONE_THRESHOLD) {
      skipped_completed.push(row)
    } else {
      opened.push(row)
    }
  }

  if (dryRun || opened.length === 0) {
    return { rex_session: null, opened, skipped_completed, already_open }
  }

  if (!Bun.which("rex")) {
    throw new Error("rex is not on PATH; install Rex or run with --dry-run")
  }

  const ls = JSON.parse(runRex(["ls", "--json"])) as { sessions?: { label?: string; session_id?: string }[] }
  let sid = ls.sessions?.find((s) => s.label === REX_SESSION)?.session_id ?? null

  for (const row of opened) {
    const label = tabLabel(row.title, row.open_question, row.id)
    if (!sid) {
      const created = JSON.parse(
        runRex([
          "new",
          REX_SESSION,
          "--window",
          label,
          "-c",
          row.cwd,
          "--json",
          "--",
          "opencode",
          "-s",
          row.id,
          row.cwd,
        ]),
      ) as { session_id?: string }
      sid = created.session_id ?? null
      if (!sid) throw new Error("rex new did not return a session_id")
    } else {
      runRex([
        "window",
        "new",
        "-s",
        sid,
        label,
        "-c",
        row.cwd,
        "--focus=false",
        "--",
        "opencode",
        "-s",
        row.id,
        row.cwd,
      ])
    }
  }

  // Show the session in the Rex app if one is connected. Best effort.
  try {
    const p = Bun.spawnSync(["rex", "client", "ls", "--json"], { stdout: "pipe", stderr: "pipe" })
    if (p.exitCode === 0 && sid) {
      const parsed = JSON.parse(p.stdout.toString()) as {
        clients?: { client_id?: string; connection_state?: string; info?: { kind?: string } }[]
      }
      const client = parsed.clients?.find((c) => c.info?.kind === "app" && c.connection_state === "connected")
      if (client?.client_id) {
        Bun.spawnSync(["rex", "-C", client.client_id, "do", "session.select", `session_id=${sid}`], {
          stdout: "ignore",
          stderr: "ignore",
        })
      }
    }
  } catch {
    // Best effort only.
  }

  return { rex_session: sid, opened, skipped_completed, already_open }
}
