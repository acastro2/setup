// tool.before: per-human-turn tool-call budget for root sessions (workers exempt).
// Warns once at 80% of budget (default 120/150) and warns once (inject, default) or denies (enforce) at 100% (150) until a new prompt or question.answered.
import { append } from "../ledger/journal.ts"
import { mode } from "../ledger/registry.ts"
import { toolKind } from "../turn.ts"
import { isWorker, sinceResumeSeq } from "./root.ts"
import { q1, type Env, type Out } from "./util.ts"

export const RULE = "turn-budget"
export const DEFAULT_BUDGET = 150
const WARN_RATIO = 0.8

const EXEMPT_TOOLS = new Set([
  "question",
  "askuserquestion",
  "read",
  "grep",
  "glob",
  "subagent",
  "task",
  "agent",
  "subtask",
])
const EXEMPT_HARNESS = new Set([
  "wrap_up",
  "workstream_update",
  "verify",
  "harness_query",
  "query",
  "agents",
  "harness_status",
  "wrapups",
  "jobs_status",
  "keep_process",
])

export function turnBudget(): number {
  const raw = process.env.HARNESS_TURN_BUDGET
  if (raw == null || raw.trim() === "") return DEFAULT_BUDGET
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BUDGET
}

export function warnThreshold(budget: number): number {
  return Math.max(1, Math.floor(budget * WARN_RATIO))
}

export function warnMessage(count: number, budget: number): string {
  return `Turn budget: ${count}/${budget} tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.`
}

export function capWarnMessage(count: number, budget: number): string {
  return `Turn budget reached (${count}/${budget} work calls). Consider wrapping up, summarizing, or handing off to a worker.`
}

export function denyMessage(budget: number): string {
  return `Turn budget reached (${budget} tool calls). Stop and report to Alex: what is done, what is left, the next step. He can say continue for a fresh budget.`
}

export function isExemptTool(toolName: string | null | undefined): boolean {
  if (!toolName) return false
  const kind = toolKind(toolName)
  if (kind === "question" || kind === "read" || kind === "subagent") return true
  const lower = toolName.toLowerCase()
  if (EXEMPT_TOOLS.has(lower)) return true
  if (lower.startsWith("mcp:harness:")) return EXEMPT_HARNESS.has(lower.slice("mcp:harness:".length))
  return false
}

export function guardTurnBudget(env: Env): Out | null {
  const { db, ev } = env
  if (ev.event !== "tool.before" || !ev.session) return null
  const m = mode(db, RULE)
  if (m === "off" || isWorker(db, ev)) return null
  if (isExemptTool(ev.toolName)) return null

  const budget = turnBudget()
  const warnAt = warnThreshold(budget)
  const resetSeq = sinceResumeSeq(db, ev.session, { turn: env.turn, events: ["question.answered"] })
  const rows = db
    .query(
      "select json_extract(data_json, '$.tool') as tool from journal where session_id = ? and turn = ? and seq > ? and event = 'tool.before' and json_extract(data_json, '$.agent_id') is null",
    )
    .all(ev.session, env.turn, resetSeq) as { tool: string | null }[]
  let prior = 0
  for (const r of rows) {
    if (!isExemptTool(r.tool)) prior++
  }
  const count = prior + 1

  if (count < warnAt) return null

  if (count >= budget) {
    if (m === "enforce") {
      const msg = denyMessage(budget)
      append(db, {
        session_id: ev.session,
        turn: env.turn,
        time: ev.time,
        event: "turn.budget",
        rule_id: RULE,
        outcome: "deny",
        reason: msg,
        data: { kind: "deny", count, budget, tool: ev.toolName ?? null },
      })
      return {
        decision: { outcome: "deny", message: msg, ruleId: RULE },
        ruleId: RULE,
        reason: msg,
        data: { turn_budget_count: count, turn_budget: budget },
      }
    }
    const capWarned = !!q1(
      db,
      "select 1 as x from journal where session_id = ? and turn = ? and seq > ? and event = 'turn.budget' and json_extract(data_json, '$.kind') = 'cap-warn' limit 1",
      ev.session,
      env.turn,
      resetSeq,
    )
    if (capWarned) return null
    const msg = capWarnMessage(count, budget)
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "turn.budget",
      rule_id: RULE,
      outcome: m === "advise" ? "advise" : "warn",
      reason: msg,
      data: { kind: "cap-warn", count, budget, tool: ev.toolName ?? null },
    })
    if (m === "advise") {
      return {
        decision: { outcome: "allow", ruleId: RULE },
        ruleId: RULE,
        outcome: "advise",
        reason: msg,
        data: { turn_budget_count: count, turn_budget: budget },
      }
    }
    return {
      decision: { outcome: "allow", context: msg, ruleId: RULE },
      ruleId: RULE,
      outcome: "inject",
      reason: msg,
      data: { turn_budget_count: count, turn_budget: budget },
    }
  }

  const warned = !!q1(
    db,
    "select 1 as x from journal where session_id = ? and turn = ? and seq > ? and event = 'turn.budget' and json_extract(data_json, '$.kind') = 'warn' limit 1",
    ev.session,
    env.turn,
    resetSeq,
  )
  if (warned) return null

  const msg = warnMessage(count, budget)
  append(db, {
    session_id: ev.session,
    turn: env.turn,
    time: ev.time,
    event: "turn.budget",
    rule_id: RULE,
    outcome: m === "advise" ? "advise" : "warn",
    reason: msg,
    data: { kind: "warn", count, budget, tool: ev.toolName ?? null },
  })
  if (m === "advise") {
    return {
      decision: { outcome: "allow", ruleId: RULE },
      ruleId: RULE,
      outcome: "advise",
      reason: msg,
      data: { turn_budget_count: count, turn_budget: budget },
    }
  }
  return {
    decision: { outcome: "allow", context: msg, ruleId: RULE },
    ruleId: RULE,
    outcome: "inject",
    reason: msg,
    data: { turn_budget_count: count, turn_budget: budget },
  }
}
