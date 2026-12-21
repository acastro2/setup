import type { Database } from "bun:sqlite"
import { readSessionTreeCost } from "../cost/usage.ts"
import { median, percentile } from "../jobs/cost.ts"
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

export interface SelfEvalBucket {
  sessions: number
  completed: number
  completion_rate: number | null
  turns: SelfEvalTurnStats
  cost_usd: SelfEvalCostStats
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

function isTmpCwd(cwd: string | null): boolean {
  return cwd === "/tmp" || (cwd !== null && cwd.startsWith("/tmp/"))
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
  }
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
         and (cwd is null or (cwd != '/tmp' and cwd not like '/tmp/%'))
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
