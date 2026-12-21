// Verifier gate (owner Alex, decided 2026-12-11): a green worker verdict needs a fresh `verifier`
// spawn before wrap_up, unless the agent gives `no_verifier_reason`. Rules come from the task, not the code.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { wrapUp } from "../src/policies/wrapup.ts"

const S = "s_root"
let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-verifier-gate-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_OPENCODE_DB = join(dir, "missing-opencode.db")
  process.env.HARNESS_JUDGE = "fallback"
  db = openLedger()
  upsertSession(db, { id: S, tool: "opencode" })
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const verified = (outcome: "green" | "red") =>
  append(db, { session_id: S, event: "worker.verified", outcome, data: { workerId: "w1", verdict: outcome } })
const spawned = () => append(db, { session_id: S, event: "verifier.spawned", data: { agent: "verifier" } })

const args = (extra: Record<string, unknown> = {}) => ({
  summary: "Shipped the thing",
  shipped: [{ what: "change", link: "https://github.com/org/repo/pull/1" }],
  no_docs_reason: "test fixture",
  proof: "bun test -> all passed, exit code 0",
  ...extra,
})

const mentionsVerifier = (r: { ok: boolean; message?: string }) => !r.ok && /verifier/i.test(r.message ?? "")

test("R1: green worker verdict and no verifier spawn -> wrap_up refused, message names the verifier", async () => {
  verified("green")
  const r = await wrapUp(db, S, args())
  expect(r.ok).toBe(false)
  expect(mentionsVerifier(r)).toBe(true)
})

test("R1: a verifier spawned BEFORE the green verdict does not count", async () => {
  spawned()
  verified("green")
  const r = await wrapUp(db, S, args())
  expect(r.ok).toBe(false)
  expect(mentionsVerifier(r)).toBe(true)
})

test("R2: a verifier spawned after the green verdict lets wrap_up pass the gate", async () => {
  verified("green")
  spawned()
  const r = await wrapUp(db, S, args())
  expect(mentionsVerifier(r)).toBe(false)
  expect(r.ok).toBe(true)
})

test("R3: no_verifier_reason lets wrap_up pass the gate without a spawn", async () => {
  verified("green")
  const r = await wrapUp(db, S, args({ no_verifier_reason: "L1 trivial rename, no logic" }))
  expect(mentionsVerifier(r)).toBe(false)
  expect(r.ok).toBe(true)
})

test("R1 scope: another session's green verdict does not gate this session", async () => {
  upsertSession(db, { id: "s_other", tool: "opencode" })
  append(db, { session_id: "s_other", event: "worker.verified", outcome: "green", data: { workerId: "w9", verdict: "green" } })
  const r = await wrapUp(db, S, args())
  expect(mentionsVerifier(r)).toBe(false)
  expect(r.ok).toBe(true)
})

test("R4: a red-only verdict does not trigger the gate", async () => {
  verified("red")
  const r = await wrapUp(db, S, args())
  expect(mentionsVerifier(r)).toBe(false)
  expect(r.ok).toBe(true)
})
