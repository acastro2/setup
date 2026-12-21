// Renews Den destination leases every 5 minutes. It extends only current unexpired unfrozen
// destination leases and marks overdue ones expired; it never revives an expired owner.
import type { Database } from "bun:sqlite"
import { renewDueLeases, type LeaseRenewResult } from "../transfer.ts"

export function leaseRenewTick(db: Database, now = Date.now()): LeaseRenewResult {
  return renewDueLeases(db, now)
}
