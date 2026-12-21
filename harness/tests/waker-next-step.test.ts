import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import type { Deliver, Runner } from "../src/waker/deliver.ts"
import { addWatch, wakerTick } from "../src/waker/waker.ts"
import { closeSessionWorkstreams } from "../src/worktree/lifecycle.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-waker-next-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const mergedPrGh = (headRefOid: string): Runner => async () => ({
  code: 0,
  stdout: JSON.stringify({
    state: "MERGED",
    reviewDecision: "APPROVED",
    mergeable: "UNKNOWN",
    headRefOid,
    headRefName: "feat/merged",
    statusCheckRollup: [],
  }),
  stderr: "",
})

test("waker pr.merged picks next step from newest open workstream only, omits Next when none open, and closeSessionWorkstreams closes open steps", async () => {
  const now = Date.now()
  upsertSession(db, { id: "s_root", tool: "opencode", parent_session_id: null })

  // Closed workstream with a stale todo step at position 1.
  db.query("insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values(?, ?, null, ?, 'done', ?)").run(
    "ws_closed",
    "s_root",
    "Closed workstream",
    now + 100,
  )
  db.query("insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, 1, ?, 'todo')").run(
    "st_closed_1",
    "ws_closed",
    "stale step from closed workstream",
  )

  // Older open workstream with a todo step at position 1.
  db.query("insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values(?, ?, null, ?, 'active', ?)").run(
    "ws_open_old",
    "s_root",
    "Older open workstream",
    now - 500,
  )
  db.query("insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, 1, ?, 'todo')").run(
    "st_old_1",
    "ws_open_old",
    "step from older open workstream",
  )

  // Newer open workstream with an already-done step at position 1 and a todo step at position 2.
  db.query("insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values(?, ?, null, ?, 'active', ?)").run(
    "ws_open_new",
    "s_root",
    "Newer open workstream",
    now,
  )
  const earlierDoneAt = now - 200
  db.query("insert into workstream_steps(id, workstream_id, position, text, state, done_at) values(?, ?, 1, ?, 'done', ?)").run(
    "st_new_1",
    "ws_open_new",
    "already done step",
    earlierDoneAt,
  )
  db.query("insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, 2, ?, 'todo')").run(
    "st_new_2",
    "ws_open_new",
    "next step from newest open workstream",
  )

  addWatch(db, { session: "s_root", kind: "pr", target: "org/repo#77", now })
  const sent: { kind: string; text: string }[] = []
  const capture: Deliver = async (m) => {
    sent.push({ kind: m.kind, text: m.text })
    return { ok: true, mode: "opencode" }
  }

  await wakerTick(db, { gh: mergedPrGh("sha1"), deliver: capture, now: () => now })

  expect(sent).toEqual([
    {
      kind: "pr.merged",
      text: "PR #77 merged. Run the next planned step. Next: next step from newest open workstream",
    },
  ])

  // Closing the session's workstreams marks all their open steps done and preserves existing done_at.
  const closed = closeSessionWorkstreams(db, "s_root")
  expect(closed.sort()).toEqual(["ws_open_new", "ws_open_old"])

  const openSteps = db
    .query(
      `select s.id from workstream_steps s join workstreams ws on ws.id = s.workstream_id
       where ws.id in ('ws_open_old', 'ws_open_new') and (s.state is null or s.state not in ('done', 'completed'))`,
    )
    .all()
  expect(openSteps).toHaveLength(0)

  const stepStates = Object.fromEntries(
    (
      db
        .query("select id, state, done_at from workstream_steps where workstream_id in ('ws_open_old', 'ws_open_new')")
        .all() as { id: string; state: string; done_at: number | null }[]
    ).map((r) => [r.id, { state: r.state, done_at: r.done_at }]),
  )
  expect(stepStates.st_new_1).toEqual({ state: "done", done_at: earlierDoneAt })
  expect(stepStates.st_new_2?.state).toBe("done")
  expect(stepStates.st_new_2?.done_at).toBeGreaterThanOrEqual(now)
  expect(stepStates.st_old_1?.state).toBe("done")
  expect(stepStates.st_old_1?.done_at).toBeGreaterThanOrEqual(now)

  // With no open workstreams left (even though ws_closed still has st_closed_1='todo'), pr.merged omits "Next:".
  sent.length = 0
  addWatch(db, { session: "s_root", kind: "pr", target: "org/repo#78", now: now + 10 })
  await wakerTick(db, { gh: mergedPrGh("sha2"), deliver: capture, now: () => now + 10 })

  expect(sent).toEqual([
    {
      kind: "pr.merged",
      text: "PR #78 merged. Run the next planned step.",
    },
  ])
})
