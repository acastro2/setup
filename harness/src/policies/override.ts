// One-time override of an eligible tool.before denial by Alex.
// Denial offers a harness-authored question (override.offer); the exact question answered in the same host and root
// session mints one receipt (override.approved); the exact root retry consumes it once (override.spend).
// Durable state is journal rows only. Never stores raw args; no offer row is verbatim.
import type { Database } from "bun:sqlite"
import { isAbsolute } from "node:path"
import { append } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"
import {
  MAX_QUESTION_CHARS,
  hashJson,
  inlineSafe,
  plainObject,
  realDir,
  sha256Hex,
  type OverrideCategory,
} from "./override-shared.ts"
import { bindingFor, categoryFor, computeTarget } from "./override-targets.ts"
import { isWorker, nonRoot } from "./root.ts"
import { hasSecretLike, q1, type Env } from "./util.ts"

export type { OverrideCategory }

export const OFFER_TTL_MS = 10 * 60_000
export const RECEIPT_TTL_MS = 2 * 60_000

const YES_LABEL = "Approve once"
const NO_LABEL = "No"
const HEADER = "Allow once"

interface OfferData {
  host_cwd_sha: string
  offer_id: string
  kind: "override"
  session: string
  time: number
  expires_at: number
  header: string
  question_sha: string
  options: string[]
  descriptions: string[]
  yes_label: string
  no_label: string
  rule_id: string
  category: OverrideCategory
  host: string
  tool: string
  raw_tool: string
  args_sha: string
  cwd_sha: string
  state_sha: string
}

interface ReceiptData {
  receipt: string
  offer_id: string
  rule: string
  category: OverrideCategory
  host: string
  tool: string
  raw_tool: string
  args_sha: string
  cwd_sha: string
  state_sha: string
  expires_at: number
}

export type RetryReceipt = ReceiptData

export interface RetryPlan {
  rules: Set<string>
  receipts: Map<string, RetryReceipt>
}

export interface QuestionParsers {
  parseClaudeAnswers: (output: string | undefined, rawQs: unknown[], qTexts: string[]) => Map<string, string> | null
  parseOpenCodeAnswers: (output: string | undefined, qTexts: string[]) => Map<string, string> | null
}

export interface OverrideQuestionResult {
  granted: { receipt: string; offer_id: string; rule: string }[]
  overrideQuestion?: boolean
  context?: string
  data?: Record<string, unknown>
}

export interface OfferResult {
  offer_id: string
  messageSuffix: string
}

const isCategory = (x: unknown): x is OverrideCategory =>
  x === "push" || x === "sleep" || x === "poll" || x === "edit" || x === "roundcap"

function parseJsonObj(raw: string | null): any {
  if (!raw) return null
  try {
    const d = JSON.parse(raw)
    return plainObject(d) ? d : null
  } catch {
    return null
  }
}

const hasStrings = (d: any, keys: string[]): boolean => keys.every((k) => typeof d[k] === "string")

function parseOfferData(raw: string | null): OfferData | null {
  const d = parseJsonObj(raw)
  if (!d || d.kind !== "override" || !isCategory(d.category)) return null
  if (
    !hasStrings(d, [
      "offer_id",
      "session",
      "header",
      "question_sha",
      "host_cwd_sha",
      "yes_label",
      "no_label",
      "rule_id",
      "host",
      "tool",
      "raw_tool",
      "args_sha",
      "cwd_sha",
      "state_sha",
    ])
  )
    return null
  if (typeof d.time !== "number" || typeof d.expires_at !== "number") return null
  if (!Array.isArray(d.options) || d.options.some((x: unknown) => typeof x !== "string")) return null
  if (!Array.isArray(d.descriptions) || d.descriptions.length !== d.options.length) return null
  if (d.descriptions.some((x: unknown) => typeof x !== "string")) return null
  return d as OfferData
}

function parseApproved(raw: string | null): ReceiptData | null {
  const d = parseJsonObj(raw)
  if (!d || !isCategory(d.category)) return null
  if (
    !hasStrings(d, [
      "receipt",
      "offer_id",
      "rule_id",
      "host",
      "tool",
      "raw_tool",
      "args_sha",
      "cwd_sha",
      "state_sha",
    ]) ||
    typeof d.expires_at !== "number"
  )
    return null
  return {
    receipt: d.receipt,
    offer_id: d.offer_id,
    rule: d.rule_id,
    category: d.category,
    host: d.host,
    tool: d.tool,
    raw_tool: d.raw_tool,
    args_sha: d.args_sha,
    cwd_sha: d.cwd_sha,
    state_sha: d.state_sha,
    expires_at: d.expires_at,
  }
}

const receiptSpent = (db: Database, receipt: string): boolean =>
  !!q1(
    db,
    "select 1 as x from journal where event = 'override.spend' and json_extract(data_json, '$.receipt') = ? limit 1",
    receipt,
  )
const receiptDrifted = (db: Database, receipt: string): boolean =>
  !!q1(
    db,
    `select 1 as x from journal where event = 'override.denied'
       and json_extract(data_json, '$.receipt') = ? and json_extract(data_json, '$.code') = 'target state drift' limit 1`,
    receipt,
  )
const hasResult = (db: Database, receipt: string): boolean =>
  !!q1(
    db,
    "select 1 as x from journal where event = 'override.result' and json_extract(data_json, '$.receipt') = ? limit 1",
    receipt,
  )
const offerResolved = (db: Database, offerId: string): boolean =>
  !!q1(
    db,
    `select 1 as x from journal
     where event in ('override.approved','override.refused','override.rejected')
       and json_extract(data_json, '$.offer_id') = ? limit 1`,
    offerId,
  )

function noteDenied(env: Env, d: { receipt: string; offer_id: string; rule: string }, code: string): void {
  try {
    append(env.db, {
      session_id: env.ev.session,
      turn: env.turn,
      time: env.ev.time,
      event: "override.denied",
      rule_id: d.rule,
      outcome: "deny",
      reason: `override retry denied: ${code}`,
      data: { receipt: d.receipt, offer_id: d.offer_id, rule_id: d.rule, code },
    })
  } catch {}
}

function journalQuestionDecision(
  env: Env,
  event: "override.refused" | "override.rejected",
  offer: OfferData,
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  try {
    append(env.db, {
      session_id: env.ev.session,
      turn: env.turn,
      time: env.ev.time,
      event,
      rule_id: offer.rule_id,
      outcome: "deny",
      reason,
      data: { offer_id: offer.offer_id, rule_id: offer.rule_id, ...extra },
    })
  } catch {}
}

// Create the harness-authored question offer for an eligible root denial. Never throws.
export function prepareOverrideOffer(env: Env, denial: { ruleId: string | null; message: string }): OfferResult | null {
  try {
    const { db, ev } = env
    if (ev.event !== "tool.before" || !denial.ruleId) return null
    if (nonRoot(db, ev) !== null) return null
    const category = categoryFor(ev, denial.ruleId)
    if (!category) return null
    const binding = bindingFor(ev)
    if (!binding) return null
    const target = computeTarget(db, ev, category, binding, denial.ruleId)
    if (!target) return null
    const blocker = denial.message.trim()
    if (!inlineSafe(blocker, 600) || /[\n\r\t]/.test(blocker)) return null
    const offerId = ulid(ev.time)
    const options = [
      { label: YES_LABEL, description: "Run this exact action one time. All other guards still apply." },
      { label: NO_LABEL, description: "Keep the action denied. Nothing runs." },
    ]
    const question = [
      `One-time override request (ref ${offerId}).`,
      "",
      `Action: ${target.action}`,
      `Target: ${target.target}`,
      `Blocker: ${denial.ruleId}: ${blocker}`,
      `Risk: ${target.risk}`,
      `Use: one use only, for this exact tool call and arguments. The approval expires ${RECEIPT_TTL_MS / 1000} seconds after Yes; this request expires ${OFFER_TTL_MS / 1000} seconds after the denial.`,
    ].join("\n")
    if (question.length > MAX_QUESTION_CHARS || hasSecretLike(question)) return null
    const q: Record<string, unknown> = { header: HEADER, question, options }
    if (ev.tool === "claude") q.multiSelect = false
    const question_sha = sha256Hex(question)
    const data: Record<string, unknown> = {
      offer_id: offerId,
      kind: "override",
      session: ev.session,
      time: ev.time,
      expires_at: ev.time + OFFER_TTL_MS,
      header: HEADER,
      question_sha,
      options: options.map((o) => o.label),
      descriptions: options.map((o) => o.description),
      yes_label: YES_LABEL,
      no_label: NO_LABEL,
      rule_id: denial.ruleId,
      category,
      host: binding.host,
      tool: binding.tool,
      raw_tool: binding.raw_tool,
      args_sha: binding.args_sha,
      host_cwd_sha: binding.host_cwd_sha,
      cwd_sha: binding.cwd_sha,
      state_sha: target.state_sha,
      safe: target.safe,
    }
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "override.offer",
      rule_id: denial.ruleId,
      outcome: "deny",
      reason: "one-time override offered",
      data,
    })
    const toolLabel = ev.tool === "claude" ? "AskUserQuestion" : "question"
    const messageSuffix =
      `\n\nOne-time override: Alex can allow this exact action once. To ask him, call the ${toolLabel} tool with \`questions\` set to exactly this JSON (verbatim, no changes; never answer it yourself):\n` +
      `${JSON.stringify({ questions: [q] })}\n` +
      `After Alex answers Yes, retry this exact tool call once. No other action is approved.`
    return { offer_id: offerId, messageSuffix }
  } catch {
    return null
  }
}

// Find valid, unspent receipts matching this exact root call and target state. Any error returns null.
export function planOverrideRetry(env: Env): RetryPlan | null {
  try {
    const { db, ev } = env
    if (ev.event !== "tool.before" || !ev.session || !ev.callId?.trim() || !ev.rawInput || !ev.rawTool) return null
    if (ev.toolName !== "shell" && ev.toolName !== "edit" && ev.toolName !== "write" && ev.toolName !== "subagent")
      return null
    if (nonRoot(db, ev) !== null) return null
    const rows = db
      .query(
        "select data_json from journal where session_id = ? and event = 'override.approved' order by seq desc limit 50",
      )
      .all(ev.session) as { data_json: string | null }[]
    if (!rows.length) return null
    const binding = bindingFor(ev)
    if (!binding) return null
    const receipts = new Map<string, RetryReceipt>()
    for (const row of rows) {
      const d = parseApproved(row.data_json)
      if (!d) continue
      if (
        d.host !== binding.host ||
        d.tool !== binding.tool ||
        d.raw_tool !== binding.raw_tool ||
        d.args_sha !== binding.args_sha ||
        d.cwd_sha !== binding.cwd_sha
      )
        continue
      const category = categoryFor(ev, d.rule)
      if (!category || category !== d.category) continue
      if (receipts.has(d.rule)) continue
      if (d.expires_at <= ev.time) continue
      if (receiptSpent(db, d.receipt) || receiptDrifted(db, d.receipt)) continue
      const target = computeTarget(db, ev, category, binding, d.rule)
      if (!target || target.state_sha !== d.state_sha) {
        noteDenied(env, d, "target state drift")
        continue
      }
      receipts.set(d.rule, d)
    }
    return receipts.size ? { rules: new Set(receipts.keys()), receipts } : null
  } catch {
    return null
  }
}

// Atomically spend one receipt and write its audit row. Root is checked again here.
export function consumeOverride(env: Env, receipt: RetryReceipt): boolean {
  try {
    const { db, ev } = env
    if (!ev.callId?.trim() || nonRoot(db, ev) !== null) return false
    const callHash = sha256Hex(ev.callId)
    return db
      .transaction(() => {
        if (receiptSpent(db, receipt.receipt) || receiptDrifted(db, receipt.receipt)) return false
        const row = q1<{ data_json: string | null }>(
          db,
          "select data_json from journal where event = 'override.approved' and json_extract(data_json, '$.receipt') = ? limit 1",
          receipt.receipt,
        )
        const d = parseApproved(row?.data_json ?? null)
        if (!d || d.expires_at <= ev.time) return false
        if (
          d.offer_id !== receipt.offer_id ||
          d.rule !== receipt.rule ||
          d.host !== receipt.host ||
          d.tool !== receipt.tool ||
          d.raw_tool !== receipt.raw_tool ||
          d.args_sha !== receipt.args_sha ||
          d.cwd_sha !== receipt.cwd_sha ||
          d.state_sha !== receipt.state_sha
        )
          return false
        append(db, {
          session_id: ev.session,
          turn: env.turn,
          time: ev.time,
          event: "override.spend",
          rule_id: receipt.rule,
          outcome: "allow",
          reason: `one-time override used: ${receipt.receipt}`,
          data: {
            receipt: receipt.receipt,
            offer_id: receipt.offer_id,
            rule_id: receipt.rule,
            category: receipt.category,
            host: receipt.host,
            tool: receipt.tool,
            raw_tool: receipt.raw_tool,
            args_sha: receipt.args_sha,
            cwd_sha: receipt.cwd_sha,
            state_sha: receipt.state_sha,
            call_hash: callHash,
          },
        })
        return true
      })
      .immediate()
  } catch {
    return false
  }
}

// Bind the host's before/after pair, not just the question supplied by the callback.
export function approvalPromptKey(ev: Env["ev"]): string | null {
  if (ev.inferredCwd || !ev.cwd || !isAbsolute(ev.cwd) || !ev.callId?.trim() || !ev.session || !ev.input) return null
  if (ev.rawInput && hashJson(ev.rawInput) !== hashJson(ev.input)) return null
  if (ev.rawTool && ev.rawTool !== (ev.tool === "claude" ? "AskUserQuestion" : "question")) return null
  const hostCwd = realDir(ev.cwd)
  return hostCwd ? hashJson([ev.session, ev.tool, ev.toolName, hostCwd, ev.callId, ev.input]) : null
}

// Match the question tool's real answer to an offer from the same host, in exact host form, and mint one receipt.
export function handleOverrideQuestion(env: Env, parsers: QuestionParsers): OverrideQuestionResult {
  const empty: OverrideQuestionResult = { granted: [] }
  try {
    const { db, ev } = env
    if (ev.tool === "claude" && ev.toolName !== "askuserquestion") return empty
    if (ev.tool === "opencode" && ev.toolName !== "question") return empty
    if (ev.tool !== "claude" && ev.tool !== "opencode") return empty
    if (isWorker(db, ev)) return empty
    const input = plainObject(ev.input) ? ev.input : {}
    if (Object.keys(input).length !== 1 || !Object.hasOwn(input, "questions")) return empty
    const rawQs = Array.isArray(input.questions) ? (input.questions as unknown[]) : null
    if (!rawQs || rawQs.length !== 1) return empty
    const q = rawQs[0]
    if (!plainObject(q)) return empty
    const expectedKeys =
      ev.tool === "claude" ? ["header", "question", "options", "multiSelect"] : ["header", "question", "options"]
    const qKeys = Object.keys(q)
    if (qKeys.length !== expectedKeys.length || qKeys.some((k) => !expectedKeys.includes(k))) return empty
    if (ev.tool === "claude" && q.multiSelect !== false) return empty
    if (typeof q.header !== "string" || typeof q.question !== "string" || !Array.isArray(q.options)) return empty
    const labels: string[] = []
    const descriptions: string[] = []
    for (const o of q.options) {
      if (!plainObject(o)) return empty
      const oKeys = Object.keys(o)
      if (oKeys.length !== 2 || !oKeys.includes("label") || !oKeys.includes("description")) return empty
      if (typeof o.label !== "string" || typeof o.description !== "string") return empty
      labels.push(o.label)
      descriptions.push(o.description)
    }
    const qsha = sha256Hex(q.question)
    const hostCwd = realDir(ev.cwd)
    if (!hostCwd) return empty
    const hostCwdSha = sha256Hex(hostCwd)
    const rows = db
      .query(
        "select data_json from journal where session_id = ? and event = 'override.offer' order by seq desc limit 50",
      )
      .all(ev.session) as { data_json: string | null }[]
    const matches = rows
      .map((r) => parseOfferData(r.data_json))
      .filter(
        (o): o is OfferData =>
          o !== null &&
          o.session === ev.session &&
          o.host_cwd_sha === hostCwdSha &&
          o.host === ev.tool &&
          o.header === q.header &&
          o.question_sha === qsha &&
          o.options.length === labels.length &&
          o.options.every((l, i) => l === labels[i]) &&
          o.descriptions.every((d, i) => d === descriptions[i]),
      )
    if (!matches.length) return empty
    const offer = matches[0]!
    const matched = (extra: Partial<OverrideQuestionResult> = {}): OverrideQuestionResult => ({
      granted: [],
      overrideQuestion: true,
      ...extra,
    })
    if (matches.length > 1) {
      journalQuestionDecision(env, "override.rejected", offer, "ambiguous override offer")
      return matched({ context: "harness: override request was not approved; the action stays denied." })
    }
    const asked = q1<{ event: string; key: string | null }>(
      db,
      `select event, json_extract(data_json, '$.approval_prompt_sha') as key from journal
       where session_id = ? and event in ('question.asked', 'question.answered') order by seq desc limit 1`,
      ev.session,
    )
    if (asked?.event !== "question.asked" || !asked.key || asked.key !== approvalPromptKey(ev)) {
      return matched({ context: "harness: no matching approval prompt; the action stays denied." })
    }
    if (offerResolved(db, offer.offer_id)) {
      return matched({ context: "harness: this override request was already answered; the action stays denied." })
    }
    if (ev.time >= offer.expires_at) {
      journalQuestionDecision(env, "override.rejected", offer, "override offer expired")
      return matched({ context: "harness: override request expired; the action stays denied." })
    }
    if (ev.failed || ev.invalidApproval) {
      journalQuestionDecision(env, "override.rejected", offer, "override question tool failed or was cancelled")
      return matched({ context: "harness: override was not approved; the action stays denied." })
    }
    const qTexts = [q.question]
    const answers =
      ev.tool === "claude"
        ? parsers.parseClaudeAnswers(ev.output, rawQs, qTexts)
        : parsers.parseOpenCodeAnswers(ev.output, qTexts)
    // Claude echoes the full prompt. The ordinary parser compares display
    // fields only; an override must reject any added or changed field too.
    if (!answers || (ev.tool === "claude" && hashJson(JSON.parse(ev.output!).questions) !== hashJson(rawQs))) {
      journalQuestionDecision(env, "override.rejected", offer, "override answer missing, unparsed or cancelled")
      return matched({ context: "harness: override was not approved; the action stays denied." })
    }
    const answer = answers.get(q.question)
    if (
      answer === undefined ||
      ev.answerCopies?.some((other) => other !== answer) ||
      ev.answerTexts?.some((text) => parsers.parseOpenCodeAnswers(text, qTexts)?.get(q.question as string) !== answer)
    ) {
      journalQuestionDecision(env, "override.rejected", offer, "override question unanswered")
      return matched({ context: "harness: override was not approved; the action stays denied." })
    }
    if (answer !== offer.yes_label) {
      journalQuestionDecision(env, "override.refused", offer, "one-time override declined by Alex", {
        known_no: answer === offer.no_label,
      })
      return matched({ context: "harness: override declined; the action stays denied." })
    }
    const receipt = ulid(ev.time)
    const expires_at = ev.time + RECEIPT_TTL_MS
    const approved = db
      .transaction(() => {
        if (offerResolved(db, offer.offer_id)) return null
        append(db, {
          session_id: ev.session,
          turn: env.turn,
          time: ev.time,
          event: "override.approved",
          rule_id: offer.rule_id,
          outcome: "allow",
          reason: "one-time override approved by Alex",
          data: {
            receipt,
            offer_id: offer.offer_id,
            rule_id: offer.rule_id,
            category: offer.category,
            host: offer.host,
            tool: offer.tool,
            raw_tool: offer.raw_tool,
            args_sha: offer.args_sha,
            cwd_sha: offer.cwd_sha,
            state_sha: offer.state_sha,
            expires_at,
            approved_at: ev.time,
          },
        })
        return receipt
      })
      .immediate()
    if (!approved) {
      return matched({ context: "harness: override was not approved; the action stays denied." })
    }
    return {
      granted: [{ receipt, offer_id: offer.offer_id, rule: offer.rule_id }],
      overrideQuestion: true,
      context: `harness: one-time override approved for this exact action (receipt ${receipt}, rule ${offer.rule_id}). Retry the same tool call once within ${RECEIPT_TTL_MS / 1000} s. All other guards still apply.`,
      data: { receipt, offer_id: offer.offer_id, rule: offer.rule_id },
    }
  } catch {
    return empty
  }
}

// Link a tool.after result only when the exact call id matches a spend row. Never stores result text.
export function noteOverrideResult(env: Env): void {
  try {
    const { db, ev } = env
    if (ev.event !== "tool.after" || !ev.callId?.trim() || nonRoot(db, ev) !== null) return
    if (ev.toolName !== "shell" && ev.toolName !== "edit" && ev.toolName !== "write" && ev.toolName !== "subagent")
      return
    const callHash = sha256Hex(ev.callId)
    const binding = bindingFor(ev)
    if (!binding) return
    const failed = !!(ev.failed || ev.overrideFailed)
    const rows = db
      .query(
        `select time, data_json from journal where session_id = ? and event = 'override.spend'
         and json_extract(data_json, '$.call_hash') = ? and json_extract(data_json, '$.host') = ? order by seq desc limit 1`,
      )
      .all(ev.session, callHash, ev.tool) as { time: number; data_json: string | null }[]
    for (const row of rows) {
      if (row.time > ev.time) continue
      let d: any
      try {
        d = JSON.parse(row.data_json ?? "")
      } catch {
        continue
      }
      if (!d || typeof d.receipt !== "string") continue
      if (!d.call_hash || d.call_hash !== callHash) continue
      if (
        d.tool !== binding.tool ||
        d.raw_tool !== binding.raw_tool ||
        d.args_sha !== binding.args_sha ||
        d.cwd_sha !== binding.cwd_sha
      )
        continue
      if (hasResult(db, d.receipt)) continue
      append(db, {
        session_id: ev.session,
        turn: env.turn,
        time: ev.time,
        event: "override.result",
        rule_id: typeof d.rule_id === "string" ? d.rule_id : null,
        outcome: failed ? "deny" : "allow",
        reason: failed ? "overridden action failed" : "overridden action completed",
        output: ev.output,
        data: {
          receipt: d.receipt,
          offer_id: d.offer_id ?? null,
          rule_id: d.rule_id ?? null,
          failed,
          tool: ev.toolName ?? null,
          host: ev.tool,
        },
      })
      return
    }
  } catch {}
}
