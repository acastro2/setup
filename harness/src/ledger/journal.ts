import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { defaultOpenCodeDbPath } from "../cost/usage.ts"
import { getMeta, setMeta } from "./db.ts"

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

// Cap non-verbatim stored text so a new journal row cannot exceed the sync body limit (6 MB).
const TRUNC_MARKER = "\n…[truncated]"
const TEXT_MAX_BYTES = 200_000
const DATA_JSON_MAX_BYTES = 200_000
const DATA_PREVIEW_BYTES = 10_000
// Verbatim rows (review diffs, grant offers) are never truncated; reject rows too large to sync.
const VERBATIM_SYNC_ROW_MAX_BYTES = 5_500_000

// Longest prefix of s that is at most maxBytes of UTF-8 and ends on a character boundary.
function utf8Prefix(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8")
  if (buf.length <= maxBytes) return s
  let end = Math.max(0, maxBytes)
  let i = end - 1
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80) i--
  if (i >= 0) {
    const b = buf[i]!
    const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
    if (end - i < need) end = i
  }
  return buf.subarray(0, end).toString("utf8")
}

function capText(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s
  return utf8Prefix(s, maxBytes - Buffer.byteLength(TRUNC_MARKER, "utf8")) + TRUNC_MARKER
}

// Longest secret shapes first. Labelled forms keep their label so the row stays readable.
const SECRETS: [RegExp, string][] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]"],
  [/(password|token)=\S+/gi, "$1=[redacted]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/xox[bp]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/AKIA[0-9A-Z]{16}/g, "[redacted]"],
  [/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  // Long hex or base64 run. Needs a digit, so plain long words and paths stay.
  [/(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{32,}={0,2}/g, "[redacted]"],
]

export function scrub(text: string): string {
  return SECRETS.reduce((t, [re, to]) => t.replace(re, to), text)
}

// Preserve known hex commit SHAs and SHA-256 digests under hash-named keys so wrap_up/verify/apply
// audit records keep their digests intact while every other string leaf is scrubbed.
const HASH_KEY = /(?:^|_)(?:sha|hash|digest|commit)$|^cmdHash$|^target$|^head$|^snapshot$/i
const HEX_HASH = /^[0-9a-f]{40,64}$/i

function scrubData(v: unknown, key?: string): unknown {
  if (typeof v === "string") {
    if (key && HASH_KEY.test(key) && HEX_HASH.test(v)) return v
    return scrub(v)
  }
  if (Array.isArray(v)) return v.map((x) => scrubData(x))
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = scrubData(x, k)
    return out
  }
  return v
}

export interface JournalRow {
  session_id: string | null
  // Store prompt_text as given. Only for text whose hash must match (the harness review: its 40-hex shas
  // looked like secrets to scrub(), so the stored review no longer matched its digest).
  verbatim?: boolean
  turn?: number | null
  event: string
  rule_id?: string | null
  outcome?: string | null
  reason?: string | null
  prompt_text?: string | null
  args?: unknown
  output?: string | null
  data?: unknown
  time?: number
}

interface Stored {
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  args_hash: string | null
  output_hash: string | null
  data_json: string | null
}

// The chain covers every stored field except seq, in this fixed order.
function rowHash(prev: string, r: Stored): string {
  return sha256(
    prev +
      JSON.stringify([
        r.session_id,
        r.turn,
        r.time,
        r.event,
        r.rule_id,
        r.outcome,
        r.reason,
        r.prompt_text,
        r.args_hash,
        r.output_hash,
        r.data_json,
      ]),
  )
}

const anchor = (db: Database) => getMeta(db, "chain_anchor") ?? "genesis"

// Estimated size of the sync wire row, matching the shape buildBatch() serializes.
function syncRowBytes(r: Stored): number {
  return Buffer.byteLength(
    JSON.stringify({
      outbox_seq: Number.MAX_SAFE_INTEGER,
      seq: Number.MAX_SAFE_INTEGER,
      session_id: r.session_id,
      turn: r.turn,
      time: r.time,
      event: r.event,
      rule_id: r.rule_id,
      outcome: r.outcome,
      reason: r.reason,
      prompt_text: r.prompt_text,
      args_hash: r.args_hash,
      output_hash: r.output_hash,
      data_json: r.data_json,
      prev_hash: "0".repeat(64),
      row_hash: "0".repeat(64),
    }),
    "utf8",
  )
}

// Events that count as a worker's own activity. The harness's own rows (nudge, inject, wake.delivered) do not.
const ACTIVITY = new Set(["prompt", "stop", "stop.sendback", "session.start"])

export function append(db: Database, row: JournalRow): number {
  const verbatim = Boolean(row.verbatim || row.event === "grant.offer")
  let reason = row.reason == null ? null : verbatim ? row.reason : scrub(row.reason)
  let promptText = row.prompt_text == null ? null : verbatim ? row.prompt_text : scrub(row.prompt_text)
  let dataJson: string | null = null
  if (row.data !== undefined) {
    if (verbatim) {
      dataJson = JSON.stringify(row.data)
    } else {
      const json = JSON.stringify(scrubData(row.data))
      const bytes = Buffer.byteLength(json, "utf8")
      dataJson =
        bytes > DATA_JSON_MAX_BYTES
          ? JSON.stringify({
              truncated: true,
              bytes,
              sha256: sha256(json),
              preview: utf8Prefix(json, DATA_PREVIEW_BYTES),
            })
          : json
    }
  }
  if (!verbatim) {
    if (reason != null) reason = capText(reason, TEXT_MAX_BYTES)
    if (promptText != null) promptText = capText(promptText, TEXT_MAX_BYTES)
  }
  const stored: Stored = {
    session_id: row.session_id,
    turn: row.turn ?? null,
    time: row.time ?? Date.now(),
    event: row.event,
    rule_id: row.rule_id ?? null,
    outcome: row.outcome ?? null,
    reason,
    prompt_text: promptText,
    args_hash:
      row.args === undefined ? null : sha256(typeof row.args === "string" ? row.args : JSON.stringify(row.args)),
    output_hash: row.output == null ? null : sha256(row.output),
    data_json: dataJson,
  }
  if (verbatim) {
    const size = syncRowBytes(stored)
    if (size > VERBATIM_SYNC_ROW_MAX_BYTES) {
      throw new Error(
        `journal row for event "${stored.event}" is ${size} bytes, exceeds the ${VERBATIM_SYNC_ROW_MAX_BYTES}-byte sync row limit`,
      )
    }
  }
  return db
    .transaction(() => {
      const last = db.query("select row_hash from journal order by seq desc limit 1").get() as {
        row_hash: string
      } | null
      const prev = last ? last.row_hash : anchor(db)
      const r = db
        .query(
          `insert into journal(session_id, turn, time, event, rule_id, outcome, reason, prompt_text,
             args_hash, output_hash, data_json, prev_hash, row_hash)
           values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stored.session_id,
          stored.turn,
          stored.time,
          stored.event,
          stored.rule_id,
          stored.outcome,
          stored.reason,
          stored.prompt_text,
          stored.args_hash,
          stored.output_hash,
          stored.data_json,
          prev,
          rowHash(prev, stored),
        )
      // A worker's last activity, on its own row, so staleWorkers reads one column instead of scanning the
      // parent's journal per worker (~32 ms per tool.after and prompt with 21 workers, measured 2026-11-30).
      // Claude tags a subagent's rows with the agent id inside the parent's session; OpenCode uses the session.
      const agent = (row.data as Record<string, unknown> | null | undefined)?.agent_id
      if (ACTIVITY.has(stored.event) || stored.event.startsWith("tool.") || stored.event.startsWith("question.")) {
        db.query("update workers set last_active_at = ?, last_active_event = ? where worker_session_id = ?").run(
          stored.time,
          stored.event,
          typeof agent === "string" && agent ? agent : stored.session_id,
        )
      }
      // A trusted terminal execution event ends the worker without a stop: it must not verify or nudge.
      if (
        (stored.event === "session.execution.failed" || stored.event === "session.execution.interrupted") &&
        stored.session_id
      ) {
        db.query(
          "update workers set last_active_at = ?, last_active_event = 'stop' where worker_session_id = ? and coalesce(last_active_at, 0) <= ?",
        ).run(stored.time, stored.session_id, stored.time)
      }
      return Number(r.lastInsertRowid)
    })
    .immediate()
}

const ACTIVE_SQL =
  "(event in ('prompt','stop','stop.sendback','session.start','session.end') or event like 'tool.%' or event like 'question.%')"

// Trusted host terminal execution event (OpenCode session.execution.failed/interrupted). It records the end of a
// worker without a stop, so it never triggers verification or a send-back, and ignores an event older than newer activity.
export function recordExecutionTerminal(
  db: Database,
  session: string,
  outcome: "failed" | "interrupted",
  time: number,
  reason?: string,
): boolean {
  if (!session || !Number.isFinite(time)) return false
  const newer = db
    .query(`select seq from journal where session_id = ? and time > ? and ${ACTIVE_SQL} order by seq desc limit 1`)
    .get(session, time)
  if (newer) return false
  if (outcome === "interrupted" && (reason === "shutdown" || reason === "superseded") && hostSessionContinuing(session))
    return false
  const event = outcome === "failed" ? "session.execution.failed" : "session.execution.interrupted"
  const prior = db
    .query("select max(time) as t from journal where session_id = ? and event = ?")
    .get(session, event) as {
    t: number | null
  } | null
  if (prior?.t != null && prior.t >= time) return false
  const data: Record<string, unknown> = { outcome }
  if (outcome === "interrupted" && reason && INTERRUPT_REASONS.has(reason)) data.reason = reason
  append(db, { session_id: session, time, event, outcome, data })
  return true
}

const INTERRUPT_REASONS = new Set(["user", "shutdown", "superseded", "inactivity"])

// Late-bound worker binding: apply an earlier terminal execution row to the just-bound worker row.
export function applyExecutionTerminal(db: Database, workerId: string, session: string): boolean {
  const term = db
    .query(
      "select max(time) as t from journal where session_id = ? and event in ('session.execution.failed','session.execution.interrupted')",
    )
    .get(session) as { t: number | null } | null
  if (term?.t == null) return false
  const act = db.query(`select max(time) as t from journal where session_id = ? and ${ACTIVE_SQL}`).get(session) as {
    t: number | null
  } | null
  if (act?.t != null && term.t < act.t) return false
  db.query(
    "update workers set last_active_at = ?, last_active_event = 'stop' where id = ? and coalesce(last_active_at, 0) <= ?",
  ).run(term.t, workerId, term.t)
  return true
}

export interface TerminalCandidate {
  session: string
  parent: string
  activity: number
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const opencodeDbFile = () => process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()

// Read-only host DB check for missed OpenCode terminal events. Only called with suspected live/stale children,
// batched in one indexed lookup. A failure needs matching parent, failed/interrupted, idle >= busy and idle not
// older than the worker's last activity. Unknown or missing data stays conservative (not terminal).
export function hostTerminalSessions(candidates: TerminalCandidate[]): Set<string> {
  const out = new Set<string>()
  const path = opencodeDbFile()
  if (!candidates.length || !path || !existsSync(path)) return out
  const byKey = new Map<string, TerminalCandidate>()
  for (const c of candidates) {
    if (!c.session || !c.parent) continue
    const key = `${c.parent}\u0000${c.session}`
    if (!byKey.has(key) && byKey.size >= 100) continue
    const activity = Number.isFinite(c.activity) ? c.activity : 0
    const prev = byKey.get(key)
    byKey.set(key, {
      session: c.session,
      parent: c.parent,
      activity: prev ? Math.max(prev.activity, activity) : activity,
    })
  }
  if (!byKey.size) return out
  const ids = [...new Set([...byKey.values()].map((c) => c.session))]
  let odb: Database | undefined
  try {
    odb = new Database(path, { readonly: true })
    odb.exec("PRAGMA busy_timeout = 250")
    const rows = odb
      .query(
        `select id, parent_id, idle_outcome, time_idle, time_busy from session_v2 where id in (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as {
      id: unknown
      parent_id: unknown
      idle_outcome: unknown
      time_idle: unknown
      time_busy: unknown
    }[]
    for (const r of rows) {
      const id = typeof r.id === "string" ? r.id : ""
      const parent = typeof r.parent_id === "string" ? r.parent_id : ""
      if (!id || !parent) continue
      const outcome = typeof r.idle_outcome === "string" ? r.idle_outcome.trim().toLowerCase() : ""
      if (outcome !== "failed" && outcome !== "interrupted") continue
      const idle = num(r.time_idle)
      const busy = num(r.time_busy)
      if (idle == null || busy == null || idle < busy) continue
      const c = byKey.get(`${parent}\u0000${id}`)
      if (!c || idle < c.activity) continue
      out.add(id)
    }
  } catch {
    return new Set()
  } finally {
    try {
      odb?.close()
    } catch {}
  }
  return out
}

function hostSessionContinuing(session: string): boolean {
  const path = opencodeDbFile()
  if (!path || !existsSync(path)) return false
  let odb: Database | undefined
  try {
    odb = new Database(path, { readonly: true })
    odb.exec("PRAGMA busy_timeout = 250")
    const r = odb.query("select idle_outcome, time_idle, time_busy from session_v2 where id = ?").get(session) as {
      idle_outcome: unknown
      time_idle: unknown
      time_busy: unknown
    } | null
    if (!r) return false
    const outcome = typeof r.idle_outcome === "string" ? r.idle_outcome.trim().toLowerCase() : ""
    if (outcome && outcome !== "failed" && outcome !== "interrupted") return true
    const idle = num(r.time_idle)
    const busy = num(r.time_busy)
    return idle != null && busy != null && busy > idle
  } catch {
    return false
  } finally {
    try {
      odb?.close()
    } catch {}
  }
}

export function verifyChain(db: Database): { ok: boolean; badSeq?: number } {
  let prev = anchor(db)
  for (const r of db.query("select * from journal order by seq").iterate() as Iterable<
    Stored & { seq: number; prev_hash: string; row_hash: string }
  >) {
    if (r.prev_hash !== prev || r.row_hash !== rowHash(prev, r)) return { ok: false, badSeq: r.seq }
    prev = r.row_hash
  }
  return { ok: true }
}

// Deletes the oldest rows whose time is more than olderThanMs before `now`. It stops at the
// first newer row, so what stays is one unbroken chain that starts at the new anchor.
export function prune(db: Database, olderThanMs: number, now: number = Date.now()): number {
  const cutoff = now - olderThanMs
  return db
    .transaction(() => {
      const keep = db.query("select min(seq) as seq from journal where time >= ?").get(cutoff) as { seq: number | null }
      const upTo = keep.seq ?? Number.MAX_SAFE_INTEGER
      const newest = db.query("select row_hash from journal where seq < ? order by seq desc limit 1").get(upTo) as {
        row_hash: string
      } | null
      if (!newest) return 0
      // Drop tokens and bundles tied to pruned journal rows before deleting the journal rows,
      // which would otherwise null grant_seq/journal_seq (ON DELETE SET NULL) and fail integrity().
      // Tokens referenced by applies stay as audit rows (applies.token_id is a NOT NULL FK).
      db.query(
        "delete from tokens where grant_seq < ? and not exists (select 1 from applies a where a.token_id = tokens.id)",
      ).run(upTo)
      db.query(
        "update worktrees set landed_bundle_id = null where landed_bundle_id in (select id from bundles where journal_seq < ?)",
      ).run(upTo)
      db.query(
        "update workstream_steps set bundle_id = null where bundle_id in (select id from bundles where journal_seq < ?)",
      ).run(upTo)
      db.query("delete from bundles where journal_seq < ?").run(upTo)
      setMeta(db, "chain_anchor", newest.row_hash)
      return db.query("delete from journal where seq < ?").run(upTo).changes
    })
    .immediate()
}

export function upsertSession(
  db: Database,
  s: {
    id: string
    tool: string
    parent_session_id?: string | null
    repo?: string | null
    cwd?: string | null
    model?: string | null
    interactive?: boolean | null
  },
): void {
  db.query(
    `insert into sessions(id, parent_session_id, tool, repo, cwd, model, interactive, started_at)
     values(?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(id) do update set
       parent_session_id = coalesce(excluded.parent_session_id, parent_session_id),
       tool = case when excluded.tool = 'unknown' then tool else excluded.tool end,
       repo = coalesce(excluded.repo, repo),
       cwd = coalesce(excluded.cwd, cwd),
       model = coalesce(excluded.model, model),
       interactive = coalesce(excluded.interactive, interactive),
       -- a hook for a session the sweep closed means the session is live again
       ended_at = null`,
  ).run(
    s.id,
    s.parent_session_id ?? null,
    s.tool,
    s.repo ?? null,
    s.cwd ?? null,
    s.model ?? null,
    s.interactive == null ? null : s.interactive ? 1 : 0,
    Date.now(),
  )
}
