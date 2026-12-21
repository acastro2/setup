// Weekly approval-gate report: summarizes ci.gate, deploy.gate, review.gate decisions and refusal factors,
// runs read-only 72h outcome checks on refusals and a sample of pass/green approvals, and measures Alex's
// "continue" nudge rate against the previous 7 days.
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { append } from "../ledger/journal.ts"
import { accountEnv, accountFor, REPO_RE, type Gh } from "../worktree/merge.ts"

const DAY = 24 * 3_600_000
const WEEK = 7 * DAY
const HOURS_72 = 72 * 3_600_000
const PASS_SAMPLE_MAX = 20
const MAX_GH_CALLS = 300
const BATCH_TIMEOUT_MS = 50_000
const FIX_TITLE_RE = /\b(fix|hotfix|revert|rollback)\b/i

export type GateEventName = "ci.gate" | "deploy.gate" | "review.gate"
export type GateBucket = "refuse" | "unsure" | "pass"

export interface FactorMean {
  mean: number
  n: number
}

export interface GateSummary {
  total: number
  refuse: number
  unsure: number
  pass: number
  byDecision: Record<string, number>
  refusalFactors: Record<string, FactorMean>
}

export interface NudgeStats {
  nudges: number
  total: number
  rate: number | null
}

export interface ApprovalTarget {
  kind: "merge" | "deploy" | "review"
  source: "refuse" | "pass" | "green"
  repo: string
  pr?: number
  runId?: string
  time: number
  decision: string
}

export interface OutcomeResult {
  target: ApprovalTarget
  outcome: "problem-followed" | "clean" | "unknown" | "n/a"
  detail: string
  link: string | null
}

export interface GateReportData {
  date: string
  since: number
  until: number
  nextRun: string
  gates: Record<GateEventName, GateSummary>
  nudge: {
    current: NudgeStats
    previous: NudgeStats
    deltaPp: number | null
    firstRun: boolean
    rawCurrent?: NudgeStats
    rawPrevious?: NudgeStats
    rawDeltaPp?: number | null
  }
  outcomes: {
    refusals: OutcomeResult[]
    passSample: OutcomeResult[]
    ghCalls: number
    ghSkipped: boolean
    ghCapped: boolean
  }
}

export interface GateReportOpts {
  now?: number
  outDir?: string
  gh?: Gh
  noGh?: boolean
  maxGhCalls?: number
  batchTimeoutMs?: number
  sampleSeed?: number
}

// ---- nudge classifier ----

const NUDGE_PHRASES = new Set([
  "continue",
  "go",
  "go ahead",
  "go on",
  "keep going",
  "carry on",
  "proceed",
  "resume",
  "ok",
  "okay",
  "k",
  "is it done",
  "are you done",
  "done",
  "done yet",
  "status",
  "any update",
  "ping",
])

/** True when a prompt is only a short nudge (`continue`, `ok`, `go`, `is it done`, `?`, with or without punctuation). */
export function isNudgePrompt(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (/^\?+$/.test(trimmed)) return true
  const normalized = trimmed
    .toLowerCase()
    .replace(/^[.,!?;:…"'`~()\-\s]+|[.,!?;:…"'`~()\-\s]+$/g, "")
    .replace(/\s+/g, " ")
  if (!normalized) return false
  return NUDGE_PHRASES.has(normalized)
}

// ---- journal counting ----

interface GateJournalRow {
  seq: number
  time: number
  event: string
  outcome: string | null
  data_json: string | null
}

function emptyGateSummary(): GateSummary {
  return { total: 0, refuse: 0, unsure: 0, pass: 0, byDecision: {}, refusalFactors: {} }
}

function bucketDecision(decision: string, outcome: string | null): GateBucket {
  if (decision === "refuse" || outcome === "deny") return "refuse"
  if (decision === "unsure" || decision === "warn") return "unsure"
  return "pass"
}

export function summarizeGates(
  db: Database,
  since: number,
  until: number,
): { gates: Record<GateEventName, GateSummary>; refusals: ApprovalTarget[]; passTargets: ApprovalTarget[] } {
  const gates: Record<GateEventName, GateSummary> = {
    "ci.gate": emptyGateSummary(),
    "deploy.gate": emptyGateSummary(),
    "review.gate": emptyGateSummary(),
  }
  const factorSums: Record<GateEventName, Record<string, { sum: number; n: number }>> = {
    "ci.gate": {},
    "deploy.gate": {},
    "review.gate": {},
  }
  const refusals: ApprovalTarget[] = []
  const passTargets: ApprovalTarget[] = []

  const rows = db
    .query(
      `select seq, time, event, outcome, data_json from journal
       where time >= ? and time <= ? and event in ('ci.gate', 'deploy.gate', 'review.gate')
       order by seq`,
    )
    .all(since, until) as GateJournalRow[]

  for (const r of rows) {
    const ev = r.event as GateEventName
    const summary = gates[ev]
    if (!summary) continue
    let data: Record<string, unknown> = {}
    if (r.data_json) {
      try {
        data = JSON.parse(r.data_json) as Record<string, unknown>
      } catch {}
    }
    const decision =
      typeof data.decision === "string" && data.decision ? data.decision : r.outcome === "deny" ? "refuse" : "unsure"
    const bucket = bucketDecision(decision, r.outcome)
    summary.total++
    summary[bucket]++
    summary.byDecision[decision] = (summary.byDecision[decision] ?? 0) + 1

    if (bucket === "refuse" && data.factors && typeof data.factors === "object" && !Array.isArray(data.factors)) {
      const sums = factorSums[ev]
      for (const [k, v] of Object.entries(data.factors as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          const cur = (sums[k] ??= { sum: 0, n: 0 })
          cur.sum += v
          cur.n++
        }
      }
    }

    const repo = typeof data.repo === "string" && REPO_RE.test(data.repo) ? data.repo : null
    if (!repo) continue
    const kind = ev === "ci.gate" ? "merge" : ev === "deploy.gate" ? "deploy" : "review"
    const pr = typeof data.pr === "number" && Number.isInteger(data.pr) && data.pr > 0 ? data.pr : undefined
    const runId = typeof data.run_id === "number" || typeof data.run_id === "string" ? String(data.run_id) : undefined
    if (kind === "deploy" && !runId) continue
    if (kind !== "deploy" && !pr) continue

    if (bucket === "refuse") {
      refusals.push({ kind, source: "refuse", repo, pr, runId, time: r.time, decision })
    } else if (bucket === "pass") {
      passTargets.push({ kind, source: "pass", repo, pr, runId, time: r.time, decision })
    }
  }

  for (const ev of ["ci.gate", "deploy.gate", "review.gate"] as const) {
    for (const [k, { sum, n }] of Object.entries(factorSums[ev])) {
      gates[ev].refusalFactors[k] = { mean: Math.round((sum / n) * 1000) / 1000, n }
    }
  }

  // Also collect green/pass command.approved rows (e.g., green CI merges do not emit ci.gate).
  const approvedRows = db
    .query(
      `select seq, time, data_json from journal
       where time >= ? and time <= ? and event = 'command.approved'
       order by seq`,
    )
    .all(since, until) as { seq: number; time: number; data_json: string | null }[]

  for (const r of approvedRows) {
    if (!r.data_json) continue
    let data: Record<string, unknown>
    try {
      data = JSON.parse(r.data_json) as Record<string, unknown>
    } catch {
      continue
    }
    const target = parseApprovedCommand(data, r.time)
    if (target) passTargets.push(target)
  }

  return {
    gates,
    refusals: dedupeTargets(refusals),
    passTargets: dedupeTargets(passTargets),
  }
}

const DEPLOY_API_RE = /repos\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/pending_deployments/
const PR_URL_RE = /https?:\/\/[^/\s]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/

function parseApprovedCommand(data: Record<string, unknown>, time: number): ApprovalTarget | null {
  const cmd = typeof data.command === "string" ? data.command : ""
  if (!cmd.startsWith("gh ")) return null
  const repoFromData = typeof data.repo === "string" && REPO_RE.test(data.repo) ? data.repo : null

  const deployMatch = DEPLOY_API_RE.exec(cmd)
  if (deployMatch && /state=approved/i.test(cmd)) {
    return {
      kind: "deploy",
      source: "green",
      repo: deployMatch[1]!,
      runId: deployMatch[2]!,
      time,
      decision: "approved",
    }
  }

  const isMerge = /^gh\s+pr\s+merge\b/.test(cmd)
  const isReviewApprove = /^gh\s+pr\s+review\b/.test(cmd) && /\s--approve(?:\s|$)/.test(cmd)
  if (!isMerge && !isReviewApprove) return null

  const urlMatch = PR_URL_RE.exec(cmd)
  if (urlMatch) {
    return {
      kind: isMerge ? "merge" : "review",
      source: "green",
      repo: urlMatch[1]!,
      pr: Number.parseInt(urlMatch[2]!, 10),
      time,
      decision: "approved",
    }
  }
  const repoMatch = /(?:^|\s)(?:-R|--repo)(?:=|\s+)([\w.-]+\/[\w.-]+)/.exec(cmd)
  const repo = repoFromData ?? (repoMatch && REPO_RE.test(repoMatch[1]!) ? repoMatch[1]! : null)
  const prMatch = /^gh\s+pr\s+(?:merge|review)\s+(\d+)\b/.exec(cmd)
  if (!repo || !prMatch) return null
  return {
    kind: isMerge ? "merge" : "review",
    source: "green",
    repo,
    pr: Number.parseInt(prMatch[1]!, 10),
    time,
    decision: "approved",
  }
}

function targetKey(t: ApprovalTarget): string {
  return t.kind === "deploy" ? `deploy:${t.repo}#${t.runId}` : `${t.kind}:${t.repo}#${t.pr}`
}

function dedupeTargets(list: ApprovalTarget[]): ApprovalTarget[] {
  const seen = new Map<string, ApprovalTarget>()
  for (const t of list) {
    const k = targetKey(t)
    // Prefer gate "pass" over "green" command.approved when both exist for the same item.
    const prev = seen.get(k)
    if (!prev || (prev.source === "green" && t.source === "pass")) seen.set(k, t)
  }
  return [...seen.values()]
}

const MACHINE_SESSION_PREFIXES = [
  "You are a subagent",
  "Make exactly these tool call",
  "Calls: [",
  "OBJECTIVE:",
  "<task",
]

const MACHINE_PROMPT_PREFIXES = [
  "<background-result",
  "Harness verified worker",
  "[stop-",
  "State restored after compaction",
  "Workstream has no objective",
  "<system-reminder",
  "<conversation-checkpoint",
]

export function isMachineSessionFirstPrompt(raw: string): boolean {
  const t = raw.trim()
  if (!t) return false
  return MACHINE_SESSION_PREFIXES.some((p) => t.startsWith(p)) || t.includes("HARNESS-CONTRACT")
}

export function isMachinePrompt(raw: string): boolean {
  const t = raw.trim()
  return MACHINE_PROMPT_PREFIXES.some((p) => t.startsWith(p))
}

function findMachineSessions(db: Database, sessionIds: string[]): Set<string> {
  const excluded = new Set<string>()
  const unique = [...new Set(sessionIds)]
  const seen = new Set<string>()
  // Chunk IN-clauses to stay well under SQLite's variable limit.
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400)
    const placeholders = chunk.map(() => "?").join(",")
    const rows = db
      .query(
        `select session_id, prompt_text from journal
         where event = 'prompt' and session_id in (${placeholders})
           and prompt_text is not null and trim(prompt_text) != ''
         order by seq`,
      )
      .all(...chunk) as { session_id: string; prompt_text: string }[]
    for (const r of rows) {
      if (seen.has(r.session_id)) continue
      seen.add(r.session_id)
      if (isMachineSessionFirstPrompt(r.prompt_text)) excluded.add(r.session_id)
    }
  }
  return excluded
}

function makeNudgeStats(nudges: number, total: number): NudgeStats {
  return { nudges, total, rate: total > 0 ? Math.round((nudges / total) * 10000) / 10000 : null }
}

export function countNudgesWithRaw(
  db: Database,
  since: number,
  until: number,
): { filtered: NudgeStats; raw: NudgeStats } {
  const rows = db
    .query(
      `select j.session_id, j.prompt_text from journal j
       left join sessions s on s.id = j.session_id
       where j.event = 'prompt' and j.time >= ? and j.time < ?
         and s.parent_session_id is null`,
    )
    .all(since, until) as { session_id: string | null; prompt_text: string | null }[]

  const sessionIds = rows.map((r) => r.session_id).filter((id): id is string => typeof id === "string" && id.length > 0)
  const machineSessions = findMachineSessions(db, sessionIds)

  let rawTotal = 0
  let rawNudges = 0
  let filtTotal = 0
  let filtNudges = 0

  for (const r of rows) {
    const text = (r.prompt_text ?? "").trim()
    if (!text) continue
    const nudge = isNudgePrompt(text)
    rawTotal++
    if (nudge) rawNudges++

    if (r.session_id && machineSessions.has(r.session_id)) continue
    if (isMachinePrompt(text)) continue
    filtTotal++
    if (nudge) filtNudges++
  }

  return {
    filtered: makeNudgeStats(filtNudges, filtTotal),
    raw: makeNudgeStats(rawNudges, rawTotal),
  }
}

export function countNudges(db: Database, since: number, until: number): NudgeStats {
  return countNudgesWithRaw(db, since, until).filtered
}

// ---- seeded sample ----

function sampleSeeded<T>(arr: T[], n: number, seed: number): T[] {
  if (arr.length <= n) return [...arr]
  const copy = [...arr]
  let s = seed | 0
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
  }
  return copy.slice(0, n)
}

// ---- read-only 72h outcome checks ----

interface PrInfo {
  repo: string
  number: number
  title: string
  state: string
  mergedAt: string | null
  mergeCommitOid: string | null
  url: string
  files: string[]
}

interface DeployInfo {
  status: string | null
  conclusion: string | null
  htmlUrl: string | null
  failedJobs: string[]
}

interface RepoHistory {
  prs: Array<{ number: number; title: string; createdAt: string; url: string; files: string[] }>
  commits: Array<{ sha: string; message: string; date: string; url: string }>
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

interface GhBudget {
  calls: number
  max: number
  capped: boolean
  tokenCache: Map<string, Promise<Record<string, string> | undefined>>
  run?: Gh
}

async function spawnGhAsync(
  args: string[],
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    proc = Bun.spawn(["gh", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: env ? { ...process.env, ...env } : undefined,
    })
    timer = setTimeout(
      () => {
        try {
          proc?.kill()
        } catch {}
      },
      Math.max(1000, Math.min(15_000, timeoutMs)),
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ])
    return { code: code ?? 1, stdout, stderr }
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function resolveAccountEnv(
  budget: GhBudget,
  user: string,
  deadline: number,
): Promise<Record<string, string> | undefined> {
  if (!budget.tokenCache.has(user)) {
    const p = (async () => {
      if (budget.run) return accountEnv(user, budget.run)
      const r = await spawnGhAsync(["auth", "token", "--user", user], Math.max(1000, deadline - Date.now()))
      const token = r.stdout.trim()
      return r.code === 0 && token ? { GH_TOKEN: token } : undefined
    })()
    budget.tokenCache.set(user, p)
  }
  return budget.tokenCache.get(user)!
}

async function ghReadJson(budget: GhBudget, repo: string, args: string[], deadline: number): Promise<unknown | null> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    budget.capped = true
    return null
  }
  if (budget.calls >= budget.max) {
    budget.capped = true
    return null
  }
  budget.calls++
  const user = accountFor(repo)
  const env = user ? await resolveAccountEnv(budget, user, deadline) : undefined
  const r = budget.run ? budget.run(args, env) : await spawnGhAsync(args, Math.max(1000, deadline - Date.now()), env)
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

function cleanLine(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

async function fetchPrInfo(budget: GhBudget, targets: ApprovalTarget[], batchMs: number): Promise<Map<string, PrInfo>> {
  const out = new Map<string, PrInfo>()
  const deadline = Date.now() + batchMs
  const unique: Array<{ repo: string; pr: number; key: string }> = []
  const seen = new Set<string>()
  for (const t of targets) {
    if (t.kind === "deploy" || !t.pr) continue
    const key = `${t.repo}#${t.pr}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ repo: t.repo, pr: t.pr, key })
  }
  await mapLimit(unique, 6, async ({ repo, pr, key }) => {
    const j = (await ghReadJson(
      budget,
      repo,
      ["pr", "view", String(pr), "-R", repo, "--json", "number,title,state,mergedAt,mergeCommit,url,files"],
      deadline,
    )) as {
      number?: number
      title?: string
      state?: string
      mergedAt?: string | null
      mergeCommit?: { oid?: string } | null
      url?: string
      files?: Array<{ path?: string }>
    } | null
    if (!j || typeof j.number !== "number") return
    out.set(key, {
      repo,
      number: j.number,
      title: cleanLine(j.title ?? ""),
      state: String(j.state ?? ""),
      mergedAt: typeof j.mergedAt === "string" ? j.mergedAt : null,
      mergeCommitOid: typeof j.mergeCommit?.oid === "string" ? j.mergeCommit.oid : null,
      url: typeof j.url === "string" ? j.url : `https://github.com/${repo}/pull/${j.number}`,
      files: Array.isArray(j.files)
        ? j.files
            .map((f) => cleanLine(f.path ?? ""))
            .filter(Boolean)
            .slice(0, 60)
        : [],
    })
  })
  return out
}

async function fetchDeployInfo(
  budget: GhBudget,
  targets: ApprovalTarget[],
  batchMs: number,
): Promise<Map<string, DeployInfo>> {
  const out = new Map<string, DeployInfo>()
  const deadline = Date.now() + batchMs
  const unique: Array<{ repo: string; runId: string; key: string }> = []
  const seen = new Set<string>()
  for (const t of targets) {
    if (t.kind !== "deploy" || !t.runId) continue
    const key = `${t.repo}#${t.runId}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ repo: t.repo, runId: t.runId, key })
  }
  await mapLimit(unique, 6, async ({ repo, runId, key }) => {
    const run = (await ghReadJson(budget, repo, ["api", `repos/${repo}/actions/runs/${runId}`], deadline)) as {
      status?: string
      conclusion?: string | null
      html_url?: string
    } | null
    if (!run) return
    const conc = (run.conclusion ?? "").toLowerCase()
    const failedJobs: string[] = []
    if (conc === "failure" || conc === "cancelled" || conc === "timed_out") {
      const jp = (await ghReadJson(budget, repo, ["api", `repos/${repo}/actions/runs/${runId}/jobs`], deadline)) as {
        jobs?: Array<{ name?: string; conclusion?: string | null }>
      } | null
      for (const j of jp?.jobs ?? []) {
        if (["failure", "cancelled", "timed_out"].includes((j.conclusion ?? "").toLowerCase())) {
          if (j.name) failedJobs.push(cleanLine(j.name))
        }
      }
    }
    out.set(key, {
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      htmlUrl: run.html_url ?? null,
      failedJobs,
    })
  })
  return out
}

async function fetchRepoHistories(
  budget: GhBudget,
  repos: string[],
  sinceIso: string,
  batchMs: number,
): Promise<Map<string, RepoHistory>> {
  const out = new Map<string, RepoHistory>()
  const deadline = Date.now() + batchMs
  const uniqueRepos = [...new Set(repos)]
  await mapLimit(uniqueRepos, 6, async (repo) => {
    const [owner, name] = repo.split("/")
    if (!owner || !name) return
    const prs: RepoHistory["prs"] = []
    let cursor: string | null = null
    for (let page = 0; page < 4; page++) {
      const afterClause = cursor ? `, after: "${cursor}"` : ""
      const q = `query { repository(owner: "${owner}", name: "${name}") { pullRequests(first: 100, orderBy: { field: CREATED_AT, direction: DESC }${afterClause}) { pageInfo { hasNextPage endCursor } nodes { number title createdAt url files(first: 60) { nodes { path } } } } } }`
      const resp = (await ghReadJson(budget, repo, ["api", "graphql", "-f", `query=${q}`], deadline)) as {
        data?: {
          repository?: { pullRequests?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: any[] } }
        }
      } | null
      const conn = resp?.data?.repository?.pullRequests
      const nodes = conn?.nodes ?? []
      let reachedBefore = false
      for (const n of nodes) {
        if (typeof n?.createdAt === "string" && n.createdAt < sinceIso) {
          reachedBefore = true
          continue
        }
        prs.push({
          number: Number(n.number),
          title: cleanLine(String(n.title ?? "")),
          createdAt: String(n.createdAt ?? ""),
          url: String(n.url ?? ""),
          files: Array.isArray(n.files?.nodes)
            ? n.files.nodes.map((f: any) => cleanLine(String(f?.path ?? ""))).filter(Boolean)
            : [],
        })
      }
      if (reachedBefore || !conn?.pageInfo?.hasNextPage) break
      cursor = conn.pageInfo.endCursor ?? null
    }

    const commits: RepoHistory["commits"] = []
    const rawCommits = await ghReadJson(
      budget,
      repo,
      ["api", `repos/${repo}/commits?since=${encodeURIComponent(sinceIso)}&per_page=100`],
      deadline,
    )
    if (Array.isArray(rawCommits)) {
      for (const c of rawCommits) {
        commits.push({
          sha: String(c?.sha ?? ""),
          message: String(c?.commit?.message ?? "").split("\n")[0] ?? "",
          date: String(c?.commit?.committer?.date ?? c?.commit?.author?.date ?? ""),
          url: String(c?.html_url ?? ""),
        })
      }
    }
    out.set(repo, { prs, commits })
  })
  return out
}

async function fetchMainCi(
  budget: GhBudget,
  prs: Map<string, PrInfo>,
  batchMs: number,
): Promise<Map<string, { failed: string[]; url: string | null }>> {
  const out = new Map<string, { failed: string[]; url: string | null }>()
  const deadline = Date.now() + batchMs
  const unique: Array<{ repo: string; oid: string; key: string }> = []
  const seen = new Set<string>()
  for (const p of prs.values()) {
    if (!p.mergeCommitOid) continue
    const key = `${p.repo}@${p.mergeCommitOid}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({ repo: p.repo, oid: p.mergeCommitOid, key })
  }
  await mapLimit(unique, 6, async ({ repo, oid, key }) => {
    const cr = (await ghReadJson(
      budget,
      repo,
      ["api", `repos/${repo}/commits/${oid}/check-runs?per_page=100`],
      deadline,
    )) as {
      check_runs?: Array<{ name?: string; conclusion?: string | null; html_url?: string }>
    } | null
    if (!cr) return
    const failed: string[] = []
    let url: string | null = null
    for (const r of cr.check_runs ?? []) {
      const conc = (r.conclusion ?? "").toLowerCase()
      if (conc === "failure" || conc === "cancelled" || conc === "timed_out") {
        failed.push(cleanLine(r.name ?? "unnamed"))
        if (!url && r.html_url) url = r.html_url
      }
    }
    out.set(key, { failed, url })
  })
  return out
}

function evaluateTargetOutcome(
  target: ApprovalTarget,
  prs: Map<string, PrInfo>,
  deploys: Map<string, DeployInfo>,
  histories: Map<string, RepoHistory>,
  mainCi: Map<string, { failed: string[]; url: string | null }>,
): OutcomeResult {
  if (target.kind === "deploy") {
    const d = deploys.get(`${target.repo}#${target.runId}`)
    if (!d) return { target, outcome: "unknown", detail: "deploy run data unavailable", link: null }
    const conc = (d.conclusion ?? "").toLowerCase()
    if (conc === "failure" || conc === "cancelled" || conc === "timed_out") {
      const jobs = d.failedJobs.length ? ` (${d.failedJobs.slice(0, 3).join(", ")})` : ""
      return { target, outcome: "problem-followed", detail: `deploy run ${conc}${jobs}`, link: d.htmlUrl }
    }
    if (conc === "success") return { target, outcome: "clean", detail: "deploy run succeeded", link: d.htmlUrl }
    if (target.source === "refuse")
      return { target, outcome: "n/a", detail: `not deployed (status=${d.status ?? "unknown"})`, link: d.htmlUrl }
    return {
      target,
      outcome: "unknown",
      detail: `deploy status=${d.status} conclusion=${d.conclusion}`,
      link: d.htmlUrl,
    }
  }

  const info = prs.get(`${target.repo}#${target.pr}`)
  if (!info) return { target, outcome: "unknown", detail: "PR data unavailable", link: null }
  if (target.kind === "merge" && info.state !== "MERGED") {
    return { target, outcome: "n/a", detail: `PR not merged (state=${info.state})`, link: info.url }
  }

  const baseMs = info.mergedAt ? Date.parse(info.mergedAt) : target.time
  const end72hMs = baseMs + HOURS_72
  const hist = histories.get(target.repo)
  const myFiles = new Set(info.files)
  const shortTitle = info.title.toLowerCase().slice(0, 40)

  if (hist) {
    // 1. Revert PR within 72h
    for (const p of hist.prs) {
      if (p.number === info.number) continue
      const cMs = Date.parse(p.createdAt)
      if (!Number.isFinite(cMs) || cMs < baseMs - 60_000 || cMs > end72hMs) continue
      const tl = p.title.toLowerCase()
      if (tl.includes("revert")) {
        const mentionsPr = new RegExp(`(?:#|\\b)${info.number}\\b`).test(tl)
        const mentionsTitle = shortTitle.length >= 12 && tl.includes(shortTitle)
        if (mentionsPr || mentionsTitle) {
          return { target, outcome: "problem-followed", detail: `revert PR #${p.number}: ${p.title}`, link: p.url }
        }
      }
    }

    // 2. Revert commit on default branch within 72h
    for (const c of hist.commits) {
      const cMs = Date.parse(c.date)
      if (!Number.isFinite(cMs) || cMs < baseMs - 60_000 || cMs > end72hMs) continue
      const ml = c.message.toLowerCase()
      if (ml.startsWith("revert")) {
        const mentionsPr = new RegExp(`(?:#|\\b)${info.number}\\b`).test(ml)
        const mentionsTitle = shortTitle.length >= 12 && ml.includes(shortTitle)
        if (mentionsPr || mentionsTitle) {
          return {
            target,
            outcome: "problem-followed",
            detail: `revert commit: ${c.message.slice(0, 80)}`,
            link: c.url,
          }
        }
      }
    }

    // 3. Fix-forward PR touching same files within 72h
    if (myFiles.size > 0) {
      for (const p of hist.prs) {
        if (p.number <= info.number) continue
        const cMs = Date.parse(p.createdAt)
        if (!Number.isFinite(cMs) || cMs < baseMs || cMs > end72hMs) continue
        if (!FIX_TITLE_RE.test(p.title)) continue
        const overlap = p.files.filter((f) => myFiles.has(f))
        if (overlap.length > 0) {
          return {
            target,
            outcome: "problem-followed",
            detail: `fix-forward PR #${p.number} (${overlap.length} shared file${overlap.length === 1 ? "" : "s"}): ${p.title}`,
            link: p.url,
          }
        }
      }
    }
  }

  // 4. Red main CI on merge commit
  if (info.mergeCommitOid) {
    const ci = mainCi.get(`${info.repo}@${info.mergeCommitOid}`)
    if (ci && ci.failed.length > 0) {
      return {
        target,
        outcome: "problem-followed",
        detail: `main CI failed (${ci.failed.slice(0, 5).join(", ")})`,
        link: ci.url ?? `https://github.com/${info.repo}/commit/${info.mergeCommitOid}`,
      }
    }
  }

  return {
    target,
    outcome: hist ? "clean" : "unknown",
    detail: hist ? "no revert, fix-forward, or main CI failure in 72h" : "no repo history",
    link: info.url,
  }
}

// ---- markdown rendering ----

const isoDate = (t: number) => new Date(t).toISOString().slice(0, 10)
const isoTs = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z"
const fmtPct = (r: number | null) => (r === null ? "n/a" : `${(r * 100).toFixed(1)}%`)
const fmtDelta = (d: number | null) => (d === null ? "n/a" : `${d >= 0 ? "+" : ""}${d.toFixed(1)} pp`)

const CHICAGO_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

export function nextFridayChicago(now: number): string {
  // Step forward in whole hours strictly after `now` to the next Friday 18:00 America/Chicago.
  const startHour = Math.floor(now / 3_600_000) * 3_600_000 + 3_600_000
  for (let i = 0; i < 8 * 24; i++) {
    const t = startHour + i * 3_600_000
    const parts = Object.fromEntries(CHICAGO_FMT.formatToParts(new Date(t)).map((p) => [p.type, p.value]))
    if (parts.weekday === "Fri" && parts.hour === "18") {
      return `Friday ${parts.year}-${parts.month}-${parts.day} 18:00 America/Chicago`
    }
  }
  return "Friday 18:00 America/Chicago"
}

export function renderGateReport(d: GateReportData): string {
  const lines: string[] = [
    `# Weekly Approval Gate Report (${d.date})`,
    "",
    `Window: ${isoTs(d.since)} to ${isoTs(d.until)} (7 days). Next run: ${d.nextRun}.`,
    "",
    "## Gate Decisions",
    "",
    "| Gate | Total | Refuse | Unsure | Pass | Decisions |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ]

  for (const ev of ["ci.gate", "deploy.gate", "review.gate"] as const) {
    const g = d.gates[ev]
    const breakdown =
      Object.entries(g.byDecision)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "none"
    lines.push(`| \`${ev}\` | ${g.total} | ${g.refuse} | ${g.unsure} | ${g.pass} | ${breakdown} |`)
  }

  lines.push("", "## Refusal Factor Means", "")
  let anyFactor = false
  for (const ev of ["ci.gate", "deploy.gate", "review.gate"] as const) {
    const entries = Object.entries(d.gates[ev].refusalFactors)
    if (!entries.length) continue
    anyFactor = true
    const summary = entries
      .sort((a, b) => b[1].mean - a[1].mean)
      .map(([k, v]) => `${k}=${v.mean.toFixed(2)} (n=${v.n})`)
      .join(", ")
    lines.push(`- \`${ev}\`: ${summary}`)
  }
  if (!anyFactor) lines.push("- none (no refusals with scored factors in window)")

  lines.push("", "## 72h Outcomes", "")
  if (d.outcomes.ghSkipped) {
    lines.push("- GitHub outcome checks skipped (`HARNESS_NO_GH=1`).")
  } else {
    const countBy = (arr: OutcomeResult[]) => {
      const c = { "problem-followed": 0, clean: 0, unknown: 0, "n/a": 0 }
      for (const r of arr) c[r.outcome]++
      return c
    }
    const rc = countBy(d.outcomes.refusals)
    const pc = countBy(d.outcomes.passSample)
    lines.push(
      `Checked ${d.outcomes.refusals.length} refusals and ${d.outcomes.passSample.length} sampled pass/green approvals (${d.outcomes.ghCalls} gh read calls${d.outcomes.ghCapped ? ", cap reached" : ""}).`,
      "",
      "| Group | Checked | Problem followed | Clean | N/A | Unknown |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      `| Refusals | ${d.outcomes.refusals.length} | ${rc["problem-followed"]} | ${rc.clean} | ${rc["n/a"]} | ${rc.unknown} |`,
      `| Pass/green sample (up to ${PASS_SAMPLE_MAX}) | ${d.outcomes.passSample.length} | ${pc["problem-followed"]} | ${pc.clean} | ${pc["n/a"]} | ${pc.unknown} |`,
    )
    const problems = [...d.outcomes.refusals, ...d.outcomes.passSample].filter((r) => r.outcome === "problem-followed")
    if (problems.length) {
      lines.push("", "### Problems followed", "")
      for (const p of problems) {
        const id =
          p.target.kind === "deploy" ? `${p.target.repo} run ${p.target.runId}` : `${p.target.repo}#${p.target.pr}`
        const link = p.link ? ` ([link](${p.link}))` : ""
        lines.push(`- [${p.target.source}/${p.target.kind}] ${id}: ${p.detail}${link}`)
      }
    }
  }

  lines.push("", '## Alex "Continue" Nudge Rate', "")
  if (d.nudge.firstRun && d.nudge.rawCurrent && d.nudge.rawPrevious) {
    lines.push(
      "| Series | Window | Nudges | Total Prompts | Rate | Delta vs Prior 7d |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
      `| Filtered (Alex only) | Last 7 days | ${d.nudge.current.nudges} | ${d.nudge.current.total} | ${fmtPct(d.nudge.current.rate)} | ${fmtDelta(d.nudge.deltaPp)} |`,
      `| Filtered (Alex only) | Previous 7 days | ${d.nudge.previous.nudges} | ${d.nudge.previous.total} | ${fmtPct(d.nudge.previous.rate)} | — |`,
      `| Raw (all root prompts, first-run baseline) | Last 7 days | ${d.nudge.rawCurrent.nudges} | ${d.nudge.rawCurrent.total} | ${fmtPct(d.nudge.rawCurrent.rate)} | ${fmtDelta(d.nudge.rawDeltaPp ?? null)} |`,
      `| Raw (all root prompts, first-run baseline) | Previous 7 days | ${d.nudge.rawPrevious.nudges} | ${d.nudge.rawPrevious.total} | ${fmtPct(d.nudge.rawPrevious.rate)} | — |`,
      "",
    )
  } else {
    lines.push(
      "| Window | Nudges | Total Prompts | Rate | Delta vs Prior 7d |",
      "| --- | ---: | ---: | ---: | ---: |",
      `| Last 7 days | ${d.nudge.current.nudges} | ${d.nudge.current.total} | ${fmtPct(d.nudge.current.rate)} | ${fmtDelta(d.nudge.deltaPp)} |`,
      `| Previous 7 days | ${d.nudge.previous.nudges} | ${d.nudge.previous.total} | ${fmtPct(d.nudge.previous.rate)} | — |`,
      "",
    )
  }
  return lines.join("\n")
}

// ---- job entry point ----

export function defaultReportDir(): string {
  if (!process.env.HARNESS_STATE_DIR && process.env.NODE_ENV === "test")
    return mkdtempSync(join(tmpdir(), "harness-gate-report-"))
  const base = process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
  return join(base, "reports")
}

export async function runGateReport(db: Database, opts: GateReportOpts = {}): Promise<string> {
  const now = opts.now ?? Date.now()
  const since = now - WEEK
  const prevSince = since - WEEK
  const date = isoDate(now)

  const { gates, refusals, passTargets } = summarizeGates(db, since, now)
  const firstRun = !db.query("select 1 as x from journal where event = 'report.gate' limit 1").get()
  const curNudge = countNudgesWithRaw(db, since, now)
  const prevNudge = countNudgesWithRaw(db, prevSince, since)
  const currentNudge = curNudge.filtered
  const previousNudge = prevNudge.filtered
  const calcDelta = (a: NudgeStats, b: NudgeStats) =>
    a.rate !== null && b.rate !== null ? Math.round((a.rate - b.rate) * 1000) / 10 : null
  const deltaPp = calcDelta(currentNudge, previousNudge)
  const rawDeltaPp = calcDelta(curNudge.raw, prevNudge.raw)
  const nextRun = nextFridayChicago(now)

  const seed = opts.sampleSeed ?? Number.parseInt(date.replace(/-/g, ""), 10)
  const sampledPass = sampleSeeded(passTargets, PASS_SAMPLE_MAX, seed)
  const noGh = opts.noGh ?? process.env.HARNESS_NO_GH === "1"

  let refusalOutcomes: OutcomeResult[] = []
  let passOutcomes: OutcomeResult[] = []
  let ghCalls = 0
  let ghCapped = false

  if (!noGh && (refusals.length > 0 || sampledPass.length > 0)) {
    const budget: GhBudget = {
      calls: 0,
      max: opts.maxGhCalls ?? MAX_GH_CALLS,
      capped: false,
      tokenCache: new Map(),
      run: opts.gh,
    }
    const batchMs = opts.batchTimeoutMs ?? BATCH_TIMEOUT_MS
    const allTargets = [...refusals, ...sampledPass]
    const [prs, deploys] = await Promise.all([
      fetchPrInfo(budget, allTargets, batchMs),
      fetchDeployInfo(budget, allTargets, batchMs),
    ])
    const prRepos = [...prs.values()].map((p) => p.repo)
    const [histories, mainCi] = await Promise.all([
      fetchRepoHistories(budget, prRepos, new Date(since - DAY).toISOString(), batchMs),
      fetchMainCi(budget, prs, batchMs),
    ])

    refusalOutcomes = refusals.map((t) => evaluateTargetOutcome(t, prs, deploys, histories, mainCi))
    passOutcomes = sampledPass.map((t) => evaluateTargetOutcome(t, prs, deploys, histories, mainCi))
    ghCalls = budget.calls
    ghCapped = budget.capped
  }

  const reportData: GateReportData = {
    date,
    since,
    until: now,
    nextRun,
    gates,
    nudge: {
      current: currentNudge,
      previous: previousNudge,
      deltaPp,
      firstRun,
      ...(firstRun ? { rawCurrent: curNudge.raw, rawPrevious: prevNudge.raw, rawDeltaPp } : {}),
    },
    outcomes: {
      refusals: refusalOutcomes,
      passSample: passOutcomes,
      ghCalls,
      ghSkipped: noGh,
      ghCapped,
    },
  }

  const outDir = opts.outDir ?? defaultReportDir()
  mkdirSync(outDir, { recursive: true })
  const reportPath = join(outDir, `gate-${date}.md`)
  writeFileSync(reportPath, renderGateReport(reportData))

  const totalGateEvents = gates["ci.gate"].total + gates["deploy.gate"].total + gates["review.gate"].total
  const totalRefusals = gates["ci.gate"].refuse + gates["deploy.gate"].refuse + gates["review.gate"].refuse
  const countOutcomes = (arr: OutcomeResult[]) => ({
    checked: arr.length,
    problemFollowed: arr.filter((r) => r.outcome === "problem-followed").length,
    clean: arr.filter((r) => r.outcome === "clean").length,
    na: arr.filter((r) => r.outcome === "n/a").length,
    unknown: arr.filter((r) => r.outcome === "unknown").length,
  })

  append(db, {
    session_id: null,
    event: "report.gate",
    outcome: "ok",
    reason: reportPath,
    data: {
      date,
      since,
      until: now,
      report_path: reportPath,
      gates,
      nudge: {
        current: currentNudge,
        previous: previousNudge,
        delta_pp: deltaPp,
        ...(firstRun ? { raw_current: curNudge.raw, raw_previous: prevNudge.raw, raw_delta_pp: rawDeltaPp } : {}),
      },
      outcomes: {
        refusals: countOutcomes(refusalOutcomes),
        pass_sample: countOutcomes(passOutcomes),
        gh_calls: ghCalls,
        gh_skipped: noGh,
        gh_capped: ghCapped,
      },
    },
  })

  return `ok: ${reportPath} (${totalGateEvents} gate events, ${totalRefusals} refusals, continue ${fmtPct(currentNudge.rate)})`
}
