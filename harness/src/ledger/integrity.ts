import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { auditKills, type KillViolation } from "./killaudit.ts"

export interface BundleDigestInput {
  head_sha: string
  verdict: string
  did_json: string
  works_json: string
  verified_json: string
  summary: string | null
  known_gaps: string | null
}

// The journal row holds this digest, and the journal is hash-chained, so a hand edit to any bundle field shows (D46).
export function digestOf(r: BundleDigestInput): string {
  return createHash("sha256")
    .update(JSON.stringify([r.head_sha, r.verdict, r.did_json, r.works_json, r.verified_json, r.summary, r.known_gaps]))
    .digest("hex")
}

// Tamper check: the stored row must still match the digest the journal row recorded when verify wrote it.
export function recompute(db: Database, bundleId: string): boolean {
  const r = db
    .query(
      "select id, journal_seq, head_sha, verdict, did_json, works_json, verified_json, summary, known_gaps from bundles where id = ?",
    )
    .get(bundleId) as (BundleDigestInput & { id: string; journal_seq: number | null }) | null
  if (!r || r.journal_seq == null) return false
  const j = db.query("select event, data_json from journal where seq = ?").get(r.journal_seq) as {
    event: string
    data_json: string | null
  } | null
  if (!j || j.event !== "bundle" || !j.data_json) return false
  try {
    const d = JSON.parse(j.data_json)
    const verified = JSON.parse(r.verified_json) as { verdict?: unknown }
    return (
      d.bundleId === r.id &&
      d.verdict === r.verdict &&
      d.head_sha === r.head_sha &&
      d.digest === digestOf(r) &&
      verified.verdict === r.verdict
    )
  } catch {
    return false
  }
}

export interface Integrity {
  ok: boolean
  unmatchedTokens: string[]
  tamperedBundles: string[]
  killViolations: KillViolation[] // a process.killed row outside the session's agent tree (T4)
}

// What verifyChain cannot see: a tokens or bundles row written without its journal row (D70).
export function integrity(db: Database): Integrity {
  const unmatchedTokens = (
    db
      .query(
        `select t.id from tokens t
         where not exists (
           select 1 from journal j
           where j.seq = t.grant_seq and j.event = 'grant' and json_extract(j.data_json, '$.token_id') = t.id
         )
           and not (t.grant_seq is null and exists (select 1 from applies a where a.token_id = t.id))
         order by t.id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id)
  const tamperedBundles = (db.query("select id from bundles order by id").all() as { id: string }[])
    .map((r) => r.id)
    .filter((id) => !recompute(db, id))
  const killViolations = auditKills(db).violations
  return {
    ok: unmatchedTokens.length === 0 && tamperedBundles.length === 0 && killViolations.length === 0,
    unmatchedTokens,
    tamperedBundles,
    killViolations,
  }
}
