import type { Database } from "bun:sqlite"
export { digestOf, recompute } from "../ledger/integrity.ts"

export type Verdict = "green" | "red" | "partial" | "infra"

export interface Rerun {
  command: string
  exit: number
  tail: string
}

export interface Verified {
  clean: boolean
  reruns: Rerun[]
  verdict: Verdict
  reason?: string
}

export interface Bundle {
  id: string
  sessionId: string | null
  workerId: string | null
  journalSeq: number | null
  headSha: string
  verdict: Verdict
  did: Record<string, any>
  works: Record<string, any>
  verified: Verified
  summary: string | null
  knownGaps: string | null
}

interface Row {
  id: string
  worker_id: string | null
  session_id: string | null
  journal_seq: number | null
  head_sha: string
  did_json: string
  works_json: string
  verified_json: string
  verdict: Verdict
  summary: string | null
  known_gaps: string | null
}

function toBundle(r: Row): Bundle {
  return {
    id: r.id,
    sessionId: r.session_id,
    workerId: r.worker_id,
    journalSeq: r.journal_seq,
    headSha: r.head_sha,
    verdict: r.verdict,
    did: JSON.parse(r.did_json),
    works: JSON.parse(r.works_json),
    verified: JSON.parse(r.verified_json),
    summary: r.summary,
    knownGaps: r.known_gaps,
  }
}

export function bundleFor(db: Database, headSha: string, opts: { preferGreen?: boolean } = {}): Bundle | null {
  // push-gate asks for a green bundle, and a later red from a worker's own stale acceptance must not hide
  // an earlier green for the same commit (seen twice on 2026-11-30).
  if (opts.preferGreen) {
    const g = db
      .query("select * from bundles where head_sha = ? and verdict = 'green' order by rowid desc limit 1")
      .get(headSha) as Row | null
    if (g) return toBundle(g)
  }
  const r = db.query("select * from bundles where head_sha = ? order by rowid desc limit 1").get(headSha) as Row | null
  return r ? toBundle(r) : null
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ")

// The 6 items of D48: head SHA, verdict, acceptance table, screenshots, bundle ID, known gaps.
export function prBody(b: Bundle): string {
  const reason = b.verified.reason ? ` (${b.verified.reason})` : ""
  const table = [
    "| Command | Exit |",
    "| --- | --- |",
    ...b.verified.reruns.map((r) => `| \`${cell(r.command)}\` | ${r.exit} |`),
  ]
  const shots: string[] = b.works.ui_proof ?? []
  return [
    `Head SHA: ${b.headSha}`,
    `Verdict: ${b.verdict}${reason}`,
    `Acceptance:`,
    ...(b.verified.reruns.length ? table : ["none run"]),
    `Screenshots: ${shots.length ? shots.join(", ") : "none"}`,
    `Bundle: ${b.id}`,
    `Known gaps: ${b.knownGaps?.trim() || "none"}`,
  ].join("\n")
}
