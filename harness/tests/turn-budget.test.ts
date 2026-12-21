import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fromClaude } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed, setMode } from "../src/ledger/registry.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-turn-budget-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_TURN_BUDGET
  closeCore()
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_TURN_BUDGET
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s_root",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { command: "echo ok" },
  ...over,
})

test("default inject mode warns once at 120/150 and cap-warns once at 150/150 without denying or spamming", async () => {
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  for (let i = 1; i <= 119; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // 120th call: 80% warning injected once
  const warn = await decide(ev({ toolName: "shell", input: { command: "echo 120" } }))
  expect(warn.outcome).toBe("allow")
  expect(warn.ruleId).toBe("turn-budget")
  expect(warn.context).toBe(
    "Turn budget: 120/150 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )

  for (let i = 121; i <= 149; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // 150th call: cap-warn injected once, never denied
  const cap = await decide(ev({ toolName: "shell", input: { command: "echo 150" } }))
  expect(cap.outcome).toBe("allow")
  expect(cap.ruleId).toBe("turn-budget")
  expect(cap.context).toBe(
    "Turn budget reached (150/150 work calls). Consider wrapping up, summarizing, or handing off to a worker.",
  )

  // 151+ calls: allowed with no repeat cap-warn spam
  for (let i = 151; i <= 155; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // Journal recorded one warn and one cap-warn
  const rows = db
    .query("select turn, rule_id, outcome, data_json from journal where session_id = ? and event = 'turn.budget' order by seq")
    .all("s_root") as { turn: number; rule_id: string; outcome: string; data_json: string }[]
  const warns = rows.filter((r) => JSON.parse(r.data_json).kind === "warn")
  const capWarns = rows.filter((r) => JSON.parse(r.data_json).kind === "cap-warn")
  expect(warns).toHaveLength(1)
  expect(warns[0]).toMatchObject({ turn: 1, rule_id: "turn-budget", outcome: "warn" })
  expect(JSON.parse(warns[0]!.data_json)).toMatchObject({ kind: "warn", count: 120, budget: 150 })
  expect(capWarns).toHaveLength(1)
  expect(capWarns[0]).toMatchObject({ turn: 1, rule_id: "turn-budget", outcome: "warn" })
  expect(JSON.parse(capWarns[0]!.data_json)).toMatchObject({ kind: "cap-warn", count: 150, budget: 150 })

  // New prompt resets the budget
  await decide(ev({ event: "prompt", prompt: "continue" }))
  const fresh = await decide(ev({ toolName: "shell", input: { command: "echo fresh" } }))
  expect(fresh.outcome).toBe("allow")
  expect(fresh.context).toBeUndefined()
})

test("exempt tools are not counted toward the budget and never trigger warnings", async () => {
  process.env.HARNESS_TURN_BUDGET = "5"
  await decide(ev({ event: "prompt", prompt: "exempt test" }))

  // Many exempt tool calls do not consume budget
  const exemptCalls = [
    ev({ toolName: "read", input: { path: "/tmp/opencode/a.txt" } }),
    ev({ toolName: "grep", input: { pattern: "foo" } }),
    ev({ toolName: "glob", input: { pattern: "*.ts" } }),
    ev({ toolName: "subagent", input: { model: "cursor/gemini-4-hydrogen#High", agent: "explore", prompt: "check" } }),
    ev({ toolName: "mcp:harness:wrap_up", input: { session: "s_root" } }),
    ev({ toolName: "question", input: { questions: [] } }),
  ]
  for (let i = 0; i < 12; i++) {
    const d = await decide(exemptCalls[i % exemptCalls.length]!)
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // First 3 non-exempt work calls have no warning (budget 5, warnAt 4)
  for (let i = 1; i <= 3; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo work ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // Exempt call right before 4th work call still does not warn
  const ex = await decide(ev({ toolName: "read", input: { path: "/tmp/opencode/b.txt" } }))
  expect(ex.outcome).toBe("allow")
  expect(ex.context).toBeUndefined()

  // 4th non-exempt work call triggers 80% warn (4/5)
  const w = await decide(ev({ toolName: "shell", input: { command: "echo work 4" } }))
  expect(w.outcome).toBe("allow")
  expect(w.context).toContain("Turn budget: 4/5")
})

test("question.answered resets the budget window within the same turn", async () => {
  process.env.HARNESS_TURN_BUDGET = "5"
  await decide(ev({ event: "prompt", prompt: "same turn reset" }))

  for (let i = 1; i <= 3; i++) {
    expect((await decide(ev({ toolName: "shell", input: { command: `echo a${i}` } }))).context).toBeUndefined()
  }
  const w1 = await decide(ev({ toolName: "shell", input: { command: "echo a4" } }))
  expect(w1.context).toContain("Turn budget: 4/5")
  const c1 = await decide(ev({ toolName: "shell", input: { command: "echo a5" } }))
  expect(c1.context).toContain("Turn budget reached (5/5 work calls)")

  // Ask and answer a question within the same turn (no new prompt event)
  await decide(ev({ toolName: "question", input: { questions: [{ header: "H", question: "Q?", options: [] }] } }))
  await decide(ev({ event: "tool.after", toolName: "question", output: "yes" }))

  // Budget window restarted at 0: 3 calls silent, 4th warns again, 5th cap-warns again
  for (let i = 1; i <= 3; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo b${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }
  const w2 = await decide(ev({ toolName: "shell", input: { command: "echo b4" } }))
  expect(w2.context).toContain("Turn budget: 4/5")
  const c2 = await decide(ev({ toolName: "shell", input: { command: "echo b5" } }))
  expect(c2.context).toContain("Turn budget reached (5/5 work calls)")
})

test("explicit enforce mode denies non-exempt tools at cap and allows exempt tools", async () => {
  process.env.HARNESS_TURN_BUDGET = "10"
  seed(db)
  setMode(db, "turn-budget", "enforce")
  await decide(ev({ event: "prompt", prompt: "enforce mode" }))

  for (let i = 1; i <= 7; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  const w = await decide(ev({ toolName: "shell", input: { command: "echo 8" } }))
  expect(w.outcome).toBe("allow")
  expect(w.context).toBe(
    "Turn budget: 8/10 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )

  const ninth = await decide(ev({ toolName: "shell", input: { command: "echo 9" } }))
  expect(ninth.outcome).toBe("allow")
  expect(ninth.context).toBeUndefined()

  const tenth = await decide(ev({ toolName: "shell", input: { command: "echo 10" } }))
  expect(tenth.outcome).toBe("deny")
  expect(tenth.ruleId).toBe("turn-budget")
  expect(tenth.message).toBe(
    "Turn budget reached (10 tool calls). Stop and report to Alex: what is done, what is left, the next step. He can say continue for a fresh budget.",
  )

  // Other work tools also denied at cap
  const editDenied = await decide(ev({ toolName: "edit", input: { path: "/tmp/opencode/a.txt" } }))
  expect(editDenied.outcome).toBe("deny")
  expect(editDenied.ruleId).toBe("turn-budget")

  const wtDenied = await decide(ev({ toolName: "mcp:harness:worktree_new", input: { session: "s_root", name: "x" } }))
  expect(wtDenied.outcome).toBe("deny")
  expect(wtDenied.ruleId).toBe("turn-budget")

  // Exempt tools stay allowed at cap
  for (const call of [
    ev({ toolName: "question", input: { questions: [] } }),
    ev({ toolName: "askuserquestion", input: { questions: [] } }),
    ev({ toolName: "read", input: { path: "/tmp/opencode/a.txt" } }),
    ev({ toolName: "grep", input: { pattern: "foo" } }),
    ev({ toolName: "glob", input: { pattern: "*.ts" } }),
    ev({ toolName: "subagent", input: { model: "cursor/gemini-4-hydrogen#High", agent: "explore", prompt: "check" } }),
    ev({ toolName: "mcp:harness:wrap_up", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:workstream_update", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:verify", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:harness_query", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:agents", input: { session: "s_root" } }),
  ]) {
    const d = await decide(call)
    expect(d.outcome).toBe("allow")
  }
})

test("HARNESS_TURN_BUDGET overrides the default budget", async () => {
  process.env.HARNESS_TURN_BUDGET = "10"
  await decide(ev({ event: "prompt", prompt: "small budget" }))

  for (let i = 1; i <= 7; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  const w = await decide(ev({ toolName: "shell", input: { command: "echo 8" } }))
  expect(w.outcome).toBe("allow")
  expect(w.context).toBe(
    "Turn budget: 8/10 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )

  const ninth = await decide(ev({ toolName: "shell", input: { command: "echo 9" } }))
  expect(ninth.outcome).toBe("allow")
  expect(ninth.context).toBeUndefined()

  const tenth = await decide(ev({ toolName: "shell", input: { command: "echo 10" } }))
  expect(tenth.outcome).toBe("allow")
  expect(tenth.ruleId).toBe("turn-budget")
  expect(tenth.context).toBe(
    "Turn budget reached (10/10 work calls). Consider wrapping up, summarizing, or handing off to a worker.",
  )
})

test("worker sessions (OpenCode child and Claude subagent) are never counted or blocked", async () => {
  process.env.HARNESS_TURN_BUDGET = "5"

  // OpenCode child session
  await decide(ev({ event: "prompt", session: "s_worker", parentSession: "s_root", prompt: "work" }))
  for (let i = 1; i <= 10; i++) {
    const d = await decide(ev({ session: "s_worker", parentSession: "s_root", toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }
  const workerRows = db.query("select 1 from journal where session_id = 's_worker' and event = 'turn.budget'").all()
  expect(workerRows).toHaveLength(0)

  // Claude subagent shares parent session_id with agent_id; must neither block nor consume root turn budget
  await decide(fromClaude("prompt", { session_id: "c_root", cwd: "/tmp/opencode", prompt: "turn 1" }))
  for (let i = 1; i <= 10; i++) {
    const d = await decide(
      fromClaude("tool.before", {
        session_id: "c_root",
        agent_id: "agent-1",
        cwd: "/tmp/opencode",
        tool_name: "Bash",
        tool_input: { command: `echo sub ${i}` },
      }),
    )
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // Root calls start fresh at 1..3 (no inject yet; budget is 5, warn is 4)
  for (let i = 1; i <= 3; i++) {
    const d = await decide(
      fromClaude("tool.before", {
        session_id: "c_root",
        cwd: "/tmp/opencode",
        tool_name: "Bash",
        tool_input: { command: `echo root ${i}` },
      }),
    )
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }
  const rootWarn = await decide(
    fromClaude("tool.before", {
      session_id: "c_root",
      cwd: "/tmp/opencode",
      tool_name: "Bash",
      tool_input: { command: "echo root 4" },
    }),
  )
  expect(rootWarn.outcome).toBe("allow")
  expect(rootWarn.context).toBe(
    "Turn budget: 4/5 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )
})
