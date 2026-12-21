import type { Database } from "bun:sqlite"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadPriceTable } from "../cost/price.ts"
import {
  defaultClaudeProjectsDir,
  defaultOpenCodeDbPath,
  readClaudeTranscriptUsage,
  readOpenCodeUsage,
  summarizeUsage,
  type SessionSpend,
} from "../cost/usage.ts"
import { append } from "../ledger/journal.ts"
import type { HostTool } from "../types.ts"
import { deliver as realDeliver, type Deliver, type DeliverResult } from "../waker/deliver.ts"
import { REPO_RE } from "../worktree/merge.ts"
import { defaultReportDir } from "./gate-report.ts"

const DAY = 24 * 3_600_000
const WEEK = 7 * DAY
const DEFAULT_ALERT_USD = 200
const DEFAULT_TARGET_PR_USD = 18

const roundUsd = (v: number): number => Math.round(v * 10_000) / 10_000
const fmtUsd = (v: number | null): string => (v === null ? "n/a" : `$${v.toFixed(2)}`)
const isoTs = (t: number): string => new Date(t).toISOString().slice(0, 16) + "Z"

const CHICAGO_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

const CHICAGO_FULL_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

function partsMap(fmt: Intl.DateTimeFormat, ms: number): Record<string, string> {
  return Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
}

/** Exact UTC epoch ms for 00:00:00 of (year, month, day) in America/Chicago. */
function chicagoMidnightMs(year: number, month: number, day: number): number {
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0)
  // Start with a 6h (CST) guess, then refine twice using the formatted local time.
  let guess = targetUtc + 6 * 3_600_000
  for (let i = 0; i < 3; i++) {
    const p = partsMap(CHICAGO_FULL_FMT, guess)
    const hr = p.hour === "24" ? 0 : Number(p.hour)
    const localAsUtc = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      hr,
      Number(p.minute),
      Number(p.second),
    )
    const diff = localAsUtc - targetUtc
    if (diff === 0) break
    guess -= diff
  }
  return guess
}

export function chicagoDayBounds(now: number): { day: string; startMs: number; endMs: number } {
  const p = partsMap(CHICAGO_DATE_FMT, now)
  const y = Number(p.year)
  const m = Number(p.month)
  const d = Number(p.day)
  const day = `${p.year}-${p.month}-${p.day}`
  const startMs = chicagoMidnightMs(y, m, d)
  const nextDate = new Date(Date.UTC(y, m - 1, d + 1))
  const endMs = chicagoMidnightMs(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate())
  return { day, startMs, endMs }
}

// ---- cost-daily ----

export interface CostDailyOpts {
  now?: number
  opencodeDb?: string
  claudeDir?: string
  pricesPath?: string
  alertThresholdUsd?: number
  deliver?: Deliver
}

export async function runCostDaily(db: Database, opts: CostDailyOpts = {}): Promise<string> {
  const now = opts.now ?? Date.now()
  const { day, startMs, endMs } = chicagoDayBounds(now)
  const table = loadPriceTable(opts.pricesPath)
  const opencodeDb = opts.opencodeDb ?? defaultOpenCodeDbPath()
  const claudeDir = opts.claudeDir ?? defaultClaudeProjectsDir()
  const threshold = opts.alertThresholdUsd ?? DEFAULT_ALERT_USD

  const calls = [
    ...readOpenCodeUsage(opencodeDb, startMs, endMs),
    ...readClaudeTranscriptUsage(claudeDir, startMs, endMs),
  ]
  const summary = summarizeUsage(calls, table)

  append(db, {
    session_id: null,
    event: "cost.daily",
    outcome: "ok",
    reason: `${day}: ${fmtUsd(summary.usd)} (${summary.calls} calls)`,
    data: {
      day,
      since: startMs,
      until: endMs,
      usd: summary.usd,
      calls: summary.calls,
      avg_context_tokens: summary.avg_context_tokens,
      by_session: summary.by_session,
      ...(summary.unpriced_calls > 0 ? { unpriced_calls: summary.unpriced_calls } : {}),
      ...(summary.warnings.length > 0 ? { warnings: summary.warnings } : {}),
    },
  })

  let alerted = false
  if (summary.usd >= threshold) {
    const alreadyAlerted = db
      .query(
        "select 1 as x from journal where event = 'cost.alert' and outcome = 'ok' and json_extract(data_json, '$.day') = ? limit 1",
      )
      .get(day)
    if (!alreadyAlerted) {
      const target = db
        .query(
          `select s.id, s.tool from sessions s
           left join (
             select session_id, max(time) as last_time
             from journal
             where session_id is not null
             group by session_id
           ) j on j.session_id = s.id
           where s.ended_at is null and s.parent_session_id is null
           order by coalesce(j.last_time, s.started_at, 0) desc, s.started_at desc limit 1`,
        )
        .get() as { id: string; tool: string } | null

      const top = summary.by_session[0]
      const topNote = top ? ` Top session: ${top.session_id} (${fmtUsd(top.usd)}, ${top.calls} calls).` : ""
      const text = `Claude spend alert (${day}): ${fmtUsd(summary.usd)} crossed the ${fmtUsd(threshold)}/day threshold (${summary.calls} calls, avg context ${summary.avg_context_tokens.toLocaleString("en-US")} tokens).${topNote}`

      let result: DeliverResult | null = null
      if (target) {
        const send = opts.deliver ?? ((m) => realDeliver(db, m))
        const tool: HostTool = target.tool === "opencode" ? "opencode" : "claude"
        result = await send({ session: target.id, tool, text, kind: "cost.alert" })
      }

      append(db, {
        session_id: target?.id ?? null,
        event: "cost.alert",
        outcome: result?.ok ? "ok" : "warn",
        reason: text,
        data: {
          day,
          usd: summary.usd,
          threshold,
          calls: summary.calls,
          avg_context_tokens: summary.avg_context_tokens,
          target_session: target?.id ?? null,
          delivered: result?.ok ?? false,
          via: result?.via ?? "no-active-root-session",
        },
      })
      alerted = true
    }
  }

  return `ok: ${day} ${fmtUsd(summary.usd)} (${summary.calls} calls, avg ctx ${summary.avg_context_tokens}${alerted ? ", alerted" : ""})`
}

// ---- cost-weekly ----

export interface PrSpend {
  pr: string
  usd: number
  sessions: string[]
}

export interface CostWeeklyData {
  date: string
  since: number
  until: number
  target_usd: number
  total_usd: number
  attributed_usd: number
  unattributed_usd: number
  merged_prs: number
  median_usd: number | null
  p90_usd: number | null
  top_prs: PrSpend[]
  top_sessions: Array<SessionSpend & { merged_prs: number }>
  warnings: string[]
}

export interface CostWeeklyOpts {
  now?: number
  opencodeDb?: string
  claudeDir?: string
  pricesPath?: string
  outDir?: string
  targetUsd?: number
}

const PR_URL_RE = /https?:\/\/[^/\s]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/

export function parseMergedPrFromCommand(data: Record<string, unknown>): string | null {
  const cmd = typeof data.command === "string" ? data.command.trim() : ""
  const head = /^gh\s+(?:(?:-[A-Za-z]|--[\w-]+)(?:=\S+|\s+(?!pr\s+merge\b)\S+)?\s+)*pr\s+merge\b(.*)$/.exec(cmd)
  if (!head) return null
  const urlMatch = PR_URL_RE.exec(cmd)
  if (urlMatch) return `${urlMatch[1]}#${urlMatch[2]}`

  const repoFromData = typeof data.repo === "string" && REPO_RE.test(data.repo) ? data.repo : null
  const repoFlag = /(?:^|\s)(?:-R|--repo)(?:=|\s+)([\w.-]+\/[\w.-]+)/.exec(cmd)
  const repo = repoFromData ?? (repoFlag && REPO_RE.test(repoFlag[1]!) ? repoFlag[1]! : null)
  const prMatch = /^\s+(\d+)\b/.exec(head[1] ?? "")
  if (!prMatch) return null
  return repo ? `${repo}#${prMatch[1]}` : `#${prMatch[1]}`
}

function buildRootMap(db: Database): (sessionId: string) => string {
  const rows = db.query("select id, parent_session_id from sessions where parent_session_id is not null").all() as {
    id: string
    parent_session_id: string
  }[]
  const parentOf = new Map<string, string>()
  for (const r of rows) parentOf.set(r.id, r.parent_session_id)

  return (sessionId: string) => {
    let cur = sessionId
    const seen = new Set<string>([cur])
    while (parentOf.has(cur)) {
      const next = parentOf.get(cur)!
      if (seen.has(next)) break
      seen.add(next)
      cur = next
    }
    return cur
  }
}

export function median(values: number[]): number | null {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const val = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
  return roundUsd(val)
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))
  return roundUsd(s[idx]!)
}

export function collectMergedPrsBySession(
  db: Database,
  since: number,
  until: number,
  rootOf: (id: string) => string,
): Map<string, Set<string>> {
  const rows = db
    .query(
      `select seq, session_id, event, outcome, data_json from journal
       where time >= ? and time <= ?
         and event = 'command.done'
       order by seq`,
    )
    .all(since, until) as {
    seq: number
    session_id: string | null
    event: string
    outcome: string | null
    data_json: string | null
  }[]

  const confirmed = new Map<string, Set<string>>()

  for (const r of rows) {
    if (!r.session_id || !r.data_json) continue
    let data: Record<string, unknown>
    try {
      data = JSON.parse(r.data_json) as Record<string, unknown>
    } catch {
      continue
    }
    const pr = parseMergedPrFromCommand(data)
    if (!pr) continue
    const code = typeof data.code === "number" ? data.code : 0
    const state = typeof data.state === "string" ? data.state.toUpperCase() : null
    if (code === 0 && (!state || state === "MERGED")) {
      const root = rootOf(r.session_id)
      let set = confirmed.get(root)
      if (!set) {
        set = new Set()
        confirmed.set(root, set)
      }
      set.add(pr)
    }
  }

  return confirmed
}

export function renderCostWeeklyReport(d: CostWeeklyData): string {
  const medianStatus = d.median_usd === null ? "n/a" : d.median_usd <= d.target_usd ? "PASS" : "OVER"
  const p90Status = d.p90_usd === null ? "n/a" : d.p90_usd <= d.target_usd ? "PASS" : "OVER"

  const lines: string[] = [
    `# Weekly Claude Spend Report (${d.date})`,
    "",
    `Window: ${isoTs(d.since)} to ${isoTs(d.until)} (7 days). Target: <= ${fmtUsd(d.target_usd)} per merged feature PR.`,
    "",
    "## Summary",
    "",
    "| Metric | Value | Target | Status |",
    "| --- | ---: | ---: | --- |",
    `| Total Claude spend | ${fmtUsd(d.total_usd)} | — | — |`,
    `| Attributed to merged PRs | ${fmtUsd(d.attributed_usd)} | — | — |`,
    `| Unattributed spend | ${fmtUsd(d.unattributed_usd)} | — | — |`,
    `| Merged PRs | ${d.merged_prs} | — | — |`,
    `| Median $ / PR | ${fmtUsd(d.median_usd)} | <= ${fmtUsd(d.target_usd)} | ${medianStatus} |`,
    `| p90 $ / PR | ${fmtUsd(d.p90_usd)} | <= ${fmtUsd(d.target_usd)} | ${p90Status} |`,
    "",
    "## Top 5 Most Expensive PRs",
    "",
  ]

  if (d.top_prs.length === 0) {
    lines.push("- none (no merged PRs attributed in window)")
  } else {
    lines.push("| PR | Attributed Claude $ | Sessions |", "| --- | ---: | --- |")
    for (const p of d.top_prs) {
      lines.push(`| ${p.pr} | ${fmtUsd(p.usd)} | ${p.sessions.join(", ")} |`)
    }
  }

  lines.push("", "## Top 5 Most Expensive Sessions", "")
  if (d.top_sessions.length === 0) {
    lines.push("- none (no Claude spend in window)")
  } else {
    lines.push(
      "| Session | Source | Claude $ | Calls | Avg Context | Merged PRs |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
    )
    for (const s of d.top_sessions) {
      lines.push(
        `| \`${s.session_id}\` | ${s.source} | ${fmtUsd(s.usd)} | ${s.calls} | ${s.avg_context_tokens.toLocaleString("en-US")} | ${s.merged_prs} |`,
      )
    }
  }

  if (d.warnings.length > 0) {
    lines.push("", "## Warnings", "")
    for (const w of d.warnings) lines.push(`- ${w}`)
  }

  lines.push("")
  return lines.join("\n")
}

export async function runCostWeekly(db: Database, opts: CostWeeklyOpts = {}): Promise<string> {
  const now = opts.now ?? Date.now()
  const since = now - WEEK
  const date = chicagoDayBounds(now).day
  const targetUsd = opts.targetUsd ?? DEFAULT_TARGET_PR_USD
  const table = loadPriceTable(opts.pricesPath)
  const opencodeDb = opts.opencodeDb ?? defaultOpenCodeDbPath()
  const claudeDir = opts.claudeDir ?? defaultClaudeProjectsDir()

  const calls = [...readOpenCodeUsage(opencodeDb, since, now), ...readClaudeTranscriptUsage(claudeDir, since, now)]
  const summary = summarizeUsage(calls, table)
  const rootOf = buildRootMap(db)
  const mergedByRoot = collectMergedPrsBySession(db, since, now, rootOf)

  // Roll session spend up to root sessions for PR attribution.
  const spendByRoot = new Map<string, number>()
  for (const s of summary.all_sessions) {
    const root = rootOf(s.session_id)
    spendByRoot.set(root, (spendByRoot.get(root) ?? 0) + s.usd)
  }

  const prTotals = new Map<string, { usd: number; sessions: Set<string> }>()
  let attributedUsd = 0
  let unattributedUsd = 0

  for (const [root, usd] of spendByRoot) {
    const prs = mergedByRoot.get(root)
    if (!prs || prs.size === 0) {
      unattributedUsd += usd
      continue
    }
    attributedUsd += usd
    const share = usd / prs.size
    for (const pr of prs) {
      let entry = prTotals.get(pr)
      if (!entry) {
        entry = { usd: 0, sessions: new Set() }
        prTotals.set(pr, entry)
      }
      entry.usd += share
      entry.sessions.add(root)
    }
  }

  // Also include merged PRs whose merging session had $0 Claude spend (e.g. non-Claude models)
  // so median/p90 reflects all merged feature PRs in the window.
  for (const [root, prs] of mergedByRoot) {
    for (const pr of prs) {
      if (!prTotals.has(pr)) {
        prTotals.set(pr, { usd: 0, sessions: new Set([root]) })
      }
    }
  }

  const allPrs: PrSpend[] = [...prTotals.entries()]
    .map(([pr, v]) => ({
      pr,
      usd: roundUsd(v.usd),
      sessions: [...v.sessions].sort(),
    }))
    .sort((a, b) => b.usd - a.usd || a.pr.localeCompare(b.pr))

  const prValues = allPrs.map((p) => p.usd)
  const medianUsd = median(prValues)
  const p90Usd = percentile(prValues, 90)
  const topPrs = allPrs.slice(0, 5)
  const topSessions = summary.all_sessions.slice(0, 5).map((s) => ({
    ...s,
    merged_prs: mergedByRoot.get(rootOf(s.session_id))?.size ?? 0,
  }))

  const reportData: CostWeeklyData = {
    date,
    since,
    until: now,
    target_usd: targetUsd,
    total_usd: summary.usd,
    attributed_usd: roundUsd(attributedUsd),
    unattributed_usd: roundUsd(unattributedUsd),
    merged_prs: allPrs.length,
    median_usd: medianUsd,
    p90_usd: p90Usd,
    top_prs: topPrs,
    top_sessions: topSessions,
    warnings: summary.warnings,
  }

  const outDir = opts.outDir ?? defaultReportDir()
  mkdirSync(outDir, { recursive: true })
  const reportPath = join(outDir, `cost-${date}.md`)
  writeFileSync(reportPath, renderCostWeeklyReport(reportData))

  append(db, {
    session_id: null,
    event: "report.cost",
    outcome: "ok",
    reason: reportPath,
    data: {
      date,
      since,
      until: now,
      report_path: reportPath,
      total_usd: reportData.total_usd,
      attributed_usd: reportData.attributed_usd,
      unattributed_usd: reportData.unattributed_usd,
      merged_prs: reportData.merged_prs,
      median_usd: reportData.median_usd,
      p90_usd: reportData.p90_usd,
      target_usd: reportData.target_usd,
      top_prs: reportData.top_prs,
      top_sessions: reportData.top_sessions,
      ...(reportData.warnings.length > 0 ? { warnings: reportData.warnings } : {}),
    },
  })

  return `ok: ${reportPath} (total ${fmtUsd(reportData.total_usd)}, ${reportData.merged_prs} PRs, median ${fmtUsd(reportData.median_usd)}, p90 ${fmtUsd(reportData.p90_usd)})`
}
