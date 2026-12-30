import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { defaultOpenCodeDbPath, readSessionTreeCost } from "../cost/usage.ts"
import { median, parseMergedPrFromCommand, percentile } from "../jobs/cost.ts"
import { isMachineSessionFirstPrompt } from "../jobs/gate-report.ts"
import { scrub } from "../ledger/journal.ts"

const DAY = 86_400_000
const MAX_ROWS = 200
const TEXT_CAP = 600

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000
const clip = (v: string | null): string | null => (typeof v === "string" ? scrub(v).slice(0, TEXT_CAP) : null)

export interface SelfEvalOpts {
  days?: number
  limit?: number
}

export interface SelfEvalTurnStats {
  median: number | null
  p90: number | null
}

export interface SelfEvalCostStats {
  total: number
  completed: number
  incomplete: number
  median: number | null
  p90: number | null
  known_sessions: number
}

export type SelfEvalEvidence = "verified" | "merged" | "failed" | "unknown"

export interface SelfEvalBucket {
  sessions: number
  completed: number
  completion_rate: number | null
  turns: SelfEvalTurnStats
  cost_usd: SelfEvalCostStats
  successes: number
  weighted_tokens: number
  weighted_per_success: number | null
}

export interface SelfEvalDayRow extends SelfEvalBucket {
  day: string
}

export interface SelfEvalToolRow extends SelfEvalBucket {
  tool: string
}

export interface SelfEvalSessionRow {
  session: string
  tool: string
  repo: string | null
  cwd: string | null
  started_at: number
  ended_at: number | null
  completed: boolean
  turns: number
  cost_usd: number | null
  wrapup_at: number | null
  evidence: SelfEvalEvidence
  weighted_tokens: number
}

export interface SelfEvalReport {
  report: "self_eval"
  days: number
  since: number
  until: number
  totals: SelfEvalBucket
  by_day: SelfEvalDayRow[]
  by_tool: SelfEvalToolRow[]
  sessions: SelfEvalSessionRow[]
}

const TEMP_PREFIXES = ["/tmp", "/private/tmp", "/var/folders", "/private/var"]

function isTmpCwd(cwd: string | null): boolean {
  return cwd !== null && TEMP_PREFIXES.some((p) => cwd === p || cwd.startsWith(`${p}/`))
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

function summarizeBucket(rows: SelfEvalSessionRow[]): SelfEvalBucket {
  const total = rows.length
  const completedRows = rows.filter((r) => r.completed)
  const completed = completedRows.length
  const completion_rate = total > 0 ? round4(completed / total) : null

  const completedTurns = completedRows.map((r) => r.turns)
  const knownCosts = rows.filter((r) => r.cost_usd !== null)
  const completedCosts = completedRows.map((r) => r.cost_usd).filter((c): c is number => c !== null)
  const incompleteCosts = rows
    .filter((r) => !r.completed)
    .map((r) => r.cost_usd)
    .filter((c): c is number => c !== null)

  const sum = (xs: number[]) => round4(xs.reduce((acc, x) => acc + x, 0))
  const successRows = rows.filter((r) => r.evidence === "verified" || r.evidence === "merged")
  const successes = successRows.length
  const successesWithTokens = successRows.filter((r) => r.weighted_tokens > 0).length
  const weighted = sum(rows.map((r) => r.weighted_tokens))

  return {
    sessions: total,
    completed,
    completion_rate,
    turns: {
      median: median(completedTurns),
      p90: percentile(completedTurns, 90),
    },
    cost_usd: {
      total: sum(knownCosts.map((r) => r.cost_usd!)),
      completed: sum(completedCosts),
      incomplete: sum(incompleteCosts),
      median: median(completedCosts),
      p90: percentile(completedCosts, 90),
      known_sessions: knownCosts.length,
    },
    successes,
    weighted_tokens: weighted,
    weighted_per_success: successesWithTokens > 0 ? round4(weighted / successesWithTokens) : null,
  }
}

// A verdict line starts with VERDICT (markdown marks allowed), so prose that only mentions one does not count.
// The lookahead drops an echoed "PASS | FAIL" template; "FAIL (AC-1 pass, AC-2 broken)" stays a FAIL.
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

function openOpenCode(): Database | null {
  const path = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()
  if (!path || !existsSync(path)) return null
  try {
    const db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 1000")
    return db
  } catch {
    return null
  }
}

interface VerifierVerdict {
  verdict: "PASS" | "FAIL"
  time: number
}

interface OpenCodeEvidence {
  tokensByRoot: Map<string, number>
  verdictByParent: Map<string, VerifierVerdict>
}

// Tokens (root plus descendants) and verifier verdicts (children of the session, from session_part text).
function readOpenCodeEvidence(oc: Database, rootIds: string[]): OpenCodeEvidence {
  const tokensByRoot = new Map<string, number>()
  const verdictByParent = new Map<string, VerifierVerdict>()
  const empty = { tokensByRoot, verdictByParent }

  const children = new Map<string, string[]>()
  const verifierChildren = new Map<string, string[]>()
  try {
    const rows = oc.query("select id, parent_id, agent from session_v2").all() as {
      id: string
      parent_id: string | null
      agent: string | null
    }[]
    for (const r of rows) {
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
  } catch {
    return empty
  }

  // Root session tree (root plus descendants, depth <= 10) for token totals.
  const treeByRoot = new Map<string, string[]>()
  const needed = new Set<string>()
  for (const root of rootIds) {
    const ids: string[] = []
    const queue: [string, number][] = [[root, 0]]
    const seen = new Set<string>()
    while (queue.length) {
      const [id, depth] = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
      needed.add(id)
      if (depth >= 10) continue
      for (const c of children.get(id) ?? []) queue.push([c, depth + 1])
    }
    treeByRoot.set(root, ids)
  }

  const weightedBySession = new Map<string, number>()
  const allNeeded = [...needed]
  for (let i = 0; i < allNeeded.length; i += 400) {
    const chunk = allNeeded.slice(i, i + 400)
    try {
      const rows = oc
        .query(
          `select session_id,
                  sum(case when json_valid(data) then coalesce(cast(json_extract(data, '$.tokens.input') as real), 0) else 0 end) as input,
                  sum(case when json_valid(data) then coalesce(cast(json_extract(data, '$.tokens.output') as real), 0) else 0 end) as output,
                  sum(case when json_valid(data) then coalesce(cast(json_extract(data, '$.tokens.reasoning') as real), 0) else 0 end) as reasoning,
                  sum(case when json_valid(data) then coalesce(cast(json_extract(data, '$.tokens.cache.read') as real), 0) else 0 end) as cache_read,
                  sum(case when json_valid(data) then coalesce(cast(json_extract(data, '$.tokens.cache.write') as real), 0) else 0 end) as cache_write
           from session_message
           where type = 'assistant' and session_id in (${chunk.map(() => "?").join(",")})
           group by session_id`,
        )
        .all(...chunk) as {
        session_id: string
        input: number | null
        output: number | null
        reasoning: number | null
        cache_read: number | null
        cache_write: number | null
      }[]
      for (const r of rows) {
        const nonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
        weightedBySession.set(
          r.session_id,
          weightedTokens({
            input: nonNeg(r.input),
            output: nonNeg(r.output),
            reasoning: nonNeg(r.reasoning),
            cacheRead: nonNeg(r.cache_read),
            cacheWrite: nonNeg(r.cache_write),
          }),
        )
      }
    } catch {}
  }
  for (const [root, ids] of treeByRoot) {
    tokensByRoot.set(
      root,
      ids.reduce((acc, id) => acc + (weightedBySession.get(id) ?? 0), 0),
    )
  }

  // Verifier verdicts: last VERDICT line of each verifier child session, in session_part text parts.
  const childToParent = new Map<string, string>()
  for (const root of rootIds) {
    for (const child of verifierChildren.get(root) ?? []) {
      childToParent.set(child, root)
    }
  }
  const verifierIds = [...childToParent.keys()]
  const lastVerdict = new Map<string, VerifierVerdict>()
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
        let text = ""
        try {
          const parsed = JSON.parse(r.data) as { text?: unknown }
          text = typeof parsed?.text === "string" ? parsed.text : ""
        } catch {
          continue
        }
        const verdict = verdictOfText(text)
        if (!verdict) continue
        lastVerdict.set(r.session_id, {
          verdict,
          time: typeof r.time_created === "number" ? r.time_created : 0,
        })
      }
    } catch {}
  }
  for (const [child, parent] of childToParent) {
    const v = lastVerdict.get(child)
    if (!v) continue
    const prev = verdictByParent.get(parent)
    if (!prev || v.time >= prev.time) verdictByParent.set(parent, v)
  }

  return { tokensByRoot, verdictByParent }
}

export function selfEval(db: Database, opts: SelfEvalOpts = {}, now = Date.now()): Record<string, unknown> {
  const days = Math.min(Math.max(Math.floor(opts.days ?? 14), 1), 90)
  const since = now - days * DAY
  const until = now
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), MAX_ROWS)

  const candidates = db
    .query(
      `select id, tool, repo, cwd, started_at, ended_at
       from sessions
       where parent_session_id is null
         and started_at >= ?
         and started_at < ?
       order by started_at desc, id asc`,
    )
    .all(since, until) as {
    id: string
    tool: string
    repo: string | null
    cwd: string | null
    started_at: number
    ended_at: number | null
  }[]

  const filteredCandidates = candidates.filter((s) => !isTmpCwd(s.cwd))
  if (filteredCandidates.length === 0) {
    const empty: SelfEvalReport = {
      report: "self_eval",
      days,
      since,
      until,
      totals: summarizeBucket([]),
      by_day: [],
      by_tool: [],
      sessions: [],
    }
    return empty as unknown as Record<string, unknown>
  }

  const countsBySession = new Map<string, { prompts: number; tools: number; maxTurn: number | null }>()
  const machineSessions = new Set<string>()
  const latestWrapup = new Map<string, { time: number; turn: number | null; costUsd: number | null }>()
  const latestBundle = new Map<string, { time: number; verdict: string | null; hasCommand: boolean }>()
  const mergedAt = new Map<string, number>()

  const ids = filteredCandidates.map((s) => s.id)
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400)
    const placeholders = chunk.map(() => "?").join(",")

    const statRows = db
      .query(
        `select session_id,
                sum(case when event = 'prompt' then 1 else 0 end) as prompt_count,
                sum(case when event = 'tool.before' then 1 else 0 end) as tool_count,
                max(turn) as max_turn
         from journal
         where session_id in (${placeholders})
         group by session_id`,
      )
      .all(...chunk) as {
      session_id: string
      prompt_count: number
      tool_count: number
      max_turn: number | null
    }[]
    for (const r of statRows) {
      countsBySession.set(r.session_id, {
        prompts: Number(r.prompt_count ?? 0),
        tools: Number(r.tool_count ?? 0),
        maxTurn: typeof r.max_turn === "number" && Number.isFinite(r.max_turn) ? r.max_turn : null,
      })
    }

    const promptRows = db
      .query(
        `select session_id, prompt_text
         from journal
         where session_id in (${placeholders})
           and event = 'prompt'
           and prompt_text is not null
           and trim(prompt_text) != ''
         order by seq asc`,
      )
      .all(...chunk) as { session_id: string; prompt_text: string }[]
    const seenPrompt = new Set<string>()
    for (const r of promptRows) {
      if (seenPrompt.has(r.session_id)) continue
      seenPrompt.add(r.session_id)
      if (isMachineSessionFirstPrompt(r.prompt_text)) machineSessions.add(r.session_id)
    }

    const wrapupRows = db
      .query(
        `select session_id, time, turn, data_json
         from journal
         where session_id in (${placeholders})
           and event = 'session.wrapup'
         order by seq desc`,
      )
      .all(...chunk) as {
      session_id: string
      time: number
      turn: number | null
      data_json: string | null
    }[]
    for (const r of wrapupRows) {
      if (latestWrapup.has(r.session_id)) continue
      let parsed: Record<string, unknown> | null = null
      if (r.data_json) {
        try {
          parsed = JSON.parse(r.data_json) as Record<string, unknown>
        } catch {
          parsed = null
        }
      }
      const dataTurn = parsed?.turn
      const rawTurn =
        typeof dataTurn === "number" && Number.isFinite(dataTurn) && dataTurn > 0
          ? Math.floor(dataTurn)
          : typeof r.turn === "number" && Number.isFinite(r.turn) && r.turn > 0
            ? Math.floor(r.turn)
            : null
      const costObj = parsed?.cost as Record<string, unknown> | undefined
      const rawCost = costObj?.total_usd
      const costUsd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? round4(rawCost) : null
      latestWrapup.set(r.session_id, { time: r.time, turn: rawTurn, costUsd })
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
      let dataVerdict: string | null = null
      if (r.data_json) {
        try {
          const parsed = JSON.parse(r.data_json) as Record<string, unknown>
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
      // infra means a missing tool, not a failed or a proven task.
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
      // --auto, --disable-auto and --help can return without merging; only a recorded MERGED state proves it.
      const needsMergedState = /(?:^|\s)--(?:auto|disable-auto|help)(?=\s|=|$)/.test(cmd)
      const isMerged = code === 0 && (needsMergedState ? state === "MERGED" : !state || state === "MERGED")
      if (isMerged) mergedAt.set(r.session_id, Math.max(mergedAt.get(r.session_id) ?? 0, r.time))
    }
  }

  const oc = openOpenCode()
  let ocEvidence: OpenCodeEvidence = { tokensByRoot: new Map(), verdictByParent: new Map() }
  if (oc) {
    try {
      ocEvidence = readOpenCodeEvidence(oc, ids)
    } catch {
      ocEvidence = { tokensByRoot: new Map(), verdictByParent: new Map() }
    } finally {
      try {
        oc.close()
      } catch {}
    }
  }

  const evidenceFor = (session: string): SelfEvalEvidence => {
    const bundle = latestBundle.get(session)
    const verdict = ocEvidence.verdictByParent.get(session)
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

  const cohortRows: SelfEvalSessionRow[] = []
  for (const s of filteredCandidates) {
    const counts = countsBySession.get(s.id)
    if (!counts || counts.prompts < 1 || counts.tools < 1) continue
    if (machineSessions.has(s.id)) continue

    const wrapup = latestWrapup.get(s.id)
    const completed = wrapup !== undefined
    const turns =
      wrapup?.turn ?? (counts.maxTurn !== null && counts.maxTurn > 0 ? Math.floor(counts.maxTurn) : counts.prompts)

    let costUsd: number | null = wrapup?.costUsd ?? null
    if (costUsd === null && s.tool === "opencode") {
      costUsd = readSessionTreeCost(s.id)?.total_usd ?? null
    }

    cohortRows.push({
      session: s.id,
      tool: scrub(s.tool).slice(0, TEXT_CAP),
      repo: clip(s.repo),
      cwd: clip(s.cwd),
      started_at: s.started_at,
      ended_at: s.ended_at,
      completed,
      turns,
      cost_usd: costUsd,
      wrapup_at: wrapup?.time ?? null,
      evidence: evidenceFor(s.id),
      weighted_tokens: round4(ocEvidence.tokensByRoot.get(s.id) ?? 0),
    })
  }

  const dayGroups = new Map<string, SelfEvalSessionRow[]>()
  const toolGroups = new Map<string, SelfEvalSessionRow[]>()
  for (const r of cohortRows) {
    const day = new Date(r.started_at).toISOString().slice(0, 10)
    const dList = dayGroups.get(day)
    if (dList) dList.push(r)
    else dayGroups.set(day, [r])

    const tList = toolGroups.get(r.tool)
    if (tList) tList.push(r)
    else toolGroups.set(r.tool, [r])
  }

  const by_day: SelfEvalDayRow[] = [...dayGroups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, rows]) => ({ day, ...summarizeBucket(rows) }))

  const by_tool: SelfEvalToolRow[] = [...toolGroups.entries()]
    .map(([tool, rows]) => ({ tool, ...summarizeBucket(rows) }))
    .sort((a, b) => b.sessions - a.sessions || a.tool.localeCompare(b.tool))

  const report: SelfEvalReport = {
    report: "self_eval",
    days,
    since,
    until,
    totals: summarizeBucket(cohortRows),
    by_day,
    by_tool,
    sessions: cohortRows.slice(0, limit),
  }
  return report as unknown as Record<string, unknown>
}
