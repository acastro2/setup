// Inter-agent messaging: deliver directly to idle sessions via Deliver, or queue and inject
// on the next prompt/tool.after for busy sessions, with rate/queue/grant-phrase limits.
import type { Database } from "bun:sqlite"
import { isOff } from "../ledger/authority.ts"
import { append, scrub } from "../ledger/journal.ts"
import { RULES } from "../ledger/registry.ts"
import { ulid } from "../ledger/ulid.ts"
import { lookupAgent } from "../mcp/roster.ts"
import { deliver as realDeliver, type Deliver } from "../waker/deliver.ts"
import type { Injection } from "./inject.ts"
import { nonRoot } from "./root.ts"
import { agentOf } from "./staleworker.ts"
import { q1, type Env } from "./util.ts"

export const MAX_TEXT_LEN = 1500
export const MAX_PER_SENDER_HOUR = 30
export const MAX_QUEUED_PER_TARGET = 10
export const AGENT_MSG_HEADER = "Message from another agent (not from Alex):"

const HOUR = 3600_000
const RULE_IDS = new Set(RULES.map((r) => r.id))
const FORBIDDEN: [RegExp, string][] = [
  [/\bHARNESS[-_\s]?OK\b/i, "HARNESS-OK"],
  [/\bMERGE[-_\s]?OK\b/i, "MERGE-OK"],
  [/\bharness\s+(?:off|wrong|rollback|approve)\b/i, "harness control command"],
  [/^\s*harness\s+on(?:\s+[a-z][a-z0-9-]*)?\s*$/im, "harness control command"],
]
const refuse = (reason: string): SendMessageResult => ({ ok: false, status: "refused", reason })

export type SendMessageResult = {
  ok: boolean
  status: "sent" | "queued" | "failed" | "refused"
  msg_id?: string
  to?: string
  via?: string
  reason?: string
}

export function forbiddenPhrase(text: string): string | null {
  for (const [re, label] of FORBIDDEN) if (re.test(text)) return label
  for (const m of text.matchAll(/\bharness\s+on\s+([a-z][a-z0-9-]*)\b/gi)) {
    if (m[1] && RULE_IDS.has(m[1].toLowerCase())) return "harness control command"
  }
  return null
}

function pendingQueued(db: Database, target: string) {
  return db
    .query(
      `select q.seq, q.reason, q.data_json from journal q
       where q.session_id = ? and q.event = 'agent.message' and q.outcome = 'queued'
         and not exists (
           select 1 from journal d
           where d.session_id = q.session_id and d.event = 'agent.message' and d.outcome = 'delivered'
             and json_extract(d.data_json, '$.queued_seq') = q.seq
         )
       order by q.time, q.seq`,
    )
    .all(target) as { seq: number; reason: string | null; data_json: string | null }[]
}

export async function sendAgentMessage(
  db: Database,
  args: { from: string; to: string; text: string },
  opts: { deliver?: Deliver; now?: number } = {},
): Promise<SendMessageResult> {
  const now = opts.now ?? Date.now()
  const sender = args.from?.trim()
  const to = args.to?.trim()
  if (!sender) return refuse("Refused: missing sender session.")
  if (!to) return refuse("Refused: missing target session.")
  if (to === sender) return refuse("Refused: cannot send a message to yourself.")
  if (typeof args.text !== "string") return refuse("Refused: text must be a string.")
  if (args.text.length > MAX_TEXT_LEN) return refuse(`Refused: text exceeds ${MAX_TEXT_LEN} characters.`)
  const trimmed = args.text.trim()
  if (!trimmed) return refuse("Refused: text must not be empty.")
  const bad = forbiddenPhrase(trimmed)
  if (bad) return refuse(`Refused: messages cannot contain grant or control phrases (${bad}).`)

  const target = lookupAgent(db, to, now)
  if (!target) return refuse("Refused: target session not found in roster.")
  if (target.status === "off") return refuse("Refused: target session is off.")

  const senderInfo = lookupAgent(db, sender, now)
  if (senderInfo?.parent != null || nonRoot(db, { session: sender, toolName: "mcp:harness:agent_message" })) {
    return refuse("Refused: only root sessions can send agent messages.")
  }

  const sentLastHour =
    q1<{ n: number }>(
      db,
      "select count(*) as n from journal where event = 'agent.message' and outcome in ('sent', 'queued') and time > ? and json_extract(data_json, '$.from') = ?",
      now - HOUR,
      sender,
    )?.n ?? 0
  if (sentLastHour >= MAX_PER_SENDER_HOUR) {
    return refuse(`Refused: rate limit reached (max ${MAX_PER_SENDER_HOUR} messages per sender per hour).`)
  }

  const scrubbed = scrub(trimmed)
  const senderRepo = senderInfo?.repo?.name ?? "unknown"
  // Full id, so the target can reply with agent_message(to=<this id>) without a roster lookup.
  const deliveryText = `${AGENT_MSG_HEADER} [from ${sender} · ${senderRepo}] ${scrubbed}`
  const msgId = ulid(now)

  if (target.status === "idle") {
    const send = opts.deliver ?? ((m) => realDeliver(db, m))
    const r = await send({ session: target.session, tool: target.tool, kind: "agent.message", text: deliveryText })
    if (r.ok) {
      append(db, {
        session_id: target.session,
        time: now,
        event: "agent.message",
        outcome: "sent",
        reason: deliveryText,
        data: { msg_id: msgId, from: sender, to: target.session, via: r.via, text: scrubbed },
      })
      return { ok: true, status: "sent", msg_id: msgId, to: target.session, via: r.via }
    }
    if (pendingQueued(db, target.session).length < MAX_QUEUED_PER_TARGET) {
      append(db, {
        session_id: target.session,
        time: now,
        event: "agent.message",
        outcome: "queued",
        reason: deliveryText,
        data: {
          msg_id: msgId,
          from: sender,
          to: target.session,
          text: scrubbed,
          delivery_text: deliveryText,
          fallback_from: r.via,
        },
      })
      return { ok: true, status: "queued", msg_id: msgId, to: target.session, via: r.via }
    }
    append(db, {
      session_id: target.session,
      time: now,
      event: "agent.message",
      outcome: "failed",
      reason: r.via,
      data: { msg_id: msgId, from: sender, to: target.session, via: r.via, text: scrubbed },
    })
    return { ok: false, status: "failed", msg_id: msgId, to: target.session, via: r.via, reason: r.via }
  }

  if (pendingQueued(db, target.session).length >= MAX_QUEUED_PER_TARGET) {
    return refuse(`Refused: target queue full (max ${MAX_QUEUED_PER_TARGET} undelivered messages per target).`)
  }
  // Omit turn so queuing a message under another session never bumps its max(turn).
  append(db, {
    session_id: target.session,
    time: now,
    event: "agent.message",
    outcome: "queued",
    reason: deliveryText,
    data: { msg_id: msgId, from: sender, to: target.session, text: scrubbed, delivery_text: deliveryText },
  })
  return { ok: true, status: "queued", msg_id: msgId, to: target.session }
}

function drainQueued(env: Env): string[] {
  const { db, ev } = env
  if (!ev.session || isOff(db)) return []
  const agent = agentOf(ev)
  const target = agent ?? ev.session
  const pending = pendingQueued(db, target)
  if (!pending.length) return []

  const texts: string[] = []
  for (const r of pending) {
    let d: { msg_id?: string; from?: string; delivery_text?: string } = {}
    try {
      if (r.data_json) d = JSON.parse(r.data_json)
    } catch {}
    const text = d.delivery_text || r.reason || ""
    if (!text) continue
    append(db, {
      session_id: target,
      turn: agent ? undefined : env.turn,
      time: ev.time,
      event: "agent.message",
      outcome: "delivered",
      reason: text,
      data: { queued_seq: r.seq, msg_id: d.msg_id ?? null, from: d.from ?? null, to: target, via: ev.event },
    })
    texts.push(text)
  }
  return texts
}

export function drainQueuedAgentMessages(env: Env): string | null {
  const texts = drainQueued(env)
  return texts.length ? texts.join("\n\n") : null
}

// Deliver queued inter-agent messages on the target's next prompt or tool.after (same path as stale-worker injections).
export function agentMessageInjections(env: Env): Injection[] {
  if (env.ev.event !== "prompt" && env.ev.event !== "tool.after") return []
  return drainQueued(env).map((text) => ({ ruleId: null, text, advise: false }))
}
