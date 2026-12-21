// Ledger integrity, kept small: the hash chain, a forged grant, a kill outside the agent tree, and bundle recompute.
// These are the checks that make the audit trail and the money/authority trail trustworthy.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { command, grant, holds, requestApply } from "../src/ledger/authority.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, prune, upsertSession, verifyChain } from "../src/ledger/journal.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { auditKills } from "../src/ledger/killaudit.ts"
import { recompute } from "../src/proof/bundle.ts"
import { verify } from "../src/proof/verify.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-ledger-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  upsertSession(db, { id: "s1", tool: "claude" })
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const fill = () => {
  for (let i = 1; i <= 5; i++) append(db, { session_id: "s1", event: "tool.before", reason: `r${i}`, time: i * 1000 })
}

test("the chain verifies after appends, and editing one row breaks it at that seq", () => {
  fill()
  expect(verifyChain(db)).toEqual({ ok: true })
  db.query("update journal set reason = 'tampered' where seq = 3").run()
  expect(verifyChain(db)).toEqual({ ok: false, badSeq: 3 })
})

test("prune keeps the chain verifiable from the anchor", () => {
  db.query(
    "insert into requests(id, session_id, sha, digest, review_seq, state, created_at) values('r1', 's1', ?, ?, null, 'open', 500)",
  ).run("deadbeef".repeat(5), "12345678".repeat(8))
  command(db, { channel: "prompt", session: "s1", isRootSession: true, text: "HARNESS-OK deadbeef 12345678", now: 500 })
  fill()
  expect(prune(db, 2500, 5000)).toBe(3)
  expect(verifyChain(db)).toEqual({ ok: true })
  append(db, { session_id: "s1", event: "tool.before", time: 6000 })
  expect(verifyChain(db)).toEqual({ ok: true })
})

test("prune keeps integrity passing for pruned tokens, applied tokens, and bundles", async () => {
  const t0 = Date.now()
  const oldGrant = grant(db, { channel: "cli", session: "s1", isRootSession: true, text: "merge" }, "merge", t0 - 10_000, { kind: "merge" })
  const appliedGrant = grant(db, { channel: "cli", session: "s1", isRootSession: true, text: "apply" }, "apply", t0 - 9_000, { kind: "harness" })
  if (oldGrant.kind !== "grant" || appliedGrant.kind !== "grant") throw new Error("expected grants")
  db.query("insert into applies(id, token_id, sha, tree_hash, schema_version, applied_at) values('a1', ?, 'sha1', 'tree1', 7, ?)").run(
    appliedGrant.tokenId,
    t0 - 8_000,
  )
  const bOld = await verify(db, { session: "s1", cwd: dir, commands: ["true"] })
  db.query("insert into workstreams(id, owner_session_id) values('ws1', 's1')").run()
  db.query("insert into workstream_steps(id, workstream_id, bundle_id) values('st1', 'ws1', ?)").run(bOld.id)
  db.query("insert into worktrees(id, workstream_id, session_id, landed_bundle_id) values('wt1', 'ws1', 's1', ?)").run(bOld.id)

  const tBundle = Date.now()
  const keptGrant = grant(db, { channel: "cli", session: "s1", isRootSession: true, text: "merge" }, "merge", tBundle + 10_000, { kind: "merge" })
  if (keptGrant.kind !== "grant") throw new Error("expected kept grant")

  expect(integrity(db).ok).toBe(true)
  expect(prune(db, 5_000, tBundle + 10_000)).toBe(3)
  expect(verifyChain(db)).toEqual({ ok: true })
  expect(integrity(db)).toEqual({ ok: true, unmatchedTokens: [], tamperedBundles: [], killViolations: [] })

  expect(db.query("select 1 from tokens where id = ?").get(oldGrant.tokenId)).toBeNull()
  expect(db.query("select grant_seq from tokens where id = ?").get(appliedGrant.tokenId)).toEqual({ grant_seq: null })
  expect(db.query("select 1 from tokens where id = ?").get(keptGrant.tokenId)).not.toBeNull()
  expect(db.query("select 1 from bundles where id = ?").get(bOld.id)).toBeNull()
  expect(db.query("select landed_bundle_id from worktrees where id = 'wt1'").get()).toEqual({ landed_bundle_id: null })
  expect(db.query("select bundle_id from workstream_steps where id = 'st1'").get()).toEqual({ bundle_id: null })

  // A grant_seq=null token NOT referenced by applies must still fail integrity.
  db.query("insert into tokens(id, kind, session_id, grant_seq, expires_at) values('ORPHAN', 'harness', 's1', null, ?)").run(tBundle + 60_000)
  expect(integrity(db)).toMatchObject({ ok: false, unmatchedTokens: ["ORPHAN"] })
})

test("a forged grant is not honoured and shows as unmatched", () => {
  const now = Date.now()
  const req1 = requestApply(db, { session: "s1", sha: "deadbeef".repeat(5), digest: "12345678".repeat(8) })
  expect(command(db, { channel: "prompt", session: "s1", isRootSession: true, text: "HARNESS-OK deadbeef 12345678", now }).kind).toBe("grant")
  expect(holds(db, { kind: "harness", session: "s1", requestId: req1, now })).not.toBeNull()
  upsertSession(db, { id: "s2", tool: "unknown" })
  const req2 = requestApply(db, { session: "s2", sha: "cafebabe".repeat(5), digest: "87654321".repeat(8) })
  db.query("insert into tokens(id, kind, session_id, grant_seq, request_id, pr, expires_at) values('FORGED', 'harness', 's2', 1, ?, null, ?)").run(req2, now + 60_000)
  expect(holds(db, { kind: "harness", session: "s2", requestId: req2, now })).toBeNull()
  const r = integrity(db)
  expect(r.unmatchedTokens).toEqual(["FORGED"])
  expect(r.ok).toBe(false)
})

test("a sweep kill with no agent, or outside the agent tree, is an integrity violation", () => {
  const row = (data: Record<string, unknown>) =>
    append(db, {
      session_id: "s1",
      event: "process.killed",
      data: { pid: 5000, comm: "sleep", cmdHash: "abc", startMs: 1_000_000, ancestry: [[4000, "claude"], [1, "systemd"]], session: "s1", agent: 4000, via: "sweep", signal: "SIGTERM", ...data },
    })
  row({ ancestry: [[916, "systemd"], [1, "systemd"]] }) // the victim hangs below systemd --user, not the agent
  row({ agent: 0 })
  expect(auditKills(db).violations).toHaveLength(2)
  expect(integrity(db).ok).toBe(false)
})

test("recompute is false once a bundle row is hand-edited", async () => {
  const repo = join(dir, "repo")
  mkdirSync(repo)
  const g = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  g("init", "-q", "-b", "main")
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c")
  const b = await verify(db, { session: "s1", cwd: repo, commands: ["exit 1"] })
  expect(recompute(db, b.id)).toBe(true)
  db.query("update bundles set verdict = 'green' where id = ?").run(b.id)
  expect(recompute(db, b.id)).toBe(false)
})
