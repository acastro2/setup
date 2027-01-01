// Read-only agent roster over the ledger: one row per root session in the window, workers nested under parent.
// Fixed parameterised SELECTs, never raw SQL, never the tokens table, every text field scrubbed.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { basename } from "node:path"
import { hostTerminalSessions, scrub } from "../ledger/journal.ts"
import { repoOf } from "../policies/guard.ts"
import type { HostTool } from "../types.ts"

export const AGENT_STATUSES = ["waiting", "working", "idle", "off"] as const
export type AgentStatus = (typeof AGENT_STATUSES)[number]
export type RepoInfo = { name: string; path: string }
export type WorkerSummary = { session: string; status: AgentStatus }

export interface AgentRow {
  session: string
  tool: HostTool
  parent: string | null
  repo: RepoInfo | null
  branch: string | null
  status: AgentStatus
  summary: string
  last_seen: string
  last_action: string | null
  workers: WorkerSummary[]
  open_question: boolean
}

export type AgentsArgs = {
  status?: string
  repo?: string
  since_hours?: number
  limit?: number
  include_workers?: boolean
}
export type AgentLookup = {
  session: string
  tool: HostTool
  parent: string | null
  repo: RepoInfo | null
  status: AgentStatus
}

const HOUR = 3600_000
const WORKING_MS = 2 * 60_000
const OFF_MS = 30 * 60_000
const PAGE_SESSION = "harness-page"
const STATUS_RANK: Record<AgentStatus, number> = { waiting: 0, working: 1, idle: 2, off: 3 }
const ROOT_FILTER =
  "(json_extract(data_json, '$.agent_id') is null or json_extract(data_json, '$.workerSession') is not null)"
const ACT_EVENTS = [
  "prompt",
  "stop",
  "stop.sendback",
  "session.start",
  "session.end",
  "session.execution.failed",
  "session.execution.interrupted",
  "question.asked",
  "question.answered",
  "tool.before",
  "tool.after",
] as const
const WORK_EVENTS = ["tool.before", "tool.after", "prompt"] as const
const TERMINAL_EVENTS = new Set(["stop", "session.execution.failed", "session.execution.interrupted"])

type SessionRec = {
  id: string
  parent_session_id: string | null
  tool: string
  repo: string | null
  cwd: string | null
  started_at: number
  ended_at: number | null
  newest?: number
}
type EvRow = { seq: number; event: string; time: number; data_json: string | null }

const hostTool = (t: string | null | undefined): HostTool => (t === "opencode" ? "opencode" : "claude")
const cleanLine = (s: string) => scrub(s.replace(/\s+/g, " ")).trim()

function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`
}

function resolveRepo(repo: string | null, cwd: string | null): RepoInfo | null {
  let path = repo?.trim() || null
  if (!path && cwd && existsSync(cwd)) path = repoOf(cwd)
  return path ? { name: scrub(basename(path)), path: scrub(path) } : null
}

export function computeStatus(s: {
  endedAt: number | null
  lastSeen: number
  lastEvent: string | null
  lastWorkTime: number | null
  openQuestion: boolean
  now: number
}): AgentStatus {
  if (s.endedAt != null || s.now - s.lastSeen >= OFF_MS) return "off"
  if (s.openQuestion) return "waiting"
  if (!TERMINAL_EVENTS.has(s.lastEvent ?? "") && s.lastWorkTime != null && s.now - s.lastWorkTime <= WORKING_MS)
    return "working"
  return "idle"
}

// Seeks journal_session_event_time(session_id, event, time) for O(log N) lookup on long sessions.
function latestOf(
  db: Database,
  sessionId: string,
  events: readonly string[],
  extra = "",
  params: string[] = [],
): EvRow | null {
  let best: EvRow | null = null
  for (const ev of events) {
    const row = db
      .query(
        `select seq, event, time, data_json from journal where session_id = ? and event = ? ${extra} order by time desc, seq desc limit 1`,
      )
      .get(sessionId, ev, ...params) as EvRow | null
    if (row && (!best || row.seq > best.seq)) best = row
  }
  return best
}

function sessionActivity(
  db: Database,
  sessionId: string,
  rootOnly: boolean,
  startedAt: number,
  endedAt: number | null,
  now: number,
) {
  const extra = rootOnly ? `and ${ROOT_FILTER}` : ""
  const lastAct = latestOf(db, sessionId, ACT_EVENTS, extra)
  const lastSeen = Math.max(lastAct?.time ?? 0, startedAt)
  if (endedAt != null || now - lastSeen >= OFF_MS)
    return { lastSeen, openQuestion: false, status: "off" as AgentStatus }
  const lastQ = latestOf(db, sessionId, ["question.asked", "question.answered"], extra)
  const openQuestion = lastQ?.event === "question.asked"
  if (openQuestion) return { lastSeen, openQuestion: true, status: "waiting" as AgentStatus }
  const lastWork = latestOf(db, sessionId, WORK_EVENTS, extra)
  const status = computeStatus({
    endedAt,
    lastSeen,
    lastEvent: lastAct?.event ?? null,
    lastWorkTime: lastWork?.time ?? null,
    openQuestion: false,
    now,
  })
  return { lastSeen, openQuestion: false, status }
}

function lastToolCall(db: Database, sessionId: string): { tool: string; arg: string; time: number } | null {
  const row = latestOf(db, sessionId, ["tool.before", "tool.after"], `and ${ROOT_FILTER}`)
  if (!row?.data_json) return null
  try {
    const d = JSON.parse(row.data_json) as { tool?: unknown; arg?: unknown; path?: unknown }
    const tool = typeof d.tool === "string" && d.tool ? cleanLine(d.tool) : null
    if (!tool) return null
    const raw = typeof d.arg === "string" ? d.arg : typeof d.path === "string" ? d.path : ""
    return { tool, arg: cleanLine(raw), time: row.time }
  } catch {
    return null
  }
}

function buildSummary(
  db: Database,
  sessionId: string,
  lastTool: { tool: string; arg: string; time: number } | null,
  now: number,
): string {
  const parts: string[] = []
  const ws = db
    .query(
      "select id, objective, title from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
    )
    .get(sessionId) as { id: string; objective: string | null; title: string | null } | null
  if (ws) {
    const head = cleanLine(ws.objective || ws.title || "")
    if (head) parts.push(head)
    const step = db
      .query(
        "select text from workstream_steps where workstream_id = ? and (state is null or state not in ('done', 'completed')) order by position, id limit 1",
      )
      .get(ws.id) as { text: string | null } | null
    if (step?.text) parts.push(`step: ${cleanLine(step.text)}`)
  }
  if (lastTool) {
    const arg = lastTool.arg ? `: ${lastTool.arg.slice(0, 40)}` : ""
    parts.push(`last: ${lastTool.tool}${arg} ${formatAge(now - lastTool.time)}`)
  }
  return parts.join(" · ").slice(0, 160)
}

// The host may finish before the plugin sees its event. Check only apparently busy
// children, in one batch per parent, using the newest activity from either source.
function reconcileWorkers(parent: string, workers: (WorkerSummary & { lastSeen: number })[]) {
  const ended = hostTerminalSessions(
    workers.filter((w) => w.status === "working").map((w) => ({ session: w.session, parent, activity: w.lastSeen })),
  )
  for (const worker of workers) if (ended.has(worker.session)) worker.status = "idle"
}

function workersOf(
  db: Database,
  parent: SessionRec,
  since: number,
  now: number,
  allById: Map<string, SessionRec>,
): WorkerSummary[] {
  const wRows = db
    .query(
      "select worker_session_id, last_active_at, last_active_event from workers where parent_session_id = ? and worker_session_id is not null",
    )
    .all(parent.id) as { worker_session_id: string; last_active_at: number | null; last_active_event: string | null }[]
  const wMeta = new Map(wRows.map((w) => [w.worker_session_id, w]))
  const ids = new Set<string>(wRows.map((w) => w.worker_session_id))
  for (const s of allById.values()) if (s.parent_session_id === parent.id) ids.add(s.id)

  const seen: { session: string; status: AgentStatus; lastSeen: number }[] = []
  for (const id of ids) {
    const rec = allById.get(id)
    const wm = wMeta.get(id)
    const hint = Math.max(rec?.newest ?? 0, rec?.started_at ?? 0, wm?.last_active_at ?? 0)
    if (hint < since) continue
    const endedAt = rec?.ended_at ?? parent.ended_at
    if (endedAt != null || now - hint >= OFF_MS) continue
    const own = rec ? sessionActivity(db, rec.id, false, rec.started_at, endedAt, now) : null
    let best = own ? { status: own.status, lastSeen: own.lastSeen } : null
    if (wm && rec?.tool === "opencode" && wm.last_active_at != null && wm.last_active_at > (own?.lastSeen ?? 0)) {
      const status = computeStatus({
        endedAt,
        lastSeen: wm.last_active_at,
        lastEvent: wm.last_active_event,
        lastWorkTime: WORK_EVENTS.includes(wm.last_active_event as (typeof WORK_EVENTS)[number])
          ? wm.last_active_at
          : null,
        openQuestion: own?.openQuestion ?? false,
        now,
      })
      best = { status, lastSeen: wm.last_active_at }
    }
    if (wm && rec?.tool !== "opencode") {
      const tag = "and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.workerSession') is null"
      const lastAct = latestOf(db, parent.id, ACT_EVENTS, tag, [id])
      const lastSeen = Math.max(lastAct?.time ?? 0, wm.last_active_at ?? 0, rec?.started_at ?? 0)
      const lastEvent = lastAct && lastAct.time >= (wm.last_active_at ?? 0) ? lastAct.event : wm.last_active_event
      const lastQ = latestOf(db, parent.id, ["question.asked", "question.answered"], tag, [id])
      const lastWork = latestOf(db, parent.id, WORK_EVENTS, tag, [id])
      const workTime =
        lastWork?.time ??
        (wm.last_active_at && WORK_EVENTS.includes(wm.last_active_event as any) ? wm.last_active_at : null)
      const status = computeStatus({
        endedAt,
        lastSeen,
        lastEvent,
        lastWorkTime: workTime,
        openQuestion: lastQ?.event === "question.asked",
        now,
      })
      if (!best || lastSeen > best.lastSeen) best = { status, lastSeen }
    }
    if (best && best.status !== "off" && best.lastSeen >= since) seen.push({ session: id, ...best })
  }
  if (parent.tool === "opencode") reconcileWorkers(parent.id, seen)
  return seen
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.lastSeen - a.lastSeen)
    .map(({ session, status }) => ({ session, status }))
}

export function lookupAgent(db: Database, sessionId: string, now = Date.now()): AgentLookup | null {
  if (!sessionId || sessionId === PAGE_SESSION) return null
  const s = db
    .query("select id, parent_session_id, tool, repo, cwd, started_at, ended_at from sessions where id = ?")
    .get(sessionId) as SessionRec | null
  if (!s) return null
  const act = sessionActivity(db, s.id, s.parent_session_id == null, s.started_at, s.ended_at, now)
  const worker = { session: s.id, status: act.status, lastSeen: act.lastSeen }
  if (s.tool === "opencode" && s.parent_session_id) reconcileWorkers(s.parent_session_id, [worker])
  return {
    session: s.id,
    tool: hostTool(s.tool),
    parent: s.parent_session_id,
    repo: resolveRepo(s.repo, s.cwd),
    status: worker.status,
  }
}

export function listAgents(
  db: Database,
  args: AgentsArgs = {},
  now = Date.now(),
): { since_hours: number; rows: AgentRow[] } {
  const statusFilter = args.status as AgentStatus | undefined
  if (statusFilter !== undefined && !AGENT_STATUSES.includes(statusFilter))
    throw new Error(`status must be one of: ${AGENT_STATUSES.join(", ")}`)
  const sinceHours = Math.min(Math.max(Math.floor(args.since_hours ?? 24), 1), 720)
  const limit = Math.min(Math.max(Math.floor(args.limit ?? 50), 1), 200)
  const includeWorkers = args.include_workers !== false
  const repoNeedle = args.repo?.trim().toLowerCase() || null
  const since = now - sinceHours * HOUR

  const all = db
    .query(
      `select s.id, s.parent_session_id, s.tool, s.repo, s.cwd, s.started_at, s.ended_at,
              coalesce((select j.time from journal j where j.session_id = s.id order by j.seq desc limit 1), s.started_at) as newest
       from sessions s where s.id != ?`,
    )
    .all(PAGE_SESSION) as SessionRec[]
  const allById = new Map(all.map((s) => [s.id, s]))
  const workerIds = new Set(
    (
      db
        .query(
          "select worker_session_id as id from workers where worker_session_id is not null and parent_session_id != worker_session_id",
        )
        .all() as { id: string }[]
    ).map((r) => r.id),
  )

  const matched: {
    s: SessionRec
    repo: RepoInfo | null
    status: AgentStatus
    lastSeen: number
    openQuestion: boolean
  }[] = []
  for (const s of all) {
    if (s.parent_session_id != null || workerIds.has(s.id) || Math.max(s.newest ?? 0, s.started_at) < since) continue
    const act = sessionActivity(db, s.id, true, s.started_at, s.ended_at, now)
    if (act.lastSeen < since || (statusFilter && act.status !== statusFilter)) continue
    const repo = resolveRepo(s.repo, s.cwd)
    if (
      repoNeedle &&
      (!repo || (!repo.name.toLowerCase().includes(repoNeedle) && !repo.path.toLowerCase().includes(repoNeedle)))
    )
      continue
    matched.push({ s, repo, status: act.status, lastSeen: act.lastSeen, openQuestion: act.openQuestion })
  }

  matched.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.lastSeen - a.lastSeen)
  const rows: AgentRow[] = matched.slice(0, limit).map(({ s, repo, status, lastSeen, openQuestion }) => {
    const lastTool = lastToolCall(db, s.id)
    const repoExists = Boolean(s.repo && existsSync(s.repo))
    const wtRows = db
      .query("select branch, path from worktrees where session_id = ? and state = 'active' order by created_at desc")
      .all(s.id) as { branch: string | null; path: string | null }[]
    const branchRow = wtRows.find((w) => !repoExists || !w.path || existsSync(w.path)) ?? null
    return {
      session: s.id,
      tool: hostTool(s.tool),
      parent: null,
      repo,
      branch: branchRow?.branch ? scrub(branchRow.branch) : null,
      status,
      summary: buildSummary(db, s.id, lastTool, now),
      last_seen: new Date(lastSeen).toISOString(),
      last_action: lastTool ? (lastTool.arg ? `${lastTool.tool}: ${lastTool.arg.slice(0, 60)}` : lastTool.tool) : null,
      workers: includeWorkers ? workersOf(db, s, since, now, allById) : [],
      open_question: openQuestion,
    }
  })
  return { since_hours: sinceHours, rows }
}
