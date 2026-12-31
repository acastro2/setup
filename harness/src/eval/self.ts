import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { defaultOpenCodeDbPath, readSessionTreeCost } from "../cost/usage.ts"
import { median, parseMergedPrFromCommand, percentile } from "../jobs/cost.ts"
import { isMachinePrompt, isMachineSessionFirstPrompt } from "../jobs/gate-report.ts"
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

export interface SelfEvalGoals {
  started: number
  successes: number
  failed: number
  unknown: number
  median_ms: number | null
  p90_ms: number | null
}

export interface SelfEvalReport {
  report: "self_eval"
  days: number
  since: number
  until: number
  totals: SelfEvalBucket
  goals: SelfEvalGoals
  by_day: SelfEvalDayRow[]
  by_tool: SelfEvalToolRow[]
  sessions: SelfEvalSessionRow[]
}

const TEMP_PREFIXES = ["/tmp", "/private/tmp", "/var/folders", "/private/var"]

function isTmpCwd(cwd: string | null): boolean {
  return cwd !== null && TEMP_PREFIXES.some((p) => cwd === p || cwd.startsWith(`${p}/`))
}

// Skill-workspace trials are automated eval runs, not Alex's user goals.
function isSkillWorkspaceCwd(cwd: string | null): boolean {
  if (!cwd) return false
  const marker = "/.agents/skill-workspace"
  return cwd === marker || cwd.endsWith(marker) || cwd.includes(`${marker}/`)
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
// Blockquotes, fenced code blocks and inline-code-only lines are quoted text, not a verifier verdict.
const VERDICT_RE =
  /^[\s#*_-]*VERDICT[*_`]*\s*:[*_`\s]*(PASS|FAIL)(?:ED)?\b(?![*_`]*\s*(?:\||\/|or\b)[*_`\s]*(?:PASS|FAIL))/i

// Shared Markdown container rule: strip nested list markers before blockquotes and opening fences.
function stripListPrefix(line: string): string {
  let s = line
  for (;;) {
    const next = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    if (next === s) return s
    s = next
  }
}

function verdictOfText(text: string): { verdict: "PASS" | "FAIL"; start: number; end: number } | null {
  const lines: { text: string; start: number }[] = []
  let offset = 0
  for (const chunk of text.split(/(\r?\n)/)) {
    if (/^\r?\n$/.test(chunk)) {
      offset += chunk.length
      continue
    }
    lines.push({ text: chunk, start: offset })
    offset += chunk.length
  }
  const ignored = new Uint8Array(lines.length)
  const masked = new Uint8Array(text.length)
  const maskRange = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (text[i] !== "\r" && text[i] !== "\n") masked[i] = 1
  }
  const ignoreLine = (i: number) => {
    ignored[i] = 1
    const line = lines[i]!
    maskRange(line.start, line.start + line.text.length)
  }

  // Fences, HTML blockquotes and Markdown blockquotes (including lazy continuation).
  let fence = ""
  let quoteDepth = 0
  let mdQuote = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.text
    if (fence) {
      // Inside a fence only a bare closing fence line closes it, never list text.
      const closer = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
      if (closer && closer[1]!.startsWith(fence) && !closer[2]!.trim()) fence = ""
      ignoreLine(i)
      continue
    }
    const htmlWasQuoted = quoteDepth > 0
    for (const tag of line.matchAll(/<(\/?)(?:blockquote|pre|code)\b[^>]*>/gi)) {
      quoteDepth = Math.max(0, quoteDepth + (tag[1] ? -1 : 1))
    }
    const htmlQuoted = htmlWasQuoted || quoteDepth > 0
    const body = stripListPrefix(line)
    let mdQuoted = false
    if (!htmlQuoted) {
      const bq = /^\s{0,3}>\s?(.*)$/.exec(body)
      if (bq) {
        mdQuoted = true
        mdQuote = bq[1]!.trim() !== ""
      } else if (!line.trim()) {
        mdQuote = false
      } else if (mdQuote) {
        mdQuoted = true
      }
    } else {
      mdQuote = false
    }
    if (htmlQuoted || mdQuoted) {
      ignoreLine(i)
      continue
    }
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(body)
    if (marker) {
      fence = marker[1]!
      ignoreLine(i)
      continue
    }
    if (/^(?: {4}|\t)/.test(line)) ignoreLine(i)
  }

  // Matched multiline code spans inside each unquoted paragraph mask their content.
  for (let i = 0; i < lines.length;) {
    if (ignored[i] || !lines[i]!.text.trim()) {
      i++
      continue
    }
    let j = i
    while (j < lines.length && !ignored[j] && lines[j]!.text.trim()) j++
    const start = lines[i]!.start
    const last = lines[j - 1]!
    const end = last.start + last.text.length
    const seg = text.slice(start, end)
    let k = 0
    while (k < seg.length) {
      if (seg[k] === "\\") {
        k += 2
        continue
      }
      if (seg[k] !== "`") {
        k++
        continue
      }
      let runEnd = k
      while (runEnd < seg.length && seg[runEnd] === "`") runEnd++
      const ticks = runEnd - k
      let scan = runEnd
      let closeEnd = -1
      while (scan < seg.length) {
        if (seg[scan] === "\\") {
          scan += 2
          continue
        }
        if (seg[scan] === "`") {
          let matchEnd = scan
          while (matchEnd < seg.length && seg[matchEnd] === "`") matchEnd++
          if (matchEnd - scan === ticks) {
            closeEnd = matchEnd
            break
          }
          scan = matchEnd
          continue
        }
        scan++
      }
      if (closeEnd >= 0) {
        maskRange(start + k, start + closeEnd)
        k = closeEnd
      } else {
        k = runEnd
      }
    }
    i = j
  }

  let found: { verdict: "PASS" | "FAIL"; start: number; end: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    if (ignored[i]) continue
    const line = lines[i]!
    const m = VERDICT_RE.exec(line.text)
    if (!m) continue
    const start = line.start + (m.index ?? 0)
    const end = start + m[0].length
    let maskedHit = false
    for (let p = start; p < end; p++) if (masked[p]) maskedHit = true
    if (maskedHit) continue
    found = { verdict: m[1]!.toUpperCase() === "PASS" ? "PASS" : "FAIL", start, end }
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
  start: number
  time: number
}

interface OpenCodeEvidence {
  tokensByRoot: Map<string, number>
  verdictByParent: Map<string, VerifierVerdict>
  verdictsByParent: Map<string, VerifierVerdict[]>
}

// Tokens (root plus descendants) and verifier verdicts (children of the session, from session_part text).
// Verifier verdicts come only from verifier child sessions' final assistant answers; Claude-tool sessions
// and a missing client DB have no verifier evidence, so their sessions stay unknown unless a merge proves them.
function readOpenCodeEvidence(oc: Database, rootIds: string[], since: number, until: number): OpenCodeEvidence {
  const tokensByRoot = new Map<string, number>()
  const verdictByParent = new Map<string, VerifierVerdict>()
  const verdictsByParent = new Map<string, VerifierVerdict[]>()
  const empty = { tokensByRoot, verdictByParent, verdictsByParent }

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
             and time_created >= ? and time_created < ?
           group by session_id`,
        )
        .all(...chunk, since, until) as {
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

  // Verifier verdicts: final assistant text answers only, per verifier child session.
  const childToParent = new Map<string, string>()
  for (const root of rootIds) {
    for (const child of verifierChildren.get(root) ?? []) {
      childToParent.set(child, root)
    }
  }
  const verifierIds = [...childToParent.keys()]
  for (let i = 0; i < verifierIds.length; i += 400) {
    const chunk = verifierIds.slice(i, i + 400)
    try {
      const rows = oc
        .query(
          `select sp.session_id, sp.message_id, sp.ordinal, sp.data, sp.time_created
           from session_part sp
           join session_message sm on sm.id = sp.message_id and sm.session_id = sp.session_id
           where sp.type = 'text'
             and sm.type = 'assistant'
             and json_valid(sm.data) and json_extract(sm.data, '$.finish') = 'stop'
             and sp.session_id in (${chunk.map(() => "?").join(",")})
             and sp.time_created >= ? and sp.time_created < ? and sm.time_created < ?
           order by sm.time_created asc, sm.id asc, sp.ordinal asc`,
        )
        .all(...chunk, since, until, until) as {
        session_id: string
        message_id: string
        ordinal: number
        data: string | null
        time_created: number
      }[]
      const byMessage = new Map<string, { session: string; parts: { ordinal: number; time: number; text: string }[] }>()
      for (const r of rows) {
        if (!r.data) continue
        let text = ""
        try {
          const parsed = JSON.parse(r.data) as { text?: unknown }
          text = typeof parsed?.text === "string" ? parsed.text : ""
        } catch {
          continue
        }
        const key = `${r.session_id}\u0000${r.message_id}`
        let group = byMessage.get(key)
        if (!group) {
          group = { session: r.session_id, parts: [] }
          byMessage.set(key, group)
        }
        group.parts.push({ ordinal: r.ordinal, time: r.time_created, text })
      }
      for (const { session, parts } of byMessage.values()) {
        parts.sort((a, b) => a.ordinal - b.ordinal)
        let full = ""
        const ends: number[] = []
        for (const part of parts) {
          full += part.text
          ends.push(full.length)
        }
        const found = verdictOfText(full)
        if (!found) continue
        const firstPart = Math.max(
          0,
          ends.findIndex((end) => found.start < end),
        )
        const lastPart = Math.max(
          0,
          ends.findIndex((end) => found.end - 1 < end),
        )
        const entry: VerifierVerdict = {
          verdict: found.verdict,
          start: parts[firstPart]!.time,
          time: parts[lastPart]!.time,
        }
        const parent = childToParent.get(session)
        if (parent) {
          const list = verdictsByParent.get(parent)
          if (list) list.push(entry)
          else verdictsByParent.set(parent, [entry])
        }
      }
    } catch {}
  }
  for (const [parent, list] of verdictsByParent) {
    list.sort((a, b) => a.time - b.time)
    verdictByParent.set(parent, list.at(-1)!)
  }

  return { tokensByRoot, verdictByParent, verdictsByParent }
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
      goals: { started: 0, successes: 0, failed: 0, unknown: 0, median_ms: null, p90_ms: null },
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
  const promptsBySession = new Map<string, { time: number; seq: number }[]>()
  const bundlesBySession = new Map<string, { time: number; verdict: string | null; hasCommand: boolean }[]>()
  const mergesBySession = new Map<string, number[]>()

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
           and time >= ? and time < ?
         group by session_id`,
      )
      .all(...chunk, since, until) as {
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
        `select session_id, time, seq, prompt_text
         from journal
         where session_id in (${placeholders})
           and event = 'prompt'
           and prompt_text is not null
           and trim(prompt_text) != ''
           and time >= ? and time < ?
         order by seq asc`,
      )
      .all(...chunk, since, until) as { session_id: string; time: number; seq: number; prompt_text: string }[]
    const seenPrompt = new Set<string>()
    for (const r of promptRows) {
      if (!seenPrompt.has(r.session_id)) {
        seenPrompt.add(r.session_id)
        if (isMachineSessionFirstPrompt(r.prompt_text)) machineSessions.add(r.session_id)
      }
      if (isMachinePrompt(r.prompt_text) || isMachineSessionFirstPrompt(r.prompt_text)) continue
      const p = { time: r.time, seq: r.seq }
      const pList = promptsBySession.get(r.session_id)
      if (pList) pList.push(p)
      else promptsBySession.set(r.session_id, [p])
    }

    const wrapupRows = db
      .query(
        `select session_id, time, turn, data_json
         from journal
         where session_id in (${placeholders})
           and event = 'session.wrapup'
           and time >= ? and time < ?
         order by seq desc`,
      )
      .all(...chunk, since, until) as {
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
           and j.time >= ? and j.time < ?
         order by j.seq asc`,
      )
      .all(...chunk, since, until) as {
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
      const b = { time: r.time, verdict: r.verdict ?? dataVerdict, hasCommand }
      latestBundle.set(r.session_id, b)
      const bList = bundlesBySession.get(r.session_id)
      if (bList) bList.push(b)
      else bundlesBySession.set(r.session_id, [b])
    }

    const commandRows = db
      .query(
        `select session_id, event, time, data_json
         from journal
         where session_id in (${placeholders}) and event in ('command.done', 'command.failed')
           and time >= ? and time < ?
         order by seq asc`,
      )
      .all(...chunk, since, until) as { session_id: string; event: string; time: number; data_json: string | null }[]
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
      if (isMerged) {
        mergedAt.set(r.session_id, Math.max(mergedAt.get(r.session_id) ?? 0, r.time))
        const mList = mergesBySession.get(r.session_id)
        if (mList) mList.push(r.time)
        else mergesBySession.set(r.session_id, [r.time])
      }
    }
  }

  const oc = openOpenCode()
  let ocEvidence: OpenCodeEvidence = {
    tokensByRoot: new Map(),
    verdictByParent: new Map(),
    verdictsByParent: new Map(),
  }
  if (oc) {
    try {
      ocEvidence = readOpenCodeEvidence(oc, ids, since, until)
    } catch {
      ocEvidence = {
        tokensByRoot: new Map(),
        verdictByParent: new Map(),
        verdictsByParent: new Map(),
      }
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
  const goalSessions = new Set<string>()
  for (const s of filteredCandidates) {
    const counts = countsBySession.get(s.id)
    if (!counts || counts.prompts < 1 || counts.tools < 1) continue
    if (machineSessions.has(s.id)) continue
    if (!isSkillWorkspaceCwd(s.cwd)) goalSessions.add(s.id)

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

  let started = 0
  let successes = 0
  let failed = 0
  let unknown = 0
  const durations: number[] = []
  for (const session of goalSessions) {
    const prompts = (promptsBySession.get(session) ?? []).slice().sort((a, b) => a.time - b.time || a.seq - b.seq)
    if (prompts.length === 0) continue
    const bundles = (bundlesBySession.get(session) ?? []).slice().sort((a, b) => a.time - b.time)
    const verdicts = ocEvidence.verdictsByParent.get(session) ?? []
    const merges = (mergesBySession.get(session) ?? []).slice().sort((a, b) => a - b)
    let bi = 0
    let vi = 0
    let mi = 0
    for (let i = 0; i < prompts.length; i++) {
      const start = prompts[i]!.time
      const end = i + 1 < prompts.length ? prompts[i + 1]!.time : Number.POSITIVE_INFINITY
      while (bi < bundles.length && bundles[bi]!.time < start) bi++
      while (vi < verdicts.length && verdicts[vi]!.time < start) vi++
      while (mi < merges.length && merges[mi]! < start) mi++
      const bStart = bi
      const vStart = vi
      const mStart = mi
      while (bi < bundles.length && bundles[bi]!.time < end) bi++
      while (vi < verdicts.length && verdicts[vi]!.time < end) vi++
      while (mi < merges.length && merges[mi]! < end) mi++
      started++
      const hasBundle = bi > bStart
      const windowVerdicts = verdicts
        .slice(vStart, vi)
        .filter((v) => v.start >= start && v.start < end && v.time >= start && v.time < end)
      const hasVerdict = windowVerdicts.length > 0
      const hasMerge = mi > mStart
      const lastBundle = hasBundle ? bundles[bi - 1] : undefined
      const lastVerdict = hasVerdict ? windowVerdicts.at(-1) : undefined
      let failAt = Number.NEGATIVE_INFINITY
      if (lastBundle && lastBundle.verdict !== "green") failAt = Math.max(failAt, lastBundle.time)
      if (lastVerdict && lastVerdict.verdict === "FAIL") failAt = Math.max(failAt, lastVerdict.time)
      const firstMerge = hasMerge ? merges[mStart]! : null
      const lastMerge = hasMerge ? merges[mi - 1]! : Number.NEGATIVE_INFINITY
      const verified =
        !!lastBundle &&
        lastBundle.verdict === "green" &&
        lastBundle.hasCommand &&
        lastVerdict?.verdict === "PASS" &&
        lastVerdict.time > lastBundle.time
      const outcome = hasMerge
        ? failAt > lastMerge
          ? "failed"
          : "success"
        : Number.isFinite(failAt)
          ? "failed"
          : verified
            ? "success"
            : "unknown"
      if (outcome === "failed") {
        failed++
      } else if (outcome === "success") {
        successes++
        let proof: number | null = firstMerge
        if (hasVerdict && hasBundle) {
          let bp = bStart
          let seen: { time: number; verdict: string | null; hasCommand: boolean } | undefined
          for (const v of windowVerdicts) {
            while (bp < bi && bundles[bp]!.time < v.time) {
              seen = bundles[bp]
              bp++
            }
            if (v.verdict === "PASS" && seen && seen.verdict === "green" && seen.hasCommand) {
              if (proof === null || v.time < proof) proof = v.time
              break
            }
          }
        }
        durations.push((proof ?? lastVerdict!.time) - start)
      } else {
        unknown++
      }
    }
  }
  const goals: SelfEvalGoals = {
    started,
    successes,
    failed,
    unknown,
    median_ms: median(durations),
    p90_ms: percentile(durations, 90),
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
    goals,
    by_day,
    by_tool,
    sessions: cohortRows.slice(0, limit),
  }
  return report as unknown as Record<string, unknown>
}
