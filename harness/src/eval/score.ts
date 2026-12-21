// Autoresearch Verify script: replays eval-fixtures/labeled.jsonl (or --fixture / HARNESS_EVAL_FIXTURE)
// through the worktree harness and prints ONE composite score (lower is better):
//   score = (# labeled-wrong items still denied/sent back on TUNABLE rules) + (p95 decide() ms / 10)
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fromClaude, fromOpenCode } from "../adapters/normalize.ts"
import { closeCore, decide } from "../core.ts"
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

async function main() {
  const detail = process.argv.includes("--detail")
  const fixturePath = resolveFixturePath()
  const items = readLabeled(fixturePath)

  mkdirSync("/tmp/opencode", { recursive: true })
  const stateDir = mkdtempSync(join("/tmp/opencode", "ar-score-"))
  process.env.HARNESS_STATE_DIR = stateDir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_NO_GH = "1"

  const latencies: number[] = []
  let wrongStillDeniedTunable = 0
  let wrongStillDeniedAll = 0
  let rightDenied = 0
  let rightAllowed = 0
  const wrongByRule: Record<string, number> = {}
  const latencyByEvent: Record<string, number[]> = {}
  const slowest: Array<{ ms: number; rule: string; event: string; tool?: string; snippet: string }> = []

  try {
    // Warm up ledger open once on a benign no-op session.start so item 0 doesn't include SQLite migration
    await decide({
      v: 1,
      event: "session.start",
      tool: "opencode",
      session: "ar-warmup",
      cwd: "/tmp",
      time: Date.now(),
    })

    for (const item of items) {
      const ev = eventFromEvalCall(item.call)
      const t0 = performance.now()
      const d = await decide(ev)
      const ms = performance.now() - t0
      latencies.push(ms)

      const denied = d.outcome === "deny" || d.outcome === "ask"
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
            : String(item.call.input?.command ?? JSON.stringify(item.call.input ?? {}))
                .slice(0, 100)
                .replace(/\s+/g, " ")
        slowest.push({ ms, rule: item.rule, event: item.call.event, tool: item.call.tool, snippet })
      }
    }
  } finally {
    closeCore()
    rmSync(stateDir, { recursive: true, force: true })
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
