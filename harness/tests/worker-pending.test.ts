// Two background workers with the same acceptance commands must each keep their own workers row.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { CONTRACT_MARKER } from "../src/policies/spawn.ts"
import type { HarnessEvent } from "../src/types.ts"

const TMP_ROOT = "/tmp/opencode"
let dir: string

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(`${TMP_ROOT}/harness-pending-`)
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const prompt = `OBJECTIVE: run check\nAC-1: check passes\nACCEPTANCE:\n\`bun test\`\n\n${CONTRACT_MARKER}`

const spawnEvent = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "ses_parent",
  cwd: dir,
  time: Date.now(),
  toolName: "subagent",
  input: { agent: "general", model: "cursor/gemini-4-hydrogen", prompt },
  ...over,
})

test("two background spawns with the same acceptance keep distinct worker_session_id rows", async () => {
  const t0 = Date.now()
  await decide(spawnEvent({ event: "tool.before", time: t0 }))
  await decide(spawnEvent({ event: "tool.after", time: t0 + 1, output: "Started in the background.\nsessionID: ses_worker_1", failed: false }))

  await decide(spawnEvent({ event: "tool.before", time: t0 + 2 }))
  await decide(spawnEvent({ event: "tool.after", time: t0 + 3, output: "Started in the background.\nsessionID: ses_worker_2", failed: false }))

  const db = openLedger()
  try {
    const rows = db.query("select worker_session_id from workers where parent_session_id = ? order by id").all("ses_parent") as {
      worker_session_id: string | null
    }[]
    expect(rows.map((r) => r.worker_session_id)).toEqual(["ses_worker_1", "ses_worker_2"])
  } finally {
    db.close()
  }
})
