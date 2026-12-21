// Focus nudge: subagents (OpenCode child session or Claude agent_id) get a plain stay-on-task reminder
// every 15th tool.after only if they wrote a file since the previous plain nudge, a stronger no-write
// nudge at 30 and 60 tools without a file write, and a one-time parent alert after 60.
// Root sessions get a mid-turn nudge every 40th tool.after within the current turn, quoting the workstream objective.
import type { Database } from "bun:sqlite"
import { isOff } from "../ledger/authority.ts"
import { append, scrub } from "../ledger/journal.ts"
import type { HarnessEvent } from "../types.ts"
import type { Injection } from "./inject.ts"
import { NO_OBJECTIVE_LINE, objectiveLine } from "./objective.ts"
import { agentOf, parentSessionOf } from "./root.ts"
import { q1, type Env } from "./util.ts"
import { wrappedThisTurn } from "./wrapup.ts"

export const FOCUS_EVERY = 15
export const ROOT_FOCUS_EVERY = 40
export const NOWRITE_AT = 30
export const NOWRITE_PARENT_AT = 60
const MAX_OBJECTIVE = 160
const OBJ_PREFIX = "Workstream objective: "
const TAIL =
  "Stop overdoing it: do only what it needs, and do it well, the smallest change that holds. Then run your ACCEPTANCE commands, report, and stop."
const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch", "patch", "notebookedit", "mcp:apply:patch"])
const WRITE_SQL =
  "lower(json_extract(data_json, '$.tool')) in ('edit', 'write', 'multiedit', 'apply_patch', 'patch', 'notebookedit', 'mcp:apply:patch') and coalesce(json_extract(data_json, '$.failed'), 0) = 0"

export function extractObjective(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*OBJECTIVE:\s*(.+)$/.exec(line)
    if (!m) continue
    const clean = scrub(m[1]!.trim().replace(/\s+/g, " ")).slice(0, MAX_OBJECTIVE).trim()
    if (clean) return clean
  }
  return null
}

function promptFromArg(arg: unknown): string | null {
  if (typeof arg !== "string" || !arg) return null
  try {
    const parsed = JSON.parse(arg)
    if (typeof parsed?.prompt === "string") return parsed.prompt
  } catch {
    // toolData() cuts non-shell args at 160 chars, so long spawn inputs arrive as truncated JSON.
    const m = /"prompt"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(arg)
    if (m?.[1])
      return m[1]
        .replace(/\\r\\n|\\n|\\r/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
  }
  return null
}

function objectiveFromData(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const d = JSON.parse(raw) as { arg?: unknown; goal?: unknown }
    const p = promptFromArg(d.arg)
    if (p) {
      const obj = extractObjective(p)
      if (obj) return obj
    }
    if (typeof d.goal === "string") return extractObjective(d.goal)
  } catch {}
  return null
}

function objectiveOf(db: Database, ev: HarnessEvent, parent: string, agent: string | undefined): string | null {
  const workerKey = agent ?? ev.session
  // OpenCode records the worker's full spawn prompt as its first prompt row.
  const firstPrompt = q1<{ t: string | null }>(
    db,
    "select prompt_text as t from journal where session_id = ? and event = 'prompt' and prompt_text is not null order by seq limit 1",
    workerKey,
  )
  if (firstPrompt?.t) {
    const obj = extractObjective(firstPrompt.t)
    if (obj) return obj
  }
  // Background spawns on both hosts tag the parent's subagent tool.after with workerSession.
  const spawnAfter = q1<{ d: string | null }>(
    db,
    "select data_json as d from journal where session_id = ? and event = 'tool.after' and json_extract(data_json, '$.workerSession') = ? order by seq desc limit 1",
    parent,
    workerKey,
  )
  const fromAfter = objectiveFromData(spawnAfter?.d)
  if (fromAfter) return fromAfter
  // Foreground Claude subagent: parent's tool.after has not fired yet, so use the single in-flight subagent tool.before.
  if (agent) {
    const lastAfter =
      q1<{ s: number | null }>(
        db,
        "select max(seq) as s from journal where session_id = ? and event = 'tool.after' and json_extract(data_json, '$.tool') = 'subagent'",
        parent,
      )?.s ?? 0
    const inflight = db
      .query(
        "select data_json as d from journal where session_id = ? and event = 'tool.before' and seq > ? and json_extract(data_json, '$.tool') = 'subagent' limit 2",
      )
      .all(parent, lastAfter) as { d: string | null }[]
    if (inflight.length === 1) return objectiveFromData(inflight[0]?.d)
  }
  return null
}

function rootObjective(db: Database, session: string): string | null {
  const line = objectiveLine(db, session)
  if (!line || line === NO_OBJECTIVE_LINE || !line.startsWith(OBJ_PREFIX)) return null
  const clean = scrub(line.slice(OBJ_PREFIX.length).trim().replace(/\s+/g, " ")).slice(0, MAX_OBJECTIVE).trim()
  return clean || null
}

export function rootFocusText(count: number, objective: string | null): string {
  return objective
    ? `harness: ${count} tools this turn on: "${objective}". Stop overdoing it: do only what the objective needs, and do it well. If it is met, verify, report, and stop. If you are stuck, say what blocks you.`
    : `harness: ${count} tools this turn. Stop overdoing it: do only what Alex asked, and do it well. If it is done, verify, report, and stop. If you are stuck, say what blocks you.`
}

export function focusText(objective: string | null): string {
  return objective ? `harness: stay on your objective: "${objective}". ${TAIL}` : `harness: stay on your task. ${TAIL}`
}

export function nowriteText(sinceWrite: number): string {
  return `harness: ${sinceWrite} tools and no file changed. Stop reading: start the change now, or report BLOCKED with what is missing.`
}

export function parentNowriteText(objective: string | null, worker?: string, count = NOWRITE_PARENT_AT): string {
  const label = objective || worker || "unknown"
  return `harness: worker "${label}" used ${count} tools with no file change. Check it, or cut its scope.`
}

function isWriteEvent(ev: HarnessEvent): boolean {
  return !!ev.toolName && WRITE_TOOLS.has(ev.toolName.toLowerCase()) && !ev.failed
}

function deliverParentAlerts(db: Database, ev: HarnessEvent, turn: number): Injection[] {
  const rows = db
    .query(
      `select seq, data_json from journal
       where session_id = ? and event = 'focus.parent'
         and not exists (
           select 1 from journal d
           where d.session_id = journal.session_id
             and d.event = 'focus.parent.delivered'
             and json_extract(d.data_json, '$.parent_seq') = journal.seq
         )
       order by seq`,
    )
    .all(ev.session) as { seq: number; data_json: string | null }[]
  const out: Injection[] = []
  for (const r of rows) {
    let d: { worker_session?: string; agent_id?: string; count?: number; objective?: string | null } = {}
    try {
      if (r.data_json) d = JSON.parse(r.data_json)
    } catch {}
    const count = typeof d.count === "number" ? d.count : NOWRITE_PARENT_AT
    const text = parentNowriteText(d.objective ?? null, d.agent_id ?? d.worker_session, count)
    append(db, {
      session_id: ev.session,
      turn,
      time: ev.time,
      event: "focus.parent.delivered",
      outcome: "inject",
      reason: text,
      data: {
        parent_seq: r.seq,
        ...(d.agent_id ? { agent_id: d.agent_id } : d.worker_session ? { worker_session: d.worker_session } : {}),
        count,
      },
    })
    out.push({ ruleId: null as unknown as string, text, advise: false })
  }
  return out
}

export function focusInjections(env: Env): Injection[] {
  const { db, ev } = env
  if (ev.event !== "tool.after" || !ev.session || isOff(db)) return []
  if (wrappedThisTurn(db, ev.session, env.turn)) return []
  const agent = agentOf(ev)
  const parent = parentSessionOf(db, ev)
  // Claude subagents share the parent's session_id; only the parent itself (!agent) consumes parent alerts.
  const out: Injection[] = agent ? [] : deliverParentAlerts(db, ev, env.turn)
  if (!parent && !agent) {
    const prior =
      q1<{ n: number }>(
        db,
        "select count(*) as n from journal where session_id = ? and turn = ? and event = 'tool.after' and (json_extract(data_json, '$.agent_id') is null or json_extract(data_json, '$.workerSession') is not null)",
        ev.session,
        env.turn,
      )?.n ?? 0
    const count = prior + 1
    if (count <= 0 || count % ROOT_FOCUS_EVERY !== 0) return out
    const already = q1(
      db,
      "select 1 as x from journal where session_id = ? and turn = ? and event = 'focus.nudge' and json_extract(data_json, '$.root') = 1 and json_extract(data_json, '$.count') = ? limit 1",
      ev.session,
      env.turn,
      count,
    )
    if (already) return out
    const text = rootFocusText(count, rootObjective(db, ev.session))
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "focus.nudge",
      outcome: "inject",
      reason: text,
      data: { count, root: true, turn: env.turn },
    })
    out.push({ ruleId: null as unknown as string, text, advise: false })
    return out
  }
  if (!parent) return out

  const scope = agent
    ? "session_id = ? and event = 'tool.after' and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.workerSession') is null"
    : "session_id = ? and event = 'tool.after'"
  const scopeParams = agent ? [ev.session, agent] : [ev.session]

  const prior = q1<{ n: number }>(db, `select count(*) as n from journal where ${scope}`, ...scopeParams)?.n ?? 0
  const count = prior + 1

  let sinceWrite: number
  let lastWriteCall: number
  if (isWriteEvent(ev)) {
    sinceWrite = 0
    lastWriteCall = count
  } else {
    const lastWriteSeq =
      q1<{ s: number | null }>(db, `select max(seq) as s from journal where ${scope} and ${WRITE_SQL}`, ...scopeParams)
        ?.s ?? null
    if (lastWriteSeq == null) {
      sinceWrite = count
      lastWriteCall = 0
    } else {
      const afterWrite =
        q1<{ n: number }>(
          db,
          `select count(*) as n from journal where ${scope} and seq > ?`,
          ...scopeParams,
          lastWriteSeq,
        )?.n ?? 0
      sinceWrite = afterWrite + 1
      lastWriteCall = count - sinceWrite
    }
  }

  const nowrite = sinceWrite === NOWRITE_AT || sinceWrite === NOWRITE_PARENT_AT
  if (!nowrite) {
    if (count <= 0 || count % FOCUS_EVERY !== 0) return out
    const lastPlainCount =
      (agent
        ? q1<{ c: number | null }>(
            db,
            "select max(cast(json_extract(data_json, '$.count') as integer)) as c from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.nowrite') is null and json_extract(data_json, '$.root') is null",
            ev.session,
            agent,
          )
        : q1<{ c: number | null }>(
            db,
            "select max(cast(json_extract(data_json, '$.count') as integer)) as c from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.nowrite') is null and json_extract(data_json, '$.root') is null",
            ev.session,
          )
      )?.c ?? 0
    if (lastWriteCall <= lastPlainCount) return out
  }

  const already = agent
    ? q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.count') = ? limit 1",
        ev.session,
        agent,
        count,
      )
    : q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.count') = ? limit 1",
        ev.session,
        count,
      )
  if (already) return out

  const workerTag = agent ? { agent_id: agent } : { worker_session: ev.session }
  if (nowrite) {
    const text = nowriteText(sinceWrite)
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "focus.nudge",
      outcome: "inject",
      reason: text,
      data: { count, nowrite: sinceWrite, ...workerTag },
    })
    if (sinceWrite === NOWRITE_PARENT_AT) {
      const objective = objectiveOf(db, ev, parent, agent)
      const pText = parentNowriteText(objective, agent ?? ev.session, sinceWrite)
      // Omit turn so inserting under the parent session never bumps the parent's max(turn).
      append(db, {
        session_id: parent,
        time: ev.time,
        event: "focus.parent",
        outcome: "pending",
        reason: pText,
        data: { ...workerTag, parent_session: parent, count: sinceWrite, objective },
      })
    }
    out.push({ ruleId: null as unknown as string, text, advise: false })
    return out
  }

  const text = focusText(objectiveOf(db, ev, parent, agent))
  append(db, {
    session_id: ev.session,
    turn: env.turn,
    time: ev.time,
    event: "focus.nudge",
    outcome: "inject",
    reason: text,
    data: { count, ...workerTag },
  })
  out.push({ ruleId: null as unknown as string, text, advise: false })
  return out
}
