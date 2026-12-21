// Fail-closed auto-approve policy for tf-production GitHub deployment approvals in approve_command.
import type { Database } from "bun:sqlite"
import { isAllowedDeployArgs } from "../shell/gh.ts"
import { isBuilderToolsRepo } from "./auto-merge.ts"
import { runGhForRepo, type Gh } from "./merge.ts"

export const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
export const GHA_TS_RE = /^\ufeff?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/
export const PLAN_COUNTS_RE = /\bPlan:\s*(\d+\s+to\s+add,\s*\d+\s+to\s+change,\s*\d+\s+to\s+destroy)\b/
export const NO_CHANGES_RE = /\bNo changes\./

export const DEPLOY_AUTO_HOURLY_CAP = 10
export const DEPLOY_AUTO_WINDOW_MS = 60 * 60_000
export const DEPLOY_AUTO_MAX_RISK = 0.2

const PROD_ENV_RE = /prod/i
const DEV_JOB_RE = /(^|[^a-z])(dev|development)([^a-z]|$)/i
const PROD_JOB_RE = /(^|[^a-z])(prod|production)([^a-z]|$)/i
const APPLY_JOB_RE = /apply/i
const PLAN_JOB_RE = /plan|changes/i
const CLASSIFY_JOB_RE = /plan|changes|apply/i
const PLAN_NUMS_RE = /(\d+)\s+to\s+add,\s*(\d+)\s+to\s+change,\s*(\d+)\s+to\s+destroy/
const MUST_BE_REPLACED_RE = /must be replaced/i

export interface PlanCounts {
  add: number
  change: number
  destroy: number
}

export interface DeployAutoInput {
  session: string
  repo: string
  runId: string
  requestedEnvIds: string[]
  path?: string
  args?: string[]
  jevP: number | null
  jevSource: "jev" | "fallback" | null
  run: Gh
  now?: number
}

export type DeployAutoResult =
  | {
      decision: "approve"
      env: string
      dev: PlanCounts
      prod: PlanCounts
      p: number
    }
  | {
      decision: "skip"
      reason: string
    }

interface RawJob {
  id?: unknown
  name?: unknown
  conclusion?: unknown
}

export function countRecentAutoDeploys(db: Database, now = Date.now()): number {
  const row = db
    .query("select count(*) as n from journal where event = 'deploy.auto' and time >= ?")
    .get(now - DEPLOY_AUTO_WINDOW_MS) as { n?: number } | null
  return typeof row?.n === "number" ? row.n : 0
}

function safeRunGhRepo(repo: string, args: string[], run: Gh): { code: number; stdout: string; stderr: string } {
  try {
    return runGhForRepo(repo, args, run).r
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function collectSideCounts(
  repo: string,
  jobs: RawJob[],
  run: Gh,
  checkReplace: boolean,
): { ok: true; counts: PlanCounts; hasReplace: boolean } | { ok: false; reason: string } {
  const counts: PlanCounts = { add: 0, change: 0, destroy: 0 }
  let foundPlan = false
  let hasReplace = false

  for (const job of jobs) {
    if (typeof job.id !== "number" && typeof job.id !== "string") {
      return { ok: false, reason: "invalid_job_id" }
    }
    const logRes = safeRunGhRepo(
      repo,
      ["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${job.id}/logs`],
      run,
    )
    if (logRes.code !== 0) {
      return { ok: false, reason: "plan_log_unavailable" }
    }
    for (const raw of logRes.stdout.split(/\r?\n/)) {
      const line = raw.replace(ANSI_RE, "").replace(GHA_TS_RE, "").trim()
      if (!line) continue
      if (checkReplace && MUST_BE_REPLACED_RE.test(line)) {
        hasReplace = true
      }
      const m = PLAN_COUNTS_RE.exec(line)
      if (m) {
        const nums = PLAN_NUMS_RE.exec(m[1]!)
        if (!nums) return { ok: false, reason: "plan_parse_error" }
        counts.add += Number.parseInt(nums[1]!, 10)
        counts.change += Number.parseInt(nums[2]!, 10)
        counts.destroy += Number.parseInt(nums[3]!, 10)
        foundPlan = true
      } else if (NO_CHANGES_RE.test(line)) {
        foundPlan = true
      }
    }
  }

  if (!foundPlan) return { ok: false, reason: "plan_missing" }
  return { ok: true, counts, hasReplace }
}

export async function evaluateDeployAuto(db: Database, input: DeployAutoInput): Promise<DeployAutoResult> {
  try {
    const { repo, runId, requestedEnvIds, jevP, jevSource, run } = input
    const now = input.now ?? Date.now()

    const p = (input.path ?? "").trim()
    if (!p || /^https?:/i.test(p) || (!p.startsWith("repos/") && !p.startsWith("/repos/"))) {
      return { decision: "skip", reason: "path_not_github" }
    }

    if (input.args === undefined || !isAllowedDeployArgs(input.args, repo, runId)) {
      return { decision: "skip", reason: "args_not_allowed" }
    }

    if (!isBuilderToolsRepo(repo)) return { decision: "skip", reason: "repo_not_allowed" }
    if (countRecentAutoDeploys(db, now) >= DEPLOY_AUTO_HOURLY_CAP) return { decision: "skip", reason: "hourly_cap" }

    if (jevSource !== "jev" || typeof jevP !== "number" || !Number.isFinite(jevP)) {
      return { decision: "skip", reason: "jev_unsure" }
    }
    if (jevP > DEPLOY_AUTO_MAX_RISK) {
      return { decision: "skip", reason: "jev_risk" }
    }

    const pendingRes = safeRunGhRepo(repo, ["api", `repos/${repo}/actions/runs/${runId}/pending_deployments`], run)
    if (pendingRes.code !== 0) return { decision: "skip", reason: "pending_unavailable" }
    const pendingRaw = parseJson(pendingRes.stdout)
    if (!Array.isArray(pendingRaw) || pendingRaw.length === 0) {
      return { decision: "skip", reason: "no_pending_envs" }
    }
    const pendingEnvs: Array<{ id: string; name: string | null }> = []
    for (const p of pendingRaw) {
      if (!p || typeof p !== "object" || (p as any).environment?.id == null) {
        return { decision: "skip", reason: "pending_unavailable" }
      }
      const rawName = (p as any).environment?.name
      pendingEnvs.push({
        id: String((p as any).environment.id),
        name: typeof rawName === "string" && rawName.trim() ? rawName.trim() : null,
      })
    }

    const matched = requestedEnvIds.length > 0 ? pendingEnvs.filter((e) => requestedEnvIds.includes(e.id)) : pendingEnvs
    if (matched.length === 0) return { decision: "skip", reason: "no_pending_envs" }
    if (requestedEnvIds.length > 0 && requestedEnvIds.some((id) => !matched.some((e) => e.id === id))) {
      return { decision: "skip", reason: "env_mismatch" }
    }
    if (!matched.every((e) => e.name !== null && PROD_ENV_RE.test(e.name))) {
      return { decision: "skip", reason: "env_not_prod" }
    }
    const env = matched.map((e) => e.name!).join(", ")

    const jobsRes = safeRunGhRepo(repo, ["api", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`], run)
    if (jobsRes.code !== 0) return { decision: "skip", reason: "jobs_unavailable" }
    const jobsPayload = parseJson(jobsRes.stdout)
    if (!jobsPayload || typeof jobsPayload !== "object" || Array.isArray(jobsPayload)) {
      return { decision: "skip", reason: "jobs_unavailable" }
    }
    const rawJobs = (jobsPayload as { jobs?: unknown }).jobs
    if (!Array.isArray(rawJobs)) return { decision: "skip", reason: "jobs_unavailable" }
    const totalCount = (jobsPayload as { total_count?: unknown }).total_count
    if (typeof totalCount !== "number" || !Number.isFinite(totalCount) || totalCount > rawJobs.length) {
      return { decision: "skip", reason: "jobs_truncated" }
    }

    const activeJobs: RawJob[] = []
    for (const j of rawJobs) {
      if (!j || typeof j !== "object") continue
      const job = j as RawJob
      if (typeof job.conclusion === "string" && job.conclusion.toLowerCase() === "skipped") continue
      activeJobs.push(job)
    }

    for (const j of activeJobs) {
      if (typeof j.name !== "string" || !CLASSIFY_JOB_RE.test(j.name)) continue
      const isDev = DEV_JOB_RE.test(j.name)
      const isProd = PROD_JOB_RE.test(j.name)
      if (isDev && isProd) return { decision: "skip", reason: "job_ambiguous" }
      if (!isDev && !isProd) return { decision: "skip", reason: "job_unclassified" }
    }

    const devApplyJobs = activeJobs.filter(
      (j) => typeof j.name === "string" && DEV_JOB_RE.test(j.name) && APPLY_JOB_RE.test(j.name),
    )
    if (devApplyJobs.length === 0) return { decision: "skip", reason: "dev_apply_missing" }
    if (!devApplyJobs.every((j) => j.conclusion === "success")) {
      return { decision: "skip", reason: "dev_apply_not_success" }
    }

    const devPlanJobs = activeJobs.filter(
      (j) => typeof j.name === "string" && DEV_JOB_RE.test(j.name) && PLAN_JOB_RE.test(j.name),
    )
    const prodPlanJobs = activeJobs.filter(
      (j) => typeof j.name === "string" && PROD_JOB_RE.test(j.name) && PLAN_JOB_RE.test(j.name),
    )
    if (devPlanJobs.length === 0) return { decision: "skip", reason: "dev_plan_missing" }
    if (prodPlanJobs.length === 0) return { decision: "skip", reason: "prod_plan_missing" }
    if (
      !devPlanJobs.every((j) => j.conclusion === "success") ||
      !prodPlanJobs.every((j) => j.conclusion === "success")
    ) {
      return { decision: "skip", reason: "plan_job_not_success" }
    }

    const devSide = collectSideCounts(repo, devPlanJobs, run, false)
    if (!devSide.ok) {
      return { decision: "skip", reason: devSide.reason === "plan_missing" ? "dev_plan_missing" : devSide.reason }
    }
    const prodSide = collectSideCounts(repo, prodPlanJobs, run, true)
    if (!prodSide.ok) {
      return { decision: "skip", reason: prodSide.reason === "plan_missing" ? "prod_plan_missing" : prodSide.reason }
    }

    if (prodSide.counts.destroy > 0) return { decision: "skip", reason: "prod_has_destroy" }
    if (prodSide.hasReplace) return { decision: "skip", reason: "prod_has_replace" }

    if (
      prodSide.counts.add !== devSide.counts.add ||
      prodSide.counts.change !== devSide.counts.change ||
      prodSide.counts.destroy !== devSide.counts.destroy
    ) {
      return { decision: "skip", reason: "plan_mismatch" }
    }

    return {
      decision: "approve",
      env,
      dev: devSide.counts,
      prod: prodSide.counts,
      p: jevP,
    }
  } catch {
    return { decision: "skip", reason: "error" }
  }
}
