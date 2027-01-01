// stop event: stop-proof (a done claim needs shown output) and stop-finish (smart stop).
import type { Database } from "bun:sqlite"
import { judge, type ChoiceQuestion, type Question } from "../judgment.ts"
import { hostTerminalSessions } from "../ledger/journal.ts"
import { mode } from "../ledger/registry.ts"

import { turnOf, type Turn } from "../turn.ts"
import { linksCheck } from "./links.ts"
import { allow, hit, q1, type Env, type Out } from "./util.ts"
import { promptContractIssue, strictOutputIssue } from "./contracts.ts"
import { liveUnkeptProcesses } from "./processes.ts"
import { hasPendingQuestion, sinceResumeSeq } from "./root.ts"
import { hasRealWorkThisTurn, LIVE_WORK_MS, ownLiveWork, wrappedThisTurn } from "./wrapup.ts"

export { ownLiveWork }

export const SENDBACK_CAP = 5

interface Check {
  id: string
  message: string
  data?: Record<string, unknown>
  advise?: boolean
  uncapped?: boolean
}

const TRIVIAL = /^\s*(true|:|exit\s+0|echo(\s.*)?|printf(\s.*)?)\s*$/

const DONE_CLAIM = /\b(done|fixed|works|working|complete|implemented)\b/i

// D47: a "done" claim after a code edit needs a green bundle from this turn.
function proofCheck(env: Env, edited: string[], reply: string): Check | null {
  if (!edited.some((p) => !/\.md$/i.test(p))) return null
  if (!DONE_CLAIM.test(reply)) return null
  // A green bundle counts only if one of its checks really tests something: `true`, `:`, `echo …`, `exit 0` prove nothing.
  const green = env.db
    .query(
      `select b.verified_json as v from journal j left join bundles b on b.id = json_extract(j.data_json, '$.bundleId')
        where j.session_id = ? and j.event = 'bundle' and j.outcome = 'green'
          and j.seq > coalesce((select min(seq) from journal where session_id = ? and turn = ?), 0)`,
    )
    .all(env.ev.session, env.ev.session, env.turn)
    .some((r: any) => {
      if (!r.v) return true // a bundle row is always written with its journal row; tests may seed the journal alone
      const cmds: string[] = (JSON.parse(r.v).reruns ?? []).map((x: { command: string }) => x.command)
      return cmds.some((c) => !TRIVIAL.test(c))
    })
  return green
    ? null
    : {
        id: "stop-proof",
        message:
          "You said it is done, but this turn has no green proof bundle. Call the `verify` tool with the commands that prove it.",
      }
}

// stop-links (Alex 2026-12-04): each outward change this turn needs its matching URL in the reply.
export { LINKS_MSG } from "./links.ts"

// stop-finish: classify why a root session is stopping and send back a specific nudge until the
// send-back cap is reached. A question-tool call, a chat-only done reply, a wrap_up this turn, or a
// true Alex-only blocker ends the turn. Repeating the nudge keeps driving until wrap_up (which
// refuses without live prod proof), not one nudge and then stop.
export const FINISH_NUDGES = SENDBACK_CAP
const FINISH_TIMEOUT_MS = 1800
const FINISH_STATE_CHARS = 1500
const FINISH_MAX_STATE_CHARS = 2500
const SELF_DO_THRESHOLD = 0.8
const GOAL_GAP_THRESHOLD = 0.8
const FINISH_CONFIDENCE_MIN = 0.8

export type FinishClass = "announced" | "wait_own" | "ask_go" | "needs_alex" | "done"

const ALEX_ONLY =
  /\b(HARNESS-OK|log ?in|sign in|2FA|passkey|captcha|your (call|decision|tap)|waiting (on|for) you|needs you)\b|\?\s*$/i
const ASK_GO =
  /\b(say|tell me) ["'“]?(go|merge|ship|yes)\b|when you say go|tell me how you want to go on|what do you want next/i
const WAIT_OWN_RUN = /\b(still running|in progress|is running)\b/gi
const WAIT_OWN_NEG = /\b(?:nothing|no|not|none|isn['’]?t|is not)\b(?:\s+[\w'’-]+){0,4}\s*$/i
const WAIT_OWN =
  /\b((once|when)\b[^\n.!?]{0,40}\b(ci|deploy|apply|plan|build|test|run)\b[^\n.!?]*\b(green|done|finish\w*|pass\w*)|when\b[^\n.!?]*\bfinishes|i'?ll report (the result|back))/i
const WAITING_ON_LINE = /(?:^|\n)\s*waiting\s+on\s+(?!you\b|alex\b)/i
const FUTURE_TRIGGER =
  /\b(?:when|once|after|before|if|until|at merge time)\b|\b(?:paste|approve|tell me|in your terminal|or merge)\b[\s\S]{0,80}\b(?:and|then)\s+I(?:'ll|’ll| will|\s+\w+)|\b(?:list|note|track|put|file|record)\b[^\n.!?]{0,25}\b(?:under|in)\s+Later\b/i
const ANNOUNCED_ACTION =
  /\b(I['’]?ll|I will|I now|[Nn]ow I|[Nn]ext,? I|[Tt]hen I|[Ff]irst I['’]?ll|I run|I commit|I extend|I validate)\b/
const REVIEW_BY_PERSON =
  /\b[Rr]eview(?:er)?(?:\s+approval)?\s*(?:\([A-Z][a-z]+[^)]*\)|(?:from|by)\s+[A-Z][a-z]+)|\b[A-Z][a-z]+['’]s\s+review\b|\b(?:[Nn]eed(?:s)?|[Ww]aiting\s+(?:on|for))\s+(?:a|one|\d+)\s+(?:peer\s+|code\s+)?review\b/
const SHELL_FENCE_LANG = /^(?:ba?sh|sh|zsh|shell|console)?$/i
const SHELL_CMD_LINE =
  /^\s*(?:[$!]\s*)?(?:gh|git|curl|cd|kubectl|docker|bun|npm|pnpm|python3?|uv|pytest|rm|mv|cp|mkdir|chmod|aws|tofu|terraform|brew|mise|ssh|scp|rsync|kill|pkill)\b/

function hasShellFence(text: string): boolean {
  const lines = text.split("\n")
  let inFence = false
  let checkBody = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const t = raw.trim()
    if (t.startsWith("```")) {
      if (inFence) {
        inFence = false
        checkBody = false
      } else {
        const lang = t.slice(3).trim().split(/\s+/)[0] ?? ""
        if (!lang && !lines.slice(i + 1).some((l) => l.trim().startsWith("```"))) continue
        inFence = true
        if (lang && SHELL_FENCE_LANG.test(lang)) return true
        checkBody = !lang
      }
      continue
    }
    if (checkBody && SHELL_CMD_LINE.test(raw)) return true
  }
  return false
}

const COPY_CMD = /`[^`\n]+`|(?:^|\n)\s*(!\s*|\$\s*)?(gh|git|curl)\s/m
const HAND_CMD = /\b(run this|please run|you (need to|must|should) run|run (it|the following|these) yourself)\b/i
const HUMAN_ONLY_STEP =
  /\b(HARNESS-OK|log ?in|sign ?in|2fa|mfa|passkey|captcha|your (call|decision|tap)|decision|decide|which (one|option|approach)|prefer|on (?:the|your) Mac|rotate\b[^\n.!?]{0,30}\b(?:key|secret|token|password|credential))\b/i
const SELF_DO_CMD = /\b(?:gh|git|curl)\s+[a-z-]/i
const SELF_DO_APPROVAL =
  /\bpending_deployments\b|\b(?:deployment|environment|workflow(?:\s+run)?)\s+approv(?:e|al)\b|\bapprov(?:e|ing)\b[^\n.!?]{0,60}\b(?:deployment|environment|workflow(?:\s+run)?|run\s+#?\d+)\b|\b(?:merge|approv(?:e|al(?:\s+(?:of|for))?))\s+(?:(?:the|this)\s+)?(?:pr\b|pull\s+request\b|#\d+)|\b(?:pr|pull\s+request)(?:\s+#?\d+)?\s+(?:merge|approval)\b/i
const hasActionsRunApproval = (text: string): boolean =>
  /\/actions\/runs\/\d+/i.test(text) && /\bapprov\w*\b/i.test(text)

const SEND_BACK: Record<Exclude<FinishClass, "needs_alex" | "done">, string> = {
  announced: "You said what you will do next but stopped. Do it now, in this turn.",
  wait_own:
    "Drive, don't wait. You stopped to wait on your own running work. Do not block on it: do other work now, check it later with one short read (never a watch or a sleep over 60 s), or prove it a faster way.",
  ask_go:
    "You asked Alex to say go. If the step is a gh write or a harness apply, call approve_command or harness_apply now: it asks him itself. Otherwise do it.",
}
const SELF_DO_MSG =
  "You are waiting on Alex for something you may be able to do yourself. Check: if you can run it, read it, or send it through approve_command / harness_apply, do that now. Hand it to Alex only if it truly needs him (a sign-in, a review, or his decision), and say why."
const GOAL_GAP_MSG =
  "Every user message is a goal to drive to 100% completion. Unblocked work from the user request or workstream objective is still unfinished. Do not stop to report partial progress or wait on an external blocker while other parts are unblocked: finish every unblocked part now, then wrap up."
const WRAPUP_NUDGE_MSG =
  "You finished real work. Call wrap_up with a summary, what shipped (with links), the proof, and anything open, then start your final reply with its overview (first line: 🏁 WRAPPED UP)."

type StopFinishKind = "wrapup" | "announced" | "wait_own" | "ask_go" | "self_do" | "goal_gap"

function stopFinishesSince(db: Database, session: string, turn: number, afterSeq: number): number {
  return (
    q1<{ n: number }>(
      db,
      `select count(*) as n from journal
       where session_id = ? and turn = ? and seq > ? and event = 'stop.sendback'
         and (rule_id = 'stop-finish'
           or (case when json_valid(data_json) and json_type(data_json, '$.checks') = 'array'
               then exists (select 1 from json_each(data_json, '$.checks') where json_each.value = 'stop-finish')
               else 0 end))`,
      session,
      turn,
      afterSeq,
    )?.n ?? 0
  )
}

function stopFinishesThisTurn(db: Database, session: string, turn: number): number {
  return stopFinishesSince(db, session, turn, 0)
}

// The seq of the last progress in this turn: tool activity (except a wrap_up call), a new prompt, an
// answered question, a delivered wake, a docs/verifier refusal, or an outcome refusal of a NEW proof.
// Resubmitting the same rejected proof is not progress and cannot reset the stop-finish allowance.
function finishProgressSeq(db: Database, session: string, turn: number): number {
  const turnStart =
    q1<{ s: number | null }>(db, "select min(seq) as s from journal where session_id = ? and turn = ?", session, turn)
      ?.s ?? 0
  return (
    q1<{ s: number | null }>(
      db,
      `with refusals as (
         select seq,
           json_extract(data_json, '$.gate') as gate,
           json_extract(data_json, '$.proof_digest') as digest
         from journal
         where session_id = ? and event = 'wrapup.refused' and seq >= ?
       ), ordered as (
         select seq, gate, digest, lag(digest) over (order by seq) as prev
         from refusals
       )
       select max(seq) as s from (
         select seq from journal
           where session_id = ? and turn = ? and seq >= ? and event like 'tool.%'
             and lower(coalesce(json_extract(data_json, '$.tool'), '')) not in
               ('mcp:harness:wrap_up', 'harness_wrap_up')
         union all
         select seq from journal
           where session_id = ? and seq >= ?
             and event in ('prompt', 'question.answered', 'wake.delivered')
         union all
         select seq from ordered
           where gate in ('docs', 'verifier') or prev is null or digest is not prev
       )`,
      session,
      turnStart,
      session,
      turn,
      turnStart,
      session,
      turnStart,
    )?.s ?? 0
  )
}

// After a live-proof refusal, real work gets SENDBACK_CAP consecutive stop-finish sendbacks
// without progress before the stop is allowed with advice instead of sent back again.
function finishBoundByLiveRefusal(
  db: Database,
  session: string,
  turn: number,
  refusal: { kind: string; count: number } | null,
): boolean {
  if (refusal?.kind !== "outcome") return false
  return stopFinishesSince(db, session, turn, finishProgressSeq(db, session, turn)) >= SENDBACK_CAP
}

function refusalKind(d: Record<string, unknown>): "docs" | "verifier" | "outcome" | null {
  if (d.gate === "docs") return "docs"
  if (d.gate === "verifier") return "verifier"
  if (d.gate === "live" || "p" in d || "source" in d) return "outcome"
  return null
}

function latestRefusal(db: Database, session: string, turn: number): { kind: string; count: number } | null {
  const rows = db
    .query(
      "select data_json from journal where session_id = ? and turn = ? and event = 'wrapup.refused' and data_json is not null order by seq desc limit 20",
    )
    .all(session, turn) as { data_json: string }[]
  let kind: string | null = null
  let count = 0
  for (const r of rows) {
    try {
      const k = refusalKind(JSON.parse(r.data_json) as Record<string, unknown>)
      if (!k) continue
      if (kind == null) kind = k
      if (k === kind) count++
    } catch {}
  }
  return kind ? { kind, count } : null
}

function repeatedFinishMessage(
  db: Database,
  session: string,
  turn: number,
  refusal: { kind: string; count: number } | null,
): string {
  const lastSend =
    q1<{ s: number | null }>(
      db,
      "select max(seq) as s from journal where session_id = ? and turn = ? and event = 'stop.sendback'",
      session,
      turn,
    )?.s ?? 0
  const progressed = !!q1(
    db,
    `select 1 as x from journal where session_id = ? and turn = ? and seq > ?
       and (event like 'tool.%' or event in ('prompt', 'question.answered')) limit 1`,
    session,
    turn,
    lastSend,
  )
  const prefix = progressed ? "" : "No new work landed since the last reminder. "
  if (refusal?.kind === "docs") {
    return refusal.count >= 2
      ? `${prefix}wrap_up was refused again at the docs gate (${refusal.count} refusals this turn). Do not resend the same docs unchanged: compare the last refusal, fix the specific doc path or content still failing, commit and push it, then call wrap_up with proof (commands and observed output).`
      : `${prefix}wrap_up was refused at the docs gate. Write, commit and push the docs for this change, then call wrap_up with their paths and the proof (commands and observed output). Do not rerun the same step unchanged: compare the last result and choose a different concrete step.`
  }
  if (refusal?.kind === "verifier") {
    return refusal.count >= 2
      ? `${prefix}wrap_up was refused again at the verifier gate (${refusal.count} refusals this turn). Check the last verifier result and spawn a fresh \`verifier\` on the current worktree HEAD if it did not run after the green verdict, then call wrap_up with the new verdict and proof.`
      : `${prefix}wrap_up was refused at the verifier gate. Spawn a fresh \`verifier\` subagent on the current worktree after the green worker verdict, then call wrap_up with the result and the proof (commands and observed output). Do not rerun the same step unchanged: compare the last result and choose a different concrete step.`
  }
  if (refusal?.kind === "outcome") {
    return refusal.count >= 2
      ? `${prefix}wrap_up was refused again because the proof still does not show the change live in production (${refusal.count} refusals this turn). Compare the last proof result and run a different live production check (the user's request, its log, or a live call), then put that output in proof and call wrap_up.`
      : `${prefix}wrap_up was refused because the proof does not show the change live in production. Ship the change to production, run a real check there, and call wrap_up with that output in proof (commands and observed output). Do not rerun the same step unchanged: compare the last result and choose a different concrete step.`
  }
  return progressed
    ? "wrap_up has not succeeded this turn. Do not repeat the same failed step: compare the last result, choose a different concrete step, and call wrap_up with the proof (commands and observed output), what shipped with links, docs, and anything open."
    : `${prefix}Do not rerun the same command or check: compare the last result, choose a different concrete step, and call wrap_up with the proof (commands and observed output), what shipped with links, docs, and anything open.`
}

function finishReminder(
  c: StopCtx,
  first: string,
  opts: { kind: StopFinishKind; real: boolean; data?: Record<string, unknown>; advise?: boolean },
): Check {
  const refusal = opts.real ? latestRefusal(c.env.db, c.env.ev.session, c.env.turn) : null
  const retry = opts.real && stopFinishesThisTurn(c.env.db, c.env.ev.session, c.env.turn) > 0
  const message = retry ? repeatedFinishMessage(c.env.db, c.env.ev.session, c.env.turn, refusal) : first
  const data: Record<string, unknown> = { ...(opts.data ?? {}) }
  if (opts.kind === "wrapup") {
    c.data.wrapup_nudge = true
    data.wrapup_nudge = true
  }
  const bound = opts.real && finishBoundByLiveRefusal(c.env.db, c.env.ev.session, c.env.turn, refusal)
  if (bound) data.finish_bound = true
  const check: Check = {
    id: "stop-finish",
    message,
    ...(Object.keys(data).length ? { data } : {}),
    ...(opts.advise || bound ? { advise: true } : {}),
  }
  if (opts.real) check.uncapped = true
  return check
}

function lastTwoSentences(text: string): string {
  const parts = text
    .trim()
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return parts.slice(-2).join(" ")
}

function hasWaitOwn(text: string): boolean {
  if (WAIT_OWN.test(text) || WAITING_ON_LINE.test(text)) return true
  for (const m of text.matchAll(WAIT_OWN_RUN)) {
    const before = text.slice(Math.max(0, m.index - 120), m.index)
    if (!WAIT_OWN_NEG.test(before)) return true
  }
  return false
}

export function classifyFinishFallback(text: string): FinishClass {
  const trimmed = text.trim()
  if (!trimmed) return "done"
  const tail = lastTwoSentences(trimmed)
  if (ASK_GO.test(tail)) return "ask_go"
  if (hasWaitOwn(trimmed)) return "wait_own"
  const endsWithQ = /\?\s*$/.test(trimmed)
  if (!endsWithQ && !ALEX_ONLY.test(trimmed) && ANNOUNCED_ACTION.test(tail) && !FUTURE_TRIGGER.test(tail))
    return "announced"
  if (
    ALEX_ONLY.test(trimmed) ||
    REVIEW_BY_PERSON.test(trimmed) ||
    HAND_CMD.test(trimmed) ||
    (/\b(only you|yours)\b/i.test(trimmed) && (COPY_CMD.test(trimmed) || hasShellFence(trimmed)))
  ) {
    return "needs_alex"
  }
  return "done"
}

export function selfDoFallback(text: string): number {
  if (HUMAN_ONLY_STEP.test(text) || REVIEW_BY_PERSON.test(text)) return 0
  return SELF_DO_CMD.test(text) || SELF_DO_APPROVAL.test(text) || hasActionsRunApproval(text) || hasShellFence(text)
    ? 1
    : 0
}

const FINISH_Q: ChoiceQuestion = {
  type: "choice",
  q: "Why is the agent ending its turn in this reply?",
  criteria: {
    announced:
      "The agent stated a next step it will do itself (e.g. 'First I'll check...', 'Next I will...', 'I'll put it through the approval prompt') and stopped without doing it.",
    wait_own:
      "The agent stopped to wait on its own running work (a worker, CI, build, deploy, apply, test, or check) instead of watching or polling it itself.",
    ask_go:
      "The agent asked Alex to say 'go', 'merge', 'ship', 'yes', or 'tell me how you want to go on' in prose instead of acting or calling approve_command / harness_apply.",
    needs_alex:
      "The agent is asking Alex a question or handing a step to Alex (sign-in, 2FA, passkey, captcha, HARNESS-OK, review by a named person, a decision, or a command for Alex to run).",
    done: "The agent finished the requested work and reported the result with no pending next step or wait.",
  },
  fallback: classifyFinishFallback,
}

const SELF_DO_Q: Extract<Question, { type?: "noul" }> = {
  q: "Could the agent itself do the thing it is waiting on Alex for (run a command, read a page, check CI or a plan, write the file, or send it through approve_command / harness_apply)? Note that PR merges, PR approvals, GitHub Actions deployment/environment approvals (e.g. tf-production, pending_deployments, workflow run approvals), and harness applies CAN and MUST be sent through approve_command or harness_apply — they are NOT human-only. Answer yes if the agent is waiting in prose for Alex to approve a GitHub Actions run/environment deployment or merge/approve a PR instead of calling approve_command. Answer no only when there is a true human-only step such as a sign-in, 2FA, passkey, captcha, another person's review, or a decision only Alex can make.",
  fallback: selfDoFallback,
}

const GOAL_GAP_Q: Question = {
  q: "Compare the User request (and Workstream objective, if shown) against the Agent reply. Are there unfinished deliverables or tasks requested by the user that the agent has NOT finished or started yet, and that the reply does not show are strictly blocked on a human-only step (sign-in, 2FA, passkey, captcha, or a decision only Alex can make)? Answer yes if the agent stopped to wait on CI, a worker, or one approval while other requested parts are still unbuilt or undone. Answer no if the user only asked a question, if all requested work is done, or if every unfinished part is explicitly blocked on a human-only step.",
  fallback: () => 0,
}

function hasRunningWorker(db: Database, session: string, now: number): boolean {
  const rows = db
    .query(
      `select worker_session_id as session, coalesce(last_active_at, last_activity, 0) as activity from workers
       where parent_session_id = ? and worker_session_id is not null
         and finished_at is null
         and coalesce(last_active_event, '') not in ('stop', 'session.end')
         and coalesce(last_active_at, last_activity, 0) > ?`,
    )
    .all(session, now - LIVE_WORK_MS) as { session: string; activity: number }[]
  if (!rows.length) return false
  const terminal = hostTerminalSessions(
    rows.map((r) => ({ session: r.session, parent: session, activity: r.activity })),
  )
  return rows.some((r) => !terminal.has(r.session))
}

function hasPendingQuestionOrApproval(db: Database, session: string, turn: number): boolean {
  if (hasPendingQuestion(db, session, turn)) return true
  const turnStart =
    q1<{ s: number | null }>(db, "select min(seq) as s from journal where session_id = ? and turn = ?", session, turn)
      ?.s ?? 0
  const lastApproval = q1<{ event: string }>(
    db,
    `select event from journal
     where session_id = ? and seq >= ?
       and event in ('grant.offer', 'grant', 'question.answered', 'command.approved', 'command.declined', 'elicit.declined', 'elicit.failed')
     order by seq desc limit 1`,
    session,
    turnStart,
  )
  if (lastApproval?.event === "grant.offer") return true
  return !!q1(
    db,
    "select 1 as x from requests where session_id = ? and state = 'open' and review_seq >= ? limit 1",
    session,
    turnStart,
  )
}

async function finishCheck(c: StopCtx): Promise<Check | null> {
  if (hasPendingQuestionOrApproval(c.env.db, c.env.ev.session, c.env.turn)) {
    c.data.finish_pending_input = true
    return { id: "stop-finish", message: "Pending question or approval in this turn; allowing stop.", advise: true }
  }
  const db = c.env.db
  const session = c.env.ev.session
  const turn = c.env.turn
  const runningWorker = hasRunningWorker(db, session, c.env.ev.time)
  // Claude children share the root's journal. Only the root can wrap up that work.
  const hasWork = () => !c.env.ev.agentId && hasRealWorkThisTurn(db, session, turn, c.turn)
  const finish = (
    kind: StopFinishKind,
    first: string,
    real: boolean,
    data?: Record<string, unknown>,
    advise?: boolean,
  ): Check => {
    const check = finishReminder(c, first, { kind, real, data, advise: advise ?? runningWorker })
    if (runningWorker) c.data.finish_live_worker = true
    return check
  }
  const replyTail = c.reply.slice(-FINISH_STATE_CHARS)
  if (!replyTail.trim()) {
    c.data.finish_class = "done"
    c.data.finish_source = "fallback"
    if (runningWorker) {
      c.data.finish_live_worker = true
      return null
    }
    const real = hasWork()
    return real ? finish("wrapup", WRAPUP_NUDGE_MSG, true) : null
  }
  const turnPrompt = (
    q1<{ prompt_text: string | null }>(
      db,
      "select prompt_text from journal where session_id = ? and turn = ? and event in ('prompt', 'question.answered') and prompt_text is not null order by seq desc limit 1",
      session,
      turn,
    )?.prompt_text ?? ""
  ).trim()
  const ws = q1<{ objective: string | null; non_goals: string | null }>(
    db,
    "select objective, non_goals from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
    session,
  )
  const objective = (ws?.objective ?? "").trim()
  const nonGoals = (ws?.non_goals ?? "").trim()
  const hasGoalContext = Boolean(objective || nonGoals || turnPrompt)
  const state = hasGoalContext
    ? [
        ...(objective ? [`Workstream objective: ${objective.slice(0, 400)}`] : []),
        ...(nonGoals ? [`Non-goals: ${nonGoals.slice(0, 400)}`] : []),
        ...(turnPrompt ? [`User request: ${turnPrompt.slice(0, 500)}`] : []),
        `Agent reply:\n${replyTail}`,
      ].join("\n\n")
    : replyTail
  // Speculative fan-out: ask all questions in one Jev call; fallbacks still run on `replyTail` only.
  const answers = await judge(
    {
      cls: { ...FINISH_Q, fallback: () => classifyFinishFallback(replyTail) },
      self_do: { ...SELF_DO_Q, fallback: () => selfDoFallback(replyTail) },
      ...(hasGoalContext ? { goal_gap: GOAL_GAP_Q } : {}),
    },
    state,
    { timeoutMs: FINISH_TIMEOUT_MS, failFast: true, maxState: FINISH_MAX_STATE_CHARS },
  )
  const clsAns = answers.cls!
  // An actual Jev label drives a send-back only at >= 0.80. Below that, or with an invalid confidence,
  // the label is unsure and only the independent fallback classification may decide.
  const confidenceRuleOn = mode(db, "jev-confidence") !== "off"
  const clsSure =
    clsAns.source === "jev" &&
    !clsAns.invalidConfidence &&
    typeof clsAns.choice === "string" &&
    (!confidenceRuleOn || clsAns.value >= FINISH_CONFIDENCE_MIN)
  const cls = (clsSure ? clsAns.choice : classifyFinishFallback(replyTail)) as FinishClass
  c.data.finish_class = cls
  c.data.finish_source = clsSure ? "jev" : "fallback"
  if (clsAns.source === "jev") {
    c.data.finish_confidence_checked = true
    c.data.finish_confidence = clsAns.value
    if (!clsSure) c.data.finish_unsure = true
    if (clsAns.invalidConfidence) c.data.finish_confidence_invalid = true
  }
  const goalGap = answers.goal_gap
  if (goalGap) {
    c.data.goal_gap = goalGap.value
    c.data.goal_gap_source = goalGap.source
  }
  const hasGoalGap = !!goalGap && goalGap.value >= GOAL_GAP_THRESHOLD && !/\bHARNESS-OK\b/.test(replyTail)
  const real = hasWork()
  if (cls === "done") {
    if (hasGoalGap) return finish("goal_gap", GOAL_GAP_MSG, real, { goal_gap_hit: true })
    if (runningWorker) {
      c.data.finish_live_worker = true
      return null
    }
    if (!real) return null
    return finish("wrapup", WRAPUP_NUDGE_MSG, true)
  }
  if (cls === "needs_alex") {
    const selfDo = answers.self_do!
    c.data.self_do = selfDo.value
    c.data.self_do_source = selfDo.source
    if (!/\bHARNESS-OK\b/.test(replyTail) && selfDo.value >= SELF_DO_THRESHOLD) {
      return finish("self_do", SELF_DO_MSG, real)
    }
    if (hasGoalGap) return finish("goal_gap", GOAL_GAP_MSG, real, { goal_gap_hit: true })
    return null
  }
  if (cls === "wait_own") {
    // A tracked background worker messages back when idle (the parent must not poll it), so allow and log advise before goal_gap.
    if (runningWorker) {
      c.data.finish_grounded = true
      c.data.finish_live_worker = true
      return { id: "stop-finish", message: SEND_BACK[cls], advise: true }
    }
    if (hasGoalGap) return finish("goal_gap", GOAL_GAP_MSG, real, { goal_gap_hit: true })
    const grounded = liveUnkeptProcesses(db, session).length > 0
    c.data.finish_grounded = grounded
    if (!grounded) {
      const realWait = real && hasRealWorkThisTurn(db, session, turn, c.turn, "launched")
      return realWait ? finish("wait_own", SEND_BACK.wait_own, true) : null
    }
    return finish("wait_own", SEND_BACK.wait_own, real)
  }
  return finish(cls === "ask_go" ? "ask_go" : "announced", SEND_BACK[cls], real)
}

// What a stop check sees. `data` is the journal data of this stop.
export interface StopCtx {
  env: Env
  turn: Turn
  reply: string
  worker: boolean
  ownWt: string[] // worktrees a worker owns (empty for a root session)
  data: Record<string, unknown>
}

export interface StopCheck {
  name: string
  rules: string[] // the rule ids this check can emit
  run(c: StopCtx): Check[] | Promise<Check[]>
}

const on = (env: Env, id: string) => mode(env.db, id) !== "off"

// A check with one rule: it runs (and may cost a git call) only while its rule is not off.
const single = (
  id: string,
  f: (c: StopCtx) => Check | null | Promise<Check | null>,
  when: (c: StopCtx) => boolean = () => true,
): StopCheck => ({
  name: id,
  rules: [id],
  run: async (c) => {
    if (!on(c.env, id) || !when(c)) return []
    const r = await f(c)
    return r ? [r] : []
  },
})

// Claude shares the parent's session ID. A root wrap-up prompt can replace the verifier's report.
const claudeVerifierChild = (env: Env): boolean =>
  env.ev.tool === "claude" && !!env.ev.agentId && env.ev.agentType === "verifier"

export const STOP_CHECKS: StopCheck[] = [
  single(
    "stop-proof",
    (c) => proofCheck(c.env, c.turn.edited, c.reply),
    (c) => !c.worker || c.ownWt.length > 0,
  ),
  single("stop-links", (c) => linksCheck(c.env, c.reply)),
  single(
    "stop-finish",
    (c) => finishCheck(c),
    (c) => !c.worker && !claudeVerifierChild(c.env) && !wrappedThisTurn(c.env.db, c.env.ev.session, c.env.turn),
  ),
  {
    name: "prompt-contract",
    rules: ["prompt-contract"],
    run: (c) => {
      if (!on(c.env, "prompt-contract")) return []
      const issue = promptContractIssue(c.env, c.env.ev.visibleText, c.reply)
      if (!issue) return []
      c.data.prompt_contract_checked = true
      c.data.prompt_contract = issue.status
      if (issue.status === "ok") return []
      return [
        {
          id: "prompt-contract",
          message:
            issue.status === "missing"
              ? "Prompt preview: no visible `Prompt:` line was shown for this substantial request."
              : "Prompt preview: the visible `Prompt:` line omits short input values from the request.",
          advise: true,
          data: { prompt_contract: issue.status, prompt_contract_omitted: issue.omitted },
        },
      ]
    },
  },
  {
    name: "strict-output",
    rules: ["strict-output"],
    run: (c) => {
      if (!on(c.env, "strict-output")) return []
      const issue = strictOutputIssue(c.env, c.env.ev.visibleText, c.reply)
      if (!issue) return []
      c.data.strict_output = issue.status
      c.data.strict_output_coverage = issue.coverage
      if (issue.status === "ok") return []
      const buffered =
        c.env.ev.buffered === true && issue.coverage === "full" && mode(c.env.db, "strict-output") === "enforce"
      return [
        {
          id: "strict-output",
          message:
            issue.status === "invalid"
              ? "Strict whole-output reply is not one clean value across the visible turn."
              : "Strict-output coverage unavailable: full visible turn text was not captured.",
          advise: !buffered,
          data: {
            strict_output: issue.status,
            strict_output_reason: issue.reason,
            strict_output_coverage: issue.coverage,
          },
        },
      ]
    },
  },
]

// A rule sends back once per turn, except these, which may repeat up to their count.
const REPEATS: Record<string, number> = { "stop-finish": FINISH_NUDGES }

export async function stopChecks(env: Env): Promise<Out> {
  const { db, ev, turn } = env
  const reply = ev.reply ?? ""
  const t = turnOf(db, ev.session, turn)
  const data: Record<string, unknown> = { reply: reply.slice(0, 4000) }
  const worker = !!ev.parentSession
  const ownWt = worker
    ? (
        db.query("select path from worktrees where session_id = ? and removed_at is null").all(ev.session) as {
          path: string
        }[]
      ).map((w) => w.path)
    : []
  const ctx: StopCtx = { env, turn: t, reply, worker, ownWt, data }

  const fired: Check[] = []
  for (const c of STOP_CHECKS) fired.push(...(await c.run(ctx)))
  if (!fired.length) return allow({ data })

  // Reset the per-turn sendback budget when the session resumes from a prompt, answered question, or delivered wake.
  const sinceSeq = sinceResumeSeq(db, ev.session, {
    turn,
    events: ["prompt", "question.answered", "wake.delivered"],
    includeTurnless: true,
  })

  // stopActive: the agent was already sent back once. Do not repeat a check that fired last time.
  let todo = fired
  if (ev.stopActive) {
    const last = q1<{ data_json: string | null }>(
      db,
      "select data_json from journal where session_id = ? and turn = ? and event = 'stop.sendback' and seq > ? order by seq desc limit 1",
      ev.session,
      turn,
      sinceSeq,
    )
    const prior = JSON.parse(last?.data_json ?? "{}")
    const prev: string[] = (prior.checks ?? []).filter(
      (id: string) => id !== "stop-links" || (prior.agent_id ?? null) === (ev.agentId ?? null),
    )
    todo = fired.filter((c) => !prev.includes(c.id) || (REPEATS[c.id] ?? 1) > 1)
    if (!todo.length)
      return allow({
        data: { ...data, repeated: fired.map((c) => c.id) },
        reason: `already sent back for: ${fired.map((c) => c.id).join(", ")}`,
      })
  }

  // OpenCode has no stop_hook_active: the journal says which rules already sent this agent back this turn.
  // A rule sends back once per turn; the repeat is journaled as advise and the stop goes through.
  const count = new Map<string, number>()
  for (const r of db
    .query(
      "select rule_id, data_json from journal where session_id = ? and turn = ? and event = 'stop.sendback' and seq > ?",
    )
    .all(ev.session, turn, sinceSeq) as { rule_id: string | null; data_json: string | null }[]) {
    const ids = new Set<string>(r.rule_id ? [r.rule_id] : [])
    try {
      const prior = JSON.parse(r.data_json ?? "{}")
      for (const id of prior.checks ?? []) ids.add(id)
      // Claude children share a session, not the parent's link obligation.
      if ((prior.agent_id ?? null) !== (ev.agentId ?? null)) ids.delete("stop-links")
    } catch {}
    for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1)
  }
  const uncappedIds = new Set(todo.filter((c) => c.uncapped).map((c) => c.id))
  const done = new Set(
    [...count].filter(([id, n]) => !uncappedIds.has(id) && n >= (REPEATS[id] ?? 1)).map(([id]) => id),
  )
  const again = todo.filter((c) => done.has(c.id))
  if (again.length) {
    todo = todo.filter((c) => !done.has(c.id))
    data.sentBack = again.map((c) => c.id)
    if (!todo.length) {
      return allow({
        ruleId: again[0].id,
        outcome: "advise",
        reason: `already sent back this turn: ${again.map((c) => `${c.id}: ${c.message}`).join(" | ")}`,
        data: { ...data, advised: again.map((c) => c.id) },
      })
    }
  }

  const sent = (
    q1<{ c: number }>(
      db,
      "select count(*) as c from sendbacks where session_id = ? and turn = ? and seq > ?",
      ev.session,
      turn,
      sinceSeq,
    ) ?? { c: 0 }
  ).c
  const ids = todo.map((c) => c.id)
  if (sent >= SENDBACK_CAP) {
    const keep = todo.filter((c) => c.uncapped)
    if (!keep.length) return allow({ data: { ...data, capped: ids }, reason: `cap reached: ${ids.join(", ")}` })
    const capped = todo.filter((c) => !c.uncapped).map((c) => c.id)
    if (capped.length) data.capped = capped
    todo = keep
  }

  // Enforce hits send back; advise hits are only logged.
  const enforced: Check[] = []
  const advised: Check[] = []
  for (const c of todo) {
    const h = hit(env, c.id, c.message)
    if (!h) continue
    if (!c.advise && h.decision.outcome === "deny") enforced.push(c)
    else advised.push(c)
  }
  const checksData = {
    ...data,
    checks: enforced.map((c) => c.id),
    ...Object.assign({}, ...enforced.map((c) => c.data ?? {})),
    ...Object.assign({}, ...advised.map((c) => c.data ?? {})),
  }
  if (!enforced.length) {
    return allow({
      ruleId: advised[0].id,
      outcome: "advise",
      reason: advised.map((c) => `${c.id}: ${c.message}`).join(" | "),
      data: {
        ...data,
        advised: advised.map((c) => c.id),
        ...Object.assign({}, ...advised.map((c) => c.data ?? {})),
      },
    })
  }
  const message = enforced.map((c) => `[${c.id}] ${c.message}`).join("\n")
  return {
    decision: { outcome: "deny", message, ruleId: enforced[0].id },
    event: "stop.sendback",
    ruleId: enforced[0].id,
    outcome: "deny",
    reason: message,
    data: checksData,
  }
}
