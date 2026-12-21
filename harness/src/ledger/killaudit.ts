// Invariant over the journal (T4, docs/specs/harness-safety.md): the harness kills only inside its session's agent tree.
// Each `process.killed` row is written before the signal (src/policies/processes.ts) and carries the victim's
// ancestry, so the check needs no live process. It is evidence for the same fact `journalctl --user` shows from the OS.
import type { Database } from "bun:sqlite"
import { START_TOL_MS } from "../policies/processes.ts"

export interface KillViolation {
  seq: number
  session: string | null
  pid: number | null
  reason: string
}

// Never an agent. Incident 2026-11-28: the sweep took systemd --user for the agent and killed the user session.
const NOT_AGENT = /^(systemd|init|launchd)$/
const AGENT = /^(claude|opencode)$/

interface Row {
  seq: number
  session_id: string | null
  event: string
  data_json: string | null
}

type Pair = [number, string]

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

// What the process.registered row (or, failing that, the processes row) says about when the pid started.
function registeredStart(db: Database, session: string | null, pid: number): number | null {
  const j = db
    .query(
      "select json_extract(data_json, '$.startMs') as s from journal where session_id is ? and event = 'process.registered' and json_extract(data_json, '$.pid') = ? order by seq desc limit 1",
    )
    .get(session, pid) as { s: number | null } | null
  if (j?.s != null) return j.s
  const p = db
    .query("select started_at as s from processes where session_id is ? and pid = ? order by id desc limit 1")
    .get(session, pid) as { s: number | null } | null
  return p?.s ?? null
}

function check(db: Database, r: Row, d: Record<string, unknown>): string | null {
  const pid = num(d.pid)
  if (pid === null) return "row has no pid"
  const startMs = num(d.startMs)
  if (startMs === null) return "row has no start time"
  if (!Array.isArray(d.ancestry)) return "row has no ancestry"
  const ancestry = d.ancestry as Pair[]

  if (r.event === "heavy.killed" || r.event === "heavy.escalated") {
    if (d.reason === "orphan") return null
    const agent = num(d.agent)
    if (agent === null || agent <= 1) return "janitor session kill with no agent recorded"
    const hit = ancestry.find(([p]) => p === agent)
    if (!hit) return `ancestry does not hold the agent pid ${agent}`
    if (!AGENT.test(String(hit[1]))) return `agent pid ${agent} is ${hit[1]}, not an agent`
    return null
  }

  if (d.via !== "sweep") {
    // A registered process may have left the agent tree (setsid, a daemon): what proves it is the right one is its start time.
    const reg = registeredStart(db, r.session_id, pid)
    if (reg === null) return `pid ${pid} was never registered for this session`
    return Math.abs(startMs - reg) <= START_TOL_MS ? null : `start time ${startMs} differs from the registered ${reg}`
  }

  const agent = num(d.agent)
  if (agent === null || agent <= 1) return "sweep kill with no agent recorded"
  const hit = ancestry.find(([p]) => p === agent)
  if (!hit) return `ancestry does not hold the agent pid ${agent}`
  if (NOT_AGENT.test(String(hit[1]))) return `agent pid ${agent} is ${hit[1]}, not an agent`
  return null
}

export function auditKills(db: Database): { ok: boolean; violations: KillViolation[] } {
  const firstStartMsSeq =
    (
      db
        .query(
          "select min(seq) as s from journal where event = 'heavy.killed' and json_extract(data_json, '$.startMs') is not null",
        )
        .get() as { s: number | null } | null
    )?.s ?? null
  const violations: KillViolation[] = []
  for (const r of db
    .query(
      "select seq, session_id, event, data_json from journal where event in ('process.killed', 'heavy.killed', 'heavy.escalated') order by seq",
    )
    .all() as Row[]) {
    const d = parse(r.data_json)
    if (
      (r.event === "heavy.killed" || r.event === "heavy.escalated") &&
      num(d.startMs) === null &&
      firstStartMsSeq !== null &&
      r.seq < firstStartMsSeq
    )
      continue
    const reason = check(db, r, d)
    if (reason) violations.push({ seq: r.seq, session: r.session_id, pid: num(d.pid), reason })
  }
  return { ok: violations.length === 0, violations }
}

function parse(json: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(json ?? "")
    return v && typeof v === "object" ? v : {}
  } catch {
    return {}
  }
}
