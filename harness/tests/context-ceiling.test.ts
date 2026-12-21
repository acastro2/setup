import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed, setMode } from "../src/ledger/registry.ts"
import { clearContextCeilingCache } from "../src/policies/contextceiling.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let opencodeDbPath: string
let db: Database

function writeOpenCodeRows(
  path: string,
  rows: Array<{ session_id: string; time_created: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>,
): void {
  const ocdb = new Database(path, { create: true })
  ocdb.exec(`
    create table if not exists session_message (
      id text primary key,
      session_id text not null,
      type text not null,
      seq integer not null,
      time_created integer not null,
      time_updated integer not null,
      data text not null
    );
    delete from session_message;
  `)
  const ins = ocdb.query(
    "insert into session_message(id, session_id, type, seq, time_created, time_updated, data) values(?, ?, 'assistant', ?, ?, ?, ?)",
  )
  rows.forEach((r, i) => {
    const data = {
      model: { id: "opus", providerID: "claude-agent" },
      tokens: {
        input: r.input ?? 0,
        output: r.output ?? 0,
        cache: { read: r.cacheRead ?? 0, write: r.cacheWrite ?? 0 },
      },
    }
    ins.run(`msg_${i}`, r.session_id, i + 1, r.time_created, r.time_created, JSON.stringify(data))
  })
  ocdb.close()
}

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-context-ceiling-"))
  opencodeDbPath = join(dir, "opencode.db")
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_OPENCODE_DB = opencodeDbPath
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_CONTEXT_CEILING
  delete process.env.HARNESS_CONTEXT_CEILING_DENY
  clearContextCeilingCache()
  closeCore()
  db = openLedger()
  seed(db)
})

afterEach(() => {
  clearContextCeilingCache()
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_CONTEXT_CEILING
  delete process.env.HARNESS_CONTEXT_CEILING_DENY
  rmSync(dir, { recursive: true, force: true })
})

const BASE_TIME = Date.parse("2026-12-06T12:00:00Z")

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s_root",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: BASE_TIME,
  toolName: "shell",
  input: { command: "echo ok" },
  ...over,
})

test("is off by default even above hard ceiling", async () => {
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: BASE_TIME - 5_000, input: 50_000, cacheRead: 550_000 },
  ])
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  const d = await decide(ev({ toolName: "shell", input: { command: "echo ok" } }))
  expect(d.outcome).toBe("allow")
  expect(d.context).toBeUndefined()
  expect(d.ruleId).toBeUndefined()
})

test("allows with no injected context when below soft ceiling", async () => {
  setMode(db, "context-ceiling", "enforce")
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: BASE_TIME - 5_000, input: 10_000, output: 50_000, cacheRead: 350_000, cacheWrite: 20_000 },
  ])
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  const d = await decide(ev({ toolName: "shell", input: { command: "echo ok" } }))
  expect(d.outcome).toBe("allow")
  expect(d.context).toBeUndefined()
  expect(d.ruleId).toBeUndefined()
})

test("warns once per turn between soft and hard ceiling", async () => {
  setMode(db, "context-ceiling", "enforce")
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: BASE_TIME - 5_000, input: 10_000, cacheRead: 420_000, cacheWrite: 20_000 },
  ])
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  const first = await decide(ev({ toolName: "shell", input: { command: "echo 1" } }))
  expect(first.outcome).toBe("allow")
  expect(first.ruleId).toBe("context-ceiling")
  expect(first.context).toContain("Context ceiling: ~450k / 550k tokens")

  const second = await decide(ev({ time: BASE_TIME + 1_000, toolName: "shell", input: { command: "echo 2" } }))
  expect(second.outcome).toBe("allow")
  expect(second.context).toBeUndefined()

  const warns = db
    .query("select turn, rule_id, outcome, data_json from journal where session_id = ? and event = 'context.ceiling'")
    .all("s_root") as { turn: number; rule_id: string; outcome: string; data_json: string }[]
  expect(warns).toHaveLength(1)
  expect(warns[0]).toMatchObject({ turn: 1, rule_id: "context-ceiling", outcome: "warn" })
  expect(JSON.parse(warns[0]!.data_json)).toMatchObject({ kind: "warn", avg_tokens: 450_000, soft: 400_000, hard: 550_000 })
})

test("denies non-exempt tools at/above hard ceiling and allows exempt tools", async () => {
  setMode(db, "context-ceiling", "enforce")
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: BASE_TIME - 5_000, input: 10_000, cacheRead: 530_000, cacheWrite: 20_000 },
  ])
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  const shellDenied = await decide(ev({ toolName: "shell", input: { command: "echo nope" } }))
  expect(shellDenied.outcome).toBe("deny")
  expect(shellDenied.ruleId).toBe("context-ceiling")
  expect(shellDenied.message).toBe(
    "Context ceiling reached (~560k / 550k tokens). Stop, summarize, or hand off to a fresh session. Alex can say continue to raise the ceiling by 100k.",
  )

  const editDenied = await decide(ev({ toolName: "edit", input: { path: "/tmp/opencode/a.txt" } }))
  expect(editDenied.outcome).toBe("deny")
  expect(editDenied.ruleId).toBe("context-ceiling")

  for (const call of [
    ev({ toolName: "question", input: { questions: [] } }),
    ev({ toolName: "read", input: { path: "/tmp/opencode/a.txt" } }),
    ev({ toolName: "subagent", input: { model: "cursor/gemini-4-hydrogen#High", agent: "explore", prompt: "check" } }),
    ev({ toolName: "mcp:harness:wrap_up", input: { session: "s_root" } }),
  ]) {
    const d = await decide(call)
    expect(d.outcome).toBe("allow")
  }
})

test("new prompt raises effective hard ceiling by +100k after prior deny and denies again above new ceiling", async () => {
  setMode(db, "context-ceiling", "enforce")
  // Turn 1: 560k -> denied against 550k hard ceiling
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: BASE_TIME - 5_000, input: 10_000, cacheRead: 550_000 },
  ])
  await decide(ev({ event: "prompt", prompt: "turn 1" }))
  const t1Deny = await decide(ev({ toolName: "shell", input: { command: "echo t1" } }))
  expect(t1Deny.outcome).toBe("deny")
  expect(t1Deny.ruleId).toBe("context-ceiling")

  // Turn 2: new prompt raises effective hard ceiling to 560k + 100k = 660k
  const t2 = BASE_TIME + 60_000
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: t2 - 5_000, input: 20_000, cacheRead: 550_000 },
  ])
  await decide(ev({ event: "prompt", time: t2, prompt: "continue" }))

  const t2Allow = await decide(ev({ time: t2 + 1_000, toolName: "shell", input: { command: "echo t2" } }))
  expect(t2Allow.outcome).toBe("allow")
  expect(t2Allow.ruleId).toBe("context-ceiling")
  expect(t2Allow.context).toContain("~570k / 660k tokens")

  // Later in turn 2 (after memo window): context grows to 665k -> denied against 660k
  const t2High = t2 + 60_000
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_root", time_created: t2High - 5_000, input: 15_000, cacheRead: 650_000 },
  ])
  const t2Deny = await decide(ev({ time: t2High + 1_000, toolName: "shell", input: { command: "echo t2-high" } }))
  expect(t2Deny.outcome).toBe("deny")
  expect(t2Deny.ruleId).toBe("context-ceiling")
  expect(t2Deny.message).toBe(
    "Context ceiling reached (~665k / 660k tokens). Stop, summarize, or hand off to a fresh session. Alex can say continue to raise the ceiling by 100k.",
  )
})

test("worker session with parent_session_id is exempt even above hard ceiling", async () => {
  setMode(db, "context-ceiling", "enforce")
  writeOpenCodeRows(opencodeDbPath, [
    { session_id: "s_worker", time_created: BASE_TIME - 5_000, input: 50_000, cacheRead: 600_000 },
  ])
  await decide(ev({ event: "prompt", session: "s_worker", parentSession: "s_root", prompt: "work" }))

  const d = await decide(ev({ session: "s_worker", parentSession: "s_root", toolName: "shell", input: { command: "echo worker" } }))
  expect(d.outcome).toBe("allow")
  expect(d.context).toBeUndefined()

  const rows = db.query("select 1 from journal where session_id = 's_worker' and event = 'context.ceiling'").all()
  expect(rows).toHaveLength(0)
})
