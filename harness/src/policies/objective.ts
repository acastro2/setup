// Workstream objective: the line the prompt and compact hooks inject.
import type { Database } from "bun:sqlite"
import { q1 } from "./util.ts"
import { wrappedThisTurn } from "./wrapup.ts"

export const NO_OBJECTIVE_LINE = "Workstream has no objective: set it with workstream_update (objective)."

// The session's latest open workstream: the same pick as workstream_update and the compact-state inject.
function latestOpen(db: Database, session: string): { objective: string | null } | null {
  return q1<{ objective: string | null }>(
    db,
    "select objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
    session,
  )
}

// One line for the agent context, or null when the session has no open workstream or already wrapped up this turn.
export function objectiveLine(db: Database, session: string, turn?: number): string | null {
  if (wrappedThisTurn(db, session, turn)) return null
  const ws = latestOpen(db, session)
  if (!ws) return null
  return ws.objective ? `Workstream objective: ${ws.objective}` : NO_OBJECTIVE_LINE
}
