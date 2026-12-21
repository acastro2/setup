import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import * as focus from "../src/policies/focus.ts"
import type { AgentFields } from "../src/policies/staleworker.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-nowrite-nudge-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_DISABLE = "inject-coding" // this file tests the focus nudges; the worker coding nudge is separate
  closeCore()
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent & AgentFields>): HarnessEvent & AgentFields => ({
  v: 1,
  event: "tool.after",
  tool: "opencode",
  session: "s_worker",
  parentSession: "s_parent",
  cwd: "/tmp/opencode",
  time: Date.now(),
  ...over,
})

const expectedNowrite = (n: number) =>
  `harness: ${n} tools and no file changed. Stop reading: start the change now, or report BLOCKED with what is missing.`

const expectedParent = (objective: string) =>
  `harness: worker "${objective}" used 60 tools with no file change. Check it, or cut its scope.`

test("worker with 0 writes: no plain nudge at 15/45, no-write nudge at 30 and 60, parent alerted once after 60", async () => {
  expect((focus as Record<string, unknown>).NOWRITE_AT).toBe(30)
  expect((focus as Record<string, unknown>).NOWRITE_PARENT_AT).toBe(60)

  const objective = "Lane A role management edge"
  await decide(ev({ event: "prompt", session: "s_parent", parentSession: null, prompt: "parent turn" }))
  await decide(ev({ event: "prompt", session: "s_worker", parentSession: "s_parent", prompt: `OBJECTIVE: ${objective}` }))

  for (let i = 1; i <= 65; i++) {
    const d = await decide(ev({ toolName: "read", input: { path: "/tmp/opencode/a.txt" } }))
    if (i === 30 || i === 60) {
      expect(d.context).toBe(expectedNowrite(i))
    } else {
      expect(d.context).toBeUndefined()
    }
  }

  const nudges = db
    .query("select data_json from journal where session_id = ? and event = 'focus.nudge' order by seq")
    .all("s_worker") as { data_json: string }[]
  expect(nudges.map((r) => JSON.parse(r.data_json))).toEqual([
    { count: 30, nowrite: 30, worker_session: "s_worker" },
    { count: 60, nowrite: 60, worker_session: "s_worker" },
  ])

  const alerts = db
    .query("select data_json from journal where session_id = ? and event = 'focus.parent' order by seq")
    .all("s_parent") as { data_json: string }[]
  expect(alerts).toHaveLength(1)
  expect(JSON.parse(alerts[0]!.data_json)).toMatchObject({
    worker_session: "s_worker",
    parent_session: "s_parent",
    count: 60,
    objective,
  })

  // Parent gets the alert once on its next tool.after, not again.
  const p1 = await decide(ev({ session: "s_parent", parentSession: null, toolName: "read", input: { path: "/tmp/opencode/p.txt" } }))
  expect(p1.context).toBe(expectedParent(objective))

  const p2 = await decide(ev({ session: "s_parent", parentSession: null, toolName: "read", input: { path: "/tmp/opencode/p.txt" } }))
  expect(p2.context).toBeUndefined()

  const delivered = db
    .query("select seq from journal where session_id = ? and event = 'focus.parent.delivered'")
    .all("s_parent")
  expect(delivered).toHaveLength(1)
})

test("worker that writes at call 10 then reads: plain nudge at 15, no-write nudge at call 40 (30 after write)", async () => {
  const objective = "Fix login redirect"
  await decide(ev({ event: "prompt", session: "s_parent", parentSession: null, prompt: "parent turn" }))
  await decide(ev({ event: "prompt", session: "s_worker", parentSession: "s_parent", prompt: `OBJECTIVE: ${objective}` }))

  for (let i = 1; i <= 45; i++) {
    const isWrite = i === 10
    const d = await decide(
      ev({
        toolName: isWrite ? "edit" : "read",
        input: { path: "/tmp/opencode/a.txt" },
      }),
    )
    if (i === 15) {
      expect(d.context).toBe(focus.focusText(objective))
    } else if (i === 40) {
      expect(d.context).toBe(expectedNowrite(30))
    } else {
      expect(d.context).toBeUndefined()
    }
  }

  const nudges = db
    .query("select data_json from journal where session_id = ? and event = 'focus.nudge' order by seq")
    .all("s_worker") as { data_json: string }[]
  expect(nudges.map((r) => JSON.parse(r.data_json))).toEqual([
    { count: 15, worker_session: "s_worker" },
    { count: 40, nowrite: 30, worker_session: "s_worker" },
  ])
})

test("failed writes do not reset counter; Claude subagent alerts parent without consuming alert itself", async () => {
  const objective = "Claude worker task"
  await decide(ev({ tool: "claude", event: "prompt", session: "s_claude", parentSession: null, prompt: "root" }))
  // Spawn row on parent so objectiveOf finds the Claude subagent objective.
  await decide(
    ev({
      tool: "claude",
      event: "tool.before",
      session: "s_claude",
      parentSession: null,
      toolName: "subagent",
      input: { prompt: `OBJECTIVE: ${objective}` },
    }),
  )

  for (let i = 1; i <= 61; i++) {
    const d = await decide(
      ev({
        tool: "claude",
        session: "s_claude",
        parentSession: null,
        agentId: "agent-1",
        toolName: i === 10 ? "edit" : "read",
        failed: i === 10,
        input: { path: "/tmp/opencode/a.txt" },
      }),
    )
    if (i === 30 || i === 60) {
      expect(d.context).toBe(expectedNowrite(i))
    } else {
      expect(d.context).toBeUndefined()
    }
  }

  // Call 61 was inside agent-1 and must NOT have consumed s_claude's parent alert.
  const p1 = await decide(
    ev({ tool: "claude", session: "s_claude", parentSession: null, toolName: "read", input: { path: "/tmp/opencode/p.txt" } }),
  )
  expect(p1.context).toBe(expectedParent(objective))

  const p2 = await decide(
    ev({ tool: "claude", session: "s_claude", parentSession: null, toolName: "read", input: { path: "/tmp/opencode/p.txt" } }),
  )
  expect(p2.context).toBeUndefined()
})
