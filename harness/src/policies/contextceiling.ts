// tool.before: per-session context-token ceiling for root sessions (workers exempt).
// Warns once per turn at soft ceiling (default 400k) and denies non-exempt tools at hard ceiling (default 550k).
// A new human prompt raises the hard ceiling by +100k above the prior deny's avg_tokens so Alex can say continue.
import { defaultOpenCodeDbPath, readSessionContextTokens } from "../cost/usage.ts"
import { append } from "../ledger/journal.ts"
import { mode } from "../ledger/registry.ts"
import { isWorker } from "./root.ts"
import { isExemptTool } from "./turnbudget.ts"
import { q1, type Env, type Out } from "./util.ts"

export const RULE = "context-ceiling"
export const DEFAULT_SOFT = 400_000
export const DEFAULT_HARD = 550_000
export const CONTINUE_STEP = 100_000
export const LOOKBACK_MS = 30 * 60_000
export const MEMO_MS = 30_000

const memo = new Map<string, { at: number; tokens: number }>()

export function clearContextCeilingCache(): void {
  memo.clear()
}

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === "") return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export const softCeiling = (): number => envPositiveInt("HARNESS_CONTEXT_CEILING", DEFAULT_SOFT)
export const hardCeiling = (): number => envPositiveInt("HARNESS_CONTEXT_CEILING_DENY", DEFAULT_HARD)

function sessionContext(sessionId: string, nowMs: number): number {
  const dbPath = process.env.HARNESS_OPENCODE_DB || defaultOpenCodeDbPath()
  const key = `${dbPath}\0${sessionId}`
  const hit = memo.get(key)
  if (hit && nowMs - hit.at >= 0 && nowMs - hit.at < MEMO_MS) return hit.tokens
  const tokens = readSessionContextTokens(dbPath, sessionId, nowMs - LOOKBACK_MS, nowMs + 1)
  memo.set(key, { at: nowMs, tokens })
  return tokens
}

export function warnMessage(ctx: number, soft: number, effectiveHard: number): string {
  return `Context ceiling: ~${Math.round(ctx / 1000)}k / ${Math.round(effectiveHard / 1000)}k tokens (soft ${Math.round(soft / 1000)}k). Wrap up this step or hand off to a fresh session before hitting the hard stop.`
}

export function denyMessage(ctx: number, effectiveHard: number): string {
  return `Context ceiling reached (~${Math.round(ctx / 1000)}k / ${Math.round(effectiveHard / 1000)}k tokens). Stop, summarize, or hand off to a fresh session. Alex can say continue to raise the ceiling by ${Math.round(CONTINUE_STEP / 1000)}k.`
}

export function guardContextCeiling(env: Env): Out | null {
  const { db, ev } = env
  if (ev.event !== "tool.before" || !ev.session || ev.tool !== "opencode") return null
  const m = mode(db, RULE)
  if (m === "off" || isWorker(db, ev)) return null

  const soft = softCeiling()
  const hard = hardCeiling()
  const ctx = sessionContext(ev.session, ev.time)
  if (ctx < soft) return null

  const lastDeny = q1<{ avg: number | null }>(
    db,
    "select json_extract(data_json, '$.avg_tokens') as avg from journal where session_id = ? and event = 'context.ceiling' and turn < ? and json_extract(data_json, '$.kind') = 'deny' order by seq desc limit 1",
    ev.session,
    env.turn,
  )
  const effectiveHard = lastDeny?.avg != null ? Math.max(hard, Math.round(lastDeny.avg) + CONTINUE_STEP) : hard

  if (ctx >= effectiveHard && !isExemptTool(ev.toolName)) {
    const msg = denyMessage(ctx, effectiveHard)
    const outcome = m === "enforce" ? "deny" : m === "inject" ? "warn" : "advise"
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "context.ceiling",
      rule_id: RULE,
      outcome,
      reason: msg,
      data: { kind: "deny", avg_tokens: ctx, soft, hard: effectiveHard, tool: ev.toolName ?? null },
    })
    if (m === "advise") {
      return {
        decision: { outcome: "allow", ruleId: RULE },
        ruleId: RULE,
        outcome: "advise",
        reason: msg,
        data: { context_tokens: ctx, context_soft: soft, context_hard: effectiveHard },
      }
    }
    if (m === "inject") {
      return {
        decision: { outcome: "allow", context: msg, ruleId: RULE },
        ruleId: RULE,
        outcome: "inject",
        reason: msg,
        data: { context_tokens: ctx, context_soft: soft, context_hard: effectiveHard },
      }
    }
    return {
      decision: { outcome: "deny", message: msg, ruleId: RULE },
      ruleId: RULE,
      reason: msg,
      data: { context_tokens: ctx, context_soft: soft, context_hard: effectiveHard },
    }
  }

  const warned = !!q1(
    db,
    "select 1 as x from journal where session_id = ? and turn = ? and event = 'context.ceiling' and json_extract(data_json, '$.kind') = 'warn' limit 1",
    ev.session,
    env.turn,
  )
  if (warned) return null

  const msg = warnMessage(ctx, soft, effectiveHard)
  append(db, {
    session_id: ev.session,
    turn: env.turn,
    time: ev.time,
    event: "context.ceiling",
    rule_id: RULE,
    outcome: m === "advise" ? "advise" : "warn",
    reason: msg,
    data: { kind: "warn", avg_tokens: ctx, soft, hard: effectiveHard, tool: ev.toolName ?? null },
  })
  if (m === "advise") {
    return {
      decision: { outcome: "allow", ruleId: RULE },
      ruleId: RULE,
      outcome: "advise",
      reason: msg,
      data: { context_tokens: ctx, context_soft: soft, context_hard: effectiveHard },
    }
  }
  return {
    decision: { outcome: "allow", context: msg, ruleId: RULE },
    ruleId: RULE,
    outcome: "inject",
    reason: msg,
    data: { context_tokens: ctx, context_soft: soft, context_hard: effectiveHard },
  }
}
