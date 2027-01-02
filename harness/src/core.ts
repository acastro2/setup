// decide(event) -> decision: the one interface between the tools and every policy (spec: Shape, Interface).
// Every event appends exactly one journal row with its decision. The kill switch allows all but still journals.
import type { Database } from "bun:sqlite"
import type { LiteCall } from "../guard-lite.ts"
import { isOff } from "./ledger/authority.ts"
import { getMeta, HOOK_BUSY_MS, openLedger, setBusyTimeout } from "./ledger/db.ts"
import { append, recordExecutionTerminal, upsertSession } from "./ledger/journal.ts"
import { seed } from "./ledger/registry.ts"
import { compactState, isCompact } from "./policies/compact.ts"
import { classifyCoding, classifyPrRead, classifySkill, spentReadCalls } from "./policies/coding-evidence.ts"
import { isWorktreeRemoveTool, repoOf } from "./policies/guard.ts"
import { injections } from "./policies/inject.ts"
import { afterTool } from "./policies/after.ts"
import { recordCommitAuthorship, snapshotCommitHeads } from "./policies/authorship.ts"
import {
  endSessionProcesses,
  keptProcessLine,
  registerShellProcesses,
  SESSION_END_BUDGET_MS,
} from "./policies/processes.ts"
import { objectiveLine } from "./policies/objective.ts"
import { rememberAgentPid } from "./policies/cgroup.ts"
import { killedLine } from "./policies/janitor.ts"
import { handlePrompt } from "./policies/prompt.ts"
import { agentOf, hasPendingQuestion, nonRoot, pendingOverride } from "./policies/root.ts"
import { agentData, lastProcId, runtimeInjections, staleInjections, workerStartData } from "./policies/staleworker.ts"
import { extractObjective, focusInjections } from "./policies/focus.ts"
import { currentTurnPrompt } from "./policies/contracts.ts"
import { agentMessageInjections, drainQueuedAgentMessages } from "./policies/agentmsg.ts"
import { stopChecks } from "./policies/stop.ts"
import { guardsFor } from "./policies/table.ts"
import { transferFreeze } from "./policies/transfer.ts"
import {
  approvalPromptKey,
  consumeOverride,
  noteOverrideResult,
  planOverrideRetry,
  prepareOverrideOffer,
} from "./policies/override.ts"
import { allow, q1, sanitizeJournalValue, toolData, type Env, type Out } from "./policies/util.ts"
import { guardWorkerSkills } from "./policies/worker-skills.ts"
import { startVerify, verifyFinishedWorker } from "./policies/worker.ts"
import { startAutoStatus } from "./proof/auto-status.ts"
import { toolKind } from "./turn.ts"
import { takeInbox } from "./waker/deliver.ts"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { parse } from "./shell/parse.ts"
import { cdDir } from "./shell/parse.ts"
import { repoHandoffFile, writeLive } from "./worktree/handoff.ts"
import { land, spawnGit } from "./worktree/lifecycle.ts"
import { ALLOW, type Decision, type HarnessEvent } from "./types.ts"

const LIVE_MS = 30 * 60_000
export const DECIDE_TIMEOUT_MS = 2500

export function setHookBusyTimeout(): void {
  setBusyTimeout(HOOK_BUSY_MS)
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`decide timed out after ${ms} ms`)), ms)
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    )
  })
}

/**
 * Failure-mode check for a call the core could not decide: the pure rules of guard-lite.ts (destructive shell, ledger-write,
 * harness-self, harness-config-write, page-port, main-checkout-write, execute, harness MCP, subagent spawn) and a push to the default branch.
 * Fails closed when guard-lite cannot run.
 */
export async function failureCheck(call: LiteCall): Promise<string | null> {
  try {
    const { unavailableCheck } = await import("../guard-lite.ts")
    return await unavailableCheck(call)
  } catch {
    return "harness unavailable: fallback guard failed; retry after recovery."
  }
}

function eventToLiteCall(ev: HarnessEvent): LiteCall | null {
  const input = (ev.input && typeof ev.input === "object" ? ev.input : {}) as Record<string, unknown>
  const kind = toolKind(ev.toolName)
  if (kind === "shell") {
    const command = typeof input.command === "string" ? input.command : ""
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : ev.cwd
    const call: LiteCall = { tool: "shell", command, cwd }
    if (input.background === true) call.background = true
    if (input.run_in_background === true) call.run_in_background = true
    return call
  }
  if (kind === "edit") {
    const path = typeof input.path === "string" ? input.path : ""
    return { tool: ev.toolName === "write" ? "write" : "edit", path, cwd: ev.cwd }
  }
  if (kind === "harness" || kind === "subagent" || kind === "browse" || kind === "fetch" || kind === "mcp") {
    return { tool: kind, toolName: ev.toolName, input, cwd: ev.cwd }
  }
  if (ev.toolName === "execute") {
    return { tool: "execute", toolName: "execute", input, cwd: ev.cwd }
  }
  if (kind === "other" && isWorktreeRemoveTool(ev.toolName)) {
    return { tool: "mcp", toolName: ev.toolName, input, cwd: ev.cwd }
  }
  return null
}

/** Fail-closed fallback Decision when decide() throws or times out. */
export async function fallbackDecision(ev: HarnessEvent): Promise<Decision> {
  if (ev.event !== "tool.before") return ALLOW
  const call = eventToLiteCall(ev)
  if (!call) return ALLOW
  const msg = await failureCheck(call)
  return msg === null ? ALLOW : { outcome: "deny", message: msg }
}

/** Run decide(ev) under DECIDE_TIMEOUT_MS, falling back to pure fail-closed guards on error or timeout. */
export async function decideWithFallback(
  ev: HarnessEvent,
  timeoutMs = DECIDE_TIMEOUT_MS,
  decideFn: (ev: HarnessEvent) => Promise<Decision> = (event) => decide(event, startAutoStatus),
): Promise<Decision> {
  try {
    if (process.env.HARNESS_TEST_THROW === "1") throw new Error("HARNESS_TEST_THROW")
    return await withTimeout(decideFn(ev), timeoutMs)
  } catch {
    return fallbackDecision(ev)
  }
}

let handle: { key: string; db: Database } | null = null

// One ledger handle per process. A different HARNESS_STATE_DIR (tests) opens a new one.
function ledger(): Database {
  const key = process.env.HARNESS_STATE_DIR ?? ""
  if (handle?.key === key) return handle.db
  closeCore()
  const db = openLedger()
  seed(db)
  handle = { key, db }
  return db
}

export function closeCore(): void {
  try {
    handle?.db.close()
  } catch {}
  handle = null
}

const HOST_EXECUTIONS_KEY = "host_executions"

// One stop per actual host execution across duplicate subscriptions and replays. Bounded recent history.
export function claimHostExecution(session: string, executionId: string): boolean {
  if (!session || !executionId) return false
  try {
    const db = ledger()
    return db
      .transaction(() => {
        const raw = getMeta(db, HOST_EXECUTIONS_KEY)
        let list: string[] = []
        if (raw) {
          try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === "string")
          } catch {}
        }
        const token = `${session}\u0000${executionId}`
        if (list.includes(token)) return false
        list.push(token)
        if (list.length > 512) list = list.slice(-512)
        db.query(
          "insert into schema_meta(key, value) values(?, ?) on conflict(key) do update set value = excluded.value",
        ).run(HOST_EXECUTIONS_KEY, JSON.stringify(list))
        return true
      })
      .immediate()
  } catch {
    return true
  }
}

// Trusted OpenCode terminal execution event for a child session: record it without a stop decision.
export function noteHostExecutionEnd(
  sessionID: string,
  outcome: "failed" | "interrupted",
  time: number,
  reason?: string,
  parentSession?: string | null,
): boolean {
  if (!sessionID) return false
  const db = ledger()
  const exists = db.query("select 1 as x from sessions where id = ?").get(sessionID)
  if (!exists) upsertSession(db, { id: sessionID, tool: "opencode", parent_session_id: parentSession ?? null })
  return recordExecutionTerminal(db, sessionID, outcome, time, reason)
}

// D7, D22, D40: a successful push to the default branch from inside an active worktree lands it.
// Returns the git push's target dir and branch when the command is a real push to origin's default branch, else null.
function pushToMain(command: string, cwd: string): { dir: string; target: string } | null {
  let defaultBranch: string | null = null
  const P = parse(command)
  for (const [n, a] of P.commands.entries()) {
    if (a[0] !== "git") continue
    let dir = cdDir(P.dirs[n], cwd)
    let i = 1
    for (; i < a.length; i++) {
      if (a[i] === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i]!)
      else if (a[i] === "-c" || a[i] === "--git-dir" || a[i] === "--work-tree") i++
      else if (!a[i]!.startsWith("-")) break
    }
    if (a[i] !== "push") continue
    const pos: string[] = []
    let dryOrDelete = false
    let repoOpt: string | null = null
    for (i++; i < a.length; i++) {
      const w = a[i]!
      if (
        w === "--dry-run" ||
        w === "-n" ||
        w === "--delete" ||
        w === "-d" ||
        (/^-[a-zA-Z]+$/.test(w) && (w.includes("n") || w.includes("d")))
      ) {
        dryOrDelete = true
        break
      }
      if (w === "--repo") repoOpt = a[++i] ?? ""
      else if (w.startsWith("--repo=")) repoOpt = w.slice(7)
      else if (w === "-o" || w === "--push-option" || w === "--receive-pack" || w === "--exec") i++
      else if (!w.startsWith("-")) pos.push(w)
    }
    if (dryOrDelete) continue
    const remote = pos[0] ?? repoOpt
    if (remote !== "origin") continue
    defaultBranch ??=
      gitOut(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir)?.replace(/^origin\//, "") ?? null
    const mains = new Set(["main", "master", ...(defaultBranch ? [defaultBranch] : [])])
    const target = pos
      .slice(1)
      .map((r) =>
        r
          .replace(/^\+/, "")
          .split(":")
          .pop()!
          .replace(/^refs\/heads\//, ""),
      )
      .find((t) => mains.has(t))
    if (target) return { dir, target }
  }
  return null
}

const gitOut = (args: string[], cwd: string): string | null => {
  const r = spawnGit(args, cwd)
  return r.ok && r.out ? r.out : null
}

function landOnPush(env: Env): void {
  const { db, ev } = env
  if (toolKind(ev.toolName) !== "shell" || ev.failed) return
  const command = String((ev.input as any)?.command ?? "")
  if (!/\bpush\b/.test(command)) return
  try {
    const hit = pushToMain(command, ev.cwd)
    if (!hit) return
    const w = q1<{ id: string; path: string }>(
      db,
      "select id, path from worktrees where state = 'active' and session_id = ? and (path = ? or substr(?, 1, length(path) + 1) = path || '/') order by length(path) desc limit 1",
      ev.session,
      hit.dir,
      hit.dir,
    )
    if (!w) return
    // A row can outlive its folder (the tree was removed while the session lived on). Judging the push against a
    // deleted path used to throw `ENOENT posix_spawn 'git'` into `land.failed`; skip it, and say it once an hour.
    if (!existsSync(w.path)) {
      const why = `worktree is gone: ${w.path}`
      const said = q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'land.skipped' and reason = ? and time > ?",
        ev.session,
        why,
        ev.time - 3600_000,
      )
      if (!said) append(db, { session_id: ev.session, event: "land.skipped", reason: why, data: { worktreeId: w.id } })
      return
    }
    const head = spawnGit(["rev-parse", "HEAD"], w.path)
    if (!head.ok || !head.out) throw new Error(`no HEAD in ${w.path}: ${head.err || "empty rev-parse output"}`)
    const remoteRef = spawnGit(["rev-parse", "--verify", "-q", `refs/remotes/origin/${hit.target}^{commit}`], w.path)
    if (!remoteRef.ok || remoteRef.out !== head.out) return
    land(db, { worktreeId: w.id, pushedSha: head.out })
  } catch (e: any) {
    try {
      append(db, { session_id: ev.session, event: "land.failed", reason: String(e?.message ?? e).slice(0, 500) })
    } catch {}
  }
}

function ensureSession(db: Database, ev: HarnessEvent): void {
  const row = q1<{ tool: string; ended_at: number | null; model: string | null }>(
    db,
    "select tool, ended_at, model from sessions where id = ?",
    ev.session,
  )
  if (
    row &&
    row.tool !== "unknown" &&
    (row.ended_at == null || ev.event === "session.end") &&
    (!ev.model || row.model === ev.model)
  )
    return
  if (ev.parentSession && !q1(db, "select 1 as x from sessions where id = ?", ev.parentSession)) {
    upsertSession(db, { id: ev.parentSession, tool: ev.tool })
  }
  upsertSession(db, {
    id: ev.session,
    tool: ev.tool,
    parent_session_id: ev.parentSession ?? null,
    cwd: ev.cwd,
    repo: repoOf(ev.cwd),
    model: ev.model ?? null,
  })
}

function liveNeighbours(db: Database, ev: HarnessEvent): string[] {
  const repo = q1<{ repo: string | null }>(db, "select repo from sessions where id = ?", ev.session)?.repo
  if (!repo) return []
  const rows = db
    .query(
      `select s.id, s.tool from sessions s
       where s.repo = ? and s.id != ? and s.ended_at is null
         and coalesce(s.parent_session_id, '') != ?
         and s.id != coalesce((select parent_session_id from sessions where id = ?), '')
         and coalesce((select max(time) from journal where session_id = s.id), 0) > ?`,
    )
    .all(repo, ev.session, ev.session, ev.session, ev.time - LIVE_MS) as { id: string; tool: string }[]
  return rows.map((r) => `Session ${r.id} (${r.tool}) is also working in ${repo}. Use a worktree to change code.`)
}

// D38: render the live handoff of a repo with active worktrees; say so when another live session works there.
function liveHandoffLine(db: Database, ev: HarnessEvent): string | null {
  const s = q1<{ repo: string | null; cwd: string | null }>(
    db,
    "select repo, cwd from sessions where id = ?",
    ev.session,
  )
  const main = q1<{ repo: string }>(
    db,
    "select repo from worktrees where state = 'active' and (repo = ? or path = ? or substr(?, 1, length(path) + 1) = path || '/') limit 1",
    s?.repo ?? "",
    s?.repo ?? "",
    s?.cwd ?? "",
  )?.repo
  if (!main) return null
  writeLive(db, main)
  const other = q1(
    db,
    `select s.id from sessions s
     where s.ended_at is null and s.id != ? and coalesce(s.parent_session_id, '') != ?
       and s.id != coalesce((select parent_session_id from sessions where id = ?), '')
       and (s.repo = ? or s.id in (select session_id from worktrees where repo = ? and state = 'active')
            or s.id in (select owner_session_id from workstreams where repo = ? and coalesce(state, '') != 'done'))
       and coalesce((select max(time) from journal where session_id = s.id), 0) > ?
     limit 1`,
    ev.session,
    ev.session,
    ev.session,
    main,
    main,
    main,
    ev.time - LIVE_MS,
  )
  return other
    ? `Other sessions work in ${main}. Read .harness/HANDOFF.live.md (in each worktree) to see who does what, and update your own entry with \`workstream_update\`.`
    : null
}

const joinContext = (parts: (string | null | undefined)[]): string | undefined => {
  const t = parts.filter(Boolean).join("\n")
  return t || undefined
}

// Repo handoff guidance for root sessions: Claude session.start, OpenCode first prompt, both after compaction.
function repoHandoffLine(env: Env, off: boolean): string | null {
  if (off) return null
  const { db, ev } = env
  const claudeStart = ev.tool === "claude" && ev.event === "session.start"
  const opencodeCompact = ev.tool === "opencode" && isCompact(env)
  const opencodeFirstPrompt = ev.tool === "opencode" && ev.event === "prompt" && env.turn === 1
  if (!claudeStart && !opencodeCompact && !opencodeFirstPrompt) return null
  if (nonRoot(db, ev)) return null
  const repo = repoOf(ev.cwd)
  const rel = repo ? repoHandoffFile(repo) : null
  if (!rel) return null
  return `Repo handoff: ${rel}. Read it and check its Updated SHA and status against the repo before work. Re-read, then edit only your own block at milestones, direction changes, or before leaving a process running: keep State (with proof), <=400 words per own block and <=3 Next items, update Updated with HEAD, and remove only your own finished block. List any running process by name, port, PID, and kill command. Never add secrets; private names only in confirmed private repos. Never create a second copy, and do not create a handoff file unless Alex asks. Edit \`.harness/HANDOFF.live.md\` only with \`workstream_update\`.`
}

// Runs the policies for one tool call in order. The first deny ends the chain and wins; else the first
// hit that names a rule leads. Every policy's data goes to the journal row.
function chain(...policies: (() => Out | null)[]): Out | null {
  const outs: Out[] = []
  for (const p of policies) {
    const o = p()
    if (!o) continue
    outs.push(o)
    if (o.decision.outcome === "deny") break
  }
  if (!outs.length) return null
  const lead = outs.find((o) => o.decision.outcome === "deny") ?? outs.find((o) => o.ruleId) ?? outs[0]
  const data = Object.assign({}, ...outs.map((o) => o.data ?? {}))
  return { ...lead, data: Object.keys(data).length ? data : undefined }
}

// Objective-only spawn metadata for an ordinary untyped Claude worker. Its prompt arg stays redacted,
// and untyped scouts (inferred from the parent turn), subtasks and Jev calls never get this metadata.
function spawnGoal(env: Env): string | null {
  const ev = env.ev
  if (ev.tool !== "claude" || ev.toolName !== "subagent" || ev.agentId) return null
  const i = (ev.input ?? {}) as Record<string, unknown>
  if (typeof i.agent === "string" && i.agent.trim()) return null
  const prompt = typeof i.prompt === "string" ? i.prompt : ""
  if (!prompt) return null
  if (/\bscout\b/i.test(currentTurnPrompt(env)) || /\bscout\b/i.test(prompt)) return null
  const objective = extractObjective(prompt)
  return objective ? `OBJECTIVE: ${objective}` : null
}

async function route(env: Env, off: boolean, onPush?: typeof startAutoStatus): Promise<Out> {
  const { db, ev } = env
  switch (ev.event) {
    case "prompt": {
      const frozen = transferFreeze(db, ev.session)
      if (frozen) return frozen
      const { context, out } = handlePrompt(env)
      // The janitor and the cgroup need the session's agent root: record it once per prompt, one /proc read.
      if (!off) rememberAgentPid(db, ev.session)
      const text = joinContext([
        takeInbox(ev.session),
        ...context,
        repoHandoffLine(env, off),
        off ? null : objectiveLine(db, ev.session),
        off ? null : killedLine(db, ev.session, ev.time),
      ])
      const answered = hasPendingQuestion(db, ev.session) && !out.event
      return {
        decision: text ? { outcome: "modify", context: text, ruleId: out.ruleId ?? undefined } : ALLOW,
        ...out,
        event: answered ? "question.answered" : out.event,
        data: {
          ...(out.data ?? {}),
          ...(answered ? { via: "prompt" } : {}),
          ...(answered && pendingOverride(db, ev.session) ? { override_question: true } : {}),
        },
      }
    }
    case "session.start": {
      const compacted = isCompact(env)
      const restored = off ? null : compactState(env)
      const text = joinContext([
        takeInbox(ev.session),
        ...(off ? [] : liveNeighbours(db, ev)),
        off ? null : liveHandoffLine(db, ev),
        repoHandoffLine(env, off),
        off ? null : keptProcessLine(db, ev.session, ev.time),
        restored?.text,
      ])
      const compactData = compacted
        ? { source: "compact", host: ev.tool, ...(restored ? { chars: restored.text.length } : {}) }
        : undefined
      if (!text) return allow(compactData ? { data: compactData } : {})
      const ruleId = restored?.ruleId
      return allow({
        decision: { outcome: "modify", context: text, ruleId },
        ...(restored ? { ruleId, outcome: "inject" } : {}),
        ...(compactData ? { data: compactData } : {}),
      })
    }
    case "session.end": {
      db.query("update sessions set ended_at = ? where id = ?").run(ev.time, ev.session)
      // D20: the unkept processes die with the session. The kill switch leaves them alone.
      // Its background workers die with it: their shells too (stale-worker). Claude never kills an agent from outside.
      if (off) return allow()
      const deadlineMs = Date.now() + SESSION_END_BUDGET_MS
      const workerSessions = [
        ...new Set(
          (
            db
              .query(
                "select worker_session_id as s from workers where parent_session_id = ? and worker_session_id is not null",
              )
              .all(ev.session) as {
              s: string
            }[]
          ).map((r) => r.s),
        ),
      ]
      const killed = (
        await Promise.all([
          endSessionProcesses(db, ev.session, ev.time, true, "session.end", { deadlineMs }),
          ...workerSessions.map((s) => endSessionProcesses(db, s, ev.time, false, "worker.end", { deadlineMs })),
        ])
      ).flat()
      return allow(killed.length ? { data: { killed } } : {})
    }
    case "tool.before": {
      const kind = toolKind(ev.toolName)
      const base = toolData(ev)
      const goal = spawnGoal(env)
      if (goal) base.goal = goal
      const frozen = transferFreeze(db, ev.session)
      if (frozen) return { ...frozen, data: { ...base, ...(frozen.data ?? {}) } }
      if (kind === "question") {
        // Questions skip the guard table, so check the one rule that covers them here.
        const unloaded = off ? null : guardWorkerSkills(env)
        if (unloaded?.decision.outcome === "deny") return { ...unloaded, data: base }
        const qs = (ev.input as any)?.questions ?? ev.input ?? {}
        if (base.override_question)
          return allow({
            event: "question.asked",
            data: { ...base, approval_prompt_sha: nonRoot(db, ev) ? null : approvalPromptKey(ev) },
          })
        return allow({ event: "question.asked", data: { ...base, questions: qs } })
      }
      let plan: ReturnType<typeof planOverrideRetry> = null
      if (!off && (kind === "shell" || kind === "edit" || ev.toolName === "subagent")) {
        try {
          plan = planOverrideRetry(env)
        } catch {
          plan = null
        }
      }
      const guardEnv: Env = plan ? { ...env, overrideRules: plan.rules, overrideSkipped: [] } : env
      let o: Out | null = null
      if (!off) o = chain(...guardsFor(kind).map((g) => () => g.run(guardEnv)))
      let overrideUsed: { receipt: string; offer_id: string; rule: string } | null = null
      const skipped = [...new Set(guardEnv.overrideSkipped ?? [])]
      if (plan && skipped.length && o?.decision.outcome !== "deny" && (!o || o.decision.outcome === "allow")) {
        if (skipped.length > 1) {
          const msg = "harness: one approval covers one rule only; the action stays denied."
          return {
            decision: { outcome: "deny", message: msg, ruleId: skipped[0] },
            ruleId: skipped[0],
            reason: msg,
            data: { ...base, override_denied: "multiple_rules" },
          }
        }
        const rule = skipped[0]!
        const receipt = plan.receipts.get(rule)
        if (!receipt || !consumeOverride(env, receipt)) {
          const msg = "harness: the override receipt cannot be used; the action stays denied."
          return {
            decision: { outcome: "deny", message: msg, ruleId: rule },
            ruleId: rule,
            reason: msg,
            data: { ...base, override_denied: "consume_failed" },
          }
        }
        overrideUsed = { receipt: receipt.receipt, offer_id: receipt.offer_id, rule }
      }
      if (overrideUsed) {
        const lead = o ?? allow()
        o = {
          ...lead,
          decision: { outcome: "allow", ruleId: overrideUsed.rule },
          ruleId: overrideUsed.rule,
          outcome: "allow",
          reason: `one-time override used: ${overrideUsed.receipt}`,
          data: { ...(lead.data ?? {}), override: overrideUsed },
        }
      }
      // Another rule still blocks this action. Do not solicit a second, unusable approval.
      if (o?.decision.outcome === "deny" && !off && !skipped.length) {
        try {
          const offer = prepareOverrideOffer(env, {
            ruleId: o.ruleId ?? o.decision.ruleId ?? null,
            message: o.decision.message ?? o.reason ?? "",
          })
          if (offer) {
            const msg = o.decision.message ?? o.reason ?? ""
            o = {
              ...o,
              decision: { ...o.decision, message: `${msg}${offer.messageSuffix}` },
              data: { ...(o.data ?? {}), override_offer_id: offer.offer_id },
            }
          }
        } catch {}
      }
      const commitHeads = !off && o?.decision.outcome !== "deny" ? snapshotCommitHeads(ev) : null
      return {
        ...(o ?? allow()),
        data: { ...base, ...(o?.data ?? {}), ...(commitHeads ? { commit_heads_before: commitHeads } : {}) },
      }
    }
    case "tool.after": {
      const afterKind = toolKind(ev.toolName)
      if (!off && (afterKind === "shell" || afterKind === "edit" || ev.toolName === "subagent")) {
        try {
          noteOverrideResult(env)
        } catch {}
      }
      if (off) return allow({ data: toolData(ev) })
      // The verify starts first: it is quick.
      const worker = toolKind(ev.toolName) === "subagent" ? startVerify(env) : null
      const o = afterTool(env)
      try {
        registerShellProcesses(env)
      } catch {} // a failed lookup must never block the tool call
      // Capture the ref and push URL before landing can remove the worktree.
      try {
        if (afterKind === "shell" && process.env.HARNESS_NO_GH !== "1") onPush?.(ev, claimHostExecution)
      } catch {} // Reporting cannot change the result of a push.
      landOnPush(env)
      recordCommitAuthorship(env)
      if (!worker) return o
      // A background child is no longer in flight. Match its alert by id, not the latest parent call.
      if ("workerSession" in worker) {
        const goal = spawnGoal(env)
        return goal ? { ...o, data: { ...o.data, workerSession: worker.workerSession, goal } } : o
      }
      const context = joinContext([o.decision.context, worker.context])
      return {
        ...o,
        decision: { ...o.decision, outcome: "modify", context },
        data: { ...(o.data ?? {}), workerId: worker.workerId, ...workerStartData(env, worker.workerId) },
      }
    }
    case "stop": {
      if (off) return allow({ data: { reply: (ev.reply ?? "").slice(0, 4000) } })
      verifyFinishedWorker(env)
      const stopOut = await stopChecks(env)
      if (stopOut.decision.outcome === "allow") {
        const queued = drainQueuedAgentMessages(env)
        if (queued) {
          return {
            decision: { outcome: "deny", message: queued },
            event: "stop",
            outcome: "allow",
            data: { ...(stopOut.data ?? {}), agent_message_stop_delivery: true },
          }
        }
      }
      return stopOut
    }
  }
}

// Only live adapters (decideWithFallback) supply the publisher. Replay calls decide directly.
export async function decide(ev: HarnessEvent, onPush?: typeof startAutoStatus): Promise<Decision> {
  let db: Database | undefined
  const t0 = performance.now()
  try {
    db = ledger()
    ensureSession(db, ev)
    const prior =
      q1<{ t: number | null }>(db, "select max(turn) as t from journal where session_id = ?", ev.session)?.t ?? 0
    const turn = prior + (ev.event === "prompt" ? 1 : 0)
    const off = isOff(db)
    const env: Env = { db, ev, turn }

    const procMark = agentOf(ev) && ev.event === "tool.after" ? lastProcId(db) : 0
    let out: Out = await route(env, off, onPush)
    // The kill switch allows every call, and the journal says what the rules would have done.
    if (off && ev.event !== "prompt" && out.event !== "transfer.frozen")
      out = { ...out, decision: ALLOW, reason: out.reason ?? "harness off" }
    const base = out.decision

    // Phase 7 injections ride on the call's decision. Each gets its own journal row, so "once per session" can be checked.
    const denied = base.outcome === "deny" || base.outcome === "ask"
    const coding = denied ? null : classifyCoding(db, ev)
    const prRead = denied ? null : classifyPrRead(db, ev)
    const testing = denied ? null : classifySkill(db, ev, "testing")
    const reviewer = denied ? null : classifySkill(db, ev, "reviewer")
    const spent = denied ? null : spentReadCalls(db, ev, coding, prRead, { testing, reviewer })
    const inj = denied
      ? []
      : [
          ...injections(env, coding),
          ...staleInjections(env),
          ...runtimeInjections(env),
          ...focusInjections(env),
          ...agentMessageInjections(env),
        ]
    const sent = inj.filter((i) => !i.advise).map((i) => i.text)
    // The outcome stays as it was: an allow that carries context is an allow with a note.
    const d: Decision = sent.length ? { ...base, context: joinContext([base.context, ...sent]) } : base

    // A stop reply goes to the journal for the waker (data.reply, 4000 chars).
    const stopData = ev.event === "stop" ? { reply: (ev.reply ?? "").slice(0, 4000), ...(out.data ?? {}) } : out.data
    const tag = agentData(db, ev, procMark)
    const tagged = Object.keys(tag).length ? { ...(stopData ?? {}), ...tag } : stopData
    const data = {
      ...(tagged ?? {}),
      ...(coding ? { coding } : {}),
      ...(prRead ? { pr_read: prRead } : {}),
      ...(testing ? { testing } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(spent ?? {}),
      ms: Math.max(0, Math.round(performance.now() - t0)),
    }
    const reasonRaw = out.reason ?? base.message ?? base.context
    const sensitiveTool = ev.toolName === "shell" || toolKind(ev.toolName) === "edit" || ev.toolName === "subagent"
    append(db, {
      session_id: ev.session,
      turn,
      time: ev.time,
      event: out.event ?? ev.event,
      rule_id: out.ruleId ?? base.ruleId ?? null,
      outcome: out.outcome ?? base.outcome,
      reason: sensitiveTool && reasonRaw ? (sanitizeJournalValue(reasonRaw) as string) : reasonRaw,
      prompt_text: ev.event === "prompt" ? (ev.prompt ?? "") : undefined,
      args: ev.input,
      output: ev.output,
      data: sensitiveTool ? sanitizeJournalValue(data) : data,
    })
    for (const i of inj) {
      const injectData =
        i.ruleId === "inject-coding"
          ? { ...(ev.agentId ? { agent_id: ev.agentId } : {}), host: ev.tool }
          : ev.agentId
            ? { agent_id: ev.agentId }
            : undefined
      append(db, {
        session_id: ev.session,
        turn,
        time: ev.time,
        event: "inject",
        rule_id: i.ruleId,
        outcome: i.advise ? "advise" : "inject",
        reason: i.text,
        ...(injectData ? { data: injectData } : {}),
      })
    }
    return d
  } catch (e: any) {
    try {
      if (db)
        append(db, {
          session_id: ev.session || null,
          event: "core.error",
          reason: String(e?.message ?? e).slice(0, 500),
        })
    } catch {}
    throw e
  }
}
