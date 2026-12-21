import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { ulid } from "../src/ledger/ulid.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database
const spawnedPids: number[] = []

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-stop-worker-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
})

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "stop",
  tool: "opencode",
  session: "s-parent",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  ...over,
})

const lastStopRow = (session: string) =>
  db
    .query("select event, rule_id, outcome, data_json from journal where session_id = ? and event in ('stop', 'stop.sendback') order by seq desc limit 1")
    .get(session) as { event: string; rule_id: string | null; outcome: string | null; data_json: string | null } | null

test("wait_own allows with journal outcome advise while a tracked worker is live (even with a live unkept process), and denies once only the process remains", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", prompt: "delegate", time: now }))
  upsertSession(db, { id: "w-1", tool: "opencode", parent_session_id: "s-parent" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(now),
    "s-parent",
    "w-1",
    now,
    "tool.before",
  )

  // Live tracked worker alone -> allow, journaled as advise (not deny).
  const dWorkerOnly = await decide(ev({ reply: "The worker is still running the acceptance commands.", stopActive: true, time: now + 10 }))
  expect(dWorkerOnly.outcome).toBe("allow")
  const row1 = lastStopRow("s-parent")
  expect(row1?.event).toBe("stop")
  expect(row1?.rule_id).toBe("stop-finish")
  expect(row1?.outcome).toBe("advise")
  const data1 = JSON.parse(row1!.data_json!)
  expect(data1.finish_class).toBe("wait_own")
  expect(data1.finish_grounded).toBe(true)

  // Both a live tracked worker AND a live unkept process -> still advise (worker will message back).
  const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  spawnedPids.push(proc.pid)
  db.query("insert into processes(session_id, pid, command, keep, started_at) values(?, ?, ?, 0, ?)").run("s-parent", proc.pid, "sleep 60", now)

  const dBoth = await decide(ev({ reply: "The worker is still running the acceptance commands.", stopActive: true, time: now + 20 }))
  expect(dBoth.outcome).toBe("allow")
  const row2 = lastStopRow("s-parent")
  expect(row2?.event).toBe("stop")
  expect(row2?.rule_id).toBe("stop-finish")
  expect(row2?.outcome).toBe("advise")

  // Once the worker stops, the live unkept process still grounds wait_own -> deny.
  db.query("update workers set last_active_event = 'stop' where worker_session_id = ?").run("w-1")
  const dProcOnly = await decide(ev({ reply: "The build is still running.", stopActive: true, time: now + 30 }))
  expect(dProcOnly.outcome).toBe("deny")
  expect(dProcOnly.ruleId).toBe("stop-finish")
  const row3 = lastStopRow("s-parent")
  expect(row3?.event).toBe("stop.sendback")
  expect(row3?.outcome).toBe("deny")

  // Once the process ends too, wait_own is ungrounded -> plain allow (not advise).
  db.query("update processes set ended_at = ? where pid = ?").run(now + 35, proc.pid)
  const dNone = await decide(ev({ reply: "The build is still running.", stopActive: true, time: now + 40 }))
  expect(dNone.outcome).toBe("allow")
  const row4 = lastStopRow("s-parent")
  expect(row4?.event).toBe("stop")
  expect(row4?.outcome).toBe("allow")
  expect(JSON.parse(row4!.data_json!).finish_grounded).toBe(false)
})
