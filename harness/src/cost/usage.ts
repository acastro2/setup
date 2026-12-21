import { Database } from "bun:sqlite"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { loadPriceTable, priceTokens, type PriceTable } from "./price.ts"

export interface UsageCall {
  source: "opencode" | "claude"
  sessionId: string
  time: number // Unix ms
  modelId: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface SessionSpend {
  session_id: string
  source: "opencode" | "claude"
  usd: number
  calls: number
  avg_context_tokens: number
}

export interface UsageSummary {
  usd: number
  calls: number
  unpriced_calls: number
  avg_context_tokens: number
  by_session: SessionSpend[] // top 10 by usd
  all_sessions: SessionSpend[] // all sessions sorted by usd desc
  warnings: string[]
}

export const defaultOpenCodeDbPath = () => join(homedir(), ".local", "share", "opencode", "opencode.db")
export const defaultClaudeProjectsDir = () => join(homedir(), ".claude", "projects")

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
const roundUsd = (v: number): number => Math.round(v * 10_000) / 10_000

/** Read OpenCode `claude-agent` assistant messages in [sinceMs, untilMs) read-only. */
export function readOpenCodeUsage(opencodeDbPath: string, sinceMs: number, untilMs: number): UsageCall[] {
  if (!opencodeDbPath || !existsSync(opencodeDbPath)) return []
  let db: Database | undefined
  try {
    db = new Database(opencodeDbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 2000")
    const rows = db
      .query(
        `select session_id, time_created, data
         from session_message
         where type = 'assistant'
           and time_created >= ?
           and time_created < ?
           and json_extract(data, '$.model.providerID') = 'claude-agent'`,
      )
      .all(sinceMs, untilMs) as { session_id: string; time_created: number; data: string }[]

    const out: UsageCall[] = []
    for (const r of rows) {
      let d: any
      try {
        d = JSON.parse(r.data)
      } catch {
        continue
      }
      const tokens = d?.tokens
      if (!tokens || typeof tokens !== "object") continue
      out.push({
        source: "opencode",
        sessionId: r.session_id,
        time: r.time_created,
        modelId: typeof d?.model?.id === "string" ? d.model.id : "",
        input: num(tokens.input),
        output: num(tokens.output),
        cacheRead: num(tokens.cache?.read),
        cacheWrite: num(tokens.cache?.write),
      })
    }
    return out
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

/**
 * Read average context tokens (`input + cacheRead + cacheWrite`) over the latest `limit`
 * OpenCode `claude-agent` assistant messages for one session in `[sinceMs, untilMs)`.
 */
export function readSessionContextTokens(
  opencodeDbPath: string,
  sessionId: string,
  sinceMs: number,
  untilMs: number,
  limit = 5,
): number {
  if (!opencodeDbPath || !sessionId || limit <= 0 || !existsSync(opencodeDbPath)) return 0
  let db: Database | undefined
  try {
    db = new Database(opencodeDbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 200")
    const rows = db
      .query(
        `select data
         from session_message
         where session_id = ?
           and type = 'assistant'
           and time_created >= ?
           and time_created < ?
           and json_extract(data, '$.model.providerID') = 'claude-agent'
         order by time_created desc
         limit ?`,
      )
      .all(sessionId, sinceMs, untilMs, limit) as { data: string }[]

    let sum = 0
    let count = 0
    for (const r of rows) {
      let d: any
      try {
        d = JSON.parse(r.data)
      } catch {
        continue
      }
      const tokens = d?.tokens
      if (!tokens || typeof tokens !== "object") continue
      const ctx = num(tokens.input) + num(tokens.cache?.read) + num(tokens.cache?.write)
      if (ctx > 0) {
        sum += ctx
        count++
      }
    }
    return count > 0 ? Math.round(sum / count) : 0
  } catch {
    return 0
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export interface WorkerSessionMetrics {
  cost_usd: number | null
  duration_ms: number | null
  finished_at: number | null
  tokens_json: string | null
}

export interface SessionTreeCost {
  total_usd: number
  driver_usd: number
  workers_usd: number
  worker_count: number
  estimated_claude_usd: number
  source: "opencode.db"
}

/**
 * Read recursive cost for an OpenCode session and its descendant workers (up to depth 10) from `session_v2`.
 * When a `claude-agent` row reports `cost = 0`, estimates spend from its token counts via `priceTokens`.
 */
export function readSessionTreeCost(
  rootSessionId: string,
  opencodeDbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath(),
): SessionTreeCost | null {
  if (!rootSessionId || !opencodeDbPath || !existsSync(opencodeDbPath)) return null
  let db: Database | undefined
  try {
    db = new Database(opencodeDbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 1000")
    const rows = db
      .query(
        `with recursive tree(id, depth) as (
           select id, 0 from session_v2 where id = ?
           union all
           select s.id, tree.depth + 1
           from session_v2 s
           join tree on s.parent_id = tree.id
           where tree.depth < 10
         )
         select s.id, t.depth, s.cost, s.model,
                s.tokens_input, s.tokens_output, s.tokens_cache_read, s.tokens_cache_write
         from tree t
         join session_v2 s on s.id = t.id`,
      )
      .all(rootSessionId) as {
      id: string
      depth: number
      cost: unknown
      model: unknown
      tokens_input: unknown
      tokens_output: unknown
      tokens_cache_read: unknown
      tokens_cache_write: unknown
    }[]
    if (rows.length === 0) return null

    let driverUsd = 0
    let workersUsd = 0
    let workerCount = 0
    let estimatedClaudeUsd = 0
    let priceTable: PriceTable | null = null

    for (const row of rows) {
      const rawCost = typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost > 0 ? row.cost : 0
      let rowCost = rawCost
      if (rawCost === 0 && typeof row.model === "string" && row.model) {
        try {
          const parsed = JSON.parse(row.model) as { providerID?: unknown; id?: unknown } | null
          if (parsed?.providerID === "claude-agent" && typeof parsed.id === "string") {
            priceTable ??= loadPriceTable()
            const res = priceTokens(
              parsed.id,
              {
                input: num(row.tokens_input),
                output: num(row.tokens_output),
                cacheRead: num(row.tokens_cache_read),
                cacheWrite: num(row.tokens_cache_write),
              },
              priceTable,
            )
            if (res.usd != null && res.usd > 0) {
              rowCost = res.usd
              estimatedClaudeUsd += res.usd
            }
          }
        } catch {}
      }

      if (row.depth === 0) {
        driverUsd += rowCost
      } else {
        workersUsd += rowCost
        workerCount++
      }
    }

    return {
      total_usd: roundUsd(driverUsd + workersUsd),
      driver_usd: roundUsd(driverUsd),
      workers_usd: roundUsd(workersUsd),
      worker_count: workerCount,
      estimated_claude_usd: roundUsd(estimatedClaudeUsd),
      source: "opencode.db",
    }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

/** Read one worker's cost, duration, finish timestamp, and token counts from OpenCode `session_v2` read-only. */
export function readWorkerSessionMetrics(
  sessionId: string,
  opencodeDbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath(),
): WorkerSessionMetrics | null {
  if (!sessionId || !opencodeDbPath || !existsSync(opencodeDbPath)) return null
  let db: Database | undefined
  try {
    db = new Database(opencodeDbPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 1000")
    const row = db
      .query(
        `select cost, time_created, time_idle, time_updated,
                tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
         from session_v2
         where id = ?`,
      )
      .get(sessionId) as {
      cost: unknown
      time_created: unknown
      time_idle: unknown
      time_updated: unknown
      tokens_input: unknown
      tokens_output: unknown
      tokens_reasoning: unknown
      tokens_cache_read: unknown
      tokens_cache_write: unknown
    } | null
    if (!row) return null
    const nonNegInt = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0
    const ts = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : null
    const timeCreated = ts(row.time_created)
    const finishedAt = ts(row.time_idle) ?? ts(row.time_updated)
    const durationMs =
      finishedAt != null && timeCreated != null && finishedAt >= timeCreated ? finishedAt - timeCreated : null
    const costUsd = typeof row.cost === "number" && Number.isFinite(row.cost) ? roundUsd(row.cost) : null
    const tokensJson = JSON.stringify({
      input: nonNegInt(row.tokens_input),
      output: nonNegInt(row.tokens_output),
      reasoning: nonNegInt(row.tokens_reasoning),
      cache_read: nonNegInt(row.tokens_cache_read),
      cache_write: nonNegInt(row.tokens_cache_write),
    })
    return { cost_usd: costUsd, duration_ms: durationMs, finished_at: finishedAt, tokens_json: tokensJson }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

function collectJsonlFiles(dir: string, sinceMs: number, out: string[]): void {
  let entries: import("node:fs").Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      collectJsonlFiles(full, sinceMs, out)
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      try {
        // A file last modified before sinceMs cannot hold messages at or after sinceMs.
        if (statSync(full).mtimeMs >= sinceMs) out.push(full)
      } catch {}
    }
  }
}

/**
 * Read Claude Code transcript JSONL usage in [sinceMs, untilMs).
 * Skips `entrypoint === "opencode"` rows because OpenCode `claude-agent` calls are
 * already recorded in opencode.db with their OpenCode session_id (avoiding double-counting).
 * Deduplicates multi-block rows per API call by `requestId` (falling back to `message.id` or `uuid`).
 */
export function readClaudeTranscriptUsage(claudeProjectsDir: string, sinceMs: number, untilMs: number): UsageCall[] {
  if (!claudeProjectsDir || !existsSync(claudeProjectsDir)) return []
  const files: string[] = []
  collectJsonlFiles(claudeProjectsDir, sinceMs, files)

  const dedup = new Map<string, UsageCall>()
  let seq = 0

  for (const file of files) {
    let raw: string
    try {
      raw = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const lines = raw.split("\n")
    for (const line of lines) {
      if (!line || !line.includes('"usage"')) continue
      let obj: any
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      if (obj?.entrypoint === "opencode") continue
      const msg = obj?.message
      if (!msg || typeof msg !== "object") continue
      const usage = msg.usage
      if (!usage || typeof usage !== "object") continue
      const modelId = typeof msg.model === "string" ? msg.model : ""
      if (modelId === "<synthetic>") continue

      const time = typeof obj.timestamp === "number" ? obj.timestamp : Date.parse(String(obj.timestamp ?? ""))
      if (!Number.isFinite(time) || time < sinceMs || time >= untilMs) continue

      const sessionId = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : "unknown"
      const key =
        (typeof obj.requestId === "string" && obj.requestId) ||
        (typeof msg.id === "string" && msg.id) ||
        (typeof obj.uuid === "string" && obj.uuid) ||
        `${file}:${seq++}`

      const call: UsageCall = {
        source: "claude",
        sessionId,
        time,
        modelId,
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
      }
      const prev = dedup.get(key)
      if (!prev || call.output >= prev.output) dedup.set(key, call)
    }
  }

  return [...dedup.values()]
}

export function summarizeUsage(calls: UsageCall[], table: PriceTable = loadPriceTable()): UsageSummary {
  let totalUsd = 0
  let pricedCalls = 0
  let unpricedCalls = 0
  let totalContext = 0
  const warnings = new Set<string>()

  const perSession = new Map<
    string,
    { source: "opencode" | "claude"; usd: number; calls: number; contextTokens: number }
  >()

  for (const c of calls) {
    const res = priceTokens(
      c.modelId,
      { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite },
      table,
    )
    if (res.usd === null) {
      unpricedCalls++
      if (res.warning) warnings.add(res.warning)
      continue
    }
    const ctx = c.input + c.cacheRead + c.cacheWrite
    totalUsd += res.usd
    pricedCalls++
    totalContext += ctx

    const cur = perSession.get(c.sessionId)
    if (cur) {
      cur.usd += res.usd
      cur.calls++
      cur.contextTokens += ctx
    } else {
      perSession.set(c.sessionId, { source: c.source, usd: res.usd, calls: 1, contextTokens: ctx })
    }
  }

  const allSessions: SessionSpend[] = [...perSession.entries()]
    .map(([session_id, s]) => ({
      session_id,
      source: s.source,
      usd: roundUsd(s.usd),
      calls: s.calls,
      avg_context_tokens: s.calls > 0 ? Math.round(s.contextTokens / s.calls) : 0,
    }))
    .sort((a, b) => b.usd - a.usd || b.calls - a.calls || a.session_id.localeCompare(b.session_id))

  return {
    usd: roundUsd(totalUsd),
    calls: pricedCalls,
    unpriced_calls: unpricedCalls,
    avg_context_tokens: pricedCalls > 0 ? Math.round(totalContext / pricedCalls) : 0,
    by_session: allSessions.slice(0, 10),
    all_sessions: allSessions,
    warnings: [...warnings].sort(),
  }
}
