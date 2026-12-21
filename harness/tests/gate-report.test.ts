import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
  countNudgesWithRaw,
  isMachinePrompt,
  isMachineSessionFirstPrompt,
  isNudgePrompt,
  nextFridayChicago,
  runGateReport,
} from "../src/jobs/gate-report.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"

const DAY = 24 * 3_600_000

test("isNudgePrompt classifies short nudges and rejects substantive prompts", () => {
  for (const s of ["continue", "Continue.", "ok", "OK!", "go", "go!", "is it done", "is it done?", "?", "???"]) {
    expect(isNudgePrompt(s)).toBe(true)
  }
  for (const s of ["", "   ", "ok, fix the bug in foo.ts", "continue implementing gate-report", "what is the status of PR 42?"]) {
    expect(isNudgePrompt(s)).toBe(false)
  }
})

test("runGateReport counts gate decisions, refusal factor means, and continue rate from fixed journal rows", async () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-gate-report-test-"))
  const db = openLedger(join(dir, "ledger.db"))
  try {
    const now = Date.UTC(2026, 11, 5, 19, 0, 0) // Saturday 2026-12-05 13:00 America/Chicago
    upsertSession(db, { id: "root-1", tool: "opencode" })
    upsertSession(db, { id: "sub-1", tool: "opencode", parent_session_id: "root-1" })
    upsertSession(db, { id: "machine-1", tool: "opencode" })
    upsertSession(db, { id: "machine-2", tool: "opencode" })

    // Gate rows in last 7 days
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 10, p: 0.9, factors: { covers: 0.9, flaky: 0.1, prod: 0.8 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 11, p: 0.85, factors: { covers: 0.7, flaky: 0.3 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "allow",
      data: { decision: "unsure", repo: "acastro2/alex-skills", pr: 12, p: 0.5 },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "allow",
      data: { decision: "unrelated", repo: "acastro2/alex-skills", pr: 13, p: 0.1 },
    })
    // Jev >= 0.80 now warns and asks Alex (outcome allow): it is "unsure", never a pass and never a refusal.
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "allow",
      data: { decision: "warn", repo: "acastro2/alex-skills", pr: 14, p: 0.9, factors: { covers: 0.9 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 3 * DAY,
      event: "deploy.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "org/app", run_id: 99, p: 0.92, factors: { destroy: 0.95, scope: 0.85, data: 0.6 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "deploy.gate",
      outcome: "allow",
      data: { decision: "match", repo: "org/app", run_id: 100, p: 0.08 },
    })
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "review.gate",
      outcome: "allow",
      data: { decision: "clean", repo: "org/app", pr: 55, p: 0.05 },
    })
    // Out-of-window gate row (8 days ago): must not be counted
    append(db, {
      session_id: "root-1",
      time: now - 8 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 1, p: 0.99, factors: { covers: 1 } },
    })

    // Root prompts in last 7 days: 2 nudges / 4 Alex prompts = 50% (plus 2 injected machine prompts)
    for (const text of [
      "continue",
      "is it done?",
      "fix the login bug",
      "add a timeout to fetch",
      "<background-result>done</background-result>",
      "Harness verified worker abc123",
    ]) {
      append(db, { session_id: "root-1", time: now - DAY, event: "prompt", prompt_text: text })
    }
    // Machine root sessions: excluded entirely (both numerator and denominator)
    append(db, { session_id: "machine-1", time: now - 9 * DAY, event: "prompt", prompt_text: "You are a subagent spawned by another session." })
    append(db, { session_id: "machine-1", time: now - DAY, event: "prompt", prompt_text: "continue" })
    append(db, { session_id: "machine-2", time: now - DAY, event: "prompt", prompt_text: "Do this\nHARNESS-CONTRACT v1" })
    append(db, { session_id: "machine-2", time: now - DAY + 1000, event: "prompt", prompt_text: "ok" })
    // Subagent prompt in last 7 days: must be excluded
    append(db, { session_id: "sub-1", time: now - DAY, event: "prompt", prompt_text: "continue" })

    // Root prompts in previous 7 days (8..14d ago): 1 nudge / 4 total = 25%
    for (const text of ["ok.", "review PR 5", "check the deploy logs", "run the migration"]) {
      append(db, { session_id: "root-1", time: now - 10 * DAY, event: "prompt", prompt_text: text })
    }

    const outDir = join(dir, "reports")
    const summary = await runGateReport(db, { now, outDir, noGh: true })
    expect(summary).toContain("8 gate events")
    expect(summary).toContain("3 refusals")
    expect(summary).toContain("continue 50.0%")

    const reportFile = join(outDir, "gate-2026-12-05.md")
    expect(existsSync(reportFile)).toBe(true)
    const md = readFileSync(reportFile, "utf8")
    expect(md).toContain("Next run: Friday 2026-12-11 18:00 America/Chicago.")
    expect(md).toContain("| `ci.gate` | 5 | 2 | 2 | 1 |")
    expect(md).toContain("| `deploy.gate` | 2 | 1 | 0 | 1 |")
    expect(md).toContain("| `review.gate` | 1 | 0 | 0 | 1 |")
    expect(md).toContain("covers=0.80 (n=2)")
    expect(md).toContain("flaky=0.20 (n=2)")
    expect(md).toContain("prod=0.80 (n=1)")
    // First run shows both filtered and raw rates
    expect(md).toContain("| Filtered (Alex only) | Last 7 days | 2 | 4 | 50.0% | +25.0 pp |")
    expect(md).toContain("| Filtered (Alex only) | Previous 7 days | 1 | 4 | 25.0% | — |")
    expect(md).toContain("| Raw (all root prompts, first-run baseline) | Last 7 days | 4 | 9 | 44.4% |")

    const row = db
      .query("select event, outcome, reason, data_json from journal where event = 'report.gate' order by seq desc limit 1")
      .get() as { event: string; outcome: string; reason: string; data_json: string } | null
    expect(row).not.toBeNull()
    expect(row!.outcome).toBe("ok")
    expect(row!.reason).toBe(reportFile)
    const data = JSON.parse(row!.data_json)
    expect(data.gates["ci.gate"].refuse).toBe(2)
    expect(data.gates["ci.gate"].unsure).toBe(2)
    expect(data.gates["ci.gate"].refusalFactors.covers).toEqual({ mean: 0.8, n: 2 })
    expect(data.gates["deploy.gate"].refusalFactors.destroy).toEqual({ mean: 0.95, n: 1 })
    expect(data.nudge.current).toEqual({ nudges: 2, total: 4, rate: 0.5 })
    expect(data.nudge.previous).toEqual({ nudges: 1, total: 4, rate: 0.25 })
    expect(data.nudge.delta_pp).toBe(25)
    expect(data.nudge.raw_current).toEqual({ nudges: 4, total: 9, rate: 0.4444 })

    // Second run omits raw baseline rows
    await runGateReport(db, { now: now + 60_000, outDir, noGh: true })
    const md2 = readFileSync(reportFile, "utf8")
    expect(md2).not.toContain("first-run baseline")
    expect(md2).toContain("| Last 7 days | 2 | 4 | 50.0% | +25.0 pp |")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("machine-session and single-prompt filters exclude automated prompts from countNudgesWithRaw", () => {
  for (const s of [
    "You are a subagent spawned by another session.",
    "Make exactly these tool calls now",
    "Calls: [ { \"tool\": \"read\" } ]",
    "OBJECTIVE: fix foo",
    "<task><summary>Goal</summary></task>",
    "Please run this.\nHARNESS-CONTRACT v1",
  ]) {
    expect(isMachineSessionFirstPrompt(s)).toBe(true)
  }
  expect(isMachineSessionFirstPrompt("fix the login bug")).toBe(false)

  for (const s of [
    "<background-result id=\"1\">ok</background-result>",
    "Harness verified worker ses_123",
    "[stop-proof] missing output",
    "State restored after compaction: ...",
    "Workstream has no objective set",
    "<system-reminder>stay focused</system-reminder>",
    "<conversation-checkpoint>v1</conversation-checkpoint>",
  ]) {
    expect(isMachinePrompt(s)).toBe(true)
  }
  expect(isMachinePrompt("continue")).toBe(false)
  expect(nextFridayChicago(Date.UTC(2026, 11, 5, 19, 0, 0))).toBe("Friday 2026-12-11 18:00 America/Chicago")

  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-gate-filter-test-"))
  const db = openLedger(join(dir, "ledger.db"))
  try {
    const now = Date.UTC(2026, 11, 5, 19, 0, 0)
    const since = now - 7 * DAY
    for (const id of ["alex", "m-sub", "m-calls", "m-task", "m-obj"]) upsertSession(db, { id, tool: "opencode" })

    append(db, { session_id: "alex", time: now - DAY, event: "prompt", prompt_text: "fix bug" })
    append(db, { session_id: "alex", time: now - DAY + 1, event: "prompt", prompt_text: "ok" })
    append(db, { session_id: "alex", time: now - DAY + 2, event: "prompt", prompt_text: "[stop-nudge] keep going" })
    append(db, { session_id: "alex", time: now - DAY + 3, event: "prompt", prompt_text: "State restored after compaction" })
    append(db, { session_id: "m-sub", time: now - DAY, event: "prompt", prompt_text: "Make exactly these tool calls" })
    append(db, { session_id: "m-sub", time: now - DAY + 1, event: "prompt", prompt_text: "continue" })
    append(db, { session_id: "m-calls", time: now - DAY, event: "prompt", prompt_text: "Calls: [{\"tool\":\"x\"}]" })
    append(db, { session_id: "m-task", time: now - DAY, event: "prompt", prompt_text: "<task>do it</task>" })
    append(db, { session_id: "m-obj", time: now - DAY, event: "prompt", prompt_text: "OBJECTIVE: ship" })

    const res = countNudgesWithRaw(db, since, now)
    expect(res.filtered).toEqual({ nudges: 1, total: 2, rate: 0.5 })
    expect(res.raw).toEqual({ nudges: 2, total: 9, rate: 0.2222 })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
