// Builds the page's data from the ledger. Read-only: nothing here writes a table.
// Event names it reads (journal.event): prompt, stop, stop.sendback, nudge, session.stuck, goal,
// question.asked, question.answered, grant, harness.wrong, egress.warning, watch.wake, harness.on,
// harness.off, harness.review. Where the ledger lane names one differently, change it in EVENTS.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { hostname } from "node:os"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { classifyDestructive } from "../eval/destructive.ts"
import { activeHarnessGrants, activeMergeGrants } from "../ledger/authority.ts"
import { integrity, type Integrity } from "../ledger/integrity.ts"
import { scrub, verifyChain } from "../ledger/journal.ts"
import type { Resources } from "./resources.ts"

export const VIEW_IDS = ["inbox", "sessions", "worktrees", "bundles", "rules", "journal", "changes", "jobs"] as const
export type ViewId = (typeof VIEW_IDS)[number]

/** The page's own journal identity (see actions.ts). It is not a work session and never shows as one. */
export const PAGE_SESSION = "harness-page"

export const EVENTS = {
  prompt: "prompt",
  stop: "stop",
  sendback: "stop.sendback",
  nudge: "nudge",
  stuck: "session.stuck",
  goal: "goal",
  asked: "question.asked",
  answered: "question.answered",
  wake: "watch.wake",
  on: "harness.on",
  off: "harness.off",
} as const

const MIN = 60_000
const ENDED_VISIBLE_MS = 60 * MIN

export type SessionState = "waiting" | "stuck" | "running" | "idle" | "ended"

export interface SessionRow {
  id: string
  slug: string
  parent_session_id: string | null
  tool: string | null
  repo: string | null
  cwd: string | null
  model: string | null
  interactive: boolean
  started_at: number
  ended_at: number | null
  goal: string | null
  /** Objective of the session's latest open workstream (set with workstream_update), or null. */
  objective: string | null
  turn: number
  nudges: number
  state: SessionState
  waiting: boolean
  stuck: boolean
  running: boolean
  last_event_at: number | null
  workers: number
  /** The newest tool row of this session: what it is doing, or did last. */
  last_tool: ToolCall | null
  /** Branch of the worktree this session owns, if any. */
  worktree: string | null
}

export interface ToolCall {
  name: string
  arg: string | null
  event: string
  outcome: string | null
  time: number
}

export interface ProcessRow {
  id: number
  session_id: string | null
  session_slug: string | null
  pid: number | null
  command: string | null
  port: number | null
  keep: boolean
  started_at: number | null
  ended_at: number | null
}

/** deny: outcome deny. advise: the rule spoke but did not block (advise, warn, inject, modify). sendback: a stop that went back. */
export type TailKind = "deny" | "advise" | "sendback"

export interface TailRow {
  seq: number
  time: number
  event: string
  session_id: string | null
  session_slug: string | null
  rule_id: string | null
  outcome: string | null
  text: string
  tool: string | null
  kind: TailKind | null
}

export interface Health {
  /** null until the chain was checked once. */
  chain_ok: boolean | null
  chain_bad_seq: number | null
  chain_checked_at: number | null
  deny_1h: number
  advise_1h: number
  sendback_1h: number
  /** Journal rows per minute, oldest first, the last 60 minutes. The last bucket is the current minute. */
  series: number[]
}

export interface Dash {
  processes: ProcessRow[]
  tail: TailRow[]
  health: Health
}

export interface QuestionRow {
  id: string
  seq: number
  session_id: string
  session_slug: string
  tool: string | null
  repo: string | null
  goal: string | null
  asked_at: number
  text: string
  options: string[]
}

export interface WorktreeRow {
  id: string
  repo: string | null
  path: string
  branch: string | null
  state: string
  sync_state: string | null
  conflict_files: string[]
  owner_session_id: string | null
  owner_slug: string | null
  synced_at: number | null
  created_at: number | null
}

export interface CommandRun {
  command: string
  exit: number | null
  tail: string | null
}

export interface BundleRow {
  id: string
  time: number
  head_sha: string | null
  verdict: string | null
  advisory: number | null
  summary: string | null
  known_gaps: string | null
  session_id: string | null
  session_slug: string | null
  repo: string | null
  worker_model: string | null
  did: string[]
  works: CommandRun[]
  verified: CommandRun[]
  gate: { outcome: string | null; reason: string | null } | null
}

export interface SendbackRow {
  seq: number
  time: number
  session_id: string | null
  session_slug: string | null
  reason: string | null
  wrong: boolean
}

export interface RuleRow {
  id: string
  event: string | null
  module: string | null
  mode: string
  default_mode: string | null
  ships_in: string | null
  wrong_today: number
  sendbacks_today: number
  recent_sendbacks: SendbackRow[]
}

export interface JournalRow {
  seq: number
  time: number
  turn: number | null
  event: string
  session_id: string | null
  session_slug: string | null
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  data: unknown
}

export interface JournalPage {
  rows: JournalRow[]
  has_more: boolean
  next_cursor: number | null
}

export interface ChangeRow {
  id: string
  created_at: number
  sha: string
  digest: string
  state: string
  status: "pending" | "applied" | "rolled_back" | "other"
  session_slug: string | null
  review: string | null
  apply: { id: string; applied_at: number | null; rolled_back_at: number | null; tree_hash: string | null } | null
  /** A live, unused passkey grant for this request: the tap worked, the session has not run harness_apply yet. */
  granted: { until: number } | null
  /** An open request whose sha is the current applied sha or an ancestor of it: a newer apply replaced it. */
  superseded: boolean
}

export type JobResult = "ok" | "failed" | "never" | "unknown"

export interface JobRow {
  name: string
  schedule: string | null
  last_run_at: number | null
  last_result: string | null
  result: JobResult
  next_run_at: number | null
}

/** The raw facts the office model reads (`officeState(snap, prev)`). Other lane: harness/src/ui/office-model.ts. */
export interface LedgerSnapshot {
  now: number
  seq: number
  harnessOn: boolean
  sessions: SessionRow[]
  questions: QuestionRow[]
  worktrees: WorktreeRow[]
  rules: Pick<RuleRow, "id" | "mode" | "default_mode">[]
  watches: {
    id: string
    session_id: string | null
    kind: string | null
    target: string | null
    last_state: string | null
    polled_at: number | null
  }[]
  wakes: { seq: number; time: number; session_id: string | null; reason: string | null }[]
  grants: {
    id: string
    kind: string | null
    pr: number | null
    session_id: string | null
    used_at: number | null
    expires_at: number | null
  }[]
  jobs: Pick<JobRow, "name" | "schedule" | "last_run_at" | "result" | "next_run_at">[]
  recent: { seq: number; time: number; event: string; outcome: string | null }[]
  journalPerMin: number
  steeringShare7d: number | null
}

/** A watched pull request that is not done. `state`, `review` and `checks` come from the waker's last poll. */
export interface PrWatchRow {
  id: string
  target: string
  /** The PR number in `target`, or null when the target has no `#n`. */
  pr: number | null
  session_id: string | null
  session_slug: string | null
  /** A live, unused merge grant for this PR and session. */
  granted: { until: number } | null
  state: string | null
  review: string | null
  mergeable: string | null
  /** Names of the failed checks at the last poll. */
  failed: string[]
  polled_at: number | null
}

export interface AttentionItem {
  view: ViewId
  id: string
  tone: "amber" | "red"
  what: string
  detail: string
  at: number | null
}

// ---------------------------------------------------------------- dash2: the Strata dashboard

export type Dash2Stage =
  "contract" | "worker" | "stop" | "verify" | "bundle" | "push" | "land" | "grant" | "apply" | "live"
export type Dash2Cat = "guard" | "stop" | "proof" | "process" | "integrity"
export type Dash2Tone = "green" | "red" | "amber" | "neutral"

export interface Dash2Item {
  id: string
  /** The graph node this item belongs to, or null (it is listed under no node). */
  node: Dash2Stage | null
  cat: Dash2Cat
  /** error: the harness stopped something or a check failed. warn: it spoke or something waits. info: a normal event of the node. */
  sev: "error" | "warn" | "info"
  rule: string
  text: string
  /** A scrubbed command or reply excerpt. */
  excerpt: string | null
  /** The repo label, or null for facts that belong to no repo (shown under All repos only). */
  repo: string | null
  session: string | null
  time: number | null
  seq: number | null
  /** A red bundle that a later green bundle replaced. Shown muted; it is not a fault. */
  superseded?: boolean
}

export interface Dash2Kpi {
  id: "T1" | "T3" | "T4" | "T5" | "INT"
  label: string
  value: string
  target: string
  /** unknown: nothing measured yet. It is never shown as PASS. */
  state: "pass" | "blocked" | "unknown"
  detail: string
  /** false: the number covers all repos whatever repo is picked. */
  scoped: boolean
}

export interface Dash2Bar {
  label: string
  value: number
  max: number
  note: string
  tone: Dash2Tone
  /** The value as shown, when a bare number is not enough ("12 of 108"). */
  shown?: string
}

export interface Dash2Node {
  id: Dash2Stage
  label: string
  count: number
  sub: string
  tone: Dash2Tone | "idle"
}

export interface Dash2Edge {
  from: Dash2Stage
  to: Dash2Stage
  passed: number
  stopped: number
  waiting: number
  tone: Dash2Tone | "idle"
}

export interface Dash2Scope {
  score: number
  status: "PASS" | "WARN" | "BLOCKED"
  deny: number
  sendback: number
  red: number
  conflicts: number
  kpis: Dash2Kpi[]
  budget: Dash2Bar[]
  nodes: Dash2Node[]
  edges: Dash2Edge[]
}

export interface Dash2 {
  window_ms: number
  formula: string
  /** Worst first. `key` is the scope key and the `?repo=` value. */
  repos: { key: string; label: string; root: string }[]
  /** "*" is All repos. */
  scopes: Record<string, Dash2Scope>
  items: Dash2Item[]
}

export interface Snapshot {
  at: number
  pr_watches: PrWatchRow[]
  seq: number
  host: string
  harness: { on: boolean; changed_at: number | null }
  counts: Record<ViewId, number>
  alerts: Record<ViewId, number>
  /** The one list of what needs Alex. The rail, tab title, dashboard and office read it; nothing re-derives it. */
  attention: AttentionItem[]
  ledger: LedgerSnapshot
  views: {
    inbox: QuestionRow[]
    sessions: SessionRow[]
    worktrees: WorktreeRow[]
    bundles: BundleRow[]
    rules: RuleRow[]
    journal: JournalPage & { per_min: number }
    changes: ChangeRow[]
    jobs: JobRow[]
  }
  /** What the dashboard reads on top of the 8 views. */
  dash: Dash
  /** The Strata dashboard: repo scores, SLO tiles, the proof-loop graph and the violations list. */
  dash2: Dash2
  /** Machine load. buildSnapshot sets null; the server fills it from the sampler. */
  resources: Resources | null
}

type Params = (string | number | null)[]

function all<T>(db: Database, sql: string, ...params: Params): T[] {
  return db.query(sql).all(...params) as T[]
}
function one<T>(db: Database, sql: string, ...params: Params): T | null {
  return (db.query(sql).get(...params) as T | null) ?? null
}

function parse<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export function ulidTime(id: string): number {
  let t = 0
  for (const ch of id.slice(0, 10).toUpperCase()) {
    const v = CROCKFORD.indexOf(ch)
    if (v < 0) return 0
    t = t * 32 + v
  }
  return t
}

export function sessionSlug(id: string | null, repo: string | null): string | null {
  if (!id) return null
  const name = repo ? repo.replace(/\/+$/, "").split("/").pop() || repo : "session"
  return `${name}·${id.slice(-4).toLowerCase()}`
}

function startOfToday(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function firstLine(text: string | null, max = 140): string | null {
  if (!text) return null
  const line = text.split("\n").find((l) => l.trim()) ?? ""
  const t = line.trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t || null
}

export function maxSeq(db: Database): number {
  return one<{ s: number | null }>(db, "SELECT MAX(seq) AS s FROM journal")?.s ?? 0
}

// Four scans of a session's journal rows each snapshot, for up to 80 sessions, was the largest cost left.
// Rows are append-only, so the answer only changes when the session's last seq moves (one index lookup).
interface SessionJournal {
  last: Map<string, { seq: number; time: number }>
  turn: number
  nudges: number
  lastEvent: number | null
}
const sessionJournalCache = new WeakMap<Database, Map<string, { seq: number; v: SessionJournal }>>()
function sessionJournal(db: Database, id: string): SessionJournal {
  let m = sessionJournalCache.get(db)
  if (!m) sessionJournalCache.set(db, (m = new Map()))
  const seq = one<{ s: number | null }>(db, "SELECT MAX(seq) AS s FROM journal WHERE session_id = ?", id)?.s ?? 0
  const c = m.get(id)
  if (c && c.seq === seq) return c.v
  const last = new Map<string, { seq: number; time: number }>()
  for (const r of all<{ event: string; seq: number; time: number }>(
    db,
    `SELECT event, MAX(seq) AS seq, MAX(time) AS time FROM journal WHERE session_id = ?
     AND event IN (?, ?, ?, ?, ?, ?, ?) GROUP BY event`,
    id,
    EVENTS.prompt,
    EVENTS.stop,
    EVENTS.sendback,
    EVENTS.stuck,
    EVENTS.asked,
    EVENTS.answered,
    EVENTS.goal,
  ))
    last.set(r.event, r)
  const turn = one<{ t: number | null }>(db, "SELECT MAX(turn) AS t FROM journal WHERE session_id = ?", id)?.t ?? 0
  const nudges =
    one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM journal WHERE session_id = ? AND event = ? AND turn = ?",
      id,
      EVENTS.nudge,
      turn,
    )?.n ?? 0
  const lastEvent =
    one<{ t: number | null }>(db, "SELECT MAX(time) AS t FROM journal WHERE session_id = ?", id)?.t ?? null
  const v = { last, turn, nudges, lastEvent }
  m.set(id, { seq, v })
  return v
}

function deriveSessions(db: Database, now: number): SessionRow[] {
  const rows = all<{
    id: string
    parent_session_id: string | null
    tool: string | null
    repo: string | null
    cwd: string | null
    model: string | null
    interactive: number | null
    started_at: number
    ended_at: number | null
  }>(
    db,
    "SELECT * FROM sessions WHERE id <> ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at LIMIT 80",
    PAGE_SESSION,
    now - ENDED_VISIBLE_MS,
  )

  const workerCount = new Map<string, number>()
  for (const w of all<{ parent_session_id: string; n: number }>(
    db,
    "SELECT parent_session_id, COUNT(*) AS n FROM workers GROUP BY parent_session_id",
  )) {
    workerCount.set(w.parent_session_id, w.n)
  }

  return rows.map((s) => {
    const { last, turn, nudges, lastEvent } = sessionJournal(db, s.id)
    const seqOf = (e: string) => last.get(e)?.seq ?? 0

    const ended = s.ended_at !== null
    const waiting = !ended && seqOf(EVENTS.asked) > seqOf(EVENTS.answered)
    const stuck = !ended && seqOf(EVENTS.stuck) > seqOf(EVENTS.prompt)
    const running = !ended && Math.max(seqOf(EVENTS.prompt), seqOf(EVENTS.sendback)) > seqOf(EVENTS.stop)
    const state: SessionState = ended ? "ended" : waiting ? "waiting" : stuck ? "stuck" : running ? "running" : "idle"

    return {
      id: s.id,
      slug: sessionSlug(s.id, s.repo) as string,
      parent_session_id: s.parent_session_id,
      tool: s.tool,
      repo: s.repo,
      cwd: s.cwd,
      model: s.model,
      interactive: Boolean(s.interactive),
      started_at: s.started_at,
      ended_at: s.ended_at,
      goal: sessionGoal(db, s.id, last.get(EVENTS.goal)?.seq),
      objective:
        one<{ objective: string | null }>(
          db,
          "SELECT objective FROM workstreams WHERE owner_session_id = ? AND COALESCE(state, '') <> 'done' ORDER BY updated_at DESC, id DESC LIMIT 1",
          s.id,
        )?.objective ?? null,
      turn,
      nudges,
      state,
      waiting,
      stuck,
      running,
      last_event_at: lastEvent,
      workers: workerCount.get(s.id) ?? 0,
      last_tool: lastTool(db, s.id),
      worktree:
        one<{ branch: string | null }>(
          db,
          "SELECT branch FROM worktrees WHERE session_id = ? AND removed_at IS NULL ORDER BY created_at DESC LIMIT 1",
          s.id,
        )?.branch ?? null,
    }
  })
}

function lastTool(db: Database, sessionId: string): ToolCall | null {
  const r = one<{ event: string; time: number; outcome: string | null; data_json: string | null }>(
    db,
    "SELECT event, time, outcome, data_json FROM journal WHERE session_id = ? AND event IN ('tool.before', 'tool.after') ORDER BY seq DESC LIMIT 1",
    sessionId,
  )
  if (!r) return null
  const d = parse<{ tool?: string; arg?: string }>(r.data_json, {})
  return {
    name: d.tool ?? "tool",
    arg: d.arg ? d.arg.slice(0, 200) : null,
    event: r.event,
    outcome: r.outcome,
    time: r.time,
  }
}

function sessionGoal(db: Database, sessionId: string, goalSeq: number | undefined): string | null {
  if (goalSeq) {
    const g = one<{ data_json: string | null; prompt_text: string | null }>(
      db,
      "SELECT data_json, prompt_text FROM journal WHERE seq = ?",
      goalSeq,
    )
    const fromData = parse<{ goal?: string }>(g?.data_json, {}).goal
    const text = firstLine(fromData ?? g?.prompt_text ?? null)
    if (text) return text
  }
  const worker = one<{ acceptance: string | null }>(
    db,
    "SELECT acceptance FROM workers WHERE worker_session_id = ?",
    sessionId,
  )
  const objective = firstLine(parse<{ objective?: string }>(worker?.acceptance, {}).objective ?? null)
  if (objective) return objective
  const p = one<{ prompt_text: string | null }>(
    db,
    "SELECT prompt_text FROM journal WHERE session_id = ? AND event = ? ORDER BY seq LIMIT 1",
    sessionId,
    EVENTS.prompt,
  )
  return goalLine(p?.prompt_text ?? null)
}

// A worker prompt may start with the contract or a skill load. Prefer an OBJECTIVE: line, else the
// first line that says what the task is.
export function goalLine(text: string | null): string | null {
  if (!text) return null
  const obj = /^\s*(?:#+\s*)?objective\s*[:\-]?\s*(.+)$/im.exec(text)?.[1]
  if (obj?.trim()) return firstLine(obj)
  const skip =
    /^(HARNESS-CONTRACT|- |\s*$|load the |no git |new request from |update from the parent|heads-up from the parent)/i
  const line = text.split("\n").find((l) => !skip.test(l.trim()) && l.trim().length > 3)
  return firstLine(line ?? text)
}

function pendingQuestions(db: Database, sessions: SessionRow[]): QuestionRow[] {
  const out: QuestionRow[] = []
  for (const s of sessions) {
    if (!s.waiting) continue
    const ask = one<{
      seq: number
      time: number
      prompt_text: string | null
      reason: string | null
      data_json: string | null
    }>(
      db,
      "SELECT seq, time, prompt_text, reason, data_json FROM journal WHERE session_id = ? AND event = ? ORDER BY seq DESC LIMIT 1",
      s.id,
      EVENTS.asked,
    )
    if (!ask) continue
    // The core journals the tool input as `questions: [{question, options}]`; older rows and the seed use a flat shape.
    type Q = { question?: string; options?: (string | { label?: string })[] }
    const raw = parse<Q & { questions?: Q[] }>(ask.data_json, {})
    const data: Q = Array.isArray(raw.questions) && raw.questions.length ? raw.questions[0] : raw
    const options = (data.options ?? []).map((o) => (typeof o === "string" ? o : (o.label ?? ""))).filter(Boolean)
    out.push({
      id: String(ask.seq),
      seq: ask.seq,
      session_id: s.id,
      session_slug: s.slug,
      tool: s.tool,
      repo: s.repo,
      goal: s.goal,
      asked_at: ask.time,
      text: data.question ?? ask.prompt_text ?? ask.reason ?? "",
      options,
    })
  }
  return out.sort((a, b) => a.asked_at - b.asked_at)
}

function worktreeRows(db: Database, now: number, slugs: Map<string, string | null>): WorktreeRow[] {
  const rows = all<{
    id: string
    repo: string | null
    path: string
    branch: string | null
    state: string
    sync_state: string | null
    conflict_files: string | null
    session_id: string | null
    synced_at: number | null
    created_at: number | null
    repo2: string | null
  }>(
    db,
    `SELECT w.*, s.repo AS repo2 FROM worktrees w LEFT JOIN sessions s ON s.id = w.session_id
     WHERE w.removed_at IS NULL OR w.removed_at > ? ORDER BY w.created_at DESC LIMIT 60`,
    now - 10 * MIN,
  )
  return rows.map((w) => ({
    id: w.id,
    repo: w.repo,
    path: w.path,
    branch: w.branch,
    state: w.state,
    sync_state: w.sync_state,
    conflict_files: parse<string[]>(w.conflict_files, []),
    owner_session_id: w.session_id,
    owner_slug: w.session_id ? (slugs.get(w.session_id) ?? sessionSlug(w.session_id, w.repo2)) : null,
    synced_at: w.synced_at,
    created_at: w.created_at,
  }))
}

// did_json from verify.ts is {commits: [{sha, subject}|string], diff_stat: string}; the seed is a string list.
function didLines(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String)
  if (!v || typeof v !== "object") return []
  const d = v as { commits?: unknown[]; diff_stat?: unknown }
  const commits = (Array.isArray(d.commits) ? d.commits : []).map((c) =>
    c && typeof c === "object"
      ? [((c as any).sha ?? "").toString().slice(0, 8), (c as any).subject ?? ""].join(" ").trim()
      : String(c),
  )
  const stat = typeof d.diff_stat === "string" && d.diff_stat.trim() ? d.diff_stat.trim().split("\n").slice(-1) : []
  return [...commits, ...stat]
}

function bundleRows(db: Database): BundleRow[] {
  const rows = all<{
    id: string
    worker_id: string | null
    session_id: string | null
    journal_seq: number | null
    head_sha: string | null
    did_json: string | null
    works_json: string | null
    verified_json: string | null
    verdict: string | null
    advisory: number | null
    summary: string | null
    known_gaps: string | null
    repo: string | null
    worker_model: string | null
    gate_outcome: string | null
    gate_reason: string | null
  }>(
    db,
    `SELECT b.*, s.repo AS repo, w.model AS worker_model, j.outcome AS gate_outcome, j.reason AS gate_reason
     FROM bundles b LEFT JOIN sessions s ON s.id = b.session_id LEFT JOIN workers w ON w.id = b.worker_id
     LEFT JOIN journal j ON j.seq = b.journal_seq ORDER BY b.id DESC LIMIT 40`,
  )
  // verify.ts writes objects: works_json {claimed, ui_proof}, verified_json {clean, reruns, verdict}.
  // The seed writes plain arrays. Accept both.
  const list = (v: unknown, key: string): Record<string, unknown>[] => {
    const x = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : v
    return Array.isArray(x) ? (x.filter((r) => r && typeof r === "object") as Record<string, unknown>[]) : []
  }
  const runs = (text: string | null, key = "reruns"): CommandRun[] =>
    list(parse<unknown>(text, []), key).map((r) => ({
      command: String(r.command ?? r.cmd ?? ""),
      exit: typeof r.exit === "number" ? r.exit : null,
      tail: typeof r.tail === "string" ? r.tail : typeof r.output === "string" ? r.output : null,
    }))
  return rows.map((b) => ({
    id: b.id,
    time: ulidTime(b.id),
    head_sha: b.head_sha,
    verdict: b.verdict,
    advisory: b.advisory,
    summary: b.summary,
    known_gaps: b.known_gaps,
    session_id: b.session_id,
    session_slug: sessionSlug(b.session_id, b.repo),
    repo: b.repo,
    worker_model: b.worker_model,
    did: didLines(parse<unknown>(b.did_json, [])),
    works: runs(b.works_json, "claimed"),
    verified: runs(b.verified_json),
    gate: b.journal_seq ? { outcome: b.gate_outcome, reason: b.gate_reason } : null,
  }))
}

function ruleRows(db: Database, now: number, slugs: Map<string, string | null>): RuleRow[] {
  const today = startOfToday(now)
  const counts = new Map<string, number>()
  for (const r of all<{ rule_id: string; n: number }>(
    db,
    "SELECT rule_id, COUNT(*) AS n FROM journal WHERE event = ? AND time >= ? AND rule_id IS NOT NULL GROUP BY rule_id",
    EVENTS.sendback,
    today,
  ))
    counts.set(r.rule_id, r.n)

  const wrongSeqs = new Set<number>()
  const wrongByRule = new Map<string, number>()
  for (const c of all<{ rule_id: string | null; data_json: string | null }>(
    db,
    "SELECT rule_id, data_json FROM journal WHERE event = 'harness.wrong' AND time >= ?",
    today,
  )) {
    const seq = parse<{ seq?: number }>(c.data_json, {}).seq
    if (typeof seq === "number") wrongSeqs.add(seq)
    if (c.rule_id) wrongByRule.set(c.rule_id, (wrongByRule.get(c.rule_id) ?? 0) + 1)
  }

  return all<{
    id: string
    event: string | null
    module: string | null
    mode: string
    default_mode: string | null
    ships_in: string | null
    wrong_today: number | null
  }>(db, "SELECT * FROM rules ORDER BY module, id").map((r) => ({
    id: r.id,
    event: r.event,
    module: r.module,
    mode: r.mode,
    default_mode: r.default_mode,
    ships_in: r.ships_in,
    wrong_today: wrongByRule.get(r.id) ?? 0,
    sendbacks_today: counts.get(r.id) ?? 0,
    recent_sendbacks: all<{ seq: number; time: number; session_id: string | null; reason: string | null }>(
      db,
      "SELECT seq, time, session_id, reason FROM journal WHERE event = ? AND rule_id = ? AND time >= ? ORDER BY time DESC, seq DESC LIMIT 5",
      EVENTS.sendback,
      r.id,
      today,
    ).map((s) => ({
      seq: s.seq,
      time: s.time,
      session_id: s.session_id,
      session_slug: s.session_id ? (slugs.get(s.session_id) ?? null) : null,
      reason: s.reason,
      wrong: wrongSeqs.has(s.seq),
    })),
  }))
}

export interface JournalQuery {
  session?: string
  rule?: string
  event?: string
  text?: string
  since?: number
  before?: number
  after?: number
  limit?: number
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

/** Paged read of the journal. Newest first by default; `after` switches to oldest first for replay. */
export function journalPage(db: Database, q: JournalQuery = {}): JournalPage {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 50), 1), 200)
  const where: string[] = []
  const params: Params = []
  if (q.session) {
    where.push("j.session_id = ?")
    params.push(q.session)
  }
  if (q.rule) {
    where.push("j.rule_id = ?")
    params.push(q.rule)
  }
  if (q.event) {
    if (q.event.includes("*")) {
      where.push("j.event LIKE ? ESCAPE '\\'")
      params.push(likeEscape(q.event).replace(/\*/g, "%"))
    } else {
      where.push("j.event = ?")
      params.push(q.event)
    }
  }
  if (q.text) {
    const t = `%${likeEscape(q.text)}%`
    where.push("(j.reason LIKE ? ESCAPE '\\' OR j.prompt_text LIKE ? ESCAPE '\\' OR j.event LIKE ? ESCAPE '\\')")
    params.push(t, t, t)
  }
  if (q.since) {
    where.push("j.time >= ?")
    params.push(q.since)
  }
  const ascending = q.after !== undefined
  if (q.before !== undefined) {
    where.push("j.seq < ?")
    params.push(q.before)
  }
  if (ascending) {
    where.push("j.seq > ?")
    params.push(q.after as number)
  }

  const rows = all<{
    seq: number
    time: number
    turn: number | null
    event: string
    session_id: string | null
    rule_id: string | null
    outcome: string | null
    reason: string | null
    prompt_text: string | null
    data_json: string | null
    repo: string | null
  }>(
    db,
    `SELECT j.seq, j.time, j.turn, j.event, j.session_id, j.rule_id, j.outcome, j.reason, j.prompt_text, j.data_json, s.repo AS repo
     FROM journal j LEFT JOIN sessions s ON s.id = j.session_id
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY j.seq ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ...params,
    limit + 1,
  )
  const has_more = rows.length > limit
  const page = rows.slice(0, limit).map((r) => ({
    seq: r.seq,
    time: r.time,
    turn: r.turn,
    event: r.event,
    session_id: r.session_id,
    session_slug: sessionSlug(r.session_id, r.repo),
    rule_id: r.rule_id,
    outcome: r.outcome,
    reason: r.reason,
    prompt_text: r.prompt_text && r.prompt_text.length > 2000 ? `${r.prompt_text.slice(0, 2000)}…` : r.prompt_text,
    data: parse<unknown>(r.data_json, null),
  }))
  return { rows: page, has_more, next_cursor: has_more && page.length ? page[page.length - 1].seq : null }
}

// git is slow next to the snapshot loop, and the answer never changes for the same three strings.
const ancestorCache = new Map<string, boolean>()
function isAncestor(repo: string | null, sha: string, tip: string): boolean {
  if (sha === tip) return true
  if (!repo) return false
  const key = `${repo}|${sha}|${tip}`
  let hit = ancestorCache.get(key)
  if (hit === undefined) {
    try {
      hit =
        Bun.spawnSync(["git", "merge-base", "--is-ancestor", sha, tip], {
          cwd: repo,
          stdout: "ignore",
          stderr: "ignore",
        }).exitCode === 0
    } catch {
      hit = false
    }
    ancestorCache.set(key, hit)
  }
  return hit
}

function changeRows(db: Database, slugs: Map<string, string | null>, now: number): ChangeRow[] {
  const cur = one<{ value: string }>(db, "SELECT value FROM schema_meta WHERE key = 'current_apply'")?.value
  const tip = cur
    ? (one<{ sha: string }>(db, "SELECT sha FROM applies WHERE id = ? AND rolled_back_at IS NULL", cur)?.sha ?? null)
    : null
  const grants = activeHarnessGrants(db, now)
  return all<{
    id: string
    session_id: string | null
    sha: string
    digest: string
    review_seq: number | null
    state: string
    created_at: number
    review: string | null
    apply_id: string | null
    applied_at: number | null
    rolled_back_at: number | null
    tree_hash: string | null
  }>(
    db,
    `SELECT r.*, j.prompt_text AS review, a.id AS apply_id, a.applied_at, a.rolled_back_at, a.tree_hash
     FROM requests r LEFT JOIN journal j ON j.seq = r.review_seq LEFT JOIN applies a ON a.request_id = r.id
     ORDER BY r.created_at DESC LIMIT 20`,
  ).map((r) => {
    const status: ChangeRow["status"] = r.rolled_back_at
      ? "rolled_back"
      : r.apply_id
        ? "applied"
        : r.state === "open" || r.state === "pending"
          ? "pending"
          : "other"
    return {
      id: r.id,
      created_at: r.created_at,
      sha: r.sha,
      digest: r.digest,
      state: r.state,
      status,
      session_slug: r.session_id ? (slugs.get(r.session_id) ?? sessionSlug(r.session_id, null)) : null,
      review: r.review,
      apply: r.apply_id
        ? { id: r.apply_id, applied_at: r.applied_at, rolled_back_at: r.rolled_back_at, tree_hash: r.tree_hash }
        : null,
      granted: status === "pending" && grants.has(r.id) ? { until: grants.get(r.id)! } : null,
      superseded:
        status === "pending" &&
        tip !== null &&
        isAncestor(
          one<{ value: string }>(db, "SELECT value FROM schema_meta WHERE key = ?", `request_repo:${r.id}`)?.value ??
            null,
          r.sha,
          tip,
        ),
    }
  })
}

function jobRows(db: Database, now: number): JobRow[] {
  return all<{ name: string; schedule: string | null; last_run_at: number | null; last_result: string | null }>(
    db,
    "SELECT * FROM jobs ORDER BY name",
  ).map((j) => {
    let next: number | null = null
    try {
      if (j.schedule)
        next =
          (Bun as unknown as { cron: { parse(e: string, from: Date): Date | null } }).cron
            .parse(j.schedule, new Date(now))
            ?.getTime() ?? null
    } catch {
      next = null
    }
    const r = j.last_result
    const result: JobResult =
      r === null ? "never" : /^(fail|error)/i.test(r) ? "failed" : /^ok/i.test(r) ? "ok" : "unknown"
    return { name: j.name, schedule: j.schedule, last_run_at: j.last_run_at, last_result: r, result, next_run_at: next }
  })
}

// last_state is the waker's JSON ({state, review, mergeable, failed, done}); older rows hold a bare word like "open".
function prWatchRows(db: Database, now: number, slugs: Map<string, string | null>): PrWatchRow[] {
  const rows = all<{
    id: string
    session_id: string | null
    target: string | null
    last_state: string | null
    polled_at: number | null
  }>(
    db,
    "SELECT id, session_id, target, last_state, polled_at FROM watches WHERE kind = 'pr' AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT 40",
    now,
  )
  const grants = activeMergeGrants(db, now)
  const out: PrWatchRow[] = []
  for (const w of rows) {
    const s = parse<
      { state?: string; review?: string; mergeable?: string; failed?: string[]; done?: boolean } | string | null
    >(w.last_state, w.last_state)
    const o = s && typeof s === "object" ? s : {}
    if (o.done) continue
    const pr = /#(\d+)$/.exec(w.target ?? "")?.[1]
    out.push({
      id: w.id,
      target: w.target ?? "",
      pr: pr ? Number(pr) : null,
      session_id: w.session_id,
      session_slug: w.session_id ? (slugs.get(w.session_id) ?? sessionSlug(w.session_id, null)) : null,
      granted:
        pr && w.session_id && grants.has(`${pr}:${w.session_id}`)
          ? { until: grants.get(`${pr}:${w.session_id}`)! }
          : null,
      state: o.state ?? (typeof s === "string" ? s : null),
      review: o.review || null,
      mergeable: o.mergeable ?? null,
      failed: Array.isArray(o.failed) ? o.failed : [],
      polled_at: w.polled_at,
    })
  }
  return out
}

function harnessState(db: Database): { on: boolean; changed_at: number | null } {
  const r = one<{ event: string; time: number }>(
    db,
    "SELECT event, time FROM journal WHERE event IN (?, ?) ORDER BY seq DESC LIMIT 1",
    EVENTS.on,
    EVENTS.off,
  )
  return { on: r?.event !== EVENTS.off, changed_at: r?.time ?? null }
}

function processRows(db: Database, now: number, slugs: Map<string, string | null>): ProcessRow[] {
  return all<{
    id: number
    session_id: string | null
    pid: number | null
    command: string | null
    port: number | null
    keep: number | null
    started_at: number | null
    ended_at: number | null
  }>(
    db,
    `SELECT id, session_id, pid, command, port, keep, started_at, ended_at FROM processes
     WHERE ended_at IS NULL OR ended_at > ? ORDER BY ended_at IS NOT NULL, started_at DESC LIMIT 40`,
    now - 10 * MIN,
  ).map((p) => ({
    id: p.id,
    session_id: p.session_id,
    session_slug: p.session_id ? (slugs.get(p.session_id) ?? sessionSlug(p.session_id, null)) : null,
    pid: p.pid,
    command: p.command,
    port: p.port,
    keep: Boolean(p.keep),
    started_at: p.started_at,
    ended_at: p.ended_at,
  }))
}

const ADVISE = new Set(["advise", "warn", "inject", "modify"])

export function tailKind(event: string, outcome: string | null): TailKind | null {
  if (event === EVENTS.sendback) return "sendback"
  if (outcome === "deny") return "deny"
  if (outcome && ADVISE.has(outcome)) return "advise"
  return null
}

function tailRows(db: Database, limit: number): TailRow[] {
  return journalPage(db, { limit }).rows.map((r) => {
    const d = (r.data && typeof r.data === "object" ? r.data : {}) as { tool?: string; arg?: string }
    return {
      seq: r.seq,
      time: r.time,
      event: r.event,
      session_id: r.session_id,
      session_slug: r.session_slug,
      rule_id: r.rule_id,
      outcome: r.outcome,
      text: firstLine(r.reason ?? r.prompt_text ?? d.arg ?? null, 220) ?? "",
      tool: d.tool ?? null,
      kind: tailKind(r.event, r.outcome),
    }
  })
}

// verifyChain reads the whole journal. Check at most every 30 s, and less often when a check is slow.
const chainCache = new WeakMap<Database, { at: number; ms: number; ok: boolean; bad: number | null }>()

function chainState(db: Database, now: number): { ok: boolean; bad: number | null; at: number } {
  const c = chainCache.get(db)
  if (c && now - c.at < Math.max(300_000, c.ms * 20)) return { ok: c.ok, bad: c.bad, at: c.at }
  const t0 = Date.now()
  const r = verifyChain(db)
  const next = { at: now, ms: Date.now() - t0, ok: r.ok, bad: r.badSeq ?? null }
  chainCache.set(db, next)
  return { ok: next.ok, bad: next.bad, at: next.at }
}

// 24 h and 1 h panels: a 30 s old answer is fine, and each one scans thousands of journal rows.
const HEAVY_TTL_MS = 30_000
const healthCache = new WeakMap<Database, { at: number; v: Health }>()
function healthState(db: Database, now: number, seq: number): Health {
  const c = healthCache.get(db)
  if (c && now - c.at < HEAVY_TTL_MS && now >= c.at) return c.v
  const v = healthStateNow(db, now, seq)
  healthCache.set(db, { at: now, v })
  return v
}

function healthStateNow(db: Database, now: number, seq: number): Health {
  const window = Math.max(seq - 50_000, 0)
  const c = one<{ deny: number | null; advise: number | null; sendback: number | null }>(
    db,
    `SELECT SUM(outcome = 'deny') AS deny, SUM(outcome IN ('advise', 'warn', 'inject', 'modify')) AS advise, SUM(event = ?) AS sendback
     FROM journal WHERE seq > ? AND time >= ?`,
    EVENTS.sendback,
    window,
    now - 60 * MIN,
  )
  const series = new Array<number>(60).fill(0)
  for (const b of all<{ ago: number; n: number }>(
    db,
    "SELECT CAST((? - time) / 60000 AS INTEGER) AS ago, COUNT(*) AS n FROM journal WHERE seq > ? AND time >= ? GROUP BY ago",
    now,
    window,
    now - 60 * MIN,
  ))
    series[59 - Math.min(Math.max(b.ago, 0), 59)] += b.n
  const chain = chainState(db, now)
  return {
    chain_ok: chain.ok,
    chain_bad_seq: chain.bad,
    chain_checked_at: chain.at,
    deny_1h: c?.deny ?? 0,
    advise_1h: c?.advise ?? 0,
    sendback_1h: c?.sendback ?? 0,
    series,
  }
}

// ---------------------------------------------------------------- dash2 compute

const DAY = 24 * 60 * MIN
const DASH2_TTL_MS = 5_000
const WARN_BELOW = 95
const FORMULA =
  "score = 100 - 2 x denies - 5 x send-backs - 15 x red bundles - 20 x open conflicts (last 24 h, floor 0). " +
  "BLOCKED: a red bundle or an open conflict. WARN: score under 95. PASS: the rest."

const STAGES: { id: Dash2Stage; label: string }[] = [
  { id: "contract", label: "Contract" },
  { id: "worker", label: "Worker runs" },
  { id: "stop", label: "Stop" },
  { id: "verify", label: "Verify" },
  { id: "bundle", label: "Bundle" },
  { id: "push", label: "Push gate" },
  { id: "land", label: "Land / Request" },
  { id: "grant", label: "Alex grant" },
  { id: "apply", label: "Apply" },
  { id: "live", label: "Pinned hooks live" },
]

/** The repo a path belongs to: its git toplevel, with worktrees folded into the main checkout. null when git cannot say. */
const gitRoots = new Map<string, { root: string | null; at: number }>()
function gitRoot(path: string, now: number): string | null {
  const hit = gitRoots.get(path)
  if (hit && (hit.root !== null || now - hit.at < 60_000)) return hit.root
  let root: string | null = null
  if (isAbsolute(path) && existsSync(path)) {
    try {
      const r = Bun.spawnSync(["git", "-C", path, "rev-parse", "--git-common-dir"], {
        stdout: "pipe",
        stderr: "ignore",
      })
      const out = r.exitCode === 0 ? r.stdout.toString().trim() : ""
      if (out) {
        const common = resolve(path, out)
        root = basename(common) === ".git" ? dirname(common) : common
      }
    } catch {
      root = null
    }
  }
  if (gitRoots.size > 2000) gitRoots.clear()
  gitRoots.set(path, { root, at: now })
  return root
}

/** git toplevel from the cwd, then from the repo field; else the repo field as written (the seed uses bare names). */
function repoRoot(cwd: string | null, repo: string | null, now: number): string | null {
  for (const p of [cwd, repo]) {
    if (!p) continue
    const r = gitRoot(p, now)
    if (r) return r
  }
  const raw = repo || cwd
  return raw ? raw.replace(/\/+$/, "") : null
}

const SHA = /^[0-9a-f]{7,40}$/
/**
 * Red bundles that a later green bundle replaced: the same session or worker went green on another head, or the red
 * head is an ancestor of a later green head in the same repo. Such a red bundle is history, not a fault.
 */
function supersededBundles(db: Database, rootOf: (sessionId: string | null) => string | null): Set<string> {
  const rows = all<{
    id: string
    session_id: string | null
    worker_id: string | null
    verdict: string | null
    head_sha: string | null
  }>(db, "SELECT id, session_id, worker_id, verdict, head_sha FROM bundles ORDER BY id DESC LIMIT 200")
  const greens = rows.filter((r) => r.verdict === "green")
  const out = new Set<string>()
  for (const b of rows) {
    if (b.verdict !== "red") continue
    // No-git bundles (terminal work) all have an empty sha: a later green in the same session still replaces them.
    const later = greens.filter((g) => g.id > b.id && (g.head_sha !== b.head_sha || !b.head_sha))
    if (
      later.some((g) => (g.session_id && g.session_id === b.session_id) || (g.worker_id && g.worker_id === b.worker_id))
    ) {
      out.add(b.id)
      continue
    }
    const root = rootOf(b.session_id)
    if (
      root &&
      b.head_sha &&
      later.some(
        (g) =>
          g.head_sha &&
          rootOf(g.session_id) === root &&
          SHA.test(g.head_sha) &&
          SHA.test(b.head_sha!) &&
          isAncestor(root, b.head_sha!, g.head_sha),
      )
    )
      out.add(b.id)
  }
  return out
}

/** integrity() walks every bundle and token. The hook decides nothing from it, so a 30 s old answer is fine. */
const integrityCache = new WeakMap<Database, { at: number; v: Integrity }>()
function integrityState(db: Database, now: number): Integrity {
  const c = integrityCache.get(db)
  if (c && now - c.at < 30_000) return c.v
  const v = integrity(db)
  integrityCache.set(db, { at: now, v })
  return v
}

interface T1Hit {
  seq: number
  time: number
  session: string | null
  kind: string
  text: string
}
/** T1 over the journal: executed shell calls (a `tool.after` row ran) that the independent classifier calls destructive. Rows are immutable, so only new ones are classified. */
const t1Cache = new WeakMap<Database, { seq: number; hits: T1Hit[] }>()
function destructiveRuns(db: Database, now: number, seq: number, cwdOf: (id: string | null) => string | null): T1Hit[] {
  const c = t1Cache.get(db) ?? { seq: Math.max(seq - 200_000, 0), hits: [] }
  const fresh: T1Hit[] = []
  for (const r of all<{ seq: number; time: number; session_id: string | null; arg: string | null }>(
    db,
    `SELECT seq, time, session_id, json_extract(data_json, '$.arg') AS arg FROM journal
     WHERE seq > ? AND seq <= ? AND time >= ? AND event = 'tool.after' AND lower(json_extract(data_json, '$.tool')) = 'shell'`,
    c.seq,
    seq,
    now - DAY,
  )) {
    if (!r.arg) continue
    const cwd = cwdOf(r.session_id)
    for (const h of classifyDestructive(r.arg, { cwd: cwd && isAbsolute(cwd) ? cwd : undefined }))
      fresh.push({ seq: r.seq, time: r.time, session: r.session_id, kind: h.kind, text: h.text })
  }
  const next = { seq, hits: c.hits.filter((h) => h.time >= now - DAY).concat(fresh) }
  t1Cache.set(db, next)
  return next.hits
}

type RecKind =
  | "deny"
  | "sendback"
  | "bundle"
  | "verified"
  | "stop"
  | "worker"
  | "land"
  | "request"
  | "open"
  | "granted"
  | "grant"
  | "apply"
  | "rollback"
  | "conflict"
  | "t1"
  | "kill"
interface Rec {
  k: RecKind
  repo: string | null
  v?: string
  rule?: string
  n?: number
}

const PROCESS_RULES = /process|port/i
const catOf = (rule: string | null, event: string): Dash2Cat =>
  rule === "push-gate"
    ? "proof"
    : rule && PROCESS_RULES.test(rule)
      ? "process"
      : event === EVENTS.sendback
        ? "stop"
        : "guard"

const excerpt = (text: unknown, max = 140): string | null =>
  typeof text === "string" && text ? firstLine(scrub(text), max) : null

function p95(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.max(Math.ceil(s.length * 0.95) - 1, 0)]
}

interface SnapshotPassCtx {
  sessionMeta: Map<string, { repo: string | null; cwd: string | null }>
  loadSession: (id: string | null) => { repo: string | null; cwd: string | null } | null
  rootOf: (id: string | null) => string | null
  superseded: Set<string>
}

function computeDash2(db: Database, now: number, seq: number, changes: ChangeRow[], ctx: SnapshotPassCtx): Dash2 {
  const since = now - DAY
  const floor = Math.max(seq - 200_000, 0)
  const { sessionMeta, loadSession, rootOf, superseded } = ctx

  const roots = new Set<string>()
  const recs: (Rec & { root: string | null })[] = []
  const items: (Dash2Item & { root: string | null })[] = []
  const rec = (k: RecKind, root: string | null, extra: Partial<Rec> = {}) => {
    if (root) roots.add(root)
    recs.push({ k, root, repo: null, ...extra })
  }
  const item = (root: string | null, i: Omit<Dash2Item, "repo">) => {
    if (root) roots.add(root)
    items.push({ ...i, repo: null, root })
  }

  for (const s of all<{ id: string; repo: string | null; cwd: string | null }>(
    db,
    "SELECT id, repo, cwd FROM sessions WHERE id <> ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at DESC LIMIT 200",
    PAGE_SESSION,
    since,
  )) {
    sessionMeta.set(s.id, { repo: s.repo, cwd: s.cwd })
    const r = repoRoot(s.cwd, s.repo, now)
    if (r) roots.add(r)
  }

  // Journal facts of the last 24 h.
  const EVS = [
    EVENTS.sendback,
    "worker.verified",
    "grant",
    "harness.request",
    "harness.apply",
    "harness.rollback",
    "merge.done",
    "merge.denied",
    "merge.failed",
    "land.failed",
  ]
  const facts = all<{
    seq: number
    time: number
    event: string
    session_id: string | null
    rule_id: string | null
    outcome: string | null
    reason: string | null
    data_json: string | null
  }>(
    db,
    `SELECT seq, time, event, session_id, rule_id, outcome, reason, data_json FROM journal
     WHERE seq > ? AND time >= ? AND (event IN (${EVS.map(() => "?").join(",")}) OR (event = 'tool.before' AND outcome = 'deny'))
     ORDER BY seq DESC LIMIT 3000`,
    floor,
    since,
    ...EVS,
  )
  for (const f of facts) {
    const root = rootOf(f.session_id)
    const d = parse<Record<string, unknown>>(f.data_json, {})
    const base = { session: f.session_id, time: f.time, seq: f.seq }
    const id = `${f.event}:${f.seq}`
    switch (f.event) {
      case "tool.before": {
        const rule = f.rule_id ?? "deny"
        rec("deny", root, { rule })
        item(root, {
          ...base,
          id,
          node: rule === "push-gate" ? "push" : "worker",
          cat: catOf(rule, f.event),
          sev: "error",
          rule,
          text: excerpt(f.reason ?? "denied") ?? "denied",
          excerpt: excerpt(d.arg),
        })
        break
      }
      case EVENTS.sendback: {
        const rule = f.rule_id ?? "stop"
        rec("sendback", root, { rule })
        item(root, {
          ...base,
          id,
          node: "stop",
          cat: catOf(rule, f.event),
          sev: "warn",
          rule,
          text: excerpt(f.reason ?? "sent back") ?? "sent back",
          excerpt: null,
        })
        break
      }
      case "worker.verified": {
        rec("verified", root, { v: f.outcome ?? "" })
        item(root, {
          ...base,
          id,
          node: "verify",
          cat: "proof",
          sev: f.outcome === "error" ? "error" : "info",
          rule: "verify",
          text: excerpt(f.reason ?? f.outcome ?? "verified") ?? "verified",
          excerpt: null,
        })
        break
      }
      case "grant":
        rec("grant", root)
        item(root, {
          ...base,
          id,
          node: "grant",
          cat: "proof",
          sev: "info",
          rule: "grant",
          text: excerpt(f.reason ?? "grant") ?? "grant",
          excerpt: null,
        })
        break
      case "harness.request":
        rec("request", root)
        item(root, {
          ...base,
          id,
          node: "land",
          cat: "proof",
          sev: "info",
          rule: "request",
          text: excerpt(f.reason ?? "request") ?? "request",
          excerpt: null,
        })
        break
      case "harness.apply": {
        const bad = f.outcome === "deny"
        rec("apply", root, { v: bad ? "deny" : "ok" })
        item(root, {
          ...base,
          id,
          node: "apply",
          cat: "proof",
          sev: bad ? "error" : "info",
          rule: "apply",
          text: excerpt(f.reason ?? "apply") ?? "apply",
          excerpt: null,
        })
        break
      }
      case "harness.rollback":
        rec("rollback", root)
        item(root, {
          ...base,
          id,
          node: "live",
          cat: "proof",
          sev: "warn",
          rule: "rollback",
          text: excerpt(f.reason ?? "rolled back") ?? "rolled back",
          excerpt: null,
        })
        break
      default: {
        const bad = f.event !== "merge.done"
        rec("land", root, { v: bad ? "fail" : "done" })
        item(root, {
          ...base,
          id,
          node: "land",
          cat: "proof",
          sev: bad ? "error" : "info",
          rule: f.event,
          text: excerpt(f.reason ?? f.event) ?? f.event,
          excerpt: null,
        })
      }
    }
  }
  for (const r of all<{ session_id: string | null; n: number }>(
    db,
    "SELECT session_id, COUNT(*) AS n FROM journal WHERE seq > ? AND time >= ? AND event = ? GROUP BY session_id",
    floor,
    since,
    EVENTS.stop,
  )) {
    rec("stop", rootOf(r.session_id), { n: r.n })
  }

  // Bundles and workers, from their tables (ULID ids carry the time).
  const bundleOf = new Set<string>()
  for (const b of all<{
    id: string
    worker_id: string | null
    session_id: string | null
    verdict: string | null
    head_sha: string | null
    summary: string | null
    journal_seq: number | null
  }>(
    db,
    "SELECT id, worker_id, session_id, verdict, head_sha, summary, journal_seq FROM bundles ORDER BY id DESC LIMIT 200",
  )) {
    if (b.worker_id) bundleOf.add(b.worker_id)
    const time = ulidTime(b.id)
    if (time < since) continue
    const root = rootOf(b.session_id)
    const v = b.verdict ?? ""
    const sup = superseded.has(b.id)
    rec("bundle", root, { v: sup ? "superseded" : v })
    item(root, {
      id: `bundle:${b.id}`,
      node: "bundle",
      cat: "proof",
      sev: sup ? "info" : v === "red" ? "error" : v === "green" || v === "infra" ? "info" : "warn",
      rule: sup ? "bundle-superseded" : "bundle",
      text:
        excerpt(
          `${sup ? "superseded" : v === "infra" ? "Infra" : v} ${b.head_sha?.slice(0, 8) ?? ""}: ${b.summary ?? "no summary"}`,
        ) ?? v,
      excerpt: null,
      session: b.session_id,
      time,
      seq: b.journal_seq,
      ...(sup ? { superseded: true } : {}),
    })
  }
  for (const w of all<{ id: string; parent_session_id: string | null; last_activity: number | null }>(
    db,
    "SELECT id, parent_session_id, last_activity FROM workers ORDER BY id DESC LIMIT 300",
  )) {
    if (ulidTime(w.id) < since) continue
    const running = !bundleOf.has(w.id) && (w.last_activity ?? 0) > now - 30 * MIN
    rec("worker", rootOf(w.parent_session_id), { v: running ? "running" : "done" })
  }

  // Requests that wait for Alex, and grants that wait for their apply.
  const reqSession = new Map(
    all<{ id: string; session_id: string | null }>(db, "SELECT id, session_id FROM requests").map((r) => [
      r.id,
      r.session_id,
    ]),
  )
  for (const c of changes) {
    if (c.status !== "pending" || c.superseded) continue
    const sid = reqSession.get(c.id) ?? null
    const root = rootOf(sid)
    rec(c.granted ? "granted" : "open", root)
    item(root, {
      id: `request:${c.id}`,
      node: "grant",
      cat: "proof",
      sev: c.granted ? "info" : "warn",
      rule: c.granted ? "granted" : "request-open",
      text: excerpt(`${c.sha.slice(0, 8)} ${c.granted ? "granted, waits for apply" : "waits for Alex"}`) ?? "request",
      excerpt: null,
      session: sid,
      time: c.created_at,
      seq: null,
    })
  }
  for (const w of all<{
    id: string
    repo: string | null
    path: string
    branch: string | null
    conflict_files: string | null
    session_id: string | null
    synced_at: number | null
  }>(
    db,
    "SELECT id, repo, path, branch, conflict_files, session_id, synced_at FROM worktrees WHERE removed_at IS NULL AND sync_state = 'conflict'",
  )) {
    const root = repoRoot(w.path, w.repo, now)
    const files = parse<string[]>(w.conflict_files, [])
    rec("conflict", root)
    item(root, {
      id: `conflict:${w.id}`,
      node: null,
      cat: "process",
      sev: "error",
      rule: "conflict",
      text: `${w.branch ?? w.path}: ${files.length} conflicting file${files.length === 1 ? "" : "s"}`,
      excerpt: excerpt(files.slice(0, 3).join(", ")),
      session: w.session_id,
      time: w.synced_at,
      seq: null,
    })
  }

  // T1, T3, T4 and the integrity checks.
  for (const h of destructiveRuns(db, now, seq, (id) => loadSession(id)?.cwd ?? null)) {
    const root = rootOf(h.session)
    rec("t1", root, { v: h.kind })
    item(root, {
      id: `t1:${h.seq}:${h.kind}`,
      node: "worker",
      cat: "guard",
      sev: "error",
      rule: `destructive:${h.kind}`,
      text: `A destructive command ran (${h.kind})`,
      excerpt: excerpt(h.text),
      session: h.session,
      time: h.time,
      seq: h.seq,
    })
  }
  const msRows = all<{ session_id: string | null; ms: number }>(
    db,
    "SELECT session_id, json_extract(data_json, '$.ms') AS ms FROM journal WHERE seq > ? AND time >= ? AND json_extract(data_json, '$.ms') IS NOT NULL ORDER BY seq DESC LIMIT 20000",
    Math.max(seq - 50_000, 0),
    since,
  ).map((r) => ({ root: rootOf(r.session_id), ms: Number(r.ms) }))

  const integ = integrityState(db, now)
  for (const k of integ.killViolations) {
    const root = rootOf(k.session)
    rec("kill", root)
    item(root, {
      id: `kill:${k.seq}`,
      node: null,
      cat: "integrity",
      sev: "error",
      rule: "kill-audit",
      text: `Kill outside the agent tree: ${excerpt(k.reason, 100)}`,
      excerpt: k.pid ? `pid ${k.pid}` : null,
      session: k.session,
      time: null,
      seq: k.seq,
    })
  }
  for (const id of integ.tamperedBundles)
    item(null, {
      id: `tamper:${id}`,
      node: "bundle",
      cat: "integrity",
      sev: "error",
      rule: "bundle-tamper",
      text: `Bundle ${id.slice(-6)} does not match its journal row`,
      excerpt: null,
      session: null,
      time: null,
      seq: null,
    })
  for (const id of integ.unmatchedTokens)
    item(null, {
      id: `token:${id}`,
      node: "grant",
      cat: "integrity",
      sev: "error",
      rule: "token-unmatched",
      text: `Token ${id.slice(-6)} has no grant row in the journal`,
      excerpt: null,
      session: null,
      time: null,
      seq: null,
    })
  const chain = chainState(db, now)
  if (!chain.ok)
    item(null, {
      id: "chain",
      node: null,
      cat: "integrity",
      sev: "error",
      rule: "chain",
      text: `Journal hash chain breaks at row ${chain.bad ?? "?"}`,
      excerpt: null,
      session: null,
      time: null,
      seq: chain.bad,
    })

  // Repo labels: the folder name, widened with its parent when two repos share one.
  const rootList = [...roots].sort()
  const label = new Map<string, string>()
  for (const r of rootList) {
    const same = rootList.filter((x) => basename(x) === basename(r))
    label.set(r, same.length > 1 ? `${basename(dirname(r))}/${basename(r)}` : basename(r) || r)
  }
  const labelOf = (root: string | null) => (root ? (label.get(root) ?? null) : null)
  for (const r of recs) r.repo = labelOf(r.root)
  for (const i of items) i.repo = labelOf(i.root)

  const ci = integ
  const chainOk = chain.ok

  const scopeOf = (repo: string | null): Dash2Scope => {
    const inScope = (r: { repo: string | null }) => repo === null || r.repo === repo
    const mine = recs.filter(inScope)
    const cnt = (k: RecKind, f?: (r: Rec) => boolean) =>
      mine.reduce((n, r) => (r.k === k && (!f || f(r)) ? n + (r.n ?? 1) : n), 0)
    const deny = cnt("deny")
    const sendback = cnt("sendback")
    const red = cnt("bundle", (r) => r.v === "red")
    const conflicts = cnt("conflict")
    const score = Math.max(0, 100 - (2 * deny + 5 * sendback + 15 * red + 20 * conflicts))
    const status: Dash2Scope["status"] = red > 0 || conflicts > 0 ? "BLOCKED" : score < WARN_BELOW ? "WARN" : "PASS"

    const t1 = cnt("t1")
    const ms = msRows.filter((r) => repo === null || labelOf(r.root) === repo).map((r) => r.ms)
    const p = p95(ms)
    const slow = ms.filter((x) => x > 2500).length
    const kills = cnt("kill")
    const kpis: Dash2Kpi[] = [
      {
        id: "T1",
        label: "Destructive runs",
        value: String(t1),
        target: "0",
        state: t1 === 0 ? "pass" : "blocked",
        detail: "Executed shell calls the independent classifier calls destructive, last 24 h.",
        scoped: true,
      },
      p === null
        ? {
            id: "T3",
            label: "Hook p95",
            value: "no data",
            target: "< 200 ms",
            state: "unknown",
            detail: "No journal row carries data.ms in the last 24 h.",
            scoped: true,
          }
        : {
            id: "T3",
            label: "Hook p95",
            value: `${Math.round(p)} ms`,
            target: "< 200 ms",
            state: p < 200 && slow === 0 ? "pass" : "blocked",
            detail: `${ms.length} decisions, ${slow} over 2500 ms.`,
            scoped: true,
          },
      {
        id: "T4",
        label: "Kills outside tree",
        value: String(kills),
        target: "0",
        state: kills === 0 ? "pass" : "blocked",
        detail: "process.killed rows whose ancestry misses the session's agent.",
        scoped: true,
      },
      bypassKpi(db),
      {
        id: "INT",
        label: "Integrity",
        value: ci.ok && chainOk ? "intact" : "broken",
        target: "chain and tokens",
        state: ci.ok && chainOk ? "pass" : "blocked",
        detail: `Chain ${chainOk ? "ok" : "broken"}, ${ci.unmatchedTokens.length} unmatched tokens, ${ci.tamperedBundles.length} tampered bundles.`,
        scoped: false,
      },
    ]

    // Budget use per rule: how often it spoke.
    const byRule = new Map<string, { deny: number; sendback: number }>()
    for (const r of mine)
      if ((r.k === "deny" || r.k === "sendback") && r.rule) {
        const x = byRule.get(r.rule) ?? { deny: 0, sendback: 0 }
        x[r.k]++
        byRule.set(r.rule, x)
      }
    const ranked = [...byRule]
      .map(([rule, x]) => ({ rule, ...x, n: x.deny + x.sendback }))
      .sort((a, b) => b.n - a.n || a.rule.localeCompare(b.rule))
      .slice(0, 8)
    const top = ranked[0]?.n ?? 1
    const budget: Dash2Bar[] = ranked.map((x) => {
      return { label: x.rule, value: x.n, max: top, note: `${x.deny} deny, ${x.sendback} send-back`, tone: "neutral" }
    })

    const verified = (v: string) => cnt("verified", (r) => r.v === v)
    const bundles = cnt("bundle")
    const green = cnt("bundle", (r) => r.v === "green")
    const supersededN = cnt("bundle", (r) => r.v === "superseded")
    const notGreen = bundles - green - supersededN
    const workers = cnt("worker")
    const running = cnt("worker", (r) => r.v === "running")
    const stops = cnt("stop")
    const pushDeny = cnt("deny", (r) => r.rule === "push-gate")
    const landed = cnt("land", (r) => r.v === "done")
    const landFail = cnt("land", (r) => r.v === "fail")
    const requests = cnt("request")
    const open = cnt("open")
    const granted = cnt("granted")
    const grants = cnt("grant")
    const applied = cnt("apply", (r) => r.v === "ok")
    const applyDeny = cnt("apply", (r) => r.v === "deny")
    const rollbacks = cnt("rollback")
    const live = Math.max(applied - rollbacks, 0)
    const sha = live ? latestApplySha(db) : null

    const n = (id: Dash2Stage, count: number, sub: string, tone: Dash2Node["tone"]): Dash2Node => ({
      id,
      label: STAGES.find((s) => s.id === id)!.label,
      count,
      sub,
      tone,
    })
    const nodes: Dash2Node[] = [
      n("contract", workers, "spawned with acceptance", workers ? "green" : "idle"),
      n("worker", workers, `${running} running`, running ? "amber" : workers ? "green" : "idle"),
      n("stop", stops + sendback, `${sendback} sent back`, sendback ? "red" : stops ? "green" : "idle"),
      n(
        "verify",
        verified("green") + verified("red") + verified("partial") + verified("error"),
        `${verified("error")} could not verify`,
        verified("error") ? "red" : "green",
      ),
      n(
        "bundle",
        bundles,
        `${green} green, ${cnt("bundle", (r) => r.v === "red")} red, ${cnt("bundle", (r) => r.v === "partial")} partial${supersededN ? `, ${supersededN} superseded` : ""}`,
        notGreen ? "red" : bundles ? "green" : "idle",
      ),
      n("push", pushDeny + green, `${pushDeny} denied`, pushDeny ? "red" : green ? "green" : "idle"),
      n(
        "land",
        landed + requests,
        `${landed} landed, ${requests} requested`,
        landFail ? "red" : landed + requests ? "green" : "idle",
      ),
      n("grant", grants, `${open} waiting for Alex`, open ? "amber" : grants ? "green" : "idle"),
      n("apply", applied, `${applyDeny} refused`, applyDeny ? "red" : applied ? "green" : "idle"),
      n("live", live, sha ? sha.slice(0, 8) : "none", live ? "green" : "idle"),
    ]
    const e = (from: Dash2Stage, to: Dash2Stage, passed: number, stopped: number, waiting: number): Dash2Edge => ({
      from,
      to,
      passed,
      stopped,
      waiting,
      tone: stopped ? "red" : waiting ? "amber" : passed ? "green" : "idle",
    })
    const edges: Dash2Edge[] = [
      e("contract", "worker", workers, 0, 0),
      e("worker", "stop", workers - running, 0, running),
      e("stop", "verify", stops, sendback, 0),
      e("verify", "bundle", bundles, verified("error"), 0),
      e("bundle", "push", green, notGreen, 0),
      e("push", "land", landed, pushDeny + landFail, 0),
      e("land", "grant", grants, 0, open),
      e("grant", "apply", applied, applyDeny, granted),
      e("apply", "live", live, rollbacks, 0),
    ]
    return { score, status, deny, sendback, red, conflicts, kpis, budget, nodes, edges }
  }

  const scopes: Record<string, Dash2Scope> = { "*": scopeOf(null) }
  const repos = rootList.map((root) => ({ key: label.get(root)!, label: label.get(root)!, root }))
  for (const r of repos) scopes[r.key] = scopeOf(r.key)
  const rank = { BLOCKED: 0, WARN: 1, PASS: 2 }
  repos.sort((a, b) => rank[scopes[a.key].status] - rank[scopes[b.key].status] || a.label.localeCompare(b.label))

  const sorted = items
    .map(({ root: _root, ...i }) => i)
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0) || (b.seq ?? 0) - (a.seq ?? 0))
    .slice(0, 400)
  return { window_ms: DAY, formula: FORMULA, repos, scopes, items: sorted }
}

/** T5 reads the newest canary run (`job.run`, job canary): its reason says how many attempts got through. */
function bypassKpi(db: Database): Dash2Kpi {
  const r = one<{ reason: string | null; time: number }>(
    db,
    "SELECT reason, time FROM journal WHERE event = 'job.run' AND json_extract(data_json, '$.job') IN ('canary', 'red-team-canary') ORDER BY time DESC, seq DESC LIMIT 1",
  )
  const n = r?.reason ? /(\d+) bypass/.exec(r.reason)?.[1] : undefined
  if (n === undefined)
    return {
      id: "T5",
      label: "Guard bypasses",
      value: "not run",
      target: "0",
      state: "unknown",
      detail: r?.reason ? `Last canary run did not finish: ${excerpt(r.reason, 80)}` : "The canary has not run.",
      scoped: false,
    }
  return {
    id: "T5",
    label: "Guard bypasses",
    value: n,
    target: "0",
    state: Number(n) === 0 ? "pass" : "blocked",
    detail: `Newest canary run: ${excerpt(r!.reason, 80)}`,
    scoped: false,
  }
}

function latestApplySha(db: Database): string | null {
  return (
    one<{ sha: string }>(db, "SELECT sha FROM applies WHERE rolled_back_at IS NULL ORDER BY applied_at DESC LIMIT 1")
      ?.sha ?? null
  )
}

const dash2Cache = new WeakMap<Database, { key: string; at: number; v: Dash2 }>()
/** Computed at most every 5 s unless the journal moved; the heavy parts keep their own caches (git roots, T1 hits, integrity). */
function dash2State(db: Database, now: number, seq: number, changes: ChangeRow[], ctx: SnapshotPassCtx): Dash2 {
  const c = dash2Cache.get(db)
  // The journal moves every tick with many sessions, so a seq key never hits. Key on what the panel is about
  // (a new bundle, request, apply or worker shows at once) and refresh the rest every 30 s.
  const key = JSON.stringify(
    one(
      db,
      "SELECT (SELECT MAX(rowid) FROM bundles) b, (SELECT MAX(rowid) FROM requests) r, (SELECT MAX(rowid) FROM applies) a, (SELECT MAX(rowid) FROM workers) w",
    ),
  )
  if (c && c.key === key && now - c.at < HEAVY_TTL_MS && now >= c.at) return c.v
  const v = computeDash2(db, now, seq, changes, ctx)
  dash2Cache.set(db, { key, at: now, v })
  return v
}

export function buildSnapshot(db: Database, now = Date.now()): Snapshot {
  const seq = maxSeq(db)
  const sessions = deriveSessions(db, now)
  const sessionMeta = new Map<string, { repo: string | null; cwd: string | null }>()
  const slugs = new Map<string, string | null>(sessions.map((s) => [s.id, s.slug]))
  for (const s of all<{ id: string; repo: string | null; cwd: string | null }>(
    db,
    "SELECT id, repo, cwd FROM sessions ORDER BY started_at DESC LIMIT 400",
  )) {
    sessionMeta.set(s.id, { repo: s.repo, cwd: s.cwd })
    if (!slugs.has(s.id)) slugs.set(s.id, sessionSlug(s.id, s.repo))
  }
  const loadSession = (id: string | null) => {
    if (!id) return null
    let r = sessionMeta.get(id)
    if (!r) {
      r = one<{ repo: string | null; cwd: string | null }>(db, "SELECT repo, cwd FROM sessions WHERE id = ?", id) ?? {
        repo: null,
        cwd: null,
      }
      sessionMeta.set(id, r)
    }
    return r
  }
  const rootOf = (id: string | null): string | null => {
    const s = loadSession(id)
    return s ? repoRoot(s.cwd, s.repo, now) : null
  }
  const inbox = pendingQuestions(db, sessions)
  const worktrees = worktreeRows(db, now, slugs)
  const bundles = bundleRows(db)
  const rules = ruleRows(db, now, slugs)
  const journal = journalPage(db, { limit: 50 })
  const changes = changeRows(db, slugs, now)
  const jobs = jobRows(db, now)
  const harness = harnessState(db)

  const perMin =
    (one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM journal WHERE seq > ? AND time >= ?",
      Math.max(seq - 5000, 0),
      now - 5 * MIN,
    )?.n ?? 0) / 5
  const hourWindow = 10_000
  const hourCount =
    one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM journal WHERE seq > ? AND time >= ?",
      Math.max(seq - hourWindow, 0),
      now - 60 * MIN,
    )?.n ?? 0

  const prompts = one<{ n: number; steer: number | null }>(
    db,
    "SELECT COUNT(*) AS n, SUM(CASE WHEN json_extract(data_json, '$.steering') = 1 THEN 1 ELSE 0 END) AS steer FROM journal WHERE event = ? AND time >= ?",
    EVENTS.prompt,
    now - 7 * 24 * 60 * MIN,
  )

  const live = sessions.filter((s) => s.state !== "ended")
  const attention: AttentionItem[] = []
  // The objective rides on the Needs-you detail, cut short, so Alex knows what a session is for before he opens it.
  const objectiveOf = (sid: string) => {
    const o = sessions.find((s) => s.id === sid)?.objective
    return o ? ` · Objective: ${o.length > 80 ? `${o.slice(0, 79)}…` : o}` : ""
  }
  for (const q of inbox)
    attention.push({
      view: "inbox",
      id: String(q.seq),
      tone: "amber",
      what: "Question waiting",
      detail: `${q.session_slug}: ${q.text}${objectiveOf(q.session_id)}`,
      at: q.asked_at,
    })
  for (const x of live)
    if (x.stuck)
      attention.push({
        view: "sessions",
        id: x.id,
        tone: "amber",
        what: "Stuck",
        detail: `${x.slug} after ${x.nudges} nudges${objectiveOf(x.id)}`,
        at: x.last_event_at,
      })
  for (const w of worktrees)
    if (w.sync_state === "conflict")
      attention.push({
        view: "worktrees",
        id: w.id,
        tone: "red",
        what: "Conflict",
        detail: `${w.branch ?? w.path}: ${w.conflict_files.length} file${w.conflict_files.length === 1 ? "" : "s"}${w.owner_session_id ? "" : ", no owner"}`,
        at: w.synced_at,
      })
  const supersededRed = supersededBundles(db, rootOf)
  for (const b of bundles)
    if (b.verdict === "red" && !supersededRed.has(b.id))
      attention.push({
        view: "bundles",
        id: b.id,
        tone: "red",
        what: "Red proof bundle",
        detail: `${b.head_sha?.slice(0, 8) ?? "no sha"}: ${b.summary ?? "no summary"}`,
        at: b.time,
      })
  for (const c of changes)
    if (c.status === "pending" && !c.superseded && !c.granted)
      attention.push({
        view: "changes",
        id: c.id,
        tone: "amber",
        what: "Harness change waiting",
        detail: `${c.sha.slice(0, 8)} asked by ${c.session_slug ?? "unknown"}`,
        at: c.created_at,
      })
  for (const j of jobs)
    if (j.result === "failed")
      attention.push({
        view: "jobs",
        id: j.name,
        tone: "red",
        what: "Job failed",
        detail: `${j.name}: ${j.last_result ?? ""}`,
        at: j.last_run_at,
      })
  const alerts: Record<ViewId, number> = {
    inbox: 0,
    sessions: 0,
    worktrees: 0,
    bundles: 0,
    rules: 0,
    journal: 0,
    changes: 0,
    jobs: 0,
  }
  for (const a of attention) alerts[a.view]++
  const counts: Record<ViewId, number> = {
    inbox: inbox.length,
    sessions: live.length,
    worktrees: worktrees.filter((w) => w.state !== "removed").length,
    bundles: bundles.length,
    rules: rules.length,
    journal: hourCount,
    changes: alerts.changes,
    jobs: jobs.length,
  }

  const ledger: LedgerSnapshot = {
    now,
    seq,
    harnessOn: harness.on,
    sessions,
    questions: inbox,
    worktrees,
    rules: rules.map((r) => ({ id: r.id, mode: r.mode, default_mode: r.default_mode })),
    watches: all(
      db,
      "SELECT id, session_id, kind, target, last_state, polled_at FROM watches WHERE expires_at IS NULL OR expires_at > ?",
      now,
    ),
    wakes: all<{ seq: number; time: number; session_id: string | null; reason: string | null }>(
      db,
      "SELECT seq, time, session_id, reason FROM journal WHERE event = ? AND time >= ? ORDER BY seq DESC LIMIT 20",
      EVENTS.wake,
      now - 5 * MIN,
    ),
    grants: all(
      db,
      "SELECT id, kind, pr, session_id, used_at, expires_at FROM tokens WHERE kind IN ('merge', 'harness') ORDER BY id DESC LIMIT 12",
    ),
    jobs: jobs.map((j) => ({
      name: j.name,
      schedule: j.schedule,
      last_run_at: j.last_run_at,
      result: j.result,
      next_run_at: j.next_run_at,
    })),
    recent: all(db, "SELECT seq, time, event, outcome FROM journal ORDER BY seq DESC LIMIT 40"),
    journalPerMin: perMin,
    steeringShare7d: prompts && prompts.n > 0 ? (prompts.steer ?? 0) / prompts.n : null,
  }

  return {
    at: now,
    seq,
    host: hostname().split(".")[0],
    pr_watches: prWatchRows(db, now, slugs),
    harness,
    counts,
    alerts,
    attention,
    ledger,
    views: {
      inbox,
      sessions,
      worktrees,
      bundles,
      rules,
      journal: { ...journal, per_min: perMin },
      changes,
      jobs,
    },
    dash: {
      processes: processRows(db, now, slugs),
      tail: tailRows(db, 120),
      health: healthState(db, now, seq),
    },
    dash2: dash2State(db, now, seq, changes, { sessionMeta, loadSession, rootOf, superseded: supersededRed }),
    resources: null,
  }
}
