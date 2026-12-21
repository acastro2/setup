// Journaled question-tool offers (Claude Code and OpenCode) and direct client->server MCP elicitation (other clients).
import type { Database } from "bun:sqlite"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { grant } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"

export const ELICIT_TIMEOUT_MS = 5 * 60 * 1000

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/g
const UNSAFE_RE = /[\x00-\x1f\x7f\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

export function sanitizeLine(raw: string | null | undefined, maxLen = 300): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.replace(ANSI_RE, "").replace(UNSAFE_RE, " ").replace(/\s+/g, " ").trim()
  if (!cleaned) return undefined
  return Number.isFinite(maxLen) && cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned
}

export type ApprovalActionKind = "merge" | "deploy" | "cleanup" | "review" | "harness" | "other"

export interface ApprovalMeta {
  action_kind?: ApprovalActionKind
  repo?: string | null
  pr?: number | null
  run_id?: number | null
  branch?: string | null
  env?: string | null
}

export function approvalMetaFields(meta?: ApprovalMeta): Record<string, unknown> {
  if (!meta) return {}
  return {
    ...(meta.action_kind ? { action_kind: meta.action_kind } : {}),
    ...(meta.repo ? { repo: meta.repo } : {}),
    ...(meta.pr != null && Number.isFinite(meta.pr) ? { pr: meta.pr } : {}),
    ...(meta.run_id != null && Number.isFinite(meta.run_id) ? { run_id: meta.run_id } : {}),
    ...(meta.branch ? { branch: meta.branch } : {}),
    ...(meta.env ? { env: meta.env } : {}),
  }
}

export type ElicitConfirmResult =
  | { status: "accepted"; message: string }
  | { status: "declined"; reason: string; response: string; message: string }
  | { status: "unsupported" }
  | { status: "failed"; error: string; response?: string; message: string }

export interface OfferOption {
  label: string
  description: string
}

export interface OfferQuestion {
  header: string
  question: string
  options: [OfferOption, OfferOption]
  multiSelect?: false
}

export interface QuestionOfferResponse {
  ok: false
  needs_question: true
  questions: [OfferQuestion]
  message: string
}

const isClaudeClient = (name: string | undefined): boolean => /^claude/i.test(name ?? "")

// Claude Code remote/phone (iOS app) cannot render MCP elicitation forms and hangs until ELICIT_TIMEOUT_MS
// (verified live 2026-12-02). OpenCode shares one MCP process across chats in a folder and broadcasts
// elicitation to all of them (verified live 2026-12-01). Both use their in-chat question tool instead
// (AskUserQuestion in Claude Code, question in OpenCode), carrying the real session id to tool.after.
export const questionToolClient = (name: string | undefined): boolean => /^(opencode|claude)/i.test(name ?? "")

export function createQuestionOffer(
  db: Database,
  o: {
    session: string
    kind: "merge" | "harness"
    target: string
    requestId?: string | null
    header: string
    question: string
    options: [OfferOption, OfferOption]
    multiSelect?: false
    message: string
    meta?: ApprovalMeta
    now?: number
  },
): QuestionOfferResponse {
  const now = o.now ?? Date.now()
  const offerId = ulid(now)
  upsertSession(db, { id: o.session, tool: "unknown" })
  append(db, {
    session_id: o.session,
    event: "grant.offer",
    outcome: "allow",
    data: {
      offer_id: offerId,
      kind: o.kind,
      target: o.target,
      request_id: o.requestId ?? null,
      header: o.header,
      question: o.question,
      options: o.options.map((x) => x.label),
      descriptions: o.options.map((x) => x.description),
      yes_label: o.options[0].label,
      session: o.session,
      time: now,
      ...approvalMetaFields(o.meta),
    },
    time: now,
  })
  const q: OfferQuestion = {
    header: o.header,
    question: o.question,
    options: o.options,
    ...(o.multiSelect === false ? { multiSelect: false } : {}),
  }
  return {
    ok: false,
    needs_question: true,
    questions: [q],
    message: o.message,
  }
}

// Non-Claude/non-OpenCode MCP clients must tick a required confirm field, and only accept + confirm === true counts:
// OpenCode 2.4.3 answered a fieldless form by itself (~50 ms, no form shown, seen live 2026-12-01).
export async function elicitConfirm(
  server: Server | undefined,
  message: string,
  yesLabel: string,
): Promise<ElicitConfirmResult> {
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  const fullMessage = message
  let r: Awaited<ReturnType<Server["elicitInput"]>>
  try {
    r = await server.elicitInput(
      {
        message: fullMessage,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: yesLabel } },
          required: ["confirm"],
        },
      },
      { timeout: ELICIT_TIMEOUT_MS },
    )
  } catch (e) {
    return { status: "failed", error: e instanceof Error ? e.message : String(e), message: fullMessage }
  }

  const confirmed = r?.content != null && typeof r.content === "object" && r.content.confirm === true
  if (r && r.action === "accept" && confirmed) return { status: "accepted", message: fullMessage }
  if (r && (r.action === "decline" || r.action === "cancel" || r.action === "accept")) {
    return { status: "declined", reason: r.action, response: r.action, message: fullMessage }
  }
  return {
    status: "failed",
    error: `unexpected elicitation response (action=${String(r?.action)})`,
    response: String(r?.action),
    message: fullMessage,
  }
}

export type ConfirmPrepared =
  | { status: "ready"; target: string; message: string; requestId?: string | null; meta?: ApprovalMeta }
  | { status: "auto"; message?: string }
  | { status: "invalid"; message: string }

export type ConfirmUseGrantResult =
  { ok: true; message?: string } | { ok: false; retryOffer?: boolean; message?: string }

export interface ConfirmSpec {
  kind: "merge" | "harness"
  action?: string
  requestId?: string | null
  header: string
  yesLabel: string
  yesDescription: string
  noDescription?: string
  toolName: string
  retryArg: string
  /** Check if a grant is already held before asking Alex. */
  checkGrant?: (isQuestionClient: boolean) => string | null
  /** Optional consume/gate step for an already-held token. */
  useGrant?: (tokenId: string) => Promise<ConfirmUseGrantResult> | ConfirmUseGrantResult
  /** Lazily prepare target, prompt message, and structured metadata (or short-circuit with auto/invalid). */
  prepare: () => Promise<ConfirmPrepared> | ConfirmPrepared
  /** Check client elicitation capability before calling prepare() (avoids extra lookups on unsupported clients). */
  checkCapabilityBeforePrepare?: boolean
  /** Mint a single-use channel:"elicit" grant on elicitation accept (default true). */
  mintGrant?: boolean
  /** Journal event name on elicitation decline (default "elicit.declined"). */
  declineEvent?: "elicit.declined" | "command.declined"
  /** Journal event name on elicitation failure (default "elicit.failed"). */
  failEvent?: "elicit.failed" | "command.failed"
  /** Extra fields merged into decline/fail journal rows. */
  extraEventData?: () => Record<string, unknown>
  /** Re-validate target state after elicitation accept, before minting/running. */
  revalidate?: (now: number) => { ok: true } | { ok: false; reason: string; journalFail?: boolean }
  now?: number
}

export type ConfirmOutcome =
  | { status: "held"; tokenId: string; message?: string }
  | { status: "auto"; message?: string }
  | { status: "offer"; response: QuestionOfferResponse }
  | { status: "granted"; tokenId?: string; message: string }
  | { status: "declined"; reason: string; message: string }
  | { status: "unsupported" }
  | { status: "failed"; error: string; message?: string }
  | { status: "invalid"; message: string }

function recordElicitEvent(
  db: Database,
  session: string,
  event: "elicit.declined" | "elicit.failed" | "command.declined" | "command.failed",
  reason: string,
  data: Record<string, unknown>,
): void {
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, { session_id: session, event, outcome: "deny", reason, data })
}

// Unified confirmation/grant state machine:
// holds -> (questionToolClient ? createQuestionOffer : elicitConfirm -> journal declined/failed -> revalidate -> mint single-use elicit grant).
export async function confirmOrOffer(
  server: Server | undefined,
  db: Database,
  session: string,
  spec: ConfirmSpec,
): Promise<ConfirmOutcome> {
  const clientName = server?.getClientVersion()?.name
  const isQuestion = questionToolClient(clientName)

  const heldToken = spec.checkGrant?.(isQuestion) ?? null
  if (heldToken) {
    if (!spec.useGrant) return { status: "held", tokenId: heldToken }
    const used = await spec.useGrant(heldToken)
    if (used.ok) return { status: "held", tokenId: heldToken, message: used.message }
    if (!used.retryOffer) return { status: "invalid", message: used.message ?? "Refused." }
  }

  if (isQuestion) {
    const prep = await spec.prepare()
    if (prep.status === "auto") return { status: "auto", message: prep.message }
    if (prep.status === "invalid") return { status: "invalid", message: prep.message }
    const claude = isClaudeClient(clientName)
    const toolLabel = claude ? "AskUserQuestion" : "the question tool"
    const response = createQuestionOffer(db, {
      session,
      kind: spec.kind,
      target: prep.target,
      requestId: prep.requestId !== undefined ? prep.requestId : (spec.requestId ?? null),
      header: spec.header,
      question: prep.message,
      options: [
        { label: spec.yesLabel, description: spec.yesDescription },
        { label: "No", description: spec.noDescription ?? "Nothing runs." },
      ],
      ...(claude ? { multiSelect: false as const } : {}),
      message: `Pass \`questions\` verbatim to ${toolLabel}, then call ${spec.toolName} again with the same ${spec.retryArg}.`,
      meta: prep.meta,
      now: spec.now,
    })
    return { status: "offer", response }
  }

  if (spec.checkCapabilityBeforePrepare && (!server || !server.getClientCapabilities()?.elicitation?.form)) {
    return { status: "unsupported" }
  }

  const prep = await spec.prepare()
  if (prep.status === "auto") return { status: "auto", message: prep.message }
  if (prep.status === "invalid") return { status: "invalid", message: prep.message }

  const res = await elicitConfirm(server, prep.message, spec.yesLabel)
  if (res.status === "unsupported") return { status: "unsupported" }

  const failEvent = spec.failEvent ?? "elicit.failed"
  const declineEvent = spec.declineEvent ?? "elicit.declined"
  const buildEventData = (extra: Record<string, unknown>, isCommandEvent: boolean): Record<string, unknown> => ({
    ...(!isCommandEvent && spec.action ? { action: spec.action } : {}),
    ...(!isCommandEvent ? { target: prep.target } : {}),
    ...(spec.extraEventData?.() ?? {}),
    ...extra,
  })

  if (res.status === "failed") {
    recordElicitEvent(
      db,
      session,
      failEvent,
      res.error,
      buildEventData(
        { ...(res.response ? { response: res.response } : {}), message: res.message },
        failEvent === "command.failed",
      ),
    )
    return { status: "failed", error: res.error, message: res.message }
  }
  if (res.status === "declined") {
    recordElicitEvent(
      db,
      session,
      declineEvent,
      res.reason,
      buildEventData({ response: res.response, message: res.message }, declineEvent === "command.declined"),
    )
    return { status: "declined", reason: res.reason, message: res.message }
  }

  const gNow = Date.now()
  if (spec.revalidate) {
    const check = spec.revalidate(gNow)
    if (!check.ok) {
      if (check.journalFail) {
        recordElicitEvent(
          db,
          session,
          failEvent,
          check.reason,
          buildEventData({ message: res.message }, failEvent === "command.failed"),
        )
      }
      return { status: "invalid", message: check.reason }
    }
  }

  if (spec.mintGrant === false) {
    return { status: "granted", message: res.message }
  }

  const requestId = prep.requestId !== undefined ? prep.requestId : spec.requestId
  const cmd = grant(
    db,
    { channel: "elicit", session, isRootSession: true, text: res.message, now: gNow },
    res.message,
    gNow,
    {
      kind: spec.kind,
      ...(requestId ? { requestId } : {}),
      target: prep.target,
      message: res.message,
    },
  )
  if (cmd.kind === "grant") return { status: "granted", tokenId: cmd.tokenId, message: res.message }
  const error = "grant was not recorded"
  recordElicitEvent(
    db,
    session,
    failEvent,
    error,
    buildEventData({ message: res.message }, failEvent === "command.failed"),
  )
  return { status: "failed", error, message: res.message }
}
