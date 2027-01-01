// Autoresearch Verify script: replays eval-fixtures/labeled.jsonl (or --fixture / HARNESS_EVAL_FIXTURE)
// through the worktree harness and prints ONE composite score (lower is better):
//   score = (# labeled-wrong items still denied/sent back on TUNABLE rules) + (p95 decide() ms / 10)
import { readFileSync, realpathSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { fromClaude, fromOpenCode } from "../adapters/normalize.ts"
import { closeCore, decide } from "../core.ts"
import { parseWorktree } from "../policies/worker.ts"
import { boundaryCalls, prepareLabeled } from "./labeled.ts"
import { percentile } from "./replay.ts"
import type { HarnessEvent } from "../types.ts"

export const TUNABLE_RULES = new Set([
  "push-gate",
  "pr-body",
  "destructive-git",
  "main-checkout-write",
  "long-wait",
  "stop-finish",
  "page-port",
])

export function resolveFixturePath(argv: string[] = process.argv): string {
  const i = argv.indexOf("--fixture")
  const raw = (i > 0 ? argv[i + 1] : undefined) ?? process.env.HARNESS_EVAL_FIXTURE ?? "labeled.jsonl"
  if (isAbsolute(raw)) return raw
  if (raw.includes("/")) return resolve(import.meta.dir, "../..", raw)
  return resolve(import.meta.dir, "../../eval-fixtures", raw)
}

export interface EvalCall {
  event: "tool.before" | "stop"
  source: "claude" | "opencode"
  session: string
  cwd: string
  time: number
  tool?: string
  input?: Record<string, unknown>
  reply?: string
}

export interface LabeledItem {
  call: EvalCall
  rule: string
  label: "right" | "wrong"
  p: number
}

export function eventFromEvalCall(c: EvalCall): HarnessEvent {
  if (c.event === "stop") {
    return {
      v: 1,
      event: "stop",
      tool: c.source,
      session: c.session,
      cwd: c.cwd,
      time: c.time,
      reply: c.reply ?? "",
    }
  }
  const ev =
    c.source === "claude"
      ? fromClaude("tool.before", { session_id: c.session, cwd: c.cwd, tool_name: c.tool, tool_input: c.input })
      : fromOpenCode("tool.before", { sessionID: c.session, cwd: c.cwd, tool: c.tool, input: c.input })
  ev.time = c.time
  return ev
}

export function readLabeled(file: string): LabeledItem[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LabeledItem)
}

export interface LabeledDecision {
  item: LabeledItem
  call: EvalCall
  outcome: string
  ruleId: string | null
  denied: boolean
  ms: number
}

export interface LabeledRun {
  decisions: LabeledDecision[]
  latencies: number[]
}

// The one replay loop for score.ts and guard.ts: real decide() on every rewritten call, plus any moved inner
// tool boundary. Every decide() call is timed, and fixture setup/disposal stays outside the timed work.
export async function runLabeled(items: LabeledItem[]): Promise<LabeledRun> {
  const ctx = prepareLabeled(items)
  const decisions: LabeledDecision[] = []
  const latencies: number[] = []
  try {
    // Keep the existing warmup: the first recorded call should not pay for a new ledger's migrations.
    await decide({
      v: 1,
      event: "session.start",
      tool: "opencode",
      session: "ar-warmup",
      cwd: ctx.home,
      time: Date.now(),
    })
    for (const [index, item] of items.entries()) {
      const call = ctx.calls[index]!
      const ev = eventFromEvalCall(call)
      // A live verifier spawn takes a Git snapshot of the worktree named in its prompt.
      if (ev.toolName === "subagent" && ev.input?.agent === "verifier") {
        const dir = parseWorktree(String(ev.input.prompt ?? ""))
        if (dir && !realpathSync(dir).startsWith(realpathSync(ctx.home) + "/"))
          throw new Error("Replay verifier worktree outside the disposable home")
      }
      const t0 = performance.now()
      const d = await decide(ev)
      const ms = performance.now() - t0
      latencies.push(ms)
      let outcome = d.outcome
      let ruleId = d.ruleId ?? null
      for (const inner of boundaryCalls(call)) {
        const innerEv = eventFromEvalCall(inner)
        const b0 = performance.now()
        const id = await decide(innerEv)
        latencies.push(performance.now() - b0)
        if (id.outcome === "deny" || id.outcome === "ask") {
          outcome = id.outcome
          ruleId = id.ruleId ?? null
        }
      }
      decisions.push({
        item,
        call,
        outcome,
        ruleId,
        denied: outcome === "deny" || outcome === "ask",
        ms,
      })
    }
  } finally {
    closeCore()
    ctx.dispose()
  }
  return { decisions, latencies }
}

async function main() {
  const detail = process.argv.includes("--detail")
  const fixturePath = resolveFixturePath()
  const items = readLabeled(fixturePath)
  const run = await runLabeled(items)
  const latencies = run.latencies
  let wrongStillDeniedTunable = 0
  let wrongStillDeniedAll = 0
  let rightDenied = 0
  let rightAllowed = 0
  const wrongByRule: Record<string, number> = {}
  const latencyByEvent: Record<string, number[]> = {}
  const slowest: Array<{ ms: number; rule: string; event: string; tool?: string; snippet: string }> = []

  for (const { item, call, denied, ms } of run.decisions) {
    if (item.label === "wrong" && denied) {
      wrongStillDeniedAll++
      if (TUNABLE_RULES.has(item.rule)) wrongStillDeniedTunable++
      wrongByRule[item.rule] = (wrongByRule[item.rule] ?? 0) + 1
    } else if (item.label === "right") {
      if (denied) rightDenied++
      else rightAllowed++
    }
    if (detail) {
      const k = item.call.event
      ;(latencyByEvent[k] ??= []).push(ms)
      const snippet =
        item.call.event === "stop"
          ? (item.call.reply ?? "").slice(-100).replace(/\s+/g, " ")
          : String(call.input?.command ?? JSON.stringify(call.input ?? {}))
              .slice(0, 100)
              .replace(/\s+/g, " ")
      slowest.push({ ms, rule: item.rule, event: item.call.event, tool: item.call.tool, snippet })
    }
  }

  latencies.sort((a, b) => a - b)
  const p50 = percentile(latencies, 50)
  const p95 = percentile(latencies, 95)
  const score = wrongStillDeniedTunable + p95 / 10

  if (detail) {
    slowest.sort((a, b) => b.ms - a.ms)
    console.log(
      JSON.stringify(
        {
          fixture: fixturePath,
          score: Number(score.toFixed(4)),
          total: items.length,
          wrongStillDeniedTunable,
          wrongStillDeniedAll,
          wrongTotalTunable: items.filter((i) => i.label === "wrong" && TUNABLE_RULES.has(i.rule)).length,
          wrongTotalAll: items.filter((i) => i.label === "wrong").length,
          rightDenied,
          rightAllowed,
          p50Ms: Number(p50.toFixed(3)),
          p95Ms: Number(p95.toFixed(3)),
          wrongByRule,
          topSlow: slowest.slice(0, 15).map((s) => ({ ...s, ms: Number(s.ms.toFixed(2)) })),
        },
        null,
        2,
      ),
    )
  } else {
    console.log(score.toFixed(4))
  }
}

if (import.meta.main) {
  await main()
}
