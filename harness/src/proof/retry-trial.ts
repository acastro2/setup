// Retry trial: on a red or partial verify of a general worker, assign a retry arm.
// "same" keeps the current message (follow up the same worker); "fresh" tells the parent to spawn a new worker.
// The arm is a stable 50/50 hash of the worker id. Retries always get "same" so fresh chains never form.
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { isGeneral } from "../policies/spawn.ts"

export type RetryArm = "same" | "fresh"

export function retryTrialOff(): boolean {
  return (process.env.HARNESS_RETRY_TRIAL ?? "").trim().toLowerCase() === "off"
}

export function armFor(workerId: string): RetryArm {
  return createHash("sha256").update(workerId).digest()[0]! % 2 === 0 ? "same" : "fresh"
}

export function retryArmFor(
  db: Database,
  w: { id: string; parent_session_id: string; agent: string | null; retry_of_worker_id: string | null },
  verdict: string,
): RetryArm | null {
  if (retryTrialOff()) return null
  if (!isGeneral(w.agent)) return null
  if (verdict !== "red" && verdict !== "partial") return null
  // One arm per worker: a follow-up verifies the same row again and must not be assigned again.
  try {
    const armed = db
      .query(
        "select 1 from journal where session_id = ? and event = 'retry.arm' and json_extract(data_json, '$.workerId') = ?",
      )
      .get(w.parent_session_id, w.id)
    if (armed) return null
  } catch {
    return null
  }
  if (w.retry_of_worker_id) return "same"
  return armFor(w.id)
}

export function freshRetryInstruction(workerId: string): string {
  return [
    "Retry trial (fresh): do not send a follow-up to that session.",
    "Spawn a new general worker in the same worktree with the failing command output and a one-line diagnosis, and put this line in its prompt:",
    `RETRY_OF: ${workerId}`,
  ].join("\n")
}
