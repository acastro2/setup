// stale-worker: a background worker that went quiet and was never stopped.
// Claude Code keeps a background Agent alive while it waits on a shell that never ends; an OpenCode child
// session can idle the same way. The parent gets one nudge per worker per 30 min, from two places:
//   - the parent's own next prompt or tool.after (staleInjections), and
//   - the waker tick, when the parent is idle (src/waker/waker.ts).
// Liveness comes from the journal, not from the tool:
//   OpenCode: rows of the child session.
//   Claude:   hooks of a subagent carry the parent's session_id plus agent_id, so decide() tags each of those
//             rows with data.agent_id (agentData). SubagentStop reaches core as a `stop` with an agent id.
import type { Database } from "bun:sqlite"
import { append, hostTerminalSessions } from "../ledger/journal.ts"
import { mode } from "../ledger/registry.ts"
import type { AgentFields, HarnessEvent } from "../types.ts"
import type { Injection } from "./inject.ts"
import { endSessionProcesses, isRegisteredProcessAlive } from "./processes.ts"
import { agentOf } from "./root.ts"
import { firstLine, q1, shortArg, type Env } from "./util.ts"
import { wrappedThisTurn } from "./wrapup.ts"

export const RULE = "stale-worker"
export const RUNTIME_RULE = "worker-runtime"
export const THROTTLE_MS = 30 * 60_000 // one nudge per worker per 30 min
export const WORKER_RUNTIME_NUDGE_MS = 15 * 60_000 // wall-clock nudge to the worker at 15 min
export const PARENT_RUNTIME_NUDGE_MS = 30 * 60_000 // wall-clock nudge to the parent at 30 min
export const WORKER_RUNTIME_TEXT = "You have run 15 min. Finish: report what you have, say what is left."
export const MAX_NUDGES = 2 // escalate on the next due nudge after 2 nudges
export const ABORT_AFTER_MS = 60 * 60_000 // OpenCode only: stale this long and the parent ended
const LOOKBACK_MS = 24 * 3600_000
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// Re-exported for backwards compatibility (tests and out-of-scope policies still import from staleworker.ts).
export { agentOf }
export type { AgentFields }

export function staleMs(): number {
  const n = Number(process.env.HARNESS_STALE_WORKER_MIN)
  return (Number.isFinite(n) && n > 0 ? n : 8) * 60_000
}

const ulidTime = (id: string): number =>
  [...id.slice(0, 10)].reduce((t, c) => t * 32 + Math.max(0, ULID_ALPHABET.indexOf(c)), 0)

const hhmm = (t: number) => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

const shortId = (id: string) => id.replace(/^(ses_|agent-)/, "").slice(0, 8)

export interface StaleWorker {
  id: string // workers.id
  parent: string
  session: string // the worker's session (OpenCode) or agent id (Claude)
  tool: "claude" | "opencode"
  parentEnded: boolean
  idleSince: number
  goal: string
  waiting: string // ", waiting on ..." or ""
  inFlight?: string | null // the shell call that has not returned, for fillText()
}

// ---- tagging: decide() calls these around each event ----

export const lastProcId = (db: Database): number =>
  q1<{ m: number | null }>(db, "select max(id) as m from processes")?.m ?? 0

// Extra journal data for an event: who ran it (Claude subagent), the processes its shell left behind,
// and whether a shell ran in the background.
export function agentData(db: Database, ev: HarnessEvent, procMark: number): Record<string, unknown> {
  const d: Record<string, unknown> = {}
  const agent = agentOf(ev)
  if (agent) d.agent_id = agent
  if (ev.event !== "tool.after") return d
  if (ev.toolName === "shell" && ev.input?.run_in_background === true) {
    d.bg = true
    const task = /backgroundTaskId:\s*(\S+)/.exec(ev.output ?? "")?.[1]
    if (task) d.bg_task = task
  }
  if (agent) {
    const pids = (
      db.query("select pid from processes where id > ? and session_id = ? order by id").all(procMark, ev.session) as {
        pid: number
      }[]
    ).map((r) => r.pid)
    if (pids.length) d.pids = pids
  }
  return d
}

// tool.after of a background spawn: the data the spawn row carries so the worker can be found again.
export function workerStartData(env: Env, workerId: string): Record<string, unknown> {
  const { db, ev } = env
  const session = q1<{ s: string | null }>(db, "select worker_session_id as s from workers where id = ?", workerId)?.s
  if (!session) return {}
  const line = firstLine(String(ev.input?.prompt ?? "").replace(/^HARNESS-CONTRACT.*$/m, ""))
  return { workerSession: session, agent_id: session, goal: shortArg(line || "no goal given", 120) }
}

// ---- liveness ----

// A worker cannot have written a row before it existed. Every lookup below is bounded by this, so it seeks to the
// worker's life instead of scanning the parent session's whole history (the parent is the long-lived one).
const BORN_MARGIN_MS = 120_000
const since = (born: number) => born - BORN_MARGIN_MS

function goalOf(db: Database, parent: string, workerId: string, session: string, born: number): string {
  // The spawn row is written by the parent's tool.after in the same call that creates the worker id, so ±2 min
  // around `born` holds it. Without the time bound this walked every tool.after row of the parent: 8–12 ms each.
  const spawn = q1<{ d: string | null }>(
    db,
    "select data_json as d from journal where session_id = ? and event = 'tool.after' and time between ? and ? and json_extract(data_json, '$.workerId') = ? limit 1",
    parent,
    since(born),
    born + BORN_MARGIN_MS,
    workerId,
  )
  const g = spawn?.d ? JSON.parse(spawn.d).goal : null
  if (typeof g === "string" && g) return g
  const p = q1<{ t: string | null }>(
    db,
    "select prompt_text as t from journal where session_id = ? and event = 'prompt' and prompt_text is not null order by seq limit 1",
    session,
  )
  return shortArg(firstLine(p?.t ?? "") || "no goal recorded", 120)
}

// What the worker waits on: registered processes that still run, else a shell call that never returned,
// else the last shell it sent to the background.
function waitingOn(
  db: Database,
  parent: string,
  session: string,
  now: number,
  inFlight: string | null,
  born: number,
): string {
  const tagged = (
    db
      .query(
        "select data_json from journal where session_id = ? and event = 'tool.after' and time >= ? and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.pids') is not null",
      )
      .all(parent, since(born), session) as { data_json: string }[]
  ).flatMap((r) => JSON.parse(r.data_json).pids as number[])
  type Proc = { session_id: string; pid: number; command: string | null; started_at: number | null }
  const open = db.query(
    "select session_id, pid, command, started_at from processes where ended_at is null and session_id = ?",
  )
  // Claude: the parent's process rows, narrowed to the pids this agent's own tool rows left behind.
  const viaParent = (open.all(parent) as Proc[]).filter((r) => tagged.includes(r.pid))
  const live = [...new Map([...viaParent, ...(open.all(session) as Proc[])].map((r) => [r.pid, r])).values()].filter(
    (r) => isRegisteredProcessAlive(db, r.session_id, r),
  )
  if (live.length) {
    const first = live[0]!
    const age = Math.max(0, Math.round((now - (first.started_at ?? now)) / 60_000))
    const more = live.length > 1 ? ` and ${live.length - 1} more` : ""
    return `, waiting on ${live.length} shell${live.length > 1 ? "s" : ""} (${shortArg(first.command ?? "unknown", 50)}, PID ${first.pid}, running ${age} min${more})`
  }
  // Two indexed lookups, later one wins: `a or b` here made SQLite sort the whole table by seq (30 ms each call).
  const bgRow = (sessionId: string, agentId?: string) =>
    q1<{ seq: number; data_json: string }>(
      db,
      `select seq, data_json from journal where session_id = ? and event = 'tool.after' and time >= ?
         ${agentId ? "and json_extract(data_json, '$.agent_id') = ?" : ""}
         and json_extract(data_json, '$.bg') = 1 order by seq desc limit 1`,
      sessionId,
      since(born),
      ...(agentId ? [agentId] : []),
    )
  const ownBg = bgRow(session)
  const taggedBg = bgRow(parent, session)
  const bg = !taggedBg || (ownBg && ownBg.seq > taggedBg.seq) ? ownBg : taggedBg
  if (inFlight) return `, waiting on a shell call that has not returned (${inFlight})`
  if (!bg) return ""
  const d = JSON.parse(bg.data_json)
  return `, waiting on a background shell (${shortArg(String(d.arg ?? ""), 50)}${d.bg_task ? `, task ${d.bg_task}` : ""})`
}

// Workers with a session of their own that went quiet. `parent` limits it to one session's workers.
// `text` fills goal and waiting; pass false when the caller may not announce the worker at all.
export function staleWorkers(db: Database, now: number, parent?: string, text = true): StaleWorker[] {
  const rows = db
    .query(
      `select w.id, w.parent_session_id as parent, w.worker_session_id as session, p.tool, p.ended_at as ended,
              w.last_active_at as last_at, w.last_active_event as last_event
       from workers w join sessions p on p.id = w.parent_session_id
       where w.worker_session_id is not null ${parent ? "and w.parent_session_id = ?" : ""}`,
    )
    .all(...(parent ? [parent] : [])) as {
    id: string
    parent: string
    session: string
    tool: string
    ended: number | null
    last_at: number | null
    last_event: string | null
  }[]
  const pending: { w: StaleWorker; host: boolean }[] = []
  // Backfill only: after the first pass every worker row carries its own last activity. One grouped pass over the
  // parent's rows answers every worker's "last activity in the parent"; doing it per worker meant 19 backwards
  // scans over a 23k-row history (468 ms per prompt before 2026-11-30).
  type Last = { seq: number; event: string; time: number; data_json: string | null }
  let taggedCache: Map<string, Last> | null = null
  const taggedLatest = (): Map<string, Last> => {
    if (taggedCache) return taggedCache
    const m = new Map<string, Last>()
    taggedCache = m
    if (!parent || !rows.length) return m
    const oldest = Math.min(...rows.map((w) => ulidTime(w.id))) - BORN_MARGIN_MS
    const latest = db
      .query(
        `select json_extract(data_json, '$.agent_id') as agent, max(seq) as seq from journal
         where session_id = ? and time >= ? and json_extract(data_json, '$.agent_id') is not null
           and (event in ('prompt', 'stop', 'stop.sendback', 'session.start') or event like 'tool.%' or event like 'question.%')
         group by agent`,
      )
      .all(parent, oldest) as { agent: string; seq: number }[]
    // The aggregate picks the row; this fetch reads only that row, so a long session never lands in memory whole.
    const row = db.query("select seq, event, time, data_json from journal where seq = ?")
    for (const r of latest) {
      const got = row.get(r.seq) as Last | null
      if (got) m.set(r.agent, got)
    }
    return m
  }
  // One indexed lookup: the row whose time and event the worker column names. Only stale workers need it, and
  // only when that row was a shell call that has not returned. Claude tags a subagent's rows with the agent id
  // inside the parent's session, so the parent is the second place to look.
  const rowAt = (session: string, time: number, event: string, agentId?: string) =>
    q1<Last>(
      db,
      `select seq, event, time, data_json from journal where session_id = ? and event = ? and time = ?
         ${agentId ? "and json_extract(data_json, '$.agent_id') = ?" : ""} order by seq desc limit 1`,
      session,
      event,
      time,
      ...(agentId ? [agentId] : []),
    )
  for (const w of rows) {
    const born = ulidTime(w.id)
    if (born < now - LOOKBACK_MS) continue
    // Only what the worker did counts. The harness's own rows (nudge, inject, wake.delivered) are not activity.
    // append() keeps these two columns current, so the usual path is a read of the worker row.
    let last: Last | null
    if (w.last_at != null) {
      last = { seq: 0, event: w.last_event ?? "", time: w.last_at, data_json: null }
    } else {
      // Old ledger, or a worker that has not run since this column appeared: read the journal once, then store it.
      const activity = (session: string, agentId?: string) =>
        q1<Last>(
          db,
          `select seq, event, time, data_json from journal
         where session_id = ? ${agentId ? "and json_extract(data_json, '$.agent_id') = ?" : ""}
           and (event in ('prompt', 'stop', 'stop.sendback', 'session.start') or event like 'tool.%' or event like 'question.%')
         order by seq desc limit 1`,
          session,
          ...(agentId ? [agentId] : []),
        )
      const own = activity(w.session)
      const tagged = parent ? (taggedLatest().get(w.session) ?? null) : activity(w.parent, w.session)
      last = !tagged ? own : !own ? tagged : tagged.seq > own.seq ? tagged : own
      if (last)
        db.query("update workers set last_active_at = ?, last_active_event = ? where id = ?").run(
          last.time,
          last.event,
          w.id,
        )
    }
    if (last?.event === "stop") continue // it finished, and nothing ran after
    const idleSince = last?.time ?? born
    if (now - idleSince < staleMs()) continue
    const askRow =
      last?.event === "tool.before" && last.data_json === null
        ? (rowAt(w.session, last.time, "tool.before") ?? rowAt(w.parent, last.time, "tool.before", w.session))
        : last
    const d = askRow ? (JSON.parse(askRow.data_json ?? "{}") as { tool?: string; arg?: unknown }) : {}
    const inFlight = askRow?.event === "tool.before" && d.tool === "shell" ? shortArg(String(d.arg ?? ""), 50) : null
    const w2: StaleWorker = {
      id: w.id,
      parent: w.parent,
      session: w.session,
      tool: w.tool === "opencode" ? "opencode" : "claude",
      parentEnded: w.ended != null,
      idleSince,
      goal: "",
      waiting: "",
      inFlight,
    }
    // The goal and the waiting text cost five more queries. Most idle workers are already throttled and never
    // announced, so the caller asks for them only when it needs them (fillText).
    pending.push({ w: w2, host: w.tool === "opencode" })
  }
  const terminal = hostTerminalSessions(
    pending.filter((p) => p.host).map((p) => ({ session: p.w.session, parent: p.w.parent, activity: p.w.idleSince })),
  )
  return pending.filter((p) => !terminal.has(p.w.session)).map((p) => (text ? fillText(db, p.w, now) : p.w))
}

/** Fills goal and waiting. Five queries; call it for the workers whose text is actually shown. */
export function fillText(db: Database, w: StaleWorker, now: number): StaleWorker {
  const born = ulidTime(w.id)
  return {
    ...w,
    goal: goalOf(db, w.parent, w.id, w.session, born),
    waiting: waitingOn(db, w.parent, w.session, now, w.inFlight ?? null, born),
  }
}

// The verified ways to stop it. Claude Code: TaskStop takes task_id (agent id or shell id). OpenCode 2.4.1:
// POST /api/session/{sessionID}/interrupt, operation session.interrupt, resume=false parks queued input.
export const interruptPath = (session: string) => `/api/session/${encodeURIComponent(session)}/interrupt?resume=false`
export const abortRequest = (session: string): string[] => ["opencode", "api", "post", interruptPath(session)]

const stopText = (w: StaleWorker): string =>
  w.tool === "opencode"
    ? `the shell command \`opencode api post "${interruptPath(w.session)}"\``
    : `TaskStop with {"task_id": "${w.session}"}`

export function staleText(w: StaleWorker): string {
  return `Worker ${shortId(w.session)} (${w.goal}) has been idle since ${hhmm(w.idleSince)}${w.waiting}. Stop it with ${stopText(w)}, or say why it stays.`
}

export function escalatedText(w: StaleWorker, stopped: boolean): string {
  if (stopped) {
    return `Worker ${shortId(w.session)} (${w.goal}) was idle since ${hhmm(w.idleSince)} and did not answer ${MAX_NUDGES} nudges. The harness stopped it. Retry it or drop it.`
  }
  return `Worker ${shortId(w.session)} (${w.goal}) is dead since ${hhmm(w.idleSince)}: ${MAX_NUDGES} nudges, no answer. Stop it with ${stopText(w)} and retry or drop it. No more nudges.`
}

// ---- throttle, abort, and journal ----

export type CmdResult = { code: number; stdout: string; stderr: string }
export type AsyncRunner = (cmd: string[]) => Promise<CmdResult>
export type SyncRunner = (cmd: string[]) => CmdResult

function runSyncDefault(cmd: string[]): CmdResult {
  try {
    // Tight cap so a hung local API call never blows the hook's 2500 ms fail-open budget.
    const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 1500 })
    return {
      code: p.exitCode ?? 1,
      stdout: p.stdout ? p.stdout.toString() : "",
      stderr: p.stderr ? p.stderr.toString() : "",
    }
  } catch (e: any) {
    return { code: 1, stdout: "", stderr: String(e?.message ?? e) }
  }
}

export function nudgedRecently(db: Database, workerId: string, now: number): boolean {
  return !!q1(
    db,
    "select 1 as x from journal where event = 'worker.stale' and time > ? and coalesce(outcome, '') != 'failed' and json_extract(data_json, '$.worker_id') = ? limit 1",
    now - THROTTLE_MS,
    workerId,
  )
}

export function staleNudges(
  db: Database,
  workerId: string,
  idleSince: number,
  now: number,
): { count: number; escalated: boolean; recent: boolean } {
  const rows = db
    .query(
      "select outcome, time, data_json from journal where event = 'worker.stale' and time > ? and coalesce(outcome, '') != 'failed' and json_extract(data_json, '$.worker_id') = ?",
    )
    .all(idleSince, workerId) as { outcome: string | null; time: number; data_json: string | null }[]
  let escalated = false
  let recent = false
  const cutoff = now - THROTTLE_MS
  for (const r of rows) {
    if (r.time > cutoff) recent = true
    if (r.outcome === "escalated" || (r.data_json && JSON.parse(r.data_json)?.escalated === true)) escalated = true
  }
  return { count: rows.length, escalated, recent }
}

function abortedSince(db: Database, workerId: string, idleSince: number): boolean {
  return !!q1(
    db,
    "select 1 as x from journal where event = 'worker.aborted' and outcome = 'ok' and time > ? and json_extract(data_json, '$.worker_id') = ? limit 1",
    idleSince,
    workerId,
  )
}

function recordAbortResult(db: Database, w: StaleWorker, now: number, r: CmdResult): boolean {
  append(db, {
    session_id: w.parent,
    time: now,
    event: "worker.aborted",
    rule_id: RULE,
    outcome: r.code === 0 ? "ok" : "failed",
    reason: r.code === 0 ? undefined : r.stderr.trim().slice(0, 200) || r.stdout.trim().slice(0, 200),
    data: { worker_id: w.id, worker_session: w.session, idle_since: w.idleSince, via: "opencode api" },
  })
  if (r.code === 0) {
    db.query("update sessions set ended_at = ? where id = ? and ended_at is null").run(now, w.session)
    return true
  }
  return false
}

export async function abortOpenCodeWorker(
  db: Database,
  w: StaleWorker,
  runCmd: AsyncRunner,
  now: number,
): Promise<boolean> {
  if (abortedSince(db, w.id, w.idleSince)) return true
  let r: CmdResult
  try {
    r = await runCmd(abortRequest(w.session))
  } catch (e: any) {
    r = { code: 1, stdout: "", stderr: String(e?.message ?? e) }
  }
  const ok = recordAbortResult(db, w, now, r)
  if (ok) await endSessionProcesses(db, w.session, now, false) // outside the worker's agent: never sweep
  return ok
}

function abortOpenCodeWorkerSync(db: Database, w: StaleWorker, runCmd: SyncRunner, now: number): boolean {
  if (abortedSince(db, w.id, w.idleSince)) return true
  let r: CmdResult
  try {
    r = runCmd(abortRequest(w.session))
  } catch (e: any) {
    r = { code: 1, stdout: "", stderr: String(e?.message ?? e) }
  }
  const ok = recordAbortResult(db, w, now, r)
  if (ok && q1(db, "select 1 as x from processes where session_id = ? and ended_at is null limit 1", w.session)) {
    void endSessionProcesses(db, w.session, now, false).catch(() => {})
  }
  return ok
}

export function recordStale(
  db: Database,
  w: StaleWorker,
  now: number,
  outcome: string,
  via: string,
  turn?: number,
  extra?: Record<string, unknown>,
): void {
  append(db, {
    session_id: w.parent,
    turn,
    time: now,
    event: "worker.stale",
    rule_id: RULE,
    outcome,
    data: { worker_id: w.id, worker_session: w.session, idle_since: w.idleSince, via, ...extra },
  })
}

export function parentRuntimeText(
  w: { session: string; agent: string | null; model: string | null },
  elapsedMin: number,
): string {
  const agent = w.agent ?? "unknown"
  const model = w.model ?? "unknown"
  return `Worker ${shortId(w.session)} (agent: ${agent}, model: ${model}) has been running ${elapsedMin} min. Check its progress, narrow its scope, or stop it.`
}

function runtimeNudged(db: Database, workerId: string, target: "worker" | "parent"): boolean {
  return !!q1(
    db,
    "select 1 as x from journal where event = 'worker.runtime' and coalesce(outcome, '') != 'failed' and json_extract(data_json, '$.worker_id') = ? and json_extract(data_json, '$.target') = ? limit 1",
    workerId,
    target,
  )
}

function recordRuntime(
  db: Database,
  sessionId: string,
  w: { id: string; session: string; agent: string | null; model: string | null },
  target: "worker" | "parent",
  elapsedMin: number,
  now: number,
  outcome: string,
  turn?: number,
): void {
  append(db, {
    session_id: sessionId,
    turn,
    time: now,
    event: "worker.runtime",
    rule_id: RUNTIME_RULE,
    outcome,
    data: {
      worker_id: w.id,
      worker_session: w.session,
      target,
      elapsed_min: elapsedMin,
      agent: w.agent,
      model: w.model,
    },
  })
}

export function runtimeInjections(env: Env): Injection[] {
  const { db, ev } = env
  if (!ev.session || (ev.event !== "prompt" && ev.event !== "tool.after")) return []
  if (wrappedThisTurn(db, ev.session, env.turn)) return []
  const rm = mode(db, RUNTIME_RULE)
  if (rm === "off") return []
  const out: Injection[] = []
  const advise = rm === "advise"
  const outcome = advise ? "advise" : "inject"

  // 15 min wall-clock nudge to the worker itself (OpenCode worker session or Claude subagent).
  const workerKey = agentOf(ev) ?? ev.session
  const self = q1<{
    id: string
    session: string
    parent: string
    agent: string | null
    model: string | null
    last_at: number | null
    last_activity: number | null
  }>(
    db,
    "select id, worker_session_id as session, parent_session_id as parent, agent, model, last_active_at as last_at, last_activity from workers where worker_session_id = ? order by id desc limit 1",
    workerKey,
  )
  if (self) {
    const born = ulidTime(self.id)
    const elapsed = ev.time - born
    if (born >= ev.time - LOOKBACK_MS && elapsed >= WORKER_RUNTIME_NUDGE_MS && !runtimeNudged(db, self.id, "worker")) {
      const dead =
        ev.tool === "opencode" &&
        hostTerminalSessions([
          { session: self.session, parent: self.parent, activity: self.last_at ?? self.last_activity ?? born },
        ]).has(self.session)
      if (!dead) {
        const elapsedMin = Math.floor(elapsed / 60_000)
        recordRuntime(db, ev.session, self, "worker", elapsedMin, ev.time, outcome, env.turn)
        out.push({ ruleId: RUNTIME_RULE, text: WORKER_RUNTIME_TEXT, advise })
      }
    }
  }

  // 30 min wall-clock nudge to the parent session for any still-running recorded worker.
  if (!agentOf(ev)) {
    const children = db
      .query(
        `select w.id, w.worker_session_id as session, w.agent, w.model, w.last_active_event as last_event, s.ended_at as ended,
                w.last_active_at as last_at, w.last_activity as last_activity
         from workers w left join sessions s on s.id = w.worker_session_id
         where w.parent_session_id = ? and w.worker_session_id is not null`,
      )
      .all(ev.session) as {
      id: string
      session: string
      agent: string | null
      model: string | null
      last_event: string | null
      ended: number | null
      last_at: number | null
      last_activity: number | null
    }[]
    const due: typeof children = []
    for (const w of children) {
      if (w.ended != null || w.last_event === "stop" || w.last_event === "session.end") continue
      const born = ulidTime(w.id)
      const elapsed = ev.time - born
      if (born < ev.time - LOOKBACK_MS || elapsed < PARENT_RUNTIME_NUDGE_MS) continue
      if (runtimeNudged(db, w.id, "parent")) continue
      due.push(w)
    }
    const dead =
      ev.tool === "opencode"
        ? hostTerminalSessions(
            due.map((w) => ({
              session: w.session,
              parent: ev.session,
              activity: w.last_at ?? w.last_activity ?? ulidTime(w.id),
            })),
          )
        : new Set<string>()
    for (const w of due) {
      if (dead.has(w.session)) continue
      const elapsedMin = Math.max(0, Math.floor((ev.time - ulidTime(w.id)) / 60_000))
      const text = parentRuntimeText(w, elapsedMin)
      recordRuntime(db, ev.session, w, "parent", elapsedMin, ev.time, outcome, env.turn)
      out.push({ ruleId: RUNTIME_RULE, text, advise })
    }
  }

  return out
}

// ---- the parent's own call ----

// prompt and tool.after reach the parent's context on both tools. A stop does not: Claude ignores context
// on an allowed stop, and OpenCode only sends the deny text. The waker covers a parent that is idle.
export function staleInjections(env: Env, runCmd: SyncRunner = runSyncDefault): Injection[] {
  const { db, ev } = env
  if (!ev.session || agentOf(ev) || (ev.event !== "prompt" && ev.event !== "tool.after")) return []
  if (wrappedThisTurn(db, ev.session, env.turn)) return []
  const m = mode(db, RULE)
  if (m === "off") return []
  const out: Injection[] = []
  for (const w of staleWorkers(db, ev.time, ev.session, false)) {
    const { count, escalated, recent } = staleNudges(db, w.id, w.idleSince, ev.time)
    if (escalated || recent) continue
    const full = fillText(db, w, ev.time)
    if (count >= MAX_NUDGES) {
      const stopped =
        m !== "advise" && full.tool === "opencode" ? abortOpenCodeWorkerSync(db, full, runCmd, ev.time) : false
      recordStale(db, full, ev.time, m === "advise" ? "advise" : "escalated", "inject", env.turn, { escalated: true })
      out.push({ ruleId: RULE, text: escalatedText(full, stopped), advise: m === "advise" })
      continue
    }
    recordStale(db, full, ev.time, m === "advise" ? "advise" : "inject", "inject", env.turn)
    out.push({ ruleId: RULE, text: staleText(full), advise: m === "advise" })
  }

  return out
}
