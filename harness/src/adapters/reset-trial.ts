// Context reset trial: 30-day, 50/50 on owned OpenCode root sessions.
// Assignment is a stable hash of the root session id. Treatment requests one session.compact per cycle at the
// next user prompt, git commit, wrap-up, or worker verdict, or at the 500k cap. Control is unchanged.
// State lives only in the existing journal: reset.trial.{activated,assigned,rearmed,crossed,attempt,completed,failed}.
// The plugin calls this in the background; callers must not await it on a hook hot path.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { defaultOpenCodeDbPath } from "../cost/usage.ts"
import { openLedger } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"

export const RESET_TRIAL_DAYS = 30
export const RESET_TRIAL_MS = RESET_TRIAL_DAYS * 86_400_000
export const RESET_CROSS_THRESHOLD = 400_000
export const RESET_CAP_THRESHOLD = 500_000
export const RESET_EVENT = "reset.trial"
export const RESET_OFF_ENV = "HARNESS_RESET_TRIAL"

export type ResetArm = "treat" | "control"
export type ResetTrigger = "prompt" | "commit" | "wrapup" | "verdict" | "none"

export interface ResetCheckInput {
  sessionID: string
  trigger: ResetTrigger
  compact: (input: { sessionID: string }) => Promise<unknown>
  now?: number
  opencodeDbPath?: string
}

export interface ResetCheckResult {
  action: string
  arm?: ResetArm
  cycle?: number
  tokens?: number
  trigger?: string
}

// Same off switch shape as the retry trial: HARNESS_RESET_TRIAL=off.
export function resetTrialOff(): boolean {
  const v = (process.env[RESET_OFF_ENV] ?? "").trim().toLowerCase()
  return v === "off" || v === "0" || v === "false"
}

// Stable 50/50 hash of the root session id, salted so it is independent of the retry-trial hash.
export function resetArmFor(sessionID: string): ResetArm {
  return createHash("sha256").update(`reset-trial\0${sessionID}`).digest()[0]! % 2 === 0 ? "treat" : "control"
}

const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)

// Latest assistant message for the root session: input + cache read + cache write.
export function readRootContextTokens(
  sessionID: string,
  dbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath(),
): number {
  if (!sessionID || !dbPath || !existsSync(dbPath)) return 0
  let db: Database | undefined
  try {
    db = new Database(dbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 0")
    const row = db
      .query(
        `select type, data from session_message
         where session_id = ? and type in ('assistant', 'compaction')
         order by time_created desc, rowid desc limit 1`,
      )
      .get(sessionID) as { type: string; data: string } | null
    // Until the first post-compaction call, the last assistant usage belongs to the old context.
    if (row?.type !== "assistant" || !row.data) return 0
    const parsed = JSON.parse(row.data) as {
      tokens?: { input?: unknown; cache?: { read?: unknown; write?: unknown } }
    }
    const t = parsed?.tokens
    if (!t || typeof t !== "object") return 0
    return nonNeg(t.input) + nonNeg(t.cache?.read) + nonNeg(t.cache?.write)
  } catch {
    return 0
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

interface TrialRow {
  seq: number
  event: string
  data: Record<string, unknown>
}

function trialRows(db: Database, sessionID: string): TrialRow[] {
  const rows = db
    .query(
      "select seq, event, data_json from journal where session_id = ? and event like 'reset.trial.%' order by seq asc",
    )
    .all(sessionID) as { seq: number; event: string; data_json: string | null }[]
  return rows.map((r) => {
    let data: Record<string, unknown> = {}
    if (r.data_json) {
      try {
        data = JSON.parse(r.data_json) as Record<string, unknown>
      } catch {}
    }
    return { seq: r.seq, event: r.event, data }
  })
}

function readTrialStart(db: Database): number | null {
  const r = db.query("select min(time) as t from journal where event = ?").get(`${RESET_EVENT}.activated`) as {
    t: number | null
  } | null
  return r?.t ?? null
}

// One global activation row. A restart or reload never writes a new one, so the 30 days never extend.
function ensureTrialStart(db: Database, now: number): number {
  const existing = readTrialStart(db)
  if (existing != null) return existing
  append(db, {
    session_id: null,
    time: now,
    event: `${RESET_EVENT}.activated`,
    data: { at: now, days: RESET_TRIAL_DAYS },
  })
  return now
}

function pendingEventAfter(db: Database, sessionID: string, event: string, afterSeq: number): boolean {
  const r = db.query("select max(seq) as s from journal where session_id = ? and event = ?").get(sessionID, event) as {
    s: number | null
  } | null
  return r?.s != null && r.s > afterSeq
}

function failedForCycle(rows: TrialRow[], cycle: number): boolean {
  return rows.some((r) => r.event === `${RESET_EVENT}.failed` && Number(r.data.cycle) === cycle)
}

export async function checkResetTrial(input: ResetCheckInput): Promise<ResetCheckResult> {
  if (resetTrialOff()) return { action: "off" }
  const sessionID = input.sessionID
  if (!sessionID) return { action: "skipped" }
  const now = input.now ?? Date.now()
  const tokens = readRootContextTokens(sessionID, input.opencodeDbPath)
  let db: Database | undefined
  try {
    db = openLedger()
    const start = ensureTrialStart(db, now)
    if (now - start >= RESET_TRIAL_MS) return { action: "expired", tokens }
    const rows = trialRows(db, sessionID)
    const assigned = rows.find((r) => r.event === `${RESET_EVENT}.assigned`)
    let arm: ResetArm

    if (!assigned) {
      if (tokens < RESET_CROSS_THRESHOLD) return { action: "not-crossed", tokens }
      arm = resetArmFor(sessionID)
      const known = db.query("select 1 as x from sessions where id = ?").get(sessionID)
      if (!known) upsertSession(db, { id: sessionID, tool: "opencode" })
      const seq = append(db, {
        session_id: sessionID,
        time: now,
        event: `${RESET_EVENT}.assigned`,
        reason: `context reset trial: ${arm} arm`,
        data: { arm, tokens, threshold: RESET_CROSS_THRESHOLD, cycle: 1 },
      })
      if (arm !== "treat") return { action: "assigned-control", arm, cycle: 1, tokens }
      rows.push({ seq, event: `${RESET_EVENT}.assigned`, data: { arm, tokens, cycle: 1 } })
    } else {
      arm = assigned.data.arm === "treat" ? "treat" : "control"
      if (arm !== "treat") return { action: "control", arm, tokens }
    }
    const assignedRow = rows.find((r) => r.event === `${RESET_EVENT}.assigned`)!
    const cycle = 1 + rows.filter((r) => r.event === `${RESET_EVENT}.completed`).length
    if (rows.some((r) => r.event === `${RESET_EVENT}.attempt` && Number(r.data.cycle) === cycle)) {
      return { action: "locked", arm, cycle, tokens }
    }

    const current = rows.filter((r) => Number(r.data.cycle) === cycle)
    const stale = current.findLast((r) => r.event === `${RESET_EVENT}.stale`)
    const rearmed = current.findLast((r) => r.event === `${RESET_EVENT}.rearmed` && r.seq > (stale?.seq ?? 0))
    const crossed = current.findLast((r) => r.event === `${RESET_EVENT}.crossed` && r.seq > (stale?.seq ?? 0))
    let crossingSeq: number
    if (crossed) {
      crossingSeq = crossed.seq
    } else if (cycle === 1 && !rearmed && !stale) {
      if (tokens < RESET_CROSS_THRESHOLD) {
        append(db, {
          session_id: sessionID,
          time: now,
          event: `${RESET_EVENT}.rearmed`,
          reason: `context reset trial: cycle ${cycle} below threshold after assignment`,
          data: { cycle, tokens },
        })
        return { action: "rearmed", arm, cycle, tokens }
      }
      crossingSeq = assignedRow.seq
    } else {
      if (!rearmed) {
        if (tokens < RESET_CROSS_THRESHOLD) {
          append(db, {
            session_id: sessionID,
            time: now,
            event: `${RESET_EVENT}.rearmed`,
            reason: `context reset trial: cycle ${cycle} below threshold after compaction`,
            data: { cycle, tokens },
          })
          return { action: "rearmed", arm, cycle, tokens }
        }
        return { action: "awaiting-rearm", arm, cycle, tokens }
      }
      if (tokens < RESET_CROSS_THRESHOLD) return { action: "awaiting-cross", arm, cycle, tokens }
      crossingSeq = append(db, {
        session_id: sessionID,
        time: now,
        event: `${RESET_EVENT}.crossed`,
        reason: `context reset trial: cycle ${cycle} crossed ${RESET_CROSS_THRESHOLD}`,
        data: { cycle, tokens, threshold: RESET_CROSS_THRESHOLD },
      })
    }
    if (tokens < RESET_CROSS_THRESHOLD) return { action: "below-threshold", arm, cycle, tokens }

    let trigger: string | null = null
    if (tokens >= RESET_CAP_THRESHOLD) trigger = "cap"
    else if (input.trigger === "prompt" || input.trigger === "wrapup" || input.trigger === "verdict") {
      trigger = input.trigger
    } else if (pendingEventAfter(db, sessionID, "commit.created", crossingSeq)) {
      trigger = "commit"
    } else if (pendingEventAfter(db, sessionID, "worker.verified", crossingSeq)) trigger = "verdict"
    if (!trigger) return { action: "trigger-wait", arm, cycle, tokens }

    const conn = db
    const claimed = conn
      .transaction(() => {
        const fresh = trialRows(conn, sessionID)
        const freshCycle = 1 + fresh.filter((r) => r.event === `${RESET_EVENT}.completed`).length
        if (freshCycle !== cycle) return false
        if (fresh.some((r) => r.event === `${RESET_EVENT}.attempt` && Number(r.data.cycle) === cycle)) return false
        append(conn, {
          session_id: sessionID,
          time: now,
          event: `${RESET_EVENT}.attempt`,
          outcome: "request",
          reason: `context reset trial: ${arm} cycle ${cycle} trigger ${trigger}`,
          data: { arm, cycle, trigger, tokens, cap: RESET_CAP_THRESHOLD },
        })
        return true
      })
      .immediate()
    if (!claimed) return { action: "locked", arm, cycle, tokens }
    try {
      await Promise.resolve(input.compact({ sessionID }))
      return { action: "requested", arm, cycle, tokens, trigger }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!failedForCycle(rows, cycle)) {
        append(db, {
          session_id: sessionID,
          time: now,
          event: `${RESET_EVENT}.failed`,
          outcome: "error",
          reason: `context reset trial: compact failed: ${msg.slice(0, 200)}`,
          data: { cycle, trigger, source: "request", error: msg.slice(0, 300) },
        })
      }
      return { action: "request-failed", arm, cycle, tokens, trigger }
    }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

// A completed compaction rearms the root only after a later observation below the threshold crosses it again.
export function noteResetCompactionEnded(sessionID: string, now = Date.now()): ResetCheckResult {
  if (!sessionID) return { action: "skipped" }
  const db = openLedger()
  try {
    const rows = trialRows(db, sessionID)
    const assigned = rows.find((r) => r.event === `${RESET_EVENT}.assigned`)
    if (!assigned || assigned.data.arm !== "treat") return { action: "ignored" }
    const cycle = 1 + rows.filter((r) => r.event === `${RESET_EVENT}.completed`).length
    if (failedForCycle(rows, cycle)) return { action: "ignored", arm: "treat", cycle }
    if (!rows.some((r) => r.event === `${RESET_EVENT}.attempt` && Number(r.data.cycle) === cycle)) {
      // A native compaction before our request makes the current crossing stale.
      if (rows.at(-1)?.event !== `${RESET_EVENT}.stale`) {
        append(db, {
          session_id: sessionID,
          time: now,
          event: `${RESET_EVENT}.stale`,
          reason: `context reset trial: compaction ended before cycle ${cycle} request`,
          data: { cycle },
        })
      }
      return { action: "stale", arm: "treat", cycle }
    }
    append(db, {
      session_id: sessionID,
      time: now,
      event: `${RESET_EVENT}.completed`,
      outcome: "completed",
      reason: `context reset trial: compaction completed cycle ${cycle}`,
      data: { cycle },
    })
    return { action: "completed", arm: "treat", cycle }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export function noteResetCompactionFailed(sessionID: string, now = Date.now()): ResetCheckResult {
  if (!sessionID) return { action: "skipped" }
  const db = openLedger()
  try {
    const rows = trialRows(db, sessionID)
    const assigned = rows.find((r) => r.event === `${RESET_EVENT}.assigned`)
    if (!assigned || assigned.data.arm !== "treat") return { action: "ignored" }
    const cycle = 1 + rows.filter((r) => r.event === `${RESET_EVENT}.completed`).length
    if (!rows.some((r) => r.event === `${RESET_EVENT}.attempt` && Number(r.data.cycle) === cycle)) {
      return { action: "no-open-attempt", arm: "treat", cycle }
    }
    if (failedForCycle(rows, cycle)) return { action: "already-failed", arm: "treat", cycle }
    append(db, {
      session_id: sessionID,
      time: now,
      event: `${RESET_EVENT}.failed`,
      outcome: "error",
      reason: `context reset trial: compaction failed cycle ${cycle}`,
      data: { cycle, source: "event" },
    })
    return { action: "failed", arm: "treat", cycle }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}
