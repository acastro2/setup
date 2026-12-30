// Read-only comparison report for the 30-day 50/50 OpenCode root context reset trial.
// Metric definitions match eval/self.ts unchanged: weighted tokens (input + 1.25*cacheWrite + 0.1*cacheRead +
// 5*(output+reasoning)), total tree cost from readSessionTreeCost, and hard-evidence success (verified|merged).
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import {
  RESET_CAP_THRESHOLD,
  RESET_CROSS_THRESHOLD,
  RESET_TRIAL_DAYS,
  RESET_TRIAL_MS,
} from "../adapters/reset-trial.ts"
import { defaultOpenCodeDbPath } from "../cost/usage.ts"
import { parseMergedPrFromCommand } from "../jobs/cost.ts"

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000

export type ResetEvidence = "verified" | "merged" | "failed" | "unknown"
export type ResetArm = "treat" | "control"

export interface ResetTrialReportOpts {
  now?: number
  opencodeDbPath?: string
}

export interface ResetTrialRootRow {
  session: string
  arm: ResetArm
  assigned_at: number
  tokens_at_assignment: number | null
  cycles: number
  attempts: number
  completions: number
  failed_attempts: number
  retries: number
  uncompleted_attempts: number
  later_root_calls: number
  weighted_tokens_after_assignment: number
  weighted_tokens_per_later_call: number | null
  tree_weighted_tokens: number
  tree_cost_usd: number | null
  compaction_cost_usd: number | null
  reported_cash_usd: number | null
  wrapup_at: number | null
  last_activity_at: number
  elapsed_ms: number
  evidence: ResetEvidence
  merged: boolean
  verified: boolean
  missing: string[]
}

export interface ResetMissingCoverage {
  roots: number
  no_opencode_db: boolean
  no_opencode_session: number
  no_later_calls: number
  missing_tree_cost: number
  missing_compaction_cost: number
  missing_reported_cash: number
  unknown_evidence: number
  roots_with_missing: number
}

export interface ResetArmReport {
  assigned: number
  attempted_roots: number
  completed_roots: number
  attempts: number
  completions: number
  failed_attempts: number
  retries: number
  uncompleted_attempts: number
  zero_followup_roots: number
  failed_roots: number
  later_root_calls: number
  weighted_tokens_after_assignment: number
  weighted_tokens_per_later_call: number | null
  tree_weighted_tokens: number
  tree_cost_usd: number
  tree_cost_known_roots: number
  compaction_cost_usd: number
  compaction_cost_known_roots: number
  reported_cash_usd: number
  reported_cash_known_roots: number
  elapsed_ms_total: number
  elapsed_ms_mean: number | null
  merged: number
  verified: number
  successes: number
  failed_evidence: number
  unknown_evidence: number
  missing_coverage: ResetMissingCoverage
}

export interface ResetTrialReport {
  report: "reset_trial"
  days: number
  trial_start: number | null
  trial_end: number | null
  observation_end: number
  now: number
  expired: boolean
  thresholds: { assign_tokens: number; cap_tokens: number }
  arms: { treat: ResetArmReport; control: ResetArmReport }
  roots: ResetTrialRootRow[]
}

function weightedTokens(t: {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}): number {
  return t.input + 1.25 * t.cacheWrite + 0.1 * t.cacheRead + 5 * (t.output + t.reasoning)
}

const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)

// Same verdict parser as eval/self.ts.
const VERDICT_RE =
  /^[\s#>*_`-]*VERDICT[*_`]*\s*:[*_`\s]*(PASS|FAIL)(?:ED)?\b(?![*_`]*\s*(?:\||\/|or\b)[*_`\s]*(?:PASS|FAIL))/i

function verdictOfText(text: string): "PASS" | "FAIL" | null {
  let found: "PASS" | "FAIL" | null = null
  for (const line of text.split(/\r?\n/)) {
    const m = VERDICT_RE.exec(line)
    if (m) found = m[1]!.toUpperCase() === "PASS" ? "PASS" : "FAIL"
  }
  return found
}

function openOpenCode(path: string): Database | null {
  if (!path || !existsSync(path)) return null
  try {
    const db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 1000")
    return db
  } catch {
    return null
  }
}

interface OpenCodeTrialData {
  existingRoots: Set<string>
  tokensAfter: Map<string, number>
  callsAfter: Map<string, number>
  treeWeighted: Map<string, number>
  treeCost: Map<string, number>
  treeCostKnown: Set<string>
  compactionCost: Map<string, number>
  compactionCostKnown: Set<string>
  compactionSeen: Set<string>
  lastMessageAt: Map<string, number>
  verdictByParent: Map<string, { verdict: "PASS" | "FAIL"; time: number }>
}

function readOpenCodeData(
  oc: Database,
  rootIds: string[],
  assignedAt: Map<string, number>,
  until: number,
): OpenCodeTrialData {
  const existingRoots = new Set<string>()
  const tokensAfter = new Map<string, number>()
  const callsAfter = new Map<string, number>()
  const treeWeighted = new Map<string, number>()
  const treeCost = new Map<string, number>()
  const treeCostKnown = new Set<string>()
  const compactionCost = new Map<string, number>()
  const compactionCostKnown = new Set<string>()
  const compactionSeen = new Set<string>()
  const lastMessageAt = new Map<string, number>()
  const verdictByParent = new Map<string, { verdict: "PASS" | "FAIL"; time: number }>()

  const rootSet = new Set(rootIds)
  const children = new Map<string, string[]>()
  const verifierChildren = new Map<string, string[]>()
  try {
    const rows = oc.query("select id, parent_id, agent from session_v2").all() as {
      id: string
      parent_id: string | null
      agent: string | null
    }[]
    for (const r of rows) {
      if (rootSet.has(r.id)) existingRoots.add(r.id)
      if (!r.parent_id) continue
      const list = children.get(r.parent_id)
      if (list) list.push(r.id)
      else children.set(r.parent_id, [r.id])
      if (r.agent === "verifier") {
        const vList = verifierChildren.get(r.parent_id)
        if (vList) vList.push(r.id)
        else verifierChildren.set(r.parent_id, [r.id])
      }
    }
  } catch {}

  const sessionToRoot = new Map<string, string>()
  for (const root of rootIds) {
    const queue: [string, number][] = [[root, 0]]
    const seen = new Set<string>()
    while (queue.length) {
      const [id, depth] = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      if (!sessionToRoot.has(id)) sessionToRoot.set(id, root)
      if (depth >= 10) continue
      for (const c of children.get(id) ?? []) queue.push([c, depth + 1])
    }
  }
  const treeIds = [...sessionToRoot.keys()]
  const minAssigned = Math.min(...rootIds.map((id) => assignedAt.get(id) ?? until))
  for (let i = 0; i < treeIds.length; i += 400) {
    const chunk = treeIds.slice(i, i + 400)
    try {
      const rows = oc
        .query(
          `select session_id, type, time_created, data
           from session_message
           where type in ('assistant', 'compaction')
             and time_created >= ?
             and time_created <= ?
             and session_id in (${chunk.map(() => "?").join(",")})
           order by time_created asc`,
        )
        .all(minAssigned, until, ...chunk) as {
        session_id: string
        type: string
        time_created: number
        data: string | null
      }[]
      for (const r of rows) {
        const root = sessionToRoot.get(r.session_id)
        if (!root) continue
        const start = assignedAt.get(root)
        if (start == null || r.time_created < start) continue
        lastMessageAt.set(root, Math.max(lastMessageAt.get(root) ?? 0, r.time_created))
        let d: any = null
        if (r.data) {
          try {
            d = JSON.parse(r.data)
          } catch {}
        }
        const tokens = d?.tokens
        let w = 0
        if (tokens && typeof tokens === "object") {
          w = weightedTokens({
            input: nonNeg(tokens.input),
            output: nonNeg(tokens.output),
            reasoning: nonNeg(tokens.reasoning),
            cacheRead: nonNeg(tokens.cache?.read),
            cacheWrite: nonNeg(tokens.cache?.write),
          })
        }
        if (w) treeWeighted.set(root, (treeWeighted.get(root) ?? 0) + w)
        if (r.session_id === root && r.type === "assistant") {
          callsAfter.set(root, (callsAfter.get(root) ?? 0) + 1)
          if (w) tokensAfter.set(root, (tokensAfter.get(root) ?? 0) + w)
        }
        const rawCost = d?.cost
        const hasCost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
        if (hasCost) {
          treeCost.set(root, (treeCost.get(root) ?? 0) + rawCost)
          treeCostKnown.add(root)
        }
        if (r.type === "compaction") {
          compactionSeen.add(root)
          if (hasCost) {
            compactionCost.set(root, (compactionCost.get(root) ?? 0) + rawCost)
            compactionCostKnown.add(root)
          }
        }
      }
    } catch {}
  }

  const verifierIds: string[] = []
  const childToParent = new Map<string, string>()
  for (const root of rootIds) {
    for (const child of verifierChildren.get(root) ?? []) {
      childToParent.set(child, root)
      verifierIds.push(child)
    }
  }
  const lastVerdict = new Map<string, { verdict: "PASS" | "FAIL"; time: number }>()
  for (let i = 0; i < verifierIds.length; i += 400) {
    const chunk = verifierIds.slice(i, i + 400)
    try {
      const rows = oc
        .query(
          `select session_id, data, time_created
           from session_part
           where type = 'text' and session_id in (${chunk.map(() => "?").join(",")})
           order by time_created asc, ordinal asc`,
        )
        .all(...chunk) as { session_id: string; data: string | null; time_created: number | null }[]
      for (const r of rows) {
        if (!r.data) continue
        const parent = childToParent.get(r.session_id)
        const start = parent != null ? assignedAt.get(parent) : undefined
        const time = typeof r.time_created === "number" ? r.time_created : 0
        if (start == null || time < start || time > until) continue
        let text = ""
        try {
          const parsed = JSON.parse(r.data) as { text?: unknown }
          text = typeof parsed?.text === "string" ? parsed.text : ""
        } catch {
          continue
        }
        const verdict = verdictOfText(text)
        if (!verdict) continue
        lastVerdict.set(r.session_id, { verdict, time })
      }
    } catch {}
  }
  for (const [child, parent] of childToParent) {
    const v = lastVerdict.get(child)
    if (!v) continue
    const prev = verdictByParent.get(parent)
    if (!prev || v.time >= prev.time) verdictByParent.set(parent, v)
  }

  return {
    existingRoots,
    tokensAfter,
    callsAfter,
    treeWeighted,
    treeCost,
    treeCostKnown,
    compactionCost,
    compactionCostKnown,
    compactionSeen,
    lastMessageAt,
    verdictByParent,
  }
}

export function resetTrialReport(
  db: Database,
  opts: ResetTrialReportOpts = {},
  now = opts.now ?? Date.now(),
): ResetTrialReport {
  const ocPath = opts.opencodeDbPath ?? process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()
  const startRow = db.query("select min(time) as t from journal where event = 'reset.trial.activated'").get() as {
    t: number | null
  } | null
  const trialStart = startRow?.t ?? null
  const trialEnd = trialStart != null ? trialStart + RESET_TRIAL_MS : null
  const observationEnd = trialEnd != null ? Math.min(now, trialEnd) : now
  const expired = trialEnd != null && now >= trialEnd

  const assignmentRows = db
    .query(
      `select session_id, time, data_json
       from journal
       where event = 'reset.trial.assigned' and session_id is not null
       order by seq asc`,
    )
    .all() as { session_id: string; time: number; data_json: string | null }[]

  const assignments = new Map<string, { arm: ResetArm; time: number; tokens: number | null }>()
  for (const r of assignmentRows) {
    if (r.time > observationEnd) continue
    if (assignments.has(r.session_id)) continue
    let arm: ResetArm = "control"
    let tokens: number | null = null
    if (r.data_json) {
      try {
        const d = JSON.parse(r.data_json) as { arm?: unknown; tokens?: unknown }
        arm = d.arm === "treat" ? "treat" : "control"
        tokens = typeof d.tokens === "number" && Number.isFinite(d.tokens) ? d.tokens : null
      } catch {}
    }
    assignments.set(r.session_id, { arm, time: r.time, tokens })
  }
  const rootsIds = [...assignments.keys()]
  const assignedAt = new Map<string, number>()
  for (const [id, a] of assignments) assignedAt.set(id, a.time)
  const inWindow = (session: string, time: number): boolean => {
    const start = assignedAt.get(session)
    return start != null && time >= start && time <= observationEnd
  }

  const trialRows: { session_id: string; event: string; time: number; data_json: string | null }[] = []
  for (let i = 0; i < rootsIds.length; i += 400) {
    const chunk = rootsIds.slice(i, i + 400)
    try {
      trialRows.push(
        ...(db
          .query(
            `select session_id, event, time, data_json
             from journal
             where session_id in (${chunk.map(() => "?").join(",")})
               and event in ('reset.trial.attempt', 'reset.trial.completed', 'reset.trial.failed')
             order by seq asc`,
          )
          .all(...chunk) as { session_id: string; event: string; time: number; data_json: string | null }[]),
      )
    } catch {}
  }

  const attemptsByRoot = new Map<string, number>()
  const completionsByRoot = new Map<string, number>()
  const failuresByRoot = new Map<string, number>()
  for (const r of trialRows) {
    if (!inWindow(r.session_id, r.time)) continue
    if (r.event === "reset.trial.attempt") {
      attemptsByRoot.set(r.session_id, (attemptsByRoot.get(r.session_id) ?? 0) + 1)
    } else if (r.event === "reset.trial.completed") {
      completionsByRoot.set(r.session_id, (completionsByRoot.get(r.session_id) ?? 0) + 1)
    } else if (r.event === "reset.trial.failed") {
      failuresByRoot.set(r.session_id, (failuresByRoot.get(r.session_id) ?? 0) + 1)
    }
  }

  const retryArmsByRoot = new Map<string, number>()
  const activityByRoot = new Map<string, number>()
  for (let i = 0; i < rootsIds.length; i += 400) {
    const chunk = rootsIds.slice(i, i + 400)
    const placeholders = chunk.map(() => "?").join(",")
    try {
      const rows = db
        .query(
          `select session_id, time, event
           from journal
           where session_id in (${placeholders})
             and time <= ?`,
        )
        .all(...chunk, observationEnd) as { session_id: string; time: number; event: string }[]
      for (const r of rows) {
        if (!inWindow(r.session_id, r.time)) continue
        if (r.event === "retry.arm") retryArmsByRoot.set(r.session_id, (retryArmsByRoot.get(r.session_id) ?? 0) + 1)
        activityByRoot.set(r.session_id, Math.max(activityByRoot.get(r.session_id) ?? 0, r.time))
      }
    } catch {}
  }

  const wrapupByRoot = new Map<string, { time: number; costUsd: number | null }>()
  const latestBundle = new Map<string, { time: number; verdict: string | null; hasCommand: boolean }>()
  const mergedAt = new Map<string, number>()
  for (let i = 0; i < rootsIds.length; i += 400) {
    const chunk = rootsIds.slice(i, i + 400)
    const placeholders = chunk.map(() => "?").join(",")
    const wrapupRows = db
      .query(
        `select session_id, time, data_json
         from journal
         where session_id in (${placeholders}) and event = 'session.wrapup'
         order by seq desc`,
      )
      .all(...chunk) as { session_id: string; time: number; data_json: string | null }[]
    for (const r of wrapupRows) {
      if (wrapupByRoot.has(r.session_id)) continue
      if (!inWindow(r.session_id, r.time)) continue
      let costUsd: number | null = null
      if (r.data_json) {
        try {
          const parsed = JSON.parse(r.data_json) as { cost?: { total_usd?: unknown } }
          const raw = parsed?.cost?.total_usd
          if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) costUsd = round4(raw)
        } catch {}
      }
      wrapupByRoot.set(r.session_id, { time: r.time, costUsd })
    }

    const bundleRows = db
      .query(
        `select j.session_id, j.seq, j.time, j.data_json, b.verdict, b.verified_json
         from journal j left join bundles b on b.journal_seq = j.seq
         where j.session_id in (${placeholders}) and j.event = 'bundle'
         order by j.seq asc`,
      )
      .all(...chunk) as {
      session_id: string
      seq: number
      time: number
      data_json: string | null
      verdict: string | null
      verified_json: string | null
    }[]
    for (const r of bundleRows) {
      if (!inWindow(r.session_id, r.time)) continue
      let dataVerdict: string | null = null
      if (r.data_json) {
        try {
          const parsed = JSON.parse(r.data_json) as { verdict?: unknown }
          dataVerdict = typeof parsed?.verdict === "string" ? parsed.verdict : null
        } catch {}
      }
      let hasCommand = false
      if (r.verified_json) {
        try {
          const parsed = JSON.parse(r.verified_json) as { reruns?: unknown }
          if (Array.isArray(parsed?.reruns)) {
            hasCommand = parsed.reruns.some(
              (x) =>
                x &&
                typeof x === "object" &&
                typeof (x as { command?: unknown }).command === "string" &&
                (x as { command: string }).command.trim() !== "",
            )
          }
        } catch {}
      }
      if ((r.verdict ?? dataVerdict) === "infra") continue
      latestBundle.set(r.session_id, { time: r.time, verdict: r.verdict ?? dataVerdict, hasCommand })
    }

    const commandRows = db
      .query(
        `select session_id, event, time, data_json
         from journal
         where session_id in (${placeholders}) and event in ('command.done', 'command.failed')
         order by seq asc`,
      )
      .all(...chunk) as { session_id: string; event: string; time: number; data_json: string | null }[]
    for (const r of commandRows) {
      if (r.event !== "command.done" || !r.data_json) continue
      if (!inWindow(r.session_id, r.time)) continue
      let d: Record<string, unknown>
      try {
        d = JSON.parse(r.data_json) as Record<string, unknown>
      } catch {
        continue
      }
      if (!parseMergedPrFromCommand(d)) continue
      const code = typeof d.code === "number" ? d.code : 0
      const state = typeof d.state === "string" ? d.state.toUpperCase() : null
      const argv = Array.isArray(d.argv) ? d.argv.filter((x) => typeof x === "string").join(" ") : ""
      const cmd = `${typeof d.command === "string" ? d.command : ""} ${argv}`
      const needsMergedState = /(?:^|\s)--(?:auto|disable-auto|help)(?=\s|=|$)/.test(cmd)
      const isMerged = code === 0 && (needsMergedState ? state === "MERGED" : !state || state === "MERGED")
      if (isMerged) mergedAt.set(r.session_id, Math.max(mergedAt.get(r.session_id) ?? 0, r.time))
    }
  }

  const oc = openOpenCode(ocPath)
  let ocData: OpenCodeTrialData = {
    existingRoots: new Set(),
    tokensAfter: new Map(),
    callsAfter: new Map(),
    treeWeighted: new Map(),
    treeCost: new Map(),
    treeCostKnown: new Set(),
    compactionCost: new Map(),
    compactionCostKnown: new Set(),
    compactionSeen: new Set(),
    lastMessageAt: new Map(),
    verdictByParent: new Map(),
  }
  if (oc) {
    try {
      if (rootsIds.length) ocData = readOpenCodeData(oc, rootsIds, assignedAt, observationEnd)
    } catch {
    } finally {
      try {
        oc.close()
      } catch {}
    }
  }

  const evidenceFor = (session: string): ResetEvidence => {
    const bundle = latestBundle.get(session)
    const verdict = ocData.verdictByParent.get(session)
    const failAt = Math.max(
      bundle && bundle.verdict !== "green" ? bundle.time : 0,
      verdict?.verdict === "FAIL" ? verdict.time : 0,
    )
    const merged = mergedAt.get(session) ?? 0
    if (merged) return failAt > merged ? "failed" : "merged"
    if (failAt) return "failed"
    if (
      bundle &&
      bundle.verdict === "green" &&
      bundle.hasCommand &&
      verdict?.verdict === "PASS" &&
      verdict.time > bundle.time
    )
      return "verified"
    return "unknown"
  }

  const rows: ResetTrialRootRow[] = []
  for (const [id, a] of assignments) {
    const attempts = attemptsByRoot.get(id) ?? 0
    const completions = completionsByRoot.get(id) ?? 0
    const failedAttempts = failuresByRoot.get(id) ?? 0
    const retries = retryArmsByRoot.get(id) ?? 0
    const laterCalls = ocData.callsAfter.get(id) ?? 0
    const weightedAfter = round4(ocData.tokensAfter.get(id) ?? 0)
    const treeWeighted = round4(ocData.treeWeighted.get(id) ?? 0)
    const treeCostUsd = ocData.treeCostKnown.has(id) ? round4(ocData.treeCost.get(id) ?? 0) : null
    const compactionCostUsd = ocData.compactionCostKnown.has(id) ? round4(ocData.compactionCost.get(id) ?? 0) : null
    const wrapup = wrapupByRoot.get(id)
    const reportedCash = wrapup?.costUsd ?? null
    const evidence = evidenceFor(id)
    const lastActivity = Math.max(
      a.time,
      activityByRoot.get(id) ?? 0,
      ocData.lastMessageAt.get(id) ?? 0,
      wrapup?.time ?? 0,
    )
    const missing: string[] = []
    if (!oc) missing.push("no_opencode_db")
    else if (!ocData.existingRoots.has(id)) missing.push("no_opencode_session")
    if (laterCalls === 0) missing.push("no_later_calls")
    if (treeCostUsd === null) missing.push("missing_tree_cost")
    if ((completions > 0 || ocData.compactionSeen.has(id)) && compactionCostUsd === null) {
      missing.push("missing_compaction_cost")
    }
    if (reportedCash === null) missing.push("missing_reported_cash")
    if (evidence === "unknown") missing.push("unknown_evidence")

    rows.push({
      session: id,
      arm: a.arm,
      assigned_at: a.time,
      tokens_at_assignment: a.tokens,
      cycles: 1 + completions,
      attempts,
      completions,
      failed_attempts: failedAttempts,
      retries,
      uncompleted_attempts: Math.max(0, attempts - completions),
      later_root_calls: laterCalls,
      weighted_tokens_after_assignment: weightedAfter,
      weighted_tokens_per_later_call: laterCalls > 0 ? round4(weightedAfter / laterCalls) : null,
      tree_weighted_tokens: treeWeighted,
      tree_cost_usd: treeCostUsd,
      compaction_cost_usd: compactionCostUsd,
      reported_cash_usd: reportedCash,
      wrapup_at: wrapup?.time ?? null,
      last_activity_at: Math.min(lastActivity, observationEnd),
      elapsed_ms: Math.max(0, Math.min(lastActivity, observationEnd) - a.time),
      evidence,
      merged: evidence === "merged",
      verified: evidence === "verified",
      missing,
    })
  }
  rows.sort((x, y) => x.assigned_at - y.assigned_at || x.session.localeCompare(y.session))

  const summarizeArm = (arm: ResetArm): ResetArmReport => {
    const armRows = rows.filter((r) => r.arm === arm)
    const sum = (xs: number[]) => round4(xs.reduce((acc, x) => acc + x, 0))
    const attempts = armRows.reduce((acc, r) => acc + r.attempts, 0)
    const completions = armRows.reduce((acc, r) => acc + r.completions, 0)
    const laterCalls = armRows.reduce((acc, r) => acc + r.later_root_calls, 0)
    const weighted = sum(armRows.map((r) => r.weighted_tokens_after_assignment))
    const treeTokens = sum(armRows.map((r) => r.tree_weighted_tokens))
    const treeKnown = armRows.filter((r) => r.tree_cost_usd !== null)
    const compactionKnown = armRows.filter((r) => r.compaction_cost_usd !== null)
    const cashKnown = armRows.filter((r) => r.reported_cash_usd !== null)
    const elapsedTotal = armRows.reduce((acc, r) => acc + r.elapsed_ms, 0)
    const merged = armRows.filter((r) => r.merged).length
    const verified = armRows.filter((r) => r.verified).length
    const failedEvidence = armRows.filter((r) => r.evidence === "failed").length
    const unknownEvidence = armRows.filter((r) => r.evidence === "unknown").length
    const failedAttempts = armRows.reduce((acc, r) => acc + r.failed_attempts, 0)
    return {
      assigned: armRows.length,
      attempted_roots: armRows.filter((r) => r.attempts > 0).length,
      completed_roots: armRows.filter((r) => r.completions > 0).length,
      attempts,
      completions,
      failed_attempts: failedAttempts,
      retries: armRows.reduce((acc, r) => acc + r.retries, 0),
      uncompleted_attempts: Math.max(0, attempts - completions),
      zero_followup_roots: armRows.filter((r) => r.later_root_calls === 0).length,
      failed_roots: armRows.filter((r) => r.failed_attempts > 0 || r.evidence === "failed").length,
      later_root_calls: laterCalls,
      weighted_tokens_after_assignment: weighted,
      weighted_tokens_per_later_call: laterCalls > 0 ? round4(weighted / laterCalls) : null,
      tree_weighted_tokens: treeTokens,
      tree_cost_usd: sum(treeKnown.map((r) => r.tree_cost_usd!)),
      tree_cost_known_roots: treeKnown.length,
      compaction_cost_usd: sum(compactionKnown.map((r) => r.compaction_cost_usd!)),
      compaction_cost_known_roots: compactionKnown.length,
      reported_cash_usd: sum(cashKnown.map((r) => r.reported_cash_usd!)),
      reported_cash_known_roots: cashKnown.length,
      elapsed_ms_total: elapsedTotal,
      elapsed_ms_mean: armRows.length ? round4(elapsedTotal / armRows.length) : null,
      merged,
      verified,
      successes: merged + verified,
      failed_evidence: failedEvidence,
      unknown_evidence: unknownEvidence,
      missing_coverage: {
        roots: armRows.length,
        no_opencode_db: !oc,
        no_opencode_session: armRows.filter((r) => r.missing.includes("no_opencode_session")).length,
        no_later_calls: armRows.filter((r) => r.missing.includes("no_later_calls")).length,
        missing_tree_cost: armRows.filter((r) => r.missing.includes("missing_tree_cost")).length,
        missing_compaction_cost: armRows.filter((r) => r.missing.includes("missing_compaction_cost")).length,
        missing_reported_cash: armRows.filter((r) => r.missing.includes("missing_reported_cash")).length,
        unknown_evidence: unknownEvidence,
        roots_with_missing: armRows.filter((r) => r.missing.length > 0).length,
      },
    }
  }

  return {
    report: "reset_trial",
    days: RESET_TRIAL_DAYS,
    trial_start: trialStart,
    trial_end: trialEnd,
    observation_end: observationEnd,
    now,
    expired,
    thresholds: { assign_tokens: RESET_CROSS_THRESHOLD, cap_tokens: RESET_CAP_THRESHOLD },
    arms: { treat: summarizeArm("treat"), control: summarizeArm("control") },
    roots: rows,
  }
}
