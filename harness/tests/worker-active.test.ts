// A worker's last activity is stored on its row (migration 004-006) instead of scanned out of the parent's
// journal, and a tool.after whose output names no port does not spawn `ss`. Both are what keeps tool.after and
// prompt under the 200 ms budget on a 25k-row session with 22 workers (measured 2026-11-30).
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { registerShellProcesses } from "../src/policies/processes.ts"
import { staleWorkers } from "../src/policies/staleworker.ts"
import { ulid } from "../src/ledger/ulid.ts"

const MIN = 60_000
let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-active-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_STALE_WORKER_MIN
  db = openLedger()
  upsertSession(db, { id: "parent", tool: "claude" })
  upsertSession(db, { id: "child", tool: "claude", parent_session_id: "parent" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_activity) values(?,?,?,?)").run(ulid(Date.now() - 40 * MIN), "parent", "child", null)
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

test("append stores the worker's last activity and staleWorkers reads it back", () => {
  const at = Date.now() - 20 * MIN
  append(db, { session_id: "child", time: at, event: "tool.before", data: { tool: "shell", arg: "pnpm build" } })
  const row = db.query("select last_active_at, last_active_event from workers").get() as { last_active_at: number; last_active_event: string }
  expect([row.last_active_at, row.last_active_event]).toEqual([at, "tool.before"])
  const st = staleWorkers(db, Date.now(), "parent", false)
  expect(st).toHaveLength(1)
  expect(st[0]!.idleSince).toBe(at) // the stored time, not a journal scan
  expect(st[0]!.inFlight).toBe("pnpm build") // the one row lookup the column path still needs
  // A later stop means it finished: no nudge, exactly as before the column existed.
  append(db, { session_id: "child", time: Date.now() - MIN, event: "stop" })
  expect(staleWorkers(db, Date.now(), "parent", false)).toHaveLength(0)
})

test("an old ledger gains the columns and backfills them on the first read", () => {
  const at = Date.now() - 20 * MIN
  // Build a fresh v3 ledger (migrations 001-003 only) so openLedger() runs 004..latest cleanly.
  db.close()
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `ledger.db${suffix}`), { force: true })
  const migDir = join(import.meta.dir, "..", "src", "ledger", "migrations")
  const old = new Database(join(dir, "ledger.db"), { create: true })
  for (const f of ["001_init.sql", "002_workstream_objective.sql", "003_hot_indexes.sql"]) {
    old.exec(readFileSync(join(migDir, f), "utf8"))
  }
  old.query("insert or replace into schema_meta(key, value) values('schema_version', '3')").run()
  old.query("insert into sessions(id, tool, started_at) values(?, ?, ?)").run("parent", "claude", at - 20 * MIN)
  old.query("insert into sessions(id, tool, parent_session_id, started_at) values(?, ?, ?, ?)").run("child", "claude", "parent", at - 20 * MIN)
  old.query("insert into workers(id, parent_session_id, worker_session_id, last_activity) values(?,?,?,?)").run(ulid(at - 20 * MIN), "parent", "child", null)
  old.query("insert into journal(time, session_id, event, data_json, prev_hash, row_hash) values(?,?,?,?,?,?)").run(
    at,
    "child",
    "tool.before",
    JSON.stringify({ tool: "shell", arg: "ls" }),
    "0".repeat(64),
    "1".repeat(64),
  )
  old.close()
  db = openLedger()
  const cols = (db.query("pragma table_info(workers)").all() as { name: string }[]).map((c) => c.name)
  expect(cols).toContain("last_active_at")
  expect(cols).toContain("last_active_event")
  const st = staleWorkers(db, Date.now(), "parent", false)
  expect(st[0]!.idleSince).toBe(at) // from the journal, once
  const row = db.query("select last_active_at from workers").get() as { last_active_at: number }
  expect(row.last_active_at).toBe(at) // and stored for the next call
})

test("a tool.after that names no port does not spawn the listener scan", () => {
  const cache = join(dir, "listeners.json") // listeners() writes this only when it actually scanned
  const ev = (output: string) =>
    ({
      v: 1,
      event: "tool.after",
      tool: "claude",
      session: "parent",
      cwd: process.cwd(),
      time: Date.now(),
      toolName: "shell",
      input: { command: "make", cwd: process.cwd() },
      output,
      failed: false,
    }) as never
  registerShellProcesses({ db, ev: ev("build finished, 0 errors"), turn: 1 })
  expect(existsSync(cache)).toBe(false) // nothing listens on nothing: no `ss`, ~15 ms saved
  registerShellProcesses({ db, ev: ev("  ➜  Local:   http://localhost:45678/"), turn: 1 })
  expect(existsSync(cache)).toBe(true) // a port-like token still asks the machine
  // And the answer is reused: a second call inside the window does not scan again.
  const first = JSON.parse(readFileSync(cache, "utf8")) as { at: number }
  registerShellProcesses({ db, ev: ev("  ➜  Local:   http://localhost:45678/"), turn: 1 })
  expect((JSON.parse(readFileSync(cache, "utf8")) as { at: number }).at).toBe(first.at)
})
