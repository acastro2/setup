// Fail-closed Jev auto-merge policy for approve_command: hard deterministic guardrails first, then bounded-diff Jev scoring.
import type { Database } from "bun:sqlite"
import type { judge, NoulQuestion } from "../judgment.ts"
import { runGhForRepo, type Gh } from "./merge.ts"

export const AUTO_MERGE_HOURLY_CAP = 15
export const AUTO_MERGE_WINDOW_MS = 60 * 60_000
export const AUTO_MERGE_MAX_FILES = 40
export const AUTO_MERGE_MAX_LINES = 1000
export const AUTO_MERGE_MAX_DIFF_CHARS = 4000
export const AUTO_MERGE_MAX_RISK = 0.2
export const AUTO_MERGE_MAX_FACTOR = 0.3
export const AUTO_MERGE_MIN_COMPLETE = 0.65
export const AUTO_MERGE_JUDGE_TIMEOUT_MS = 10_000
export const AUTO_MERGE_MAX_STATE_CHARS = 6000

export const ALLOWED_AUTHORS = new Set(["alexandre-castro_myqops", "acastro2"])

const BT_REPO_RE = /^ChamberlainGroup-myQ-Shared\/(?:bt-[A-Za-z0-9._-]+|builder-hub)$/i
const ALEX_SKILLS_RE = /^acastro2\/alex-skills$/i
const SHA40_RE = /^[0-9a-f]{40}$/i
const CTRL_OR_BIDI_STRICT = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const CTRL_OR_BIDI_LINE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g
const CTRL_OR_BIDI_DIFF = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g

const SENSITIVE_PATTERNS: RegExp[] = [
  /(?:^|\/)\.github(?:\/|$)/i,
  /\.tf(?:vars)?$/i,
  /(?:^|\/)harness\//i,
  /(?:^|\/)[^/]*(?:auth|iam|security|secret|credential|billing|payment|migration)[^/]*(?:\/|$)/i,
]

const DEP_OR_DOCKER_PATTERN =
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|poetry\.lock|uv\.lock|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Dockerfile(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml)$/i

const MERGE_VALUE_LONG = new Set([
  "--repo",
  "--body",
  "--body-file",
  "--subject",
  "--match-head-commit",
  "--author-email",
])
const MERGE_VALUE_SHORT = new Set(["R", "b", "F", "t", "A"])

const noul = (q: string): NoulQuestion => ({ q, fallback: () => 0.5 })

const AUTO_MERGE_QUESTIONS: Record<string, NoulQuestion> = {
  risk: noul(
    "Judge the change itself from `title`, `files`, `additions`/`deletions`, and `diff_sample` (not the repo name). Does this PR introduce a concrete bug, security/auth vulnerability, breaking API/schema change, or production outage risk? Docs, tests, e2e catalogs, small config tweaks, and routine CVE/base-image upgrades are low risk (near 0).",
  ),
  blast_radius: noul(
    "From `files` and `diff_sample`, does this PR modify shared runtime code, core routing/auth/storage logic, or multi-service prod config where a mistake would break multiple services or many users? Docs, tests, e2e catalogs, and single-service routine updates are low (near 0).",
  ),
  logic_change: noul(
    "From `files` and `diff_sample`, does this PR change runtime control flow, API behavior, or business logic (rather than docs, tests, catalogs, config values, or mechanical dependency/image bumps)?",
  ),
  reversibility: noul(
    "Would `git revert` fail to undo this PR (for example, irreversible data mutation, schema drop, or external state corruption)? Code, config, Dockerfile, docs, and test changes that cleanly revert with `git revert` are low (near 0).",
  ),
  complete: noul(
    "From `title`, `files`, and `diff_sample`, does this PR look like finished work for its stated title (rather than a WIP stub, TODO placeholder, or half-wired change)? `diff_sample` is truncated to 4000 chars on larger PRs — never penalize truncation itself.",
  ),
}

const FACTOR_KEYS = ["blast_radius", "logic_change", "reversibility"] as const
const VETO_FACTOR_KEYS = ["blast_radius", "reversibility"] as const

export function isBuilderToolsRepo(repo: string): boolean {
  return BT_REPO_RE.test(repo)
}

export function isAutoMergeRepo(repo: string): boolean {
  return isBuilderToolsRepo(repo) || ALEX_SKILLS_RE.test(repo)
}

export function isSensitivePath(path: string, opts?: { allowDepsAndDocker?: boolean }): boolean {
  if (!path || !path.trim()) return true
  if (CTRL_OR_BIDI_STRICT.test(path)) return true
  const normalized = path.replace(/\\/g, "/")
  if (normalized.includes("..")) return true
  if (SENSITIVE_PATTERNS.some((re) => re.test(normalized))) return true
  if (!opts?.allowDepsAndDocker && DEP_OR_DOCKER_PATTERN.test(normalized)) return true
  return false
}

export function countRecentAutoMerges(db: Database, now = Date.now()): number {
  const row = db
    .query("select count(*) as n from journal where event = 'merge.auto' and time >= ?")
    .get(now - AUTO_MERGE_WINDOW_MS) as { n?: number } | null
  return typeof row?.n === "number" ? row.n : 0
}

export function withMatchHeadCommit(args: string[], headSha: string): string[] | null {
  if (!SHA40_RE.test(headSha)) return null
  const want = headSha.toLowerCase()
  let found = false
  let doubleDashIdx = -1

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") {
      doubleDashIdx = i
      break
    }
    if (a === "--match-head-commit") {
      const val = args[++i]
      if (!val || val.toLowerCase() !== want) return null
      found = true
      continue
    }
    if (a.startsWith("--match-head-commit=")) {
      const val = a.slice("--match-head-commit=".length)
      if (!val || val.toLowerCase() !== want) return null
      found = true
      continue
    }
    if (a.startsWith("--") && !a.includes("=") && MERGE_VALUE_LONG.has(a)) {
      i++
      continue
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length >= 2) {
      const s = a.slice(1)
      for (let j = 0; j < s.length; j++) {
        if (MERGE_VALUE_SHORT.has(s[j]!)) {
          if (j === s.length - 1) i++
          break
        }
      }
    }
  }

  if (found) return args
  if (doubleDashIdx >= 0) {
    return [...args.slice(0, doubleDashIdx), "--match-head-commit", headSha, ...args.slice(doubleDashIdx)]
  }
  return [...args, "--match-head-commit", headSha]
}

function safeRunGhRepo(repo: string, args: string[], run: Gh): { code: number; stdout: string; stderr: string } {
  try {
    return runGhForRepo(repo, args, run).r
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

export interface AutoMergeInput {
  session: string
  repo: string
  pr: string
  admin: boolean
  run: Gh
  runJudge: typeof judge
  objective?: string | null
  now?: number
}

export type AutoMergeResult =
  | {
      decision: "approve"
      headSha: string
      p: number
      factors: Record<string, number>
      complete: number
      filesCount: number
      lines: number
    }
  | {
      decision: "skip"
      reason: string
      p?: number
      factors?: Record<string, number>
      complete?: number
    }

interface PrViewPayload {
  state?: unknown
  isDraft?: unknown
  mergeable?: unknown
  baseRefName?: unknown
  headRefOid?: unknown
  author?: { login?: unknown } | null
  title?: unknown
  additions?: unknown
  deletions?: unknown
  files?: unknown
}

export async function evaluateAutoMerge(db: Database, input: AutoMergeInput): Promise<AutoMergeResult> {
  const { repo, pr, admin, run, runJudge } = input
  const now = input.now ?? Date.now()

  if (!isAutoMergeRepo(repo)) return { decision: "skip", reason: "repo_not_allowed" }
  if (admin && !isBuilderToolsRepo(repo)) return { decision: "skip", reason: "admin_not_allowed" }
  if (countRecentAutoMerges(db, now) >= AUTO_MERGE_HOURLY_CAP) return { decision: "skip", reason: "hourly_cap" }

  const metaRes = safeRunGhRepo(
    repo,
    [
      "pr",
      "view",
      pr,
      "-R",
      repo,
      "--json",
      "state,isDraft,mergeable,baseRefName,headRefOid,author,title,additions,deletions,files",
    ],
    run,
  )
  if (metaRes.code !== 0) return { decision: "skip", reason: "pr_meta_unavailable" }

  let meta: PrViewPayload
  try {
    const parsed = JSON.parse(metaRes.stdout)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { decision: "skip", reason: "pr_meta_unavailable" }
    }
    meta = parsed as PrViewPayload
  } catch {
    return { decision: "skip", reason: "pr_meta_unavailable" }
  }

  if (meta.state !== "OPEN") return { decision: "skip", reason: "not_open" }
  if (meta.isDraft !== false) return { decision: "skip", reason: "draft" }
  if (meta.mergeable !== "MERGEABLE") return { decision: "skip", reason: "not_mergeable" }
  if (meta.baseRefName !== "main" && meta.baseRefName !== "master") {
    return { decision: "skip", reason: "base_branch_not_allowed" }
  }
  if (typeof meta.headRefOid !== "string" || !SHA40_RE.test(meta.headRefOid)) {
    return { decision: "skip", reason: "invalid_head_sha" }
  }

  const authorLogin = typeof meta.author?.login === "string" ? meta.author.login.toLowerCase() : ""
  if (!ALLOWED_AUTHORS.has(authorLogin)) return { decision: "skip", reason: "author_not_allowed" }

  if (!Array.isArray(meta.files) || meta.files.length === 0) return { decision: "skip", reason: "no_files" }
  if (meta.files.length > AUTO_MERGE_MAX_FILES) return { decision: "skip", reason: "too_many_files" }

  const paths: string[] = []
  for (const entry of meta.files) {
    const p =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string"
          ? (entry as { path: string }).path
          : ""
    if (isSensitivePath(p)) return { decision: "skip", reason: "sensitive_path" }
    paths.push(p)
  }

  if (
    typeof meta.additions !== "number" ||
    !Number.isFinite(meta.additions) ||
    meta.additions < 0 ||
    typeof meta.deletions !== "number" ||
    !Number.isFinite(meta.deletions) ||
    meta.deletions < 0
  ) {
    return { decision: "skip", reason: "diff_too_large" }
  }
  const lines = meta.additions + meta.deletions
  if (lines > AUTO_MERGE_MAX_LINES) return { decision: "skip", reason: "diff_too_large" }

  const diffRes = safeRunGhRepo(repo, ["pr", "diff", pr, "-R", repo], run)
  if (diffRes.code !== 0) return { decision: "skip", reason: "diff_unavailable" }
  const diffSample = diffRes.stdout.replace(CTRL_OR_BIDI_DIFF, " ").slice(0, AUTO_MERGE_MAX_DIFF_CHARS)

  const title =
    typeof meta.title === "string"
      ? meta.title.replace(CTRL_OR_BIDI_LINE, " ").replace(/\s+/g, " ").trim().slice(0, 200)
      : ""

  const objective =
    typeof input.objective === "string"
      ? input.objective.replace(CTRL_OR_BIDI_LINE, " ").replace(/\s+/g, " ").trim().slice(0, 300)
      : ""

  // Never include PR body or comments in Jev state (prompt-injection defense).
  const state = JSON.stringify({
    repo,
    base_branch: meta.baseRefName,
    title,
    ...(objective ? { objective } : {}),
    files: paths,
    additions: meta.additions,
    deletions: meta.deletions,
    diff_sample: diffSample,
  })

  let judged: Awaited<ReturnType<typeof judge>>
  try {
    judged = await runJudge(AUTO_MERGE_QUESTIONS, state, {
      timeoutMs: AUTO_MERGE_JUDGE_TIMEOUT_MS,
      failFast: false,
      maxState: AUTO_MERGE_MAX_STATE_CHARS,
    })
  } catch {
    return { decision: "skip", reason: "jev_unsure" }
  }

  const riskAns = judged.risk
  const riskValid = riskAns?.source === "jev" && typeof riskAns.value === "number" && Number.isFinite(riskAns.value)
  const p = riskValid ? riskAns.value : undefined

  const factors: Record<string, number> = {}
  let allFactorsValid = true
  for (const k of FACTOR_KEYS) {
    const ans = judged[k]
    if (ans?.source === "jev" && typeof ans.value === "number" && Number.isFinite(ans.value)) {
      factors[k] = ans.value
    } else {
      allFactorsValid = false
    }
  }

  const completeAns = judged.complete
  const completeValid =
    completeAns?.source === "jev" && typeof completeAns.value === "number" && Number.isFinite(completeAns.value)
  const complete = completeValid ? completeAns.value : undefined
  if (complete !== undefined) {
    factors.complete = complete
  }

  if (!riskValid || !allFactorsValid || !completeValid) {
    return {
      decision: "skip",
      reason: "jev_unsure",
      ...(p !== undefined ? { p } : {}),
      ...(complete !== undefined ? { complete } : {}),
      ...(Object.keys(factors).length ? { factors } : {}),
    }
  }

  if (complete! < AUTO_MERGE_MIN_COMPLETE) {
    return { decision: "skip", reason: "jev_incomplete", p: p!, factors, complete: complete! }
  }

  if (p! > AUTO_MERGE_MAX_RISK || VETO_FACTOR_KEYS.some((k) => factors[k]! > AUTO_MERGE_MAX_FACTOR)) {
    return { decision: "skip", reason: "jev_risk", p: p!, factors, complete: complete! }
  }

  return {
    decision: "approve",
    headSha: meta.headRefOid,
    p: p!,
    factors,
    complete: complete!,
    filesCount: paths.length,
    lines,
  }
}
