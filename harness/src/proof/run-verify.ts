// Background verify for one worker: `bun src/proof/run-verify.ts <workerId> [cwd]`.
// The core starts it detached when a general subagent returns (Phase 3). It re-runs the worker's
// acceptance commands, stores the bundle, and tells the parent session the verdict.
import type { Database } from "bun:sqlite"
import { readWorkerSessionMetrics } from "../cost/usage.ts"
import { openLedger } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"
import { seed } from "../ledger/registry.ts"
import { deliver } from "../waker/deliver.ts"
import type { HostTool } from "../types.ts"
import type { Bundle } from "./bundle.ts"
import { freshRetryInstruction, retryArmFor, type RetryArm } from "./retry-trial.ts"
import { TEST_GLOBS, verify } from "./verify.ts"

export function parseWorkerAcceptance(raw: string | null): { commands: string[]; testsIntended: string[] } {
  const parsed = JSON.parse(raw ?? "[]") as unknown
  if (Array.isArray(parsed))
    return { commands: parsed.filter((x): x is string => typeof x === "string"), testsIntended: [] }
  if (parsed && typeof parsed === "object") {
    const o = parsed as { commands?: unknown; testsChanged?: unknown }
    return {
      commands: Array.isArray(o.commands) ? o.commands.filter((x): x is string => typeof x === "string") : [],
      testsIntended: Array.isArray(o.testsChanged)
        ? o.testsChanged.filter((x): x is string => typeof x === "string")
        : [],
    }
  }
  return { commands: [], testsIntended: [] }
}

interface Worker {
  id: string
  parent_session_id: string
  worker_session_id: string | null
  worktree_id: string | null
  base_sha: string | null
  acceptance: string | null
  agent: string | null
  retry_of_worker_id: string | null
}

// Short verdict summary for the parent: who, verdict, head, acceptance result, bundle, known gaps,
// plus optional test-change and verifier-nudge lines.
export function summaryOf(workerId: string, b: Bundle): string {
  const reason = b.verified.reason ? ` (${b.verified.reason})` : ""
  const failed = b.verified.reruns.filter((r) => r.exit !== 0)
  const testsChanged: string[] = Array.isArray(b.did?.tests_changed) ? b.did.tests_changed : []
  const testsLine =
    testsChanged.length > 0
      ? `Tests changed by worker: ${testsChanged.slice(0, 5).join(", ")}${testsChanged.length > 5 ? ` (+${testsChanged.length - 5} more)` : ""}`
      : null
  const infraLine =
    b.verdict === "infra"
      ? `infra: the verify environment lacks ${b.verified.reason || "a required tool or module"}. This is not a code defect; do not send the worker back. Fix the environment or prove it in the worktree.`
      : null
  return [
    `Harness verified worker ${workerId}.`,
    `Verdict: ${b.verdict}${reason}`,
    ...(infraLine ? [infraLine] : []),
    `Head SHA: ${b.headSha}`,
    `Acceptance: ${b.verified.reruns.length} command(s), ${failed.length} failed${
      failed.length
        ? ` (${failed
            .map((r) => r.command)
            .join("; ")
            .slice(0, 120)})`
        : ""
    }`,
    `Bundle: ${b.id}`,
    `Known gaps: ${b.knownGaps?.trim() || "none"}`,
    ...(testsLine ? [testsLine] : []),
    ...(b.verdict === "green" && b.verified.reason !== "docs only" ? [VERIFIER_NEXT] : []),
  ].join("\n")
}

// Green means the worker passed its own acceptance. A fresh verifier that sees only the spec
// catches more faults than the builder's check (95.4% vs 85.1%, arXiv 2610.28667).
export const VERIFIER_NEXT =
  "Next: unless the change is L1 trivial (config value, rename, text), spawn the `verifier` agent with the contract's OBJECTIVE and ACCEPTANCE and the worktree path only (no worker summary). Accept on PASS; on FAIL send its repro to the worker."

export async function runVerify(db: Database, workerId: string, cwdArg?: string): Promise<void> {
  const w = db
    .query(
      "select id, parent_session_id, worker_session_id, worktree_id, base_sha, acceptance, agent, retry_of_worker_id from workers where id = ?",
    )
    .get(workerId) as Worker | null
  if (!w) throw new Error(`unknown worker: ${workerId}`)
  const parent = db.query("select tool, cwd from sessions where id = ?").get(w.parent_session_id) as {
    tool: string
    cwd: string | null
  } | null
  const wt = w.worktree_id
    ? (db.query("select path from worktrees where id = ?").get(w.worktree_id) as { path: string } | null)
    : null
  const cwd = cwdArg || wt?.path || parent?.cwd || process.cwd()
  const tool: HostTool = parent?.tool === "opencode" ? "opencode" : "claude"

  let text: string
  let data: Record<string, unknown>
  let outcome: string
  let arm: RetryArm | null = null
  try {
    const parsed = parseWorkerAcceptance(w.acceptance)
    const b = await verify(db, {
      session: w.parent_session_id,
      cwd,
      commands: parsed.commands,
      testsIntended: parsed.testsIntended,
      baseSha: w.base_sha ?? undefined,
      testGlobs: TEST_GLOBS,
      workerId: w.id,
      snapshot: true,
    })
    text = summaryOf(w.id, b)
    outcome = b.verdict
    arm = retryArmFor(db, w, b.verdict)
    if (arm === "fresh") text += "\n" + freshRetryInstruction(w.id)
    data = { workerId: w.id, bundleId: b.id, verdict: b.verdict, head_sha: b.headSha }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    text = `Harness could not verify worker ${w.id}: ${msg.slice(0, 300)}`
    outcome = "error"
    data = { workerId: w.id, error: msg.slice(0, 500) }
  }
  if (w.worker_session_id) {
    try {
      const m = readWorkerSessionMetrics(w.worker_session_id)
      if (m) {
        db.query("update workers set cost_usd = ?, duration_ms = ?, finished_at = ?, tokens_json = ? where id = ?").run(
          m.cost_usd,
          m.duration_ms,
          m.finished_at,
          m.tokens_json,
          w.id,
        )
      }
    } catch {
      // metrics stamping must never break verify
    }
  }
  if (arm) {
    try {
      append(db, { session_id: w.parent_session_id, event: "retry.arm", data: { workerId: w.id, arm } })
    } catch {
      // trial bookkeeping must never block the verdict message
    }
  }
  await deliver(db, { session: w.parent_session_id, tool, text, kind: "worker.verified" })
  append(db, {
    session_id: w.parent_session_id,
    event: "worker.verified",
    outcome,
    reason: text.split("\n")[1] ?? text,
    data,
  })
}

if (import.meta.main) {
  const [workerId, cwd] = process.argv.slice(2)
  if (!workerId) {
    console.error("usage: bun src/proof/run-verify.ts <workerId> [cwd]")
    process.exit(2)
  }
  const db = openLedger()
  try {
    seed(db)
    await runVerify(db, workerId, cwd)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  } finally {
    db.close()
  }
}
