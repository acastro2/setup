// Server-side join of approval-related journal events for GET /api/approvals.
// Read-only: never writes to the ledger. Queries are bounded by time and indexed by (event, time).
import type { Database } from "bun:sqlite"
import { sessionSlug } from "./snapshot.ts"

export type ApprovalOutcome = "approved" | "declined" | "auto" | "failed"
export type ApprovalKind = "merge" | "deploy" | "cleanup" | "review" | "harness" | "other"

export interface ApprovalLink {
  label: string
  url: string
}

export interface ApprovalRow {
  id: string
  seq: number
  time: number
  outcome: ApprovalOutcome
  kind: ApprovalKind
  summary: string
  command: string | null
  /** Agent's stated reason (WHY line or data.reason). */
  why: string | null
  /** Plain-words explanation of why it ran with no tap ("No tap: ...") or why auto skipped ("Asked you: ..."). */
  auto_reason: string | null
  /** Raw machine code (e.g. merged_pr, sensitive_path, jev_unsure). */
  auto_code: string | null
  asked_after_skip: boolean
  jev_p: number | null
  jev_complete: number | null
  jev_factors: Record<string, number> | null
  channel: string | null
  grant_seq: number | null
  token_id: string | null
  offer_id: string | null
  request_id: string | null
  session_id: string | null
  session_slug: string | null
  repo: string | null
  pr: number | null
  run_id: number | null
  branch: string | null
  links: ApprovalLink[]
  error: string | null
}

export interface ApprovalDayBucket {
  day: string
  approved: number
  auto: number
  declined: number
  failed: number
  asked_after_skip: number
}

export interface ApprovalsCounts {
  approved: number
  declined: number
  auto: number
  failed: number
  asked_after_skip: number
  taps_saved: number
}

export interface ApprovalsPage {
  since: number
  until: number
  counts: ApprovalsCounts
  days: ApprovalDayBucket[]
  rows: ApprovalRow[]
  total: number
  truncated: boolean
}

export interface ApprovalsQuery {
  since?: number
  limit?: number
  now?: number
}

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const SKIP_WINDOW_MS = 120_000
const ASKED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
const AUTO_PAIR_LOOKBACK_MS = 15_000
const MAX_LIMIT = 2000
const DEFAULT_LIMIT = 500

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function validRepo(v: string | null | undefined): string | null {
  if (!v) return null
  const s = v.trim()
  if (!OWNER_REPO_RE.test(s) || s.includes("[redacted]")) return null
  return s
}

function firstLine(text: string | null): string | null {
  if (!text) return null
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t) return t
  }
  return null
}

const EVENTS = [
  "grant",
  "grant.offer",
  "command.approved",
  "command.done",
  "command.failed",
  "command.declined",
  "elicit.declined",
  "merge.auto",
  "deploy.auto",
  "cleanup.auto",
  "question.answered",
  "harness.apply",
  "config.applied",
  "config.apply",
] as const

const OFFER_HEADER_RE = /"header"\s*:\s*"(Run command|Apply patch|Apply config)"/

const REASON_MAP: Record<string, string> = {
  // Auto-cleanup proofs
  merged_pr: "branch head is a merged PR",
  merged_in_default: "branch is already merged into default",
  in_default: "commits are already in default branch",
  dangling_symlink_under_home: "dangling symlink under $HOME",
  // Auto-skip reasons
  sensitive_path: "path is sensitive",
  too_many_files: "too many files changed",
  diff_too_large: "diff exceeds auto-merge size limit",
  jev_incomplete: "Jev marked diff context incomplete",
  jev_unsure: "Jev unsure",
  jev_risk: "Jev risk too high",
  author_not_allowed: "PR author is not on the auto-merge allowlist",
  admin_not_allowed: "admin-bypass merge requires your tap",
  draft: "PR is still a draft",
  not_mergeable: "PR is not cleanly mergeable",
  not_open: "PR is not open",
  pr_meta_unavailable: "could not load PR metadata from GitHub",
  hourly_cap: "hourly cap of 30 reached",
  head_unpushed: "worktree has commits not on origin",
  dev_apply_missing: "no matching dev apply found before prod",
  ignored_dir_not_build_output: "worktree has ignored files outside build output",
  branch_unmerged_unpushed: "branch has unmerged, unpushed commits",
  // Auto-approve rationales
  merge_auto: "low-risk PR passed Jev risk check and allowlist",
  deploy_auto: "dev apply OK, prod plan matched dev",
}

/** Plain-words explanation for a known reason/proof code; unknown codes fall back to the code itself. */
export function explainReason(code: string | null | undefined): string | null {
  if (!code) return null
  return REASON_MAP[code] ?? code
}

function formatSkipLead(code: string | null, jevP: number | null): string | null {
  if (!code) return null
  const plain = explainReason(code) ?? code
  if ((code === "jev_unsure" || code === "jev_risk") && jevP !== null) {
    return `Asked you: ${plain} (${jevP.toFixed(2)})`
  }
  return `Asked you: ${plain}`
}

function planTriplet(v: unknown): string | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null
  const o = v as JsonObj
  const a = num(o.add)
  const c = num(o.change)
  const d = num(o.destroy)
  if (a === null || c === null || d === null) return null
  return `${a}/${c}/${d}`
}

function formatAutoLead(
  eventName: string | null,
  proofCode: string | null,
  data: JsonObj,
  jevP: number | null,
): string {
  if (eventName === "deploy.auto" || proofCode === "deploy_auto") {
    const devT = planTriplet(data.dev)
    const prodT = planTriplet(data.prod)
    const planPart =
      devT && prodT && devT === prodT
        ? `prod plan = dev ${prodT}`
        : prodT
          ? `prod plan ${prodT}`
          : "prod plan matched dev"
    const jevPart = jevP !== null ? `, Jev ${jevP.toFixed(2)}` : ""
    return `No tap: dev apply OK, ${planPart}${jevPart}`
  }
  if (eventName === "merge.auto" || proofCode === "merge_auto") {
    const files = num(data.files_count)
    const lines = num(data.lines)
    const sizeBits = [
      files !== null ? `${files} file${files === 1 ? "" : "s"}` : null,
      lines !== null ? `${lines} lines` : null,
    ].filter(Boolean)
    const sizePart = sizeBits.length ? ` (${sizeBits.join(", ")})` : ""
    const jevPart = jevP !== null ? `, Jev ${jevP.toFixed(2)}` : ""
    return `No tap: low-risk PR${sizePart}${jevPart}`
  }
  const plain = explainReason(proofCode)
  return plain ? `No tap: ${plain}` : "No tap: auto-approved"
}

interface RawRow {
  seq: number
  session_id: string | null
  time: number
  event: string
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  data_json: string | null
}

type JsonObj = Record<string, unknown>

function parseJson(raw: string | null): JsonObj {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : {}
  } catch {
    return {}
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

function parseFactors(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null
  const out: Record<string, number> = {}
  for (const [k, val] of Object.entries(v as JsonObj)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val
  }
  return Object.keys(out).length ? out : null
}

function stripCmdTarget(target: string | null): string | null {
  if (!target) return null
  let s = target.trim()
  if (s.startsWith("cmd ")) s = s.slice(4).trim()
  s = s.replace(/\s*\[sha:[^\]]+\]\s*$/i, "").trim()
  return s || null
}

function extractWhyFromText(text: string | null): string | null {
  if (!text) return null
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:[^\w\n]{0,4}\s*)?WHY:\s*(.+)$/i)
    if (m && m[1].trim()) return m[1].trim()
  }
  return null
}

function extractWhatFromText(text: string | null): string | null {
  if (!text) return null
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:[^\w\n]{0,4}\s*)?WHAT:\s*(.+)$/i)
    if (m && m[1].trim()) return m[1].trim()
  }
  return null
}

/** Extract repo / PR / run_id strictly from structured command text and structured event fields (never free message text). */
function parseCommandMeta(
  command: string | null,
  data?: JsonObj,
): {
  repo: string | null
  pr: number | null
  run_id: number | null
} {
  let repo = data ? validRepo(str(data.repo)) : null
  let pr = data ? num(data.pr) : null
  let run_id = data ? num(data.run_id) : null
  const c = command ?? ""
  if (!repo && c) {
    const rFlag = c.match(/(?:-R|--repo)\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)
    if (rFlag) repo = validRepo(rFlag[1])
  }
  if (!repo && c) {
    const apiRepo = c.match(/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\//)
    if (apiRepo) repo = validRepo(apiRepo[1])
  }
  if (!repo && c) {
    const urlRepo = c.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/)
    if (urlRepo) {
      repo = validRepo(urlRepo[1])
      if (pr === null) pr = Number(urlRepo[2])
    }
  }
  if (pr === null && c) {
    const m = c.match(/\bgh\s+pr\s+(?:merge|review|close|reopen|edit|comment)\s+(?:(?:-R|--repo)\s+\S+\s+)?(\d+)\b/)
    if (m) pr = Number(m[1])
    else {
      const apiPr = c.match(/\/pulls\/(\d+)(?:\/merge)?\b/)
      if (apiPr) pr = Number(apiPr[1])
    }
  }
  if (run_id === null && c) {
    const m = c.match(/actions\/runs\/(\d{6,})\b/i)
    if (m) run_id = Number(m[1])
  }
  return { repo, pr, run_id }
}

function parseRepoPrRun(
  command: string | null,
  message: string | null,
  data: JsonObj,
  fallbackRepo: string | null,
): {
  repo: string | null
  pr: number | null
  run_id: number | null
  branch: string | null
  env: string | null
} {
  let repo = validRepo(str(data.repo))
  let pr = num(data.pr)
  let run_id = num(data.run_id)
  let branch = str(data.branch)
  const env = str(data.env)

  const src = `${command ?? ""}\n${message ?? ""}`

  if (!repo) {
    const rFlag = src.match(/(?:-R|--repo)\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)
    if (rFlag) repo = validRepo(rFlag[1])
  }
  if (!repo) {
    const apiRepo = src.match(/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\//)
    if (apiRepo) repo = validRepo(apiRepo[1])
  }
  if (!repo) {
    const hashRef = src.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/)
    if (hashRef) {
      repo = validRepo(hashRef[1])
      if (pr === null) pr = Number(hashRef[2])
    }
  }
  if (!repo) {
    const onRun = src.match(/\bon\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+run\s+(\d+)/i)
    if (onRun) {
      repo = validRepo(onRun[1])
      if (run_id === null) run_id = Number(onRun[2])
    }
  }
  if (!repo) repo = validRepo(fallbackRepo)

  if (pr === null && command) {
    const m = command.match(/\bgh\s+pr\s+(?:merge|review|close|reopen|edit|comment)\s+(\d+)\b/)
    if (m) pr = Number(m[1])
  }
  if (pr === null && message) {
    const m = message.match(/#(\d+)\b/)
    if (m) pr = Number(m[1])
  }
  if (run_id === null) {
    const m = src.match(/(?:actions\/runs\/|\brun\s+(?:rerun\s+)?)(\d{6,})\b/i)
    if (m) run_id = Number(m[1])
  }

  if (!branch && command) {
    const refDel = command.match(/git\/refs\/heads\/([^\s'"]+)/)
    if (refDel) branch = refDel[1]
    const brDel = command.match(/\bgit\b.*\bbranch\s+-[dD]\s+([^\s'"]+)/)
    if (!branch && brDel) branch = brDel[1]
  }
  if (!branch && str(data.cleanup_kind)?.includes("branch")) {
    branch = str(data.target)
  }

  return { repo, pr, run_id, branch, env }
}

const APPROVAL_KINDS = new Set<ApprovalKind>(["merge", "deploy", "cleanup", "review", "harness", "other"])

function validActionKind(v: unknown): ApprovalKind | null {
  return typeof v === "string" && APPROVAL_KINDS.has(v as ApprovalKind) ? (v as ApprovalKind) : null
}

function classifyKind(
  command: string | null,
  grantKind: string | null,
  cleanupKind: string | null,
  target: string | null,
  message: string | null,
  actionKind?: unknown,
): ApprovalKind {
  const structured = validActionKind(actionKind)
  if (structured) return structured
  if (grantKind === "harness" || target?.startsWith("harness-apply") || target?.startsWith("config-apply"))
    return "harness"
  if (cleanupKind) return "cleanup"
  const c = (command ?? "").trim()
  if (/^gh\s+pr\s+merge\b/.test(c) || /\/merges\b/.test(c) || (grantKind === "merge" && !c)) return "merge"
  if (
    grantKind === "deploy" ||
    /pending_deployments|_deployments\b|\/deployments\b/.test(c) ||
    (message && /Approve\s+\S+\s+on\s+.*\brun\s+\d+/i.test(message))
  ) {
    return "deploy"
  }
  if (/^gh\s+pr\s+review\b/.test(c)) return "review"
  if (
    /^rm\s+/.test(c) ||
    /\/git\/refs\/heads\//.test(c) ||
    /\bgit\b.*\b(?:branch\s+-[dD]|worktree\s+remove)\b/.test(c) ||
    /\bpush\s+\S+\s+--delete\b/.test(c)
  ) {
    return "cleanup"
  }
  return "other"
}

function shortRepo(repo: string | null): string | null {
  if (!repo) return null
  if (repo.startsWith("ChamberlainGroup-myQ-Shared/")) return repo.slice("ChamberlainGroup-myQ-Shared/".length)
  if (repo.startsWith("ChamberlainGroup-myQ-Middleware/")) return repo.slice("ChamberlainGroup-myQ-Middleware/".length)
  return repo
}

function buildSummary(
  kind: ApprovalKind,
  command: string | null,
  target: string | null,
  whatText: string | null,
  meta: {
    repo: string | null
    pr: number | null
    run_id: number | null
    branch: string | null
    env: string | null
    cleanup_kind: string | null
    cleanup_target: string | null
    request_id: string | null
    sha: string | null
  },
): string {
  const sr = shortRepo(meta.repo)
  if (kind === "merge" && meta.pr !== null) {
    return sr ? `Merge ${sr}#${meta.pr}` : `Merge PR #${meta.pr}`
  }
  if (kind === "deploy" && meta.run_id !== null) {
    const env = meta.env ?? whatText?.match(/Approve\s+([^\s]+)\s+on/i)?.[1] ?? "production"
    return sr ? `Approve ${env} on ${sr} run ${meta.run_id}` : `Approve ${env} on run ${meta.run_id}`
  }
  if (kind === "review" && meta.pr !== null) {
    const verb = command?.includes("--approve") ? "Approve review on" : "Review"
    return sr ? `${verb} ${sr}#${meta.pr}` : `${verb} PR #${meta.pr}`
  }
  if (kind === "cleanup") {
    if (meta.cleanup_kind === "dangling_link" || command?.startsWith("rm ")) {
      const p = meta.cleanup_target ?? command?.replace(/^rm\s+/, "") ?? "symlink"
      const base = p.split("/").pop() || p
      return `Remove dangling link ${base}`
    }
    if (meta.branch) {
      return sr ? `Delete branch ${meta.branch} in ${sr}` : `Delete branch ${meta.branch}`
    }
    if (command?.includes("worktree remove")) {
      const wt = command.split(/\s+/).pop() ?? ""
      return sr
        ? `Remove worktree ${wt.split("/").pop() || wt} in ${sr}`
        : `Remove worktree ${wt.split("/").pop() || wt}`
    }
  }
  if (kind === "harness") {
    if (target?.startsWith("config-apply")) return "Apply live config patch"
    const sha8 = meta.sha?.slice(0, 8) ?? whatText?.match(/Apply harness change ([0-9a-f]{7,8})/i)?.[1]
    return sha8 ? `Apply harness change ${sha8}` : "Apply harness change"
  }
  if (whatText) {
    const cut = whatText.split(" — ")[0].trim()
    return cut.length > 96 ? `${cut.slice(0, 95)}…` : cut
  }
  const fallback = command ?? target ?? "Approval"
  return fallback.length > 96 ? `${fallback.slice(0, 95)}…` : fallback
}

function buildLinks(repo: string | null, pr: number | null, run_id: number | null): ApprovalLink[] {
  const links: ApprovalLink[] = []
  if (repo && repo.includes("/") && !repo.includes("[redacted]")) {
    if (pr !== null) links.push({ label: `${shortRepo(repo)}#${pr}`, url: `https://github.com/${repo}/pull/${pr}` })
    if (run_id !== null)
      links.push({ label: `Run ${run_id}`, url: `https://github.com/${repo}/actions/runs/${run_id}` })
  }
  return links
}

function localDayKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function buildDayBuckets(since: number, until: number, rows: ApprovalRow[]): ApprovalDayBucket[] {
  const map = new Map<string, ApprovalDayBucket>()
  const start = new Date(since)
  start.setHours(0, 0, 0, 0)
  const end = new Date(until)
  end.setHours(0, 0, 0, 0)
  const cursor = new Date(start.getTime())
  let guard = 0
  while (cursor.getTime() <= end.getTime() && guard < 95) {
    const key = localDayKey(cursor.getTime())
    map.set(key, { day: key, approved: 0, auto: 0, declined: 0, failed: 0, asked_after_skip: 0 })
    cursor.setDate(cursor.getDate() + 1)
    guard += 1
  }
  for (const r of rows) {
    const key = localDayKey(r.time)
    let b = map.get(key)
    if (!b) {
      b = { day: key, approved: 0, auto: 0, declined: 0, failed: 0, asked_after_skip: 0 }
      map.set(key, b)
    }
    b[r.outcome] += 1
    if (r.asked_after_skip) b.asked_after_skip += 1
  }
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day))
}

/**
 * In OpenCode and Claude Code, answering "Yes" on a grant.offer question writes `data.grants: [...]`
 * on `question.answered`. Answering "No" writes `question.answered` for tool `question` / `AskUserQuestion`
 * with the offer header ("Run command" / "Apply patch" / "Apply config"), no `grants`, and `failed !== true`.
 */
function isDeclinedQuestionOffer(data: JsonObj): boolean {
  const tool = str(data.tool)
  if (tool !== "question" && tool !== "AskUserQuestion") return false
  if (data.failed === true) return false
  if (Array.isArray(data.grants) && data.grants.length > 0) return false
  const arg = str(data.arg)
  if (!arg) return false
  return OFFER_HEADER_RE.test(arg)
}

function extractQuestionFromArg(arg: string | null): string | null {
  if (!arg) return null
  try {
    const parsed = JSON.parse(arg) as { questions?: { question?: string }[] }
    const q = parsed?.questions?.[0]?.question
    if (typeof q === "string" && q.trim()) return q.trim()
  } catch {
    // Truncated JSON in journal arg: extract the "question":"..." prefix.
    const m = arg.match(/"question"\s*:\s*"((?:[^"\\]|\\.)*)/)
    if (m && m[1]) {
      return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').trim()
    }
  }
  return null
}

function extractQuestionFromAsked(data: JsonObj): string | null {
  const qs = data.questions
  if (Array.isArray(qs) && qs.length > 0) {
    const first = qs[0]
    if (first && typeof first === "object" && typeof (first as JsonObj).question === "string") {
      const q = ((first as JsonObj).question as string).trim()
      if (q) return q
    }
  }
  return extractQuestionFromArg(str(data.arg))
}

function queryBatched<T>(items: string[], run: (chunk: string[]) => T[]): T[] {
  const out: T[] = []
  const CHUNK = 400
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK)
    if (chunk.length) out.push(...run(chunk))
  }
  return out
}

export function approvalsPage(db: Database, q: ApprovalsQuery = {}): ApprovalsPage {
  const now = q.now ?? Date.now()
  const since = q.since !== undefined && Number.isFinite(q.since) ? q.since : now - DEFAULT_WINDOW_MS
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(q.limit ?? DEFAULT_LIMIT)))

  // Small 15s lookback only for pairing merge/deploy/cleanup.auto with command.approved across `since`.
  // Offers and skips are resolved in batched indexed lookups below with no `since` cutoff.
  const lookback = since - AUTO_PAIR_LOOKBACK_MS
  const placeholders = EVENTS.map(() => "?").join(",")
  const raw = db
    .query(
      `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
       FROM journal
       WHERE event IN (${placeholders}) AND time >= ?
       ORDER BY seq ASC`,
    )
    .all(...EVENTS, lookback) as RawRow[]

  const repos = new Map<string, string | null>()
  for (const s of db.query("SELECT id, repo FROM sessions").all() as { id: string; repo: string | null }[]) {
    repos.set(s.id, s.repo)
  }
  const slugOf = (sid: string | null) => (sid ? sessionSlug(sid, repos.get(sid) ?? null) : null)
  const sessionRepoOf = (sid: string | null) => (sid ? validRepo(repos.get(sid) ?? null) : null)

  interface Parsed {
    row: RawRow
    data: JsonObj
  }
  const parsed: Parsed[] = raw.map((row) => ({ row, data: parseJson(row.data_json) }))

  const offersById = new Map<string, Parsed>()
  const offersBySession = new Map<string, Parsed[]>()
  const offerSeqsSeen = new Set<number>()
  const addOffer = (p: Parsed) => {
    if (offerSeqsSeen.has(p.row.seq)) return
    offerSeqsSeen.add(p.row.seq)
    const oid = str(p.data.offer_id)
    if (oid) offersById.set(oid, p)
    const sid = p.row.session_id ?? ""
    if (sid) {
      const list = offersBySession.get(sid) ?? []
      list.push(p)
      offersBySession.set(sid, list)
    }
  }

  const approvedByToken = new Map<string, Parsed>()
  const approvedAuto: Parsed[] = []
  const autoEvents: Parsed[] = []
  const skipEventsBySession = new Map<string, Parsed[]>()
  const skipSeqsSeen = new Set<number>()
  const addSkip = (p: Parsed) => {
    if (skipSeqsSeen.has(p.row.seq)) return
    skipSeqsSeen.add(p.row.seq)
    const sid = p.row.session_id ?? ""
    if (sid) {
      const list = skipEventsBySession.get(sid) ?? []
      list.push(p)
      skipEventsBySession.set(sid, list)
    }
  }

  const doneOrFailBySession = new Map<string, Parsed[]>()
  const applyByRequest = new Map<string, Parsed>()
  const grants: Parsed[] = []
  const explicitDeclines: Parsed[] = []
  const declinedQuestionOffers: Parsed[] = []

  for (const p of parsed) {
    const ev = p.row.event
    const sid = p.row.session_id ?? ""
    if (ev === "grant.offer") {
      addOffer(p)
    } else if (ev === "grant") {
      if (p.row.time >= since) grants.push(p)
    } else if (ev === "command.approved") {
      const tid = str(p.data.token_id)
      if (tid) approvedByToken.set(tid, p)
      if (p.data.auto === true && p.row.time >= since) approvedAuto.push(p)
    } else if (ev === "merge.auto" || ev === "deploy.auto" || ev === "cleanup.auto") {
      autoEvents.push(p)
    } else if (ev === "command.done" || ev === "command.failed") {
      if (sid) {
        const list = doneOrFailBySession.get(sid) ?? []
        list.push(p)
        doneOrFailBySession.set(sid, list)
      }
    } else if (ev === "command.declined" || ev === "elicit.declined") {
      if (p.row.time >= since) explicitDeclines.push(p)
    } else if (ev === "harness.apply" || ev === "config.applied" || ev === "config.apply") {
      const rid = str(p.data.request_id)
      if (rid) applyByRequest.set(rid, p)
    } else if (ev === "question.answered" && p.row.time >= since && isDeclinedQuestionOffer(p.data)) {
      declinedQuestionOffers.push(p)
    }
  }

  // Batched indexed lookup of ALL grant.offer rows for active sessions (no time window) so:
  // 1) grants whose offer preceded `since` resolve by offer_id, and
  // 2) skip->first-offer pairing sees every offer in the session regardless of `since`.
  const neededOfferIds = new Set<string>()
  const offerLookupSessions = new Set<string>()
  for (const g of grants) {
    const oid = str(g.data.offer_id)
    if (oid && !offersById.has(oid)) neededOfferIds.add(oid)
    if (g.row.session_id) offerLookupSessions.add(g.row.session_id)
  }
  for (const d of explicitDeclines) {
    if (d.row.session_id) offerLookupSessions.add(d.row.session_id)
  }
  for (const ans of declinedQuestionOffers) {
    if (ans.row.session_id) offerLookupSessions.add(ans.row.session_id)
  }
  if (offerLookupSessions.size > 0) {
    const fetchedOffers = queryBatched([...offerLookupSessions], (chunk) => {
      const ph = chunk.map(() => "?").join(",")
      return db
        .query(
          `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
           FROM journal
           WHERE session_id IN (${ph}) AND event = 'grant.offer'
           ORDER BY seq ASC`,
        )
        .all(...chunk) as RawRow[]
    })
    for (const row of fetchedOffers) addOffer({ row, data: parseJson(row.data_json) })
    for (const list of offersBySession.values()) list.sort((a, b) => a.row.seq - b.row.seq)
  }
  // Fallback for any offer_id whose grant had no session_id or crossed sessions.
  const stillMissingOfferIds = [...neededOfferIds].filter((oid) => !offersById.has(oid))
  if (stillMissingOfferIds.length > 0) {
    const fallbackOffers = queryBatched(stillMissingOfferIds, (chunk) => {
      const ph = chunk.map(() => "?").join(",")
      return db
        .query(
          `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
           FROM journal
           WHERE event = 'grant.offer' AND json_extract(data_json, '$.offer_id') IN (${ph})
           ORDER BY seq ASC`,
        )
        .all(...chunk) as RawRow[]
    })
    for (const row of fallbackOffers) addOffer({ row, data: parseJson(row.data_json) })
    for (const list of offersBySession.values()) list.sort((a, b) => a.row.seq - b.row.seq)
  }

  // Batched indexed lookup of question.asked (and recent grants) for declined question.answered rows.
  const grantedOfferIds = new Set<string>()
  for (const g of grants) {
    const oid = str(g.data.offer_id)
    if (oid) grantedOfferIds.add(oid)
  }
  const askedBySession = new Map<string, Parsed[]>()
  const declineSessions = new Set<string>()
  let minDeclineTime = Number.POSITIVE_INFINITY
  for (const ans of declinedQuestionOffers) {
    if (ans.row.session_id) declineSessions.add(ans.row.session_id)
    if (ans.row.time < minDeclineTime) minDeclineTime = ans.row.time
  }
  if (declineSessions.size > 0) {
    const askedMin = Math.max(0, minDeclineTime - ASKED_LOOKBACK_MS)
    const askedRows = queryBatched([...declineSessions], (chunk) => {
      const ph = chunk.map(() => "?").join(",")
      return db
        .query(
          `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
           FROM journal
           WHERE session_id IN (${ph}) AND event = 'question.asked' AND time >= ? AND time <= ?
           ORDER BY seq ASC`,
        )
        .all(...chunk, askedMin, now) as RawRow[]
    })
    for (const row of askedRows) {
      const sid = row.session_id ?? ""
      if (!sid) continue
      const list = askedBySession.get(sid) ?? []
      list.push({ row, data: parseJson(row.data_json) })
      askedBySession.set(sid, list)
    }
    // Also record any offer_id granted before `since` in declineSessions so declined offers never claim an already-granted offer.
    const preGrantRows = queryBatched([...declineSessions], (chunk) => {
      const ph = chunk.map(() => "?").join(",")
      return db
        .query(
          `SELECT data_json
           FROM journal
           WHERE session_id IN (${ph}) AND event = 'grant' AND time >= ? AND time <= ?`,
        )
        .all(...chunk, Math.max(0, minDeclineTime - 10 * 60_000), now) as { data_json: string | null }[]
    })
    for (const r of preGrantRows) {
      const oid = str(parseJson(r.data_json).offer_id)
      if (oid) grantedOfferIds.add(oid)
    }
  }

  // Pre-match declined question offers to their preceding ungranted grant.offer so we know their exact offer time range.
  const matchedOfferByDeclineSeq = new Map<number, Parsed>()
  const claimedDeclineOfferIds = new Set<string>()
  for (const ans of declinedQuestionOffers) {
    const sid = ans.row.session_id
    const offers = sid ? offersBySession.get(sid) : undefined
    if (!offers?.length) continue
    for (let i = offers.length - 1; i >= 0; i--) {
      const o = offers[i]
      if (o.row.seq >= ans.row.seq) continue
      const oid = str(o.data.offer_id)
      if (oid && (grantedOfferIds.has(oid) || claimedDeclineOfferIds.has(oid))) continue
      const dt = ans.row.time - o.row.time
      if (dt >= 0 && dt <= 10 * 60_000) {
        matchedOfferByDeclineSeq.set(ans.row.seq, o)
        if (oid) claimedDeclineOfferIds.add(oid)
        break
      }
    }
  }

  // Load candidate merge/deploy skips strictly by the offers' own time ranges [minOfferTime - 120s, maxOfferTime],
  // never bounded by `since`.
  const skipSessions = new Set<string>()
  let minSkipAnchor = Number.POSITIVE_INFINITY
  let maxSkipAnchor = Number.NEGATIVE_INFINITY
  const noteAnchor = (sid: string | null, t: number) => {
    if (!sid) return
    skipSessions.add(sid)
    if (t < minSkipAnchor) minSkipAnchor = t
    if (t > maxSkipAnchor) maxSkipAnchor = t
  }
  for (const g of grants) {
    const oid = str(g.data.offer_id)
    const offer = oid ? offersById.get(oid) : undefined
    noteAnchor(g.row.session_id, offer?.row.time ?? g.row.time)
  }
  for (const d of explicitDeclines) {
    noteAnchor(d.row.session_id, d.row.time)
  }
  for (const ans of declinedQuestionOffers) {
    const offer = matchedOfferByDeclineSeq.get(ans.row.seq)
    noteAnchor(ans.row.session_id, offer?.row.time ?? ans.row.time)
  }
  if (skipSessions.size > 0 && Number.isFinite(minSkipAnchor) && Number.isFinite(maxSkipAnchor)) {
    const skipFrom = Math.max(0, minSkipAnchor - SKIP_WINDOW_MS)
    const skipTo = maxSkipAnchor
    const fetchedSkips = queryBatched([...skipSessions], (chunk) => {
      const ph = chunk.map(() => "?").join(",")
      return db
        .query(
          `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
           FROM journal
           WHERE session_id IN (${ph})
             AND event IN ('merge.auto_skipped', 'deploy.auto_skipped')
             AND time >= ? AND time <= ?
           ORDER BY seq ASC`,
        )
        .all(...chunk, skipFrom, skipTo) as RawRow[]
    })
    for (const row of fetchedSkips) addSkip({ row, data: parseJson(row.data_json) })
    for (const list of skipEventsBySession.values()) list.sort((a, b) => a.row.seq - b.row.seq)
  }

  function offerStructMeta(o: Parsed): {
    kind: ApprovalKind
    repo: string | null
    pr: number | null
    run_id: number | null
  } {
    const target = str(o.data.target)
    const cmd = stripCmdTarget(target)
    // Classify kind and extract pr/run_id ONLY from structured fields and command/target, never free message text.
    const kind = classifyKind(cmd, str(o.data.kind), null, target, null, o.data.action_kind)
    const m = parseCommandMeta(cmd, o.data)
    return { kind, ...m }
  }

  function skipMatchesTarget(
    s: Parsed,
    targetTime: number,
    targetKind: ApprovalKind,
    targetMeta: { repo: string | null; pr: number | null; run_id: number | null },
  ): boolean {
    if (s.row.time > targetTime || targetTime - s.row.time > SKIP_WINDOW_MS) return false
    const sRepo = validRepo(str(s.data.repo))
    if (s.row.event === "merge.auto_skipped") {
      if (targetKind !== "merge") return false
      const sPr = num(s.data.pr)
      if (sPr === null || targetMeta.pr === null || sPr !== targetMeta.pr) return false
      if (targetMeta.repo && sRepo && targetMeta.repo !== sRepo && !sRepo.endsWith(`/${shortRepo(targetMeta.repo)}`))
        return false
      return true
    }
    if (s.row.event === "deploy.auto_skipped") {
      if (targetKind !== "deploy") return false
      const sRun = num(s.data.run_id)
      if (sRun === null || targetMeta.run_id === null || sRun !== targetMeta.run_id) return false
      if (targetMeta.repo && sRepo && targetMeta.repo !== sRepo && !sRepo.endsWith(`/${shortRepo(targetMeta.repo)}`))
        return false
      return true
    }
    return false
  }

  // Pair each skip with at most one offer: the FIRST matching offer after it in the same session.
  const skipByOfferSeq = new Map<number, Parsed>()
  const claimedSkipSeqs = new Set<number>()
  for (const [sid, skips] of skipEventsBySession) {
    const offers = offersBySession.get(sid)
    if (!offers?.length) continue
    const metas = offers.map(offerStructMeta)
    for (const s of skips) {
      for (let i = 0; i < offers.length; i++) {
        const o = offers[i]
        if (o.row.time < s.row.time) continue
        if (o.row.time - s.row.time > SKIP_WINDOW_MS) break
        if (skipMatchesTarget(s, o.row.time, metas[i].kind, metas[i])) {
          skipByOfferSeq.set(o.row.seq, s)
          claimedSkipSeqs.add(s.row.seq)
          break
        }
      }
    }
  }

  function findUnclaimedSkipForDecline(
    sid: string | null,
    declineTime: number,
    kind: ApprovalKind,
    cmdMeta: { repo: string | null; pr: number | null; run_id: number | null },
  ): Parsed | null {
    if (!sid || (kind !== "merge" && kind !== "deploy")) return null
    const list = skipEventsBySession.get(sid)
    if (!list) return null
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i]
      if (claimedSkipSeqs.has(s.row.seq)) continue
      if (s.row.time > declineTime) continue
      if (declineTime - s.row.time > SKIP_WINDOW_MS) break
      if (skipMatchesTarget(s, declineTime, kind, cmdMeta)) {
        claimedSkipSeqs.add(s.row.seq)
        return s
      }
    }
    return null
  }

  const usedAutoEventSeqs = new Set<number>()
  const usedDoneSeqs = new Set<number>()
  const usedOfferSkipSeqs = new Set<number>()

  function findDoneOrFail(
    sid: string | null,
    afterSeq: number,
    afterTime: number,
    command: string | null,
  ): Parsed | null {
    if (!sid) return null
    const list = doneOrFailBySession.get(sid)
    if (!list) return null
    for (const d of list) {
      if (usedDoneSeqs.has(d.row.seq)) continue
      if (d.row.seq <= afterSeq) continue
      if (d.row.time - afterTime > 120_000) break
      const dCmd = str(d.data.command)
      if (
        command &&
        dCmd &&
        dCmd !== command &&
        !dCmd.startsWith(command.slice(0, 32)) &&
        !command.startsWith(dCmd.slice(0, 32))
      )
        continue
      usedDoneSeqs.add(d.row.seq)
      return d
    }
    return null
  }

  function findMatchingAutoEvent(
    sid: string | null,
    nearTime: number,
    command: string | null,
    data: JsonObj,
  ): Parsed | null {
    const cRepo = str(data.repo)
    const cKind = str(data.cleanup_kind)
    let best: Parsed | null = null
    for (const a of autoEvents) {
      if (usedAutoEventSeqs.has(a.row.seq)) continue
      if (sid && a.row.session_id && a.row.session_id !== sid) continue
      if (Math.abs(a.row.time - nearTime) > 15_000) continue
      if (cKind && str(a.data.kind) && str(a.data.kind) !== cKind) continue
      if (cRepo && str(a.data.repo) && str(a.data.repo) !== cRepo) continue
      if (a.row.event === "merge.auto" && command && !command.includes("merge")) continue
      if (a.row.event === "deploy.auto" && command && !command.includes("deployment")) continue
      best = a
      break
    }
    if (best) usedAutoEventSeqs.add(best.row.seq)
    return best
  }

  const allRows: ApprovalRow[] = []

  // 1. Grants (Alex approved via question, elicitation, prompt, or passkey).
  for (const g of grants) {
    if (g.row.time < since) continue
    const offerId = str(g.data.offer_id)
    if (offerId) grantedOfferIds.add(offerId)
    const offer = offerId ? (offersById.get(offerId) ?? null) : null
    const tokenId = str(g.data.token_id)
    const approved = tokenId ? (approvedByToken.get(tokenId) ?? null) : null
    const target = str(offer?.data.target) ?? str(g.data.target)
    const requestId =
      str(g.data.request_id) ??
      str(offer?.data.request_id) ??
      (target?.startsWith("config-apply ") ? (target.split(/\s+/)[1] ?? null) : null)
    const applied = requestId ? (applyByRequest.get(requestId) ?? null) : null
    const offerCmd = stripCmdTarget(str(offer?.data.target))
    const approvedCmd = str(approved?.data.command)
    const command =
      approvedCmd && !approvedCmd.includes("[redacted]")
        ? approvedCmd
        : (offerCmd ?? approvedCmd ?? stripCmdTarget(str(g.data.target)))
    const offerQuestion = str(offer?.data.question)
    const approvedMsg = str(approved?.data.message)
    const message = offerQuestion ?? approvedMsg

    const mergedData: JsonObj = { ...g.data, ...offer?.data, ...approved?.data }
    const meta = parseRepoPrRun(command, message, mergedData, sessionRepoOf(g.row.session_id))
    const kind = classifyKind(command, str(g.data.kind), null, target, message, mergedData.action_kind)
    const whatText = extractWhatFromText(message)
    const why =
      str(approved?.data.reason) ??
      extractWhyFromText(offerQuestion) ??
      extractWhyFromText(approvedMsg) ??
      str(g.row.reason)

    const rawSkip =
      offer && (kind === "merge" || kind === "deploy") ? (skipByOfferSeq.get(offer.row.seq) ?? null) : null
    const skip = rawSkip && !usedOfferSkipSeqs.has(rawSkip.row.seq) ? rawSkip : null
    if (skip) usedOfferSkipSeqs.add(skip.row.seq)
    const skipCode = str(skip?.data.reason)
    const jevP = num(skip?.data.p)

    const done = approved
      ? findDoneOrFail(g.row.session_id, approved.row.seq, approved.row.time, command)
      : findDoneOrFail(g.row.session_id, g.row.seq, g.row.time, command)
    const failed = done?.row.event === "command.failed"
    const error = failed ? (str(done.row.reason) ?? str(done.data.output) ?? "Command failed") : null

    const summary = buildSummary(kind, command, target, whatText, {
      ...meta,
      cleanup_kind: null,
      cleanup_target: null,
      request_id: requestId,
      sha: str(applied?.data.sha),
    })

    allRows.push({
      id: `g:${g.row.seq}`,
      seq: g.row.seq,
      time: g.row.time,
      outcome: failed ? "failed" : "approved",
      kind,
      summary,
      command,
      why,
      auto_reason: formatSkipLead(skipCode, jevP),
      auto_code: skipCode,
      asked_after_skip: Boolean(skip),
      jev_p: jevP,
      jev_complete: num(skip?.data.complete),
      jev_factors: parseFactors(skip?.data.factors),
      channel: str(g.data.channel) ?? "question",
      grant_seq: g.row.seq,
      token_id: tokenId,
      offer_id: offerId,
      request_id: requestId,
      session_id: g.row.session_id,
      session_slug: slugOf(g.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error,
    })
  }

  // 2. Auto-approved commands (ran with no tap).
  for (const a of approvedAuto) {
    if (a.row.time < since) continue
    const command = str(a.data.command)
    const matched = findMatchingAutoEvent(a.row.session_id, a.row.time, command, a.data)
    const message = str(a.data.message)
    const combined: JsonObj = { ...(matched?.data ?? {}), ...a.data }
    const meta = parseRepoPrRun(command, message, combined, sessionRepoOf(a.row.session_id))
    const cleanupKind =
      str(a.data.cleanup_kind) ?? (matched?.row.event === "cleanup.auto" ? str(matched.data.kind) : null)
    const kind = classifyKind(
      command,
      matched?.row.event === "merge.auto" ? "merge" : matched?.row.event === "deploy.auto" ? "deploy" : null,
      cleanupKind,
      null,
      message,
      combined.action_kind,
    )

    const proofCode =
      str(a.data.cleanup_proof) ??
      str(matched?.data.proof) ??
      (matched?.row.event === "merge.auto"
        ? "merge_auto"
        : matched?.row.event === "deploy.auto"
          ? "deploy_auto"
          : "auto")

    const done = findDoneOrFail(a.row.session_id, a.row.seq, a.row.time, command)
    const failed = done?.row.event === "command.failed"
    const error = failed ? (str(done.row.reason) ?? str(done.data.output) ?? "Command failed") : null

    const jevP = num(a.data.auto_p) ?? num(matched?.data.p)
    const jevFactors = parseFactors(a.data.auto_factors) ?? parseFactors(matched?.data.factors)
    const jevComplete =
      num(matched?.data.complete) ??
      (jevFactors && typeof jevFactors.complete === "number" ? jevFactors.complete : null)

    const autoReason = formatAutoLead(matched?.row.event ?? null, proofCode, combined, jevP)

    const summary = buildSummary(kind, command, null, extractWhatFromText(message), {
      ...meta,
      cleanup_kind: cleanupKind,
      cleanup_target: str(matched?.data.target),
      request_id: null,
      sha: str(a.data.head_sha) ?? str(matched?.data.head_sha),
    })

    allRows.push({
      id: `a:${a.row.seq}`,
      seq: a.row.seq,
      time: a.row.time,
      outcome: failed ? "failed" : "auto",
      kind,
      summary,
      command,
      why: str(a.data.reason) ?? extractWhyFromText(message) ?? str(a.data.what),
      auto_reason: autoReason,
      auto_code: proofCode,
      asked_after_skip: false,
      jev_p: jevP,
      jev_complete: jevComplete,
      jev_factors: jevFactors,
      channel: "auto",
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: a.row.session_id,
      session_slug: slugOf(a.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error,
    })
  }

  // 2b. Standalone merge.auto / deploy.auto / cleanup.auto not paired with command.approved.
  for (const m of autoEvents) {
    if (m.row.time < since || usedAutoEventSeqs.has(m.row.seq)) continue
    const isMerge = m.row.event === "merge.auto"
    const isDeploy = m.row.event === "deploy.auto"
    const cleanupKind = m.row.event === "cleanup.auto" ? str(m.data.kind) : null
    const kind: ApprovalKind = isMerge ? "merge" : isDeploy ? "deploy" : "cleanup"
    const meta = parseRepoPrRun(null, null, m.data, sessionRepoOf(m.row.session_id))
    const proofCode = str(m.data.proof) ?? (isMerge ? "merge_auto" : isDeploy ? "deploy_auto" : "auto")
    const jevP = num(m.data.p)
    const jevComplete = num(m.data.complete)
    const jevFactors = parseFactors(m.data.factors)

    const autoReason = formatAutoLead(m.row.event, proofCode, m.data, jevP)

    const summary = buildSummary(kind, null, str(m.data.target), null, {
      ...meta,
      cleanup_kind: cleanupKind,
      cleanup_target: str(m.data.target),
      request_id: null,
      sha: str(m.data.head_sha),
    })

    allRows.push({
      id: `ae:${m.row.seq}`,
      seq: m.row.seq,
      time: m.row.time,
      outcome: "auto",
      kind,
      summary,
      command: str(m.data.target),
      why: str(m.row.reason),
      auto_reason: autoReason,
      auto_code: proofCode,
      asked_after_skip: false,
      jev_p: jevP,
      jev_complete: jevComplete,
      jev_factors: jevFactors,
      channel: "auto",
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: m.row.session_id,
      session_slug: slugOf(m.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error: null,
    })
  }

  // 3. Explicit declines (command.declined, elicit.declined).
  for (const d of explicitDeclines) {
    if (d.row.time < since) continue
    const command = str(d.data.command) ?? stripCmdTarget(str(d.data.target))
    const message = str(d.data.message)
    const meta = parseRepoPrRun(command, message, d.data, sessionRepoOf(d.row.session_id))
    const kind = classifyKind(
      command,
      d.data.action === "harness-apply" ? "harness" : null,
      null,
      str(d.data.target),
      message,
      d.data.action_kind,
    )
    const skip = findUnclaimedSkipForDecline(d.row.session_id, d.row.time, kind, parseCommandMeta(command, d.data))
    const skipCode = str(skip?.data.reason)
    const jevP = num(skip?.data.p)

    const summary = buildSummary(kind, command, str(d.data.target), extractWhatFromText(message), {
      ...meta,
      cleanup_kind: null,
      cleanup_target: null,
      request_id: null,
      sha: null,
    })

    allRows.push({
      id: `d:${d.row.seq}`,
      seq: d.row.seq,
      time: d.row.time,
      outcome: "declined",
      kind,
      summary,
      command,
      why: extractWhyFromText(message) ?? str(d.row.reason),
      auto_reason: formatSkipLead(skipCode, jevP),
      auto_code: skipCode,
      asked_after_skip: Boolean(skip),
      jev_p: jevP,
      jev_complete: num(skip?.data.complete),
      jev_factors: parseFactors(skip?.data.factors),
      channel: d.row.event === "elicit.declined" ? "elicit" : (str(d.data.response) ?? "elicit"),
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: d.row.session_id,
      session_slug: slugOf(d.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error: null,
    })
  }

  // 3b. Question-tool grant offers answered "No" (question.answered with grant-offer header and no grants).
  for (const ans of declinedQuestionOffers) {
    if (ans.row.time < since) continue
    const sid = ans.row.session_id
    const matchedOffer = matchedOfferByDeclineSeq.get(ans.row.seq) ?? null

    const argStr = str(ans.data.arg)
    let matchedAsked: Parsed | null = null
    const askedList = sid ? askedBySession.get(sid) : undefined
    if (askedList?.length) {
      for (let i = askedList.length - 1; i >= 0; i--) {
        const a = askedList[i]
        if (a.row.seq >= ans.row.seq) continue
        const dt = ans.row.time - a.row.time
        if (dt < 0 || dt > ASKED_LOOKBACK_MS) continue
        const aArg = str(a.data.arg)
        if (argStr && aArg && aArg.slice(0, 80) !== argStr.slice(0, 80)) continue
        matchedAsked = a
        break
      }
    }

    const askedQuestion = matchedAsked ? extractQuestionFromAsked(matchedAsked.data) : null
    const argQuestion = extractQuestionFromArg(argStr)
    const question = str(matchedOffer?.data.question) ?? askedQuestion ?? argQuestion
    const target = str(matchedOffer?.data.target)
    const command = stripCmdTarget(target)
    const meta = parseRepoPrRun(command, question, matchedOffer?.data ?? {}, sessionRepoOf(sid))
    const header = str(matchedOffer?.data.header) ?? argStr?.match(OFFER_HEADER_RE)?.[1] ?? null
    const grantKind =
      str(matchedOffer?.data.kind) ?? (header === "Apply patch" || header === "Apply config" ? "harness" : null)
    const kind = classifyKind(command, grantKind, null, target, question, matchedOffer?.data.action_kind)
    const rawSkip =
      matchedOffer && (kind === "merge" || kind === "deploy")
        ? (skipByOfferSeq.get(matchedOffer.row.seq) ?? null)
        : null
    const skip = rawSkip && !usedOfferSkipSeqs.has(rawSkip.row.seq) ? rawSkip : null
    if (skip) usedOfferSkipSeqs.add(skip.row.seq)
    const skipCode = str(skip?.data.reason)
    const jevP = num(skip?.data.p)

    allRows.push({
      id: `q:${ans.row.seq}`,
      seq: ans.row.seq,
      time: ans.row.time,
      outcome: "declined",
      kind,
      summary: buildSummary(kind, command, target, extractWhatFromText(question) ?? firstLine(question), {
        ...meta,
        cleanup_kind: null,
        cleanup_target: null,
        request_id: str(matchedOffer?.data.request_id),
        sha: null,
      }),
      command,
      why: extractWhyFromText(question),
      auto_reason: formatSkipLead(skipCode, jevP),
      auto_code: skipCode,
      asked_after_skip: Boolean(skip),
      jev_p: jevP,
      jev_complete: num(skip?.data.complete),
      jev_factors: parseFactors(skip?.data.factors),
      channel: "question",
      grant_seq: null,
      token_id: null,
      offer_id: str(matchedOffer?.data.offer_id),
      request_id: str(matchedOffer?.data.request_id),
      session_id: sid,
      session_slug: slugOf(sid),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error: null,
    })
  }

  // Sort newest first.
  allRows.sort((a, b) => b.time - a.time || b.seq - a.seq)

  const counts: ApprovalsCounts = {
    approved: 0,
    declined: 0,
    auto: 0,
    failed: 0,
    asked_after_skip: 0,
    taps_saved: 0,
  }
  for (const r of allRows) {
    counts[r.outcome] += 1
    if (r.asked_after_skip) counts.asked_after_skip += 1
  }
  counts.taps_saved = counts.auto

  const days = buildDayBuckets(since, now, allRows)
  const truncated = allRows.length > limit
  const rows = truncated ? allRows.slice(0, limit) : allRows

  return {
    since,
    until: now,
    counts,
    days,
    rows,
    total: allRows.length,
    truncated,
  }
}
