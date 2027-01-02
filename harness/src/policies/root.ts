// Authoritative session-context helpers: root vs worker/subagent identity, owner/parent session,
// turn-resume sequence, and pending-question state.
import type { Database } from "bun:sqlite"
import type { HarnessEvent } from "../types.ts"
import { q1 } from "./util.ts"

export type RootSubject = Pick<HarnessEvent, "session" | "parentSession" | "toolName" | "agentId" | "agentType"> &
  Partial<Pick<HarnessEvent, "event">>

export const agentOf = (ev: Pick<HarnessEvent, "agentId">): string | undefined => ev.agentId

// Returns a short reason when the caller is not a root session, or null when it is.
export function nonRoot(db: Database, ev: RootSubject): string | null {
  if (ev.parentSession) return `child of ${ev.parentSession}`
  const agent = agentOf(ev)
  if (agent) return `subagent ${agent}`
  const session = ev.session ?? ""
  if (!session) return null
  const sess = q1<{ p: string | null }>(db, "select parent_session_id as p from sessions where id = ?", session)
  if (sess?.p) return `child of ${sess.p}`
  const worker = q1<{ p: string | null }>(
    db,
    "select parent_session_id as p from workers where worker_session_id = ? and coalesce(parent_session_id, '') != worker_session_id limit 1",
    session,
  )
  if (worker) return `worker session ${session}`
  // MCP handlers have no hook event, so Claude subagents (which share the parent's session_id) are detected
  // via the in-flight PreToolUse journal row tagged with data.agent_id.
  if (!ev.event && ev.toolName) {
    const before = q1<{ seq: number; agent: string | null }>(
      db,
      `select seq, json_extract(data_json, '$.agent_id') as agent from journal
       where session_id = ? and event = 'tool.before' and json_extract(data_json, '$.tool') = ?
       order by seq desc limit 1`,
      session,
      ev.toolName,
    )
    if (before?.agent) {
      const done = q1(
        db,
        `select 1 as x from journal
         where session_id = ? and event = 'tool.after' and seq > ?
           and json_extract(data_json, '$.tool') = ?
           and json_extract(data_json, '$.agent_id') = ?
         limit 1`,
        session,
        before.seq,
        ev.toolName,
        before.agent,
      )
      if (!done) return `subagent ${before.agent}`
    }
  }
  return null
}

export function isWorker(db: Database, ev: RootSubject): boolean {
  return nonRoot(db, ev) !== null
}

// Parent session of a worker/subagent, or null for a root session.
// Claude subagents share their parent's session id and carry agentId.
export function parentSessionOf(
  db: Database,
  ev: Pick<HarnessEvent, "session" | "parentSession" | "agentId">,
): string | null {
  if (ev.agentId) return ev.session || null
  if (ev.parentSession) return ev.parentSession
  if (!ev.session) return null
  const sess = q1<{ p: string | null }>(db, "select parent_session_id as p from sessions where id = ?", ev.session)
  if (sess?.p) return sess.p
  const worker = q1<{ p: string | null }>(
    db,
    "select parent_session_id as p from workers where worker_session_id = ? and coalesce(parent_session_id, '') != worker_session_id limit 1",
    ev.session,
  )
  return worker?.p ?? null
}

// Owning root/parent session for session-scoped checks (falls back to ev.session for root sessions).
export function ownerSession(db: Database, ev: Pick<HarnessEvent, "session" | "parentSession" | "agentId">): string {
  return parentSessionOf(db, ev) ?? ev.session
}

export type ResumeEvent = "prompt" | "question.answered" | "wake.delivered"

export const DEFAULT_RESUME_EVENTS: readonly ResumeEvent[] = ["prompt", "question.answered"]

export interface ResumeSeqOpts {
  events?: readonly ResumeEvent[]
  turn?: number
  // When true with `turn`, match rows with seq >= turn's min(seq) so turn-less rows (e.g. wake.delivered) count.
  includeTurnless?: boolean
}

export function sinceResumeSeq(db: Database, session: string, opts: ResumeSeqOpts = {}): number {
  if (!session) return 0
  const events = opts.events ?? DEFAULT_RESUME_EVENTS
  if (!events.length) return 0
  const placeholders = events.map(() => "?").join(", ")
  // A one-time override question is answered by Alex for one action only; it is not a general answered question.
  const notOverride = `and not (event = 'question.answered' and coalesce(json_extract(data_json, '$.override_question'), 0) = 1)`
  if (opts.turn !== undefined) {
    if (opts.includeTurnless) {
      return (
        q1<{ s: number | null }>(
          db,
          `select max(seq) as s from journal
           where session_id = ?
             and event in (${placeholders})
             ${notOverride}
             and seq >= coalesce((select min(seq) from journal where session_id = ? and turn = ?), 0)`,
          session,
          ...events,
          session,
          opts.turn,
        )?.s ?? 0
      )
    }
    return (
      q1<{ s: number | null }>(
        db,
        `select max(seq) as s from journal where session_id = ? and turn = ? and event in (${placeholders}) ${notOverride}`,
        session,
        opts.turn,
        ...events,
      )?.s ?? 0
    )
  }
  return (
    q1<{ s: number | null }>(
      db,
      `select max(seq) as s from journal where session_id = ? and event in (${placeholders}) ${notOverride}`,
      session,
      ...events,
    )?.s ?? 0
  )
}

// An interrupted approval must not become an ordinary answer when the next prompt arrives.
export function pendingOverride(db: Database, session: string): boolean {
  const row = q1<{ event: string; approval: number | null }>(
    db,
    `select event, json_extract(data_json, '$.override_question') as approval from journal
     where session_id = ? and event in ('question.asked', 'question.answered') order by seq desc limit 1`,
    session,
  )
  return row?.event === "question.asked" && row.approval === 1
}

// True when the latest question journal row for `session` is an unanswered `question.asked`
// (optionally restricted to `turn`).
export function hasPendingQuestion(db: Database, session: string, turn?: number): boolean {
  if (!session) return false
  const last = q1<{ event: string; turn: number | null }>(
    db,
    "select event, turn from journal where session_id = ? and event in ('question.asked', 'question.answered') order by seq desc limit 1",
    session,
  )
  if (last?.event !== "question.asked") return false
  return turn === undefined ? true : last.turn === turn
}
