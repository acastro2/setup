import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { seed, setMode } from "../src/ledger/registry.ts"
import { ulid } from "../src/ledger/ulid.ts"
import { RULE, THROTTLE_MS, interruptPath, staleInjections, staleMs, staleWorkers } from "../src/policies/staleworker.ts"
import type { HarnessEvent } from "../src/types.ts"
import { checkConflicts } from "../src/waker/conflicts.ts"
import { landMergedWorktrees, wakerTick } from "../src/waker/waker.ts"

const MIN = 60_000
let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join("/tmp/opencode", "harness-stale-escalate-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_STALE_WORKER_MIN
  db = openLedger()
  seed(db)
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_STALE_WORKER_MIN
  rmSync(dir, { recursive: true, force: true })
})

function seedWorker(opts: {
  tool: "opencode" | "claude"
  bornAt: number
  parent?: string
  session?: string
  goal?: string
}): { workerId: string; parent: string; session: string } {
  const parent = opts.parent ?? `p_${opts.tool}`
  const session = opts.session ?? (opts.tool === "opencode" ? "ses_worker01abc" : "agent-worker01abc")
  const workerId = ulid(opts.bornAt)
  upsertSession(db, { id: parent, tool: opts.tool })
  upsertSession(db, { id: session, tool: opts.tool, parent_session_id: parent })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_activity) values(?,?,?,?)").run(
    workerId,
    parent,
    session,
    null,
  )
  append(db, {
    session_id: parent,
    time: opts.bornAt,
    event: "tool.after",
    data: { workerId, workerSession: session, agent_id: session, goal: opts.goal ?? "build feature" },
  })
  return { workerId, parent, session }
}

function parentEvent(tool: "opencode" | "claude", session: string, time: number): HarnessEvent {
  return {
    v: 1,
    event: "prompt",
    tool,
    session,
    cwd: process.cwd(),
    time,
    prompt: "status",
  }
}

test("default stale threshold is 8 minutes and HARNESS_STALE_WORKER_MIN overrides it", () => {
  expect(staleMs()).toBe(8 * MIN)
  const t0 = Date.now() - 2 * 3600_000
  seedWorker({ tool: "opencode", bornAt: t0 })

  expect(staleWorkers(db, t0 + 7 * MIN + 59_000, "p_opencode", false)).toHaveLength(0)
  expect(staleWorkers(db, t0 + 8 * MIN, "p_opencode", false)).toHaveLength(1)

  process.env.HARNESS_STALE_WORKER_MIN = "20"
  expect(staleMs()).toBe(20 * MIN)
  expect(staleWorkers(db, t0 + 19 * MIN, "p_opencode", false)).toHaveLength(0)
  expect(staleWorkers(db, t0 + 20 * MIN, "p_opencode", false)).toHaveLength(1)
})

test("OpenCode worker gets 2 nudges, then escalates by calling interrupt API, journals worker.aborted, and stops nudging", async () => {
  const t0 = Date.now() - 4 * 3600_000
  const { workerId, parent, session } = seedWorker({ tool: "opencode", bornAt: t0, goal: "ship api" })
  const sent: string[] = []
  const cmds: string[][] = []
  const deliver = async (m: { text: string }) => {
    sent.push(m.text)
    return { ok: true, via: "test" }
  }
  const run = async (cmd: string[]) => {
    cmds.push(cmd)
    return { code: 0, stdout: "", stderr: "" }
  }

  // 1st nudge at +8 min
  await wakerTick(db, { deliver, run, now: () => t0 + 8 * MIN })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain("has been idle since")
  expect(cmds).toHaveLength(0)

  // Throttled inside THROTTLE_MS
  await wakerTick(db, { deliver, run, now: () => t0 + 20 * MIN })
  expect(sent).toHaveLength(1)

  // 2nd nudge after THROTTLE_MS
  const t2 = t0 + 8 * MIN + THROTTLE_MS + 1000
  await wakerTick(db, { deliver, run, now: () => t2 })
  expect(sent).toHaveLength(2)
  expect(sent[1]).toContain("has been idle since")
  expect(cmds).toHaveLength(0)

  // 3rd due nudge escalates: aborts OpenCode worker and tells parent once
  const t3 = t2 + THROTTLE_MS + 1000
  await wakerTick(db, { deliver, run, now: () => t3 })
  expect(cmds).toEqual([["opencode", "api", "post", interruptPath(session)]])
  expect(sent).toHaveLength(3)
  expect(sent[2]).toContain("was idle since")
  expect(sent[2]).toContain("did not answer 2 nudges. The harness stopped it. Retry it or drop it.")

  const aborted = db
    .query("select outcome, data_json from journal where event = 'worker.aborted' and json_extract(data_json, '$.worker_id') = ?")
    .all(workerId) as { outcome: string; data_json: string }[]
  expect(aborted).toHaveLength(1)
  expect(aborted[0]!.outcome).toBe("ok")

  const ended = db.query("select ended_at from sessions where id = ?").get(session) as { ended_at: number | null }
  expect(ended.ended_at).toBe(t3)

  const staleRows = db
    .query("select outcome, data_json from journal where event = 'worker.stale' and json_extract(data_json, '$.worker_id') = ? order by seq")
    .all(workerId) as { outcome: string; data_json: string }[]
  expect(staleRows.map((r) => r.outcome)).toEqual(["delivered", "delivered", "escalated"])
  expect(JSON.parse(staleRows[2]!.data_json).escalated).toBe(true)

  // 4th due time: no more nudges from either waker or inject
  const t4 = t3 + THROTTLE_MS + 1000
  await wakerTick(db, { deliver, run, now: () => t4 })
  expect(sent).toHaveLength(3)
  expect(cmds).toHaveLength(1)
  expect(staleInjections({ db, ev: parentEvent("opencode", parent, t4), turn: 2 }, () => ({ code: 0, stdout: "", stderr: "" }))).toHaveLength(0)
})

test("OpenCode abort failure reports dead worker with manual stop text and stops nudging", async () => {
  const t0 = Date.now() - 4 * 3600_000
  const { workerId, session } = seedWorker({ tool: "opencode", bornAt: t0, goal: "fix lint" })
  const sent: string[] = []
  const cmds: string[][] = []
  const deliver = async (m: { text: string }) => {
    sent.push(m.text)
    return { ok: true, via: "test" }
  }
  const runFail = async (cmd: string[]) => {
    cmds.push(cmd)
    return { code: 1, stdout: "", stderr: "connection refused" }
  }

  const t1 = t0 + 8 * MIN
  const t2 = t1 + THROTTLE_MS + 1000
  const t3 = t2 + THROTTLE_MS + 1000
  await wakerTick(db, { deliver, run: runFail, now: () => t1 })
  await wakerTick(db, { deliver, run: runFail, now: () => t2 })
  await wakerTick(db, { deliver, run: runFail, now: () => t3 })

  expect(cmds).toEqual([["opencode", "api", "post", interruptPath(session)]])
  expect(sent).toHaveLength(3)
  expect(sent[2]).toContain("is dead since")
  expect(sent[2]).toContain(`opencode api post "${interruptPath(session)}"`)
  expect(sent[2]).toContain("and retry or drop it. No more nudges.")

  const aborted = db
    .query("select outcome, reason from journal where event = 'worker.aborted' and json_extract(data_json, '$.worker_id') = ?")
    .get(workerId) as { outcome: string; reason: string }
  expect(aborted.outcome).toBe("failed")
  expect(aborted.reason).toContain("connection refused")
})

test("Claude escalation never calls the runner, uses TaskStop text, and new worker activity resets the count", async () => {
  const t0 = Date.now() - 5 * 3600_000
  const { workerId, parent, session } = seedWorker({ tool: "claude", bornAt: t0, goal: "audit config" })
  const cmds: string[][] = []
  const syncRun = (cmd: string[]) => {
    cmds.push(cmd)
    return { code: 0, stdout: "", stderr: "" }
  }

  // 2 nudges via inject path, plus one failed waker row that must not count
  const t1 = t0 + 8 * MIN
  const inj1 = staleInjections({ db, ev: parentEvent("claude", parent, t1), turn: 1 }, syncRun)
  expect(inj1).toHaveLength(1)
  expect(inj1[0]!.text).toContain("has been idle since")

  append(db, {
    session_id: parent,
    time: t1 + 5 * MIN,
    event: "worker.stale",
    rule_id: RULE,
    outcome: "failed",
    data: { worker_id: workerId, worker_session: session, idle_since: t0, via: "waker" },
  })

  const t2 = t1 + THROTTLE_MS + 1000
  const inj2 = staleInjections({ db, ev: parentEvent("claude", parent, t2), turn: 2 }, syncRun)
  expect(inj2).toHaveLength(1)
  expect(inj2[0]!.text).toContain("has been idle since")

  // 3rd due time escalates without calling runner
  const t3 = t2 + THROTTLE_MS + 1000
  const inj3 = staleInjections({ db, ev: parentEvent("claude", parent, t3), turn: 3 }, syncRun)
  expect(cmds).toHaveLength(0)
  expect(inj3).toHaveLength(1)
  expect(inj3[0]!.text).toContain("is dead since")
  expect(inj3[0]!.text).toContain(`TaskStop with {"task_id": "${session}"}`)
  expect(inj3[0]!.text).toContain("and retry or drop it. No more nudges.")

  // No more nudges after escalation
  const t4 = t3 + THROTTLE_MS + 1000
  expect(staleInjections({ db, ev: parentEvent("claude", parent, t4), turn: 4 }, syncRun)).toHaveLength(0)
  expect(cmds).toHaveLength(0)

  // New worker activity resets count and escalation
  const tAct = t4 + 2 * MIN
  append(db, { session_id: parent, time: tAct, event: "tool.after", data: { agent_id: session, tool: "read" } })
  const t5 = tAct + 8 * MIN
  const inj5 = staleInjections({ db, ev: parentEvent("claude", parent, t5), turn: 5 }, syncRun)
  expect(inj5).toHaveLength(1)
  expect(inj5[0]!.text).toContain("has been idle since")
  expect(inj5[0]!.text).not.toContain("No more nudges")
})

test("advise mode records nudges and escalation without aborting or sending", async () => {
  setMode(db, RULE, "advise")
  const t0 = Date.now() - 4 * 3600_000
  const { workerId } = seedWorker({ tool: "opencode", bornAt: t0, goal: "check advise" })
  const sent: string[] = []
  const cmds: string[][] = []
  const deliver = async (m: { text: string }) => {
    sent.push(m.text)
    return { ok: true, via: "test" }
  }
  const run = async (cmd: string[]) => {
    cmds.push(cmd)
    return { code: 0, stdout: "", stderr: "" }
  }

  const t1 = t0 + 8 * MIN
  const t2 = t1 + THROTTLE_MS + 1000
  const t3 = t2 + THROTTLE_MS + 1000
  const t4 = t3 + THROTTLE_MS + 1000
  await wakerTick(db, { deliver, run, now: () => t1 })
  await wakerTick(db, { deliver, run, now: () => t2 })
  await wakerTick(db, { deliver, run, now: () => t3 })
  await wakerTick(db, { deliver, run, now: () => t4 })

  expect(sent).toHaveLength(0)
  expect(cmds).toHaveLength(0)
  const rows = db
    .query("select outcome, data_json from journal where event = 'worker.stale' and json_extract(data_json, '$.worker_id') = ? order by seq")
    .all(workerId) as { outcome: string; data_json: string }[]
  expect(rows.map((r) => r.outcome)).toEqual(["advise", "advise", "advise"])
  expect(JSON.parse(rows[2]!.data_json).escalated).toBe(true)
})

test("active parent OpenCode escalation via staleInjections aborts worker and journals escalated", () => {
  const t0 = Date.now() - 4 * 3600_000
  const { workerId, parent, session } = seedWorker({ tool: "opencode", bornAt: t0, goal: "sync path" })
  const cmds: string[][] = []
  const syncRun = (cmd: string[]) => {
    cmds.push(cmd)
    return { code: 0, stdout: "", stderr: "" }
  }

  const t1 = t0 + 8 * MIN
  const t2 = t1 + THROTTLE_MS + 1000
  const t3 = t2 + THROTTLE_MS + 1000
  expect(staleInjections({ db, ev: parentEvent("opencode", parent, t1), turn: 1 }, syncRun)).toHaveLength(1)
  expect(staleInjections({ db, ev: parentEvent("opencode", parent, t2), turn: 2 }, syncRun)).toHaveLength(1)
  expect(cmds).toHaveLength(0)

  const inj3 = staleInjections({ db, ev: parentEvent("opencode", parent, t3), turn: 3 }, syncRun)
  expect(cmds).toEqual([["opencode", "api", "post", interruptPath(session)]])
  expect(inj3).toHaveLength(1)
  expect(inj3[0]!.text).toContain("The harness stopped it. Retry it or drop it.")

  const aborted = db
    .query("select outcome from journal where event = 'worker.aborted' and json_extract(data_json, '$.worker_id') = ?")
    .all(workerId) as { outcome: string }[]
  expect(aborted.map((r) => r.outcome)).toEqual(["ok"])
  const ended = db.query("select ended_at from sessions where id = ?").get(session) as { ended_at: number | null }
  expect(ended.ended_at).toBe(t3)

  // Subsequent due time stays silent
  expect(staleInjections({ db, ev: parentEvent("opencode", parent, t3 + THROTTLE_MS + 1000), turn: 4 }, syncRun)).toHaveLength(0)
})

test("landMergedWorktrees deduplicates git fetch per repo with 10m cooldown", () => {
  const t0 = 1_700_000_000_000
  const addWt = (id: string, repo: string, path: string, branch: string) =>
    db
      .query("insert into worktrees(id, repo, path, branch, state, created_at) values(?, ?, ?, ?, 'active', ?)")
      .run(id, repo, path, branch, t0)

  addWt("wt_a1", "/repo/a", "/wt/a1", "br-a1")
  addWt("wt_a2", "/repo/a", "/wt/a2", "br-a2")
  addWt("wt_a3", "/repo/a", "/wt/a3", "br-a3")
  addWt("wt_b1", "/repo/b", "/wt/b1", "br-b1")

  const fetches: string[] = []
  const mockGit = (args: string[], cwd: string) => {
    if (args[0] === "rev-parse") return { ok: true, out: "deadbeef", err: "" }
    if (args[0] === "reflog") return { ok: true, out: "commit: change", err: "" }
    if (args[0] === "remote") return { ok: true, out: "https://github.com/org/repo.git", err: "" }
    if (args[0] === "fetch") {
      fetches.push(cwd)
      return { ok: true, out: "", err: "" }
    }
    if (args[0] === "symbolic-ref") return { ok: true, out: "origin/main", err: "" }
    return { ok: false, out: "", err: "" }
  }

  landMergedWorktrees(db, t0, mockGit)
  expect(fetches).toEqual(["/repo/a", "/repo/b"])

  // New worktree in /repo/a within the 10-minute cooldown triggers 0 additional fetches.
  fetches.length = 0
  addWt("wt_a4", "/repo/a", "/wt/a4", "br-a4")
  landMergedWorktrees(db, t0 + 5 * MIN, mockGit)
  expect(fetches).toEqual([])

  // After the 10-minute cooldown, /repo/a fetches once across all its due worktrees.
  fetches.length = 0
  landMergedWorktrees(db, t0 + 11 * MIN, mockGit)
  expect(fetches.filter((r) => r === "/repo/a")).toHaveLength(1)
  expect(fetches.filter((r) => r === "/repo/b")).toHaveLength(1)
})

test("checkConflicts deduplicates git fetch per repo within a pass", async () => {
  const t0 = 1_700_000_000_000
  for (let i = 1; i <= 3; i++) {
    db.query("insert into worktrees(id, repo, path, branch, state, created_at) values(?, ?, ?, ?, 'active', ?)").run(
      `wt_c${i}`,
      "/repo/a",
      `/wt/c${i}`,
      `br-c${i}`,
      t0,
    )
  }

  const fetches: string[][] = []
  const mockGit = async (cmd: string[]) => {
    if (cmd.includes("fetch")) {
      fetches.push(cmd)
      return { code: 0, stdout: "", stderr: "" }
    }
    if (cmd.includes("symbolic-ref")) return { code: 0, stdout: "origin/main\n", stderr: "" }
    if (cmd.includes("merge-tree")) return { code: 0, stdout: "tree123\n", stderr: "" }
    if (cmd.includes("rev-list")) return { code: 0, stdout: "0\n", stderr: "" }
    return { code: 0, stdout: "", stderr: "" }
  }

  const results = await checkConflicts(db, { git: mockGit, deliver: async () => ({ ok: true }) })
  expect(results).toHaveLength(3)
  expect(fetches).toHaveLength(1)
})
