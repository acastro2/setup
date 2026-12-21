// On-demand status report: any session (root or worker) declares progress, checks for missed
// parallelism, journals one `session.status` row, and returns a Markdown overview.
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { defaultOpenCodeDbPath, readSessionTreeCost } from "../cost/usage.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { q1, shortArg } from "./util.ts"
import { liveUnkeptProcesses, type LiveProcess } from "./processes.ts"
import { currentTurn, liveWorkers, SUMMARY_MAX } from "./wrapup.ts"

export const STATUS_MARKER = "📊 STATUS:"
export const NOTE_MAX = 1500

export interface DoneItem {
  what: string
  link?: string
}

export interface NextItem {
  what: string
  blocked_by?: string
}

export interface BlockedItem {
  what: string
  owner: string
}

export type StatusReportResult = { ok: true; overview: string } | { ok: false; message: string }

interface EnrichedWorker {
  id: string
  session: string
  agent: string | null
  model: string | null
  title: string | null
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function formatProc(p: LiveProcess): string {
  const cmd = shortArg(p.command ?? "unknown", 80)
  return `${cmd} (PID ${p.pid}${p.port != null ? `, port ${p.port}` : ""})`
}

function readWorkerTitles(sessionIds: string[]): Map<string, string> {
  const titles = new Map<string, string>()
  const dbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()
  if (sessionIds.length === 0 || !dbPath || !existsSync(dbPath)) return titles
  let ocDb: Database | undefined
  try {
    ocDb = new Database(dbPath, { readonly: true })
    ocDb.exec("PRAGMA busy_timeout = 1000")
    const placeholders = sessionIds.map(() => "?").join(", ")
    const rows = ocDb.query(`select id, title from session_v2 where id in (${placeholders})`).all(...sessionIds) as {
      id: unknown
      title: unknown
    }[]
    for (const row of rows) {
      if (typeof row.id === "string" && typeof row.title === "string" && row.title.trim()) {
        titles.set(row.id, row.title.trim())
      }
    }
  } catch {
    // Best effort: omit titles if OpenCode DB cannot be read.
  } finally {
    try {
      ocDb?.close()
    } catch {}
  }
  return titles
}

function enrichWorkers(db: Database, session: string, now: number): EnrichedWorker[] {
  const live = liveWorkers(db, session, now)
  if (live.length === 0) return []
  const placeholders = live.map(() => "?").join(", ")
  const metaRows = db
    .query(`select id, agent, model from workers where id in (${placeholders})`)
    .all(...live.map((w) => w.id)) as { id: string; agent: string | null; model: string | null }[]
  const metaById = new Map(metaRows.map((r) => [r.id, r]))
  const titles = readWorkerTitles(live.map((w) => w.session))
  return live.map((w) => {
    const meta = metaById.get(w.id)
    return {
      id: w.id,
      session: w.session,
      agent: meta?.agent?.trim() || null,
      model: meta?.model?.trim() || null,
      title: titles.get(w.session) ?? null,
    }
  })
}

function readOpenObjective(db: Database, session: string): { objective: string | null; steps: string[] } | null {
  const ws = q1<{ id: string; objective: string | null }>(
    db,
    "select id, objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
    session,
  )
  if (!ws) return null
  const objective = ws.objective?.trim() || null
  const stepRows = db
    .query(
      "select text from workstream_steps where workstream_id = ? and (state is null or state not in ('done', 'completed')) order by position, id",
    )
    .all(ws.id) as { text: string | null }[]
  const steps = stepRows.map((s) => s.text?.trim() ?? "").filter(Boolean)
  if (!objective && steps.length === 0) return null
  return { objective, steps }
}

function readCostLine(session: string): string | null {
  try {
    const cost = readSessionTreeCost(session)
    if (!cost) return null
    const total = cost.total_usd.toFixed(2)
    const driver = cost.driver_usd.toFixed(2)
    const workers = cost.workers_usd.toFixed(2)
    let line =
      cost.worker_count === 0
        ? `- $${total} total ($${driver} driver, 0 workers)`
        : cost.worker_count === 1
          ? `- $${total} total ($${driver} driver + $${workers} across 1 worker)`
          : `- $${total} total ($${driver} driver + $${workers} across ${cost.worker_count} workers)`
    if (cost.estimated_claude_usd > 0) {
      line += ` (includes ~$${cost.estimated_claude_usd.toFixed(2)} estimated Claude)`
    }
    return line
  } catch {
    return null
  }
}

function renderOverview(a: {
  summary: string
  objective: { objective: string | null; steps: string[] } | null
  done: DoneItem[]
  inProgress: string[]
  workers: EnrichedWorker[]
  procs: LiveProcess[]
  next: NextItem[]
  blocked: BlockedItem[]
  notParallelReason: string
  costLine: string | null
  noteForAgents: string
}): string {
  const lines: string[] = [`${STATUS_MARKER} ${a.summary}`]

  if (a.objective) {
    lines.push("", "### Objective")
    if (a.objective.objective) lines.push(a.objective.objective)
    for (const step of a.objective.steps) lines.push(`- [ ] ${step}`)
  }

  if (a.done.length > 0) {
    lines.push("", "### Done")
    for (const d of a.done) {
      lines.push(d.link ? `- [${d.what}](${d.link})` : `- ${d.what}`)
    }
  }

  if (a.inProgress.length > 0) {
    lines.push("", "### In progress")
    for (const item of a.inProgress) lines.push(`- ${item}`)
  }

  if (a.workers.length > 0) {
    lines.push("", "### Subagents running")
    for (const w of a.workers) {
      const parts = [w.session]
      if (w.agent) parts.push(w.agent)
      if (w.model) parts.push(w.model)
      const head = parts.join(" · ")
      lines.push(w.title ? `- ${head} — ${w.title}` : `- ${head}`)
    }
  }

  if (a.procs.length > 0) {
    lines.push("", "### Processes")
    for (const p of a.procs) lines.push(`- ${formatProc(p)}`)
  }

  if (a.next.length > 0) {
    lines.push("", "### Next")
    for (const n of a.next) {
      lines.push(n.blocked_by ? `- ${n.what} (blocked by: ${n.blocked_by})` : `- ${n.what}`)
    }
  }

  if (a.blocked.length > 0) {
    lines.push("", "### Blocked")
    for (const b of a.blocked) lines.push(`- ${b.what} (${b.owner})`)
  }

  if (a.workers.length > 0) {
    lines.push("", "### Parallel", `- ${a.workers.length} lane(s) running`)
  } else if (a.notParallelReason) {
    lines.push("", "### Parallel", `- ${a.notParallelReason}`)
  }

  if (a.costLine) {
    lines.push("", "### Cost", a.costLine)
  }

  if (a.noteForAgents) {
    lines.push("", "### Note for other agents", a.noteForAgents)
  }

  return lines.join("\n")
}

export function statusReport(
  db: Database,
  session: string,
  raw: Record<string, unknown>,
  now: number = Date.now(),
): StatusReportResult {
  if (!isPlainObject(raw)) {
    return { ok: false, message: "arguments must be an object." }
  }

  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    return { ok: false, message: "summary is required and must be a non-empty string." }
  }
  const summary = raw.summary.trim()
  if (summary.length > SUMMARY_MAX) {
    return { ok: false, message: `summary is ${summary.length} chars; the limit is ${SUMMARY_MAX}.` }
  }

  const rawDone = raw.done ?? []
  if (!Array.isArray(rawDone)) return { ok: false, message: "done must be an array." }
  const done: DoneItem[] = []
  for (const item of rawDone) {
    if (!isPlainObject(item) || typeof item.what !== "string" || !item.what.trim()) {
      return { ok: false, message: "each done item must have a non-empty `what` string." }
    }
    if (item.link !== undefined && item.link !== null && typeof item.link !== "string") {
      return { ok: false, message: `done item "${item.what.trim()}" has a non-string link.` }
    }
    const what = item.what.trim()
    const link = typeof item.link === "string" ? item.link.trim() : ""
    done.push({ what, ...(link ? { link } : {}) })
  }

  const rawInProgress = raw.in_progress ?? []
  if (!Array.isArray(rawInProgress) || rawInProgress.some((x) => typeof x !== "string" || !x.trim())) {
    return { ok: false, message: "in_progress must be an array of non-empty strings." }
  }
  const inProgress = rawInProgress.map((x) => (x as string).trim())

  const rawNext = raw.next ?? []
  if (!Array.isArray(rawNext)) return { ok: false, message: "next must be an array." }
  const next: NextItem[] = []
  for (const item of rawNext) {
    if (!isPlainObject(item) || typeof item.what !== "string" || !item.what.trim()) {
      return { ok: false, message: "each next item must have a non-empty `what` string." }
    }
    if (item.blocked_by !== undefined && item.blocked_by !== null && typeof item.blocked_by !== "string") {
      return { ok: false, message: `next item "${item.what.trim()}" has a non-string blocked_by.` }
    }
    const what = item.what.trim()
    const blockedBy = typeof item.blocked_by === "string" ? item.blocked_by.trim() : ""
    next.push({ what, ...(blockedBy ? { blocked_by: blockedBy } : {}) })
  }

  const rawBlocked = raw.blocked ?? []
  if (!Array.isArray(rawBlocked)) return { ok: false, message: "blocked must be an array." }
  const blocked: BlockedItem[] = []
  for (const item of rawBlocked) {
    if (
      !isPlainObject(item) ||
      typeof item.what !== "string" ||
      !item.what.trim() ||
      typeof item.owner !== "string" ||
      !item.owner.trim()
    ) {
      return { ok: false, message: "each blocked item must have non-empty strings `what` and `owner`." }
    }
    blocked.push({ what: item.what.trim(), owner: item.owner.trim() })
  }

  if (
    raw.not_parallel_reason !== undefined &&
    raw.not_parallel_reason !== null &&
    typeof raw.not_parallel_reason !== "string"
  ) {
    return { ok: false, message: "not_parallel_reason must be a string." }
  }
  const notParallelReason = typeof raw.not_parallel_reason === "string" ? raw.not_parallel_reason.trim() : ""

  if (raw.note_for_agents !== undefined && raw.note_for_agents !== null && typeof raw.note_for_agents !== "string") {
    return { ok: false, message: "note_for_agents must be a string." }
  }
  const noteForAgents = typeof raw.note_for_agents === "string" ? raw.note_for_agents.trim() : ""
  if (noteForAgents.length > NOTE_MAX) {
    return { ok: false, message: `note_for_agents is ${noteForAgents.length} chars; the limit is ${NOTE_MAX}.` }
  }

  const workers = enrichWorkers(db, session, now)
  const turn = currentTurn(db, session)
  const independentNext = next.filter((n) => !n.blocked_by)

  if (independentNext.length >= 2 && workers.length === 0 && !notParallelReason) {
    const message =
      "Parallel check: you have 2+ independent next steps with no parallel lanes running. Start parallel lanes (subagents in their own worktrees) for the independent next steps first, then call status_report again, or pass not_parallel_reason saying why they cannot run in parallel."
    upsertSession(db, { id: session, tool: "unknown" })
    append(db, {
      session_id: session,
      turn,
      time: now,
      event: "status.refused",
      outcome: "deny",
      reason: message,
      data: { gate: "parallel" },
    })
    return { ok: false, message }
  }

  const procs = liveUnkeptProcesses(db, session)
  const objective = readOpenObjective(db, session)
  const costLine = readCostLine(session)

  upsertSession(db, { id: session, tool: "unknown" })
  append(db, {
    session_id: session,
    turn,
    time: now,
    event: "session.status",
    outcome: "allow",
    reason: summary,
    data: {
      summary,
      done,
      in_progress: inProgress,
      next,
      blocked,
      ...(notParallelReason ? { not_parallel_reason: notParallelReason } : {}),
      ...(noteForAgents ? { note_for_agents: noteForAgents } : {}),
      workers: workers.map((w) => w.session),
    },
  })

  return {
    ok: true,
    overview: renderOverview({
      summary,
      objective,
      done,
      inProgress,
      workers,
      procs,
      next,
      blocked,
      notParallelReason,
      costLine,
      noteForAgents,
    }),
  }
}
