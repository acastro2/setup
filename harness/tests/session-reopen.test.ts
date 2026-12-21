// Regression guard: a hook arriving after closeIdleSessions reopens the session (clears ended_at).
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { closeIdleSessions } from "../src/jobs/sweep.ts"
import { openLedger } from "../src/ledger/db.ts"

const HOUR = 3600_000
let dir: string

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-reopen-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const endedAt = (sessionId: string): number | null => {
  const db = openLedger()
  try {
    return (db.query("select ended_at from sessions where id = ?").get(sessionId) as { ended_at: number | null }).ended_at
  } finally {
    db.close()
  }
}

test("a session closed by closeIdleSessions gets ended_at cleared after decide('prompt')", async () => {
  const now = Date.now()
  await decide({
    v: 1,
    event: "prompt",
    tool: "opencode",
    session: "ses_reopen",
    cwd: "/tmp",
    time: now - 7 * HOUR,
    prompt: "start",
  })

  const db = openLedger()
  try {
    expect(closeIdleSessions(db, now)).toEqual(["ses_reopen"])
  } finally {
    db.close()
  }
  expect(endedAt("ses_reopen")).not.toBeNull()

  await decide({
    v: 1,
    event: "prompt",
    tool: "opencode",
    session: "ses_reopen",
    cwd: "/tmp",
    time: now + 1000,
    prompt: "resume",
  })

  expect(endedAt("ses_reopen")).toBeNull()
})
