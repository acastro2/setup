// harness_query: read the ledger through fixed reports. Agents may not open ledger.db (rule ledger-write):
// a sqlite3 session can reopen it writable or run `.shell`. These reports are SELECTs with bound parameters,
// never raw SQL, never the tokens table, and every text column goes through scrub().
import type { Database } from "bun:sqlite"
import { selfEval } from "../eval/self.ts"
import { scrub } from "../ledger/journal.ts"
import { authorshipReport } from "../policies/authorship.ts"

export const REPORTS = ["verdicts", "rule_hits", "session", "shipped", "self_eval", "status", "authorship"] as const
export type Report = (typeof REPORTS)[number]

const DAY = 86_400_000
const MAX_ROWS = 200
const TEXT_CAP = 600

const clip = (v: unknown) => (typeof v === "string" ? scrub(v).slice(0, TEXT_CAP) : v)
// Scrub every string inside a parsed value (the shipped report's arrays of objects).
const deep = (v: unknown): unknown =>
  typeof v === "string"
    ? clip(v)
    : Array.isArray(v)
      ? v.map(deep)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]))
        : v
const clean = (rows: Record<string, unknown>[]) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, clip(v)])))

export interface QueryArgs {
  report: string
  days?: number
  target_session?: string
  rule?: string
  limit?: number
  after_seq?: number
}

export function query(db: Database, a: QueryArgs, now = Date.now()): Record<string, unknown> {
  const report = a.report as Report
  if (!REPORTS.includes(report)) throw new Error(`report must be one of: ${REPORTS.join(", ")}`)
  const days = Math.min(Math.max(Math.floor(a.days ?? 14), 1), 90)
  const since = now - days * DAY
  const limit = Math.min(Math.max(Math.floor(a.limit ?? 50), 1), MAX_ROWS)

  if (report === "verdicts") {
    // One row per worker model (with its effort variant) and verify verdict. A worker with no bundle shows verdict null.
    const rows = db
      .query(
        `select w.model, b.verdict, count(*) as n
           from workers w join sessions s on s.id = w.parent_session_id
           left join bundles b on b.worker_id = w.id
          where s.started_at >= ?
          group by w.model, b.verdict order by w.model, n desc`,
      )
      .all(since) as Record<string, unknown>[]
    return { report, days, rows: clean(rows) }
  }

  if (report === "rule_hits") {
    const rows = db
      .query(
        `select rule_id, outcome, count(*) as n from journal
          where rule_id is not null and time >= ? and (? is null or rule_id = ?)
          group by rule_id, outcome order by n desc limit ?`,
      )
      .all(since, a.rule ?? null, a.rule ?? null, limit) as Record<string, unknown>[]
    return { report, days, rows: clean(rows) }
  }

  if (report === "shipped") {
    // One row per wrap_up: what a session said it shipped, with links and proof, newest first. Bard and
    // projects-curator read it first; `seq` is their cursor (after_seq), `tool` says which store holds the transcript.
    // With after_seq the rows come oldest first, so a reader pages by raising the floor and never skips a row.
    const rows = db
      .query(
        `select j.seq, j.time, j.session_id, s.tool, s.repo, s.cwd, j.data_json from journal j left join sessions s on s.id = j.session_id
          where j.event = 'session.wrapup' and j.time >= ? and j.seq > ? order by j.seq ${a.after_seq === undefined ? "desc" : "asc"} limit ?`,
      )
      .all(since, Math.max(0, Math.floor(a.after_seq ?? 0)), limit) as {
      seq: number
      time: number
      session_id: string
      tool: string | null
      repo: string | null
      cwd: string | null
      data_json: string | null
    }[]
    return {
      report,
      days,
      rows: rows.map((r) => {
        const d = r.data_json ? JSON.parse(r.data_json) : {}
        return deep({
          seq: r.seq,
          time: r.time,
          session: r.session_id,
          tool: r.tool,
          repo: r.repo,
          cwd: r.cwd,
          summary: d.summary,
          shipped: d.shipped ?? [],
          proof: d.proof,
          open: d.open ?? [],
          later: d.later ?? [],
          ...(d.cost ? { cost: d.cost } : {}),
        })
      }),
    }
  }

  if (report === "self_eval") {
    return selfEval(db, { days, limit }, now)
  }

  if (report === "authorship") {
    const res = authorshipReport(db, { days, limit, now })
    return {
      report,
      days,
      definition: res.definition,
      rows: clean(res.rows as unknown as Record<string, unknown>[]),
    }
  }

  if (report === "status") {
    type StatusRow = { seq: number; time: number; session_id: string | null; data_json: string | null }
    const mapRow = (r: StatusRow) => {
      const d = r.data_json ? (JSON.parse(r.data_json) as Record<string, unknown>) : {}
      return deep({
        seq: r.seq,
        time: new Date(r.time).toISOString(),
        session: r.session_id,
        summary: d.summary ?? null,
        data: d,
      })
    }
    if (a.target_session) {
      const statusLimit = Math.min(Math.max(Math.floor(a.limit ?? 1), 1), MAX_ROWS)
      const rows = db
        .query(
          `select seq, time, session_id, data_json from journal
            where event = 'session.status' and session_id = ?
            order by seq desc limit ?`,
        )
        .all(a.target_session, statusLimit) as StatusRow[]
      return { report, target_session: a.target_session, rows: rows.map(mapRow) }
    }
    const rows = db
      .query(
        `select j.seq, j.time, j.session_id, j.data_json
           from journal j
           join (
             select session_id, max(seq) as max_seq
               from journal
              where event = 'session.status' and time >= ? and session_id is not null
              group by session_id
           ) latest on j.seq = latest.max_seq
          order by j.seq desc limit ?`,
      )
      .all(since, limit) as StatusRow[]
    return { report, days, rows: rows.map(mapRow) }
  }

  // session: the newest journal rows of one session, oldest first.
  if (!a.target_session) throw new Error("report session needs target_session")
  const rows = db
    .query(
      `select * from (select seq, time, turn, event, rule_id, outcome, reason, data_json from journal
          where session_id = ? order by seq desc limit ?) order by seq`,
    )
    .all(a.target_session, limit) as Record<string, unknown>[]
  return { report, target_session: a.target_session, rows: clean(rows) }
}
