// Bounded evidence that an actor loaded the installed `coding` skill or read the installed PR standard.
// Advisory and observation only: it decides reminders and journal data, never blocks. Credit needs the actor's own
// successful tool.after on a relevant target: an exact coding skill id, or a proven whole read of an installed file
// (both installed roots or their canonical target, with explicit page coverage).
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import type { HarnessEvent } from "../types.ts"
import { q1 } from "./util.ts"

type EvidenceKind = "start" | "invocation" | "whole" | "partial" | "failed" | "unknown"

export type SkillId = "coding" | "testing" | "reviewer"

export interface CodingEvidence {
  kind: EvidenceKind
  credit: boolean
  tool: "skill" | "read"
  host: "claude" | "opencode"
  call_hash?: string
}

export interface PrReadEvidence {
  kind: EvidenceKind
  credit: boolean
  tool: "read"
  host: "claude" | "opencode"
  call_hash?: string
}

type EvidenceField = SkillId | "pr_read"

const EVIDENCE_FIELDS: readonly EvidenceField[] = ["coding", "testing", "reviewer", "pr_read"]
const evidenceClause = (field: EvidenceField): string =>
  `(json_extract(data_json, '$.${field}.host') is ? and json_extract(data_json, '$.${field}.call_hash') is ?)
   or (json_extract(data_json, '$.${field}_spent.host') is ? and json_extract(data_json, '$.${field}_spent.call_hash') is ?)`

export const SKILL_FILES: Record<SkillId, string> = {
  coding: "coding/SKILL.md",
  testing: "testing/SKILL.md",
  reviewer: "reviewer/SKILL.md",
}
const PR_REFERENCE = "writing/references/pr-description.md"

function installedTargets(rel: string): Set<string> {
  const home = process.env.HOME || homedir()
  const roots = [resolve(home, ".agents/skills", rel), resolve(home, ".claude/skills", rel)]
  const out = new Set<string>(roots)
  for (const root of roots) {
    try {
      out.add(realpathSync(root))
    } catch {}
  }
  return out
}

function resolvedForms(p: string, cwd: string): string[] {
  const out: string[] = []
  // Hosts accept "~/" in read paths and report it unexpanded.
  if (p.startsWith("~/")) p = `${process.env.HOME || homedir()}/${p.slice(2)}`
  const raw = isAbsolute(p) ? p : `${cwd || process.cwd()}/${p}`
  // realpathSync collapses ".." lexically before following links; the native call follows the OS order.
  try {
    out.push(realpathSync.native(raw))
  } catch {}
  // The lexical form is safe only without ".." anywhere in the raw path, which could cross a link.
  if (!raw.split(/[\\/]/).includes("..")) out.push(resolve(cwd, p))
  return out
}

function pathMatches(p: string, cwd: string, targets: Set<string>): boolean {
  return resolvedForms(p, cwd).some((x) => targets.has(x))
}

export function matchesSkillFile(skill: SkillId, path: string, cwd: string): boolean {
  return pathMatches(path, cwd, installedTargets(SKILL_FILES[skill]))
}

export const lastCompaction = (db: Database, session: string, host: string): number =>
  q1<{ seq: number | null }>(
    db,
    `select max(seq) as seq from journal where session_id = ? and event = 'session.start'
       and json_extract(data_json, '$.source') = 'compact'
       and (json_extract(data_json, '$.host') is ? or json_extract(data_json, '$.host') is null)`,
    session,
    host,
  )?.seq ?? 0

// Every completion consumes its start, even on failure. Without host ids, two adjacent starts are ambiguous.
function priorCallMatches(db: Database, ev: HarnessEvent, field: EvidenceField, callHash?: string): boolean {
  if (!ev.session.trim()) return false
  // Compaction resets credit, not the identity of a call already seen in this session.
  const boundary = lastCompaction(db, ev.session, ev.tool)
  if (callHash) {
    const rows = db
      .query(
        `select seq, json_extract(data_json, '$.${field}.kind') as kind,
                json_extract(data_json, '$.${field}.tool') as tool
         from journal
         where session_id = ? and json_extract(data_json, '$.agent_id') is ?
           and (${EVIDENCE_FIELDS.map(evidenceClause).join(" or ")})
         order by seq desc limit 2`,
      )
      .all(
        ev.session,
        ev.agentId ?? null,
        ...EVIDENCE_FIELDS.flatMap(() => [ev.tool, callHash, ev.tool, callHash]),
      ) as {
      seq: number
      kind: string | null
      tool: string | null
    }[]
    return rows.length === 1 && rows[0]?.kind === "start" && rows[0].tool === ev.toolName && rows[0].seq > boundary
  }
  const rows = db
    .query(
      `select seq, coalesce(json_extract(data_json, '$.${field}.kind'), 'spent') as kind from journal
       where session_id = ? and seq > ? and json_extract(data_json, '$.agent_id') is ?
         and (
           (json_extract(data_json, '$.${field}.tool') = ? and json_extract(data_json, '$.${field}.host') is ?
             and json_extract(data_json, '$.${field}.call_hash') is ?)
           or (json_extract(data_json, '$.${field}_spent.tool') = ? and json_extract(data_json, '$.${field}_spent.host') is ?
             and json_extract(data_json, '$.${field}_spent.call_hash') is ?)
         )
       order by seq desc limit 2`,
    )
    .all(ev.session, boundary, ev.agentId ?? null, ev.toolName!, ev.tool, null, ev.toolName!, ev.tool, null) as {
    seq: number
    kind: string
  }[]
  if (rows[0]?.kind !== "start" || rows[0].seq <= boundary) return false
  return rows[1]?.kind !== "start"
}

// A completion with a changed or missing target still consumes the pending read. Never log the target here.
export function spentReadCalls(
  db: Database,
  ev: HarnessEvent,
  coding: CodingEvidence | null,
  prRead: PrReadEvidence | null,
  workerSkills?: Record<"testing" | "reviewer", CodingEvidence | null>,
) {
  if (ev.event !== "tool.after" || ev.toolName !== "read") return null
  const callHash = ev.callId ? createHash("sha256").update(ev.callId).digest("hex") : undefined
  const spent = { host: ev.tool, tool: ev.toolName, call_hash: callHash }
  const out: Record<string, unknown> = {}
  if (!coding && priorCallMatches(db, ev, "coding", callHash)) out.coding_spent = spent
  if (!prRead && priorCallMatches(db, ev, "pr_read", callHash)) out.pr_read_spent = spent
  if (workerSkills)
    for (const skill of ["testing", "reviewer"] as const)
      if (!workerSkills[skill] && priorCallMatches(db, ev, skill, callHash)) out[`${skill}_spent`] = spent
  return out
}

// Shared paired native read rules for the required skills and writing/references/pr-description.md.
function nativeRead(
  db: Database,
  ev: HarnessEvent,
  field: EvidenceField,
  targets: Set<string>,
  callHash: string | undefined,
): { kind: EvidenceKind; credit: boolean } | null {
  const info = ev.resultInfo
  const base = (kind: EvidenceKind, credit = false) => ({ kind, credit })
  if (ev.event === "tool.before") return base("start")
  if (ev.event !== "tool.after") return null
  if (ev.failed || info?.status === "error" || info?.success === false) return base("failed")
  if (!priorCallMatches(db, ev, field, callHash)) return base("unknown")
  if (info?.path !== undefined && !pathMatches(String(info.path), ev.cwd, targets)) return base("unknown")

  if (ev.tool === "opencode") {
    if (info?.status !== "completed" || !info.hasContent || typeof info.offset !== "number")
      return base("unknown", false)
    if (!Number.isInteger(info.offset) || info.offset < 1) return base("unknown", false)
    if (info.offset > 1 || info.truncated === true) return base("partial", false)
    if (info.truncated !== false) return base("unknown", false)
    return base("whole", true)
  }

  // Claude PostToolUse read file shape: startLine, reported numLines and totalLines, with returned content.
  if (!info?.hasContent) return base("unknown", false)
  const { startLine, numLines, totalLines } = info
  if (typeof startLine !== "number" || typeof numLines !== "number" || typeof totalLines !== "number")
    return base("unknown", false)
  if (!Number.isInteger(startLine) || !Number.isInteger(numLines) || !Number.isInteger(totalLines))
    return base("unknown", false)
  if (startLine < 1 || numLines < 1 || totalLines < 1) return base("unknown", false)
  if (info.truncated || startLine > 1 || numLines < totalLines) return base("partial", false)
  if (numLines !== totalLines) return base("unknown", false)
  return base("whole", true)
}

export function classifySkill(db: Database, ev: HarnessEvent, skill: SkillId): CodingEvidence | null {
  if (ev.toolName !== "skill" && ev.toolName !== "read") return null
  const tool: "skill" | "read" = ev.toolName === "skill" ? "skill" : "read"
  const input = (ev.input ?? {}) as Record<string, unknown>
  const info = ev.resultInfo
  let targets: Set<string> | null = null
  if (tool === "skill") {
    if (input[ev.tool === "opencode" ? "id" : "skill"] !== skill) return null
    if (["id", "name", "skill"].some((k) => k in input && input[k] !== skill)) return null
  } else {
    if (typeof input.path !== "string" || !input.path) return null
    targets = installedTargets(SKILL_FILES[skill])
    if (!pathMatches(input.path, ev.cwd, targets)) return null
  }

  // Hash only relevant host ids. Truncated or scrubbed raw ids can make unrelated calls look identical.
  const callHash = ev.callId ? createHash("sha256").update(ev.callId).digest("hex") : undefined
  if (tool === "read") {
    const evidence = nativeRead(db, ev, skill, targets!, callHash)
    return evidence ? { ...evidence, tool, host: ev.tool, call_hash: callHash } : null
  }
  const base = (kind: EvidenceKind, credit = false): CodingEvidence => ({
    kind,
    credit,
    tool,
    host: ev.tool,
    call_hash: callHash,
  })
  if (ev.event === "tool.before") return base("start")
  if (ev.event !== "tool.after") return null
  if (ev.failed || info?.status === "error" || info?.success === false) return base("failed")
  if (!priorCallMatches(db, ev, skill, callHash)) return base("unknown")
  // Claude acknowledges a Skill call; OpenCode returns the instructions themselves.
  const delivered =
    ev.tool === "opencode"
      ? info?.status === "completed" && !info.truncated && (info.plainText || (info.name === skill && info.hasContent))
      : info?.success === true && info.name === skill
  return delivered ? base("invocation", true) : base("unknown")
}

export function classifyCoding(db: Database, ev: HarnessEvent): CodingEvidence | null {
  return classifySkill(db, ev, "coding")
}

// Observation only: records exact native read evidence for the installed PR standard. The pr-body gate does not
// read this field; wrong files, siblings and shell mentions get no record and no credit.
export function classifyPrRead(db: Database, ev: HarnessEvent): PrReadEvidence | null {
  if (ev.toolName !== "read" || (ev.event !== "tool.before" && ev.event !== "tool.after")) return null
  const input = (ev.input ?? {}) as Record<string, unknown>
  if (typeof input.path !== "string" || !input.path) return null
  const targets = installedTargets(PR_REFERENCE)
  if (!pathMatches(input.path, ev.cwd, targets)) return null
  const callHash = ev.callId ? createHash("sha256").update(ev.callId).digest("hex") : undefined
  const evidence = nativeRead(db, ev, "pr_read", targets, callHash)
  return evidence
    ? { kind: evidence.kind, credit: evidence.credit, tool: "read", host: ev.tool, call_hash: callHash }
    : null
}
