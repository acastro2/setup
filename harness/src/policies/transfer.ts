// Per-session transfer: a frozen source or pending destination refuses prompt and tool calls.
// An expired destination lease also refuses prompt and tool calls until explicit reclaim.
import type { Database } from "bun:sqlite"
import { q1, type Out } from "./util.ts"

export function transferFreeze(db: Database, session: string): Out | null {
  if (!session) return null
  const row = q1<{ transfer_id: string; role: string }>(
    db,
    "select transfer_id, role from transfer_freezes where session_id = ? limit 1",
    session,
  )
  if (row) {
    const message =
      row.role === "source"
        ? `Session is frozen by harness transfer ${row.transfer_id} until release. The work moves to the destination VM.`
        : `Session is frozen as a pending destination for harness transfer ${row.transfer_id}. Activate with the release receipt.`
    return {
      decision: { outcome: "deny", message },
      event: "transfer.frozen",
      outcome: "deny",
      reason: message,
      data: { transfer_id: row.transfer_id, role: row.role },
    }
  }
  const lease = q1<{ epoch: string; state: string; expires_at: number }>(
    db,
    "select epoch, state, expires_at from transfer_leases where session_id = ? limit 1",
    session,
  )
  if (!lease) return null
  if (lease.state === "active" && lease.expires_at > Date.now()) return null
  const message = `Session lease expired at ${lease.expires_at}. Prompts and tools are blocked until the owner reclaims the current epoch.`
  return {
    decision: { outcome: "deny", message },
    event: "transfer.frozen",
    outcome: "deny",
    reason: message,
    data: { lease: "expired", epoch: lease.epoch, expires_at: lease.expires_at },
  }
}
