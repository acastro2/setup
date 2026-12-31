// Bounded evidence that an actor loaded the installed `coding` skill. Advisory only: it decides reminders, never blocks.
// Credit needs the actor's own successful tool.after on a relevant coding target: an exact coding skill id, or a proven
// whole read of the installed SKILL.md (both installed roots or their canonical target, with explicit page coverage).
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { HarnessEvent } from "../types.ts"
import { q1 } from "./util.ts"

type EvidenceKind = "start" | "invocation" | "whole" | "partial" | "failed" | "unknown"

export interface CodingEvidence {
  kind: EvidenceKind
  credit: boolean
  tool: "skill" | "read"
  call_hash?: string
}

function targetPaths(): Set<string> {
  const home = process.env.HOME || homedir()
  const roots = [resolve(home, ".agents/skills/coding/SKILL.md"), resolve(home, ".claude/skills/coding/SKILL.md")]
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
  const abs = resolve(cwd, p)
  out.push(abs)
  try {
    out.push(realpathSync(abs))
  } catch {}
  return out
}

function pathMatches(p: string, cwd: string, targets: Set<string>): boolean {
  return resolvedForms(p, cwd).some((x) => targets.has(x))
}

export const lastCompaction = (db: Database, session: string): number =>
  q1<{ seq: number | null }>(
    db,
    "select max(seq) as seq from journal where session_id = ? and event = 'session.start' and json_extract(data_json, '$.source') = 'compact'",
    session,
  )?.seq ?? 0

// Every completion consumes its start, even on failure. Without host ids, two adjacent starts are ambiguous.
function priorCallMatches(db: Database, ev: HarnessEvent, callHash?: string): boolean {
  const rows = db
    .query(
      `select json_extract(data_json, '$.coding.kind') as kind from journal
       where session_id = ? and seq > ? and json_extract(data_json, '$.agent_id') is ?
         and json_extract(data_json, '$.coding.tool') = ? and json_extract(data_json, '$.coding.call_hash') is ?
       order by seq desc limit 2`,
    )
    .all(ev.session, lastCompaction(db, ev.session), ev.agentId ?? null, ev.toolName!, callHash ?? null) as {
    kind: string
  }[]
  return rows[0]?.kind === "start" && (callHash ? rows.length === 1 : rows[1]?.kind !== "start")
}

export function classifyCoding(db: Database, ev: HarnessEvent): CodingEvidence | null {
  if (ev.toolName !== "skill" && ev.toolName !== "read") return null
  const tool: "skill" | "read" = ev.toolName === "skill" ? "skill" : "read"
  const input = (ev.input ?? {}) as Record<string, unknown>
  const info = ev.resultInfo
  if (tool === "skill") {
    if (input[ev.tool === "opencode" ? "id" : "skill"] !== "coding") return null
    if (["id", "name", "skill"].some((k) => k in input && input[k] !== "coding")) return null
  } else {
    if (typeof input.path !== "string" || !input.path) return null
    const targets = targetPaths()
    if (!pathMatches(input.path, ev.cwd, targets)) return null
  }

  // Hash only relevant host ids. Truncated or scrubbed raw ids can make unrelated calls look identical.
  const callHash = ev.callId ? createHash("sha256").update(ev.callId).digest("hex") : undefined
  const base = (kind: EvidenceKind, credit = false): CodingEvidence => ({ kind, credit, tool, call_hash: callHash })
  if (ev.event === "tool.before") return base("start")
  if (ev.event !== "tool.after") return null
  if (ev.failed || info?.status === "error" || info?.success === false) return base("failed")
  if (!priorCallMatches(db, ev, callHash)) return base("unknown")
  if (tool === "skill") {
    // Claude acknowledges a Skill call; OpenCode returns the instructions themselves.
    const delivered =
      ev.tool === "opencode"
        ? info?.status === "completed" &&
          !info.truncated &&
          (info.plainText || (info.name === "coding" && info.hasContent))
        : info?.success === true && info.name === "coding"
    return delivered ? base("invocation", true) : base("unknown")
  }
  if (info?.path !== undefined && !pathMatches(info.path, ev.cwd, targetPaths())) return base("unknown")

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
  if (startLine > 1 || numLines < totalLines) return base("partial", false)
  if (numLines !== totalLines) return base("unknown", false)
  return base("whole", true)
}
