// Fail-closed auto-approve policy for safe cleanups (git branch -D, git worktree remove --force, remote branch DELETE) in approve_command.
import type { Database } from "bun:sqlite"
import { squashPatchOnDefault } from "../shell/ctx.ts"
import { REPO_RE, runGhForRepo, spawnGit, type Gh, type Git } from "./merge.ts"

export const CLEANUP_AUTO_HOURLY_CAP = 30
export const CLEANUP_AUTO_WINDOW_MS = 60 * 60_000
const GIT_FETCH_TIMEOUT_MS = 10_000
const SHA_RE = /^[0-9a-f]{40}$/i
const PROTECTED_BRANCHES = new Set(["main", "master", "head"])
// Ignored dirs a build or install recreates. Accepted gap: a hand-made nested git repo inside one of them is not checked.
const BUILD_OUTPUT_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".terraform",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".gradle",
])
const GIT_PATH = "/usr/local/bin:/usr/bin:/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:/usr/local/git/bin"
const GIT_BIN = Bun.which("git") ?? Bun.which("git", { PATH: GIT_PATH }) ?? "git"

export type CleanupKind = "branch_delete" | "worktree_remove" | "remote_branch_delete" | "dangling_link"

export type CleanupAutoInput =
  | {
      kind: "branch_delete"
      repo: string
      branch: string
      run: Gh
      runGit: Git
      now?: number
    }
  | {
      kind: "worktree_remove"
      repo: string
      path: string
      run: Gh
      runGit: Git
      now?: number
    }
  | {
      kind: "remote_branch_delete"
      repo: string
      branch: string
      argsAllowed: boolean
      run: Gh
      now?: number
    }

export type CleanupAutoResult =
  | {
      decision: "approve"
      kind: CleanupKind
      repo: string
      target: string
      proof: string
    }
  | {
      decision: "skip"
      kind: CleanupKind
      repo: string
      target: string
      reason: string
    }

export function countRecentAutoCleanups(db: Database, now = Date.now()): number {
  const row = db
    .query("select count(*) as n from journal where event = 'cleanup.auto' and time >= ?")
    .get(now - CLEANUP_AUTO_WINDOW_MS) as { n?: number } | null
  return typeof row?.n === "number" ? row.n : 0
}

function safeRunGit(args: string[], runGit: Git): { code: number; stdout: string; stderr: string } {
  try {
    return runGit(args)
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

function runGitNetwork(args: string[], runGit: Git): { code: number; stdout: string; stderr: string } {
  if (runGit !== spawnGit) {
    return safeRunGit(args, runGit)
  }
  try {
    const r = Bun.spawnSync([GIT_BIN, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_FETCH_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    const stderr = r.stderr.toString()
    return {
      code: r.exitCode ?? 1,
      stdout: r.stdout.toString(),
      stderr: stderr || (r.signalCode ? `killed by ${r.signalCode}` : ""),
    }
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

function parseOriginGitHubRepo(repo: string, runGit: Git): string | null {
  const r = safeRunGit(["-C", repo, "remote", "get-url", "origin"], runGit)
  if (r.code !== 0) return null
  const url = r.stdout.trim()
  const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url)
  return m && REPO_RE.test(m[1]!) ? m[1]! : null
}

function mergedPrMatchesViaRun(repo: string, branchName: string, tipOid: string, run: Gh, runGit: Git): boolean {
  if (process.env.HARNESS_NO_GH === "1" || !tipOid) return false
  try {
    // Only an origin on github.com names the repo to ask; without it gh would guess from its cwd, so no proof.
    const ghRepo = parseOriginGitHubRepo(repo, runGit)
    if (!ghRepo) return false
    const ghArgs = [
      "pr",
      "list",
      "--head",
      branchName,
      "--state",
      "merged",
      "--json",
      "headRefOid",
      "--limit",
      "5",
      "-R",
      ghRepo,
    ]
    const res = runGhForRepo(ghRepo, ghArgs, run).r
    if (res.code !== 0) return false
    const prs = JSON.parse(res.stdout)
    if (!Array.isArray(prs)) return false
    const want = tipOid.toLowerCase()
    return prs.some(
      (p) => p && typeof p === "object" && typeof p.headRefOid === "string" && p.headRefOid.toLowerCase() === want,
    )
  } catch {
    return false
  }
}

function parseLsRemoteHeads(stdout: string): Map<string, string> {
  const heads = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40})\trefs\/heads\/(.+)$/i.exec(line.trim())
    if (m) heads.set(m[2]!, m[1]!)
  }
  return heads
}

function resolveDefaultRefViaGit(repo: string, remote: string, runGit: Git): { def: string; defRef: string } | null {
  const prefix = `refs/remotes/${remote}/`
  const head = safeRunGit(["-C", repo, "symbolic-ref", "--quiet", `${prefix}HEAD`], runGit)
  let def: string | null = null
  if (head.code === 0 && head.stdout.trim().startsWith(prefix)) {
    def = head.stdout.trim().slice(prefix.length)
  } else if (safeRunGit(["-C", repo, "show-ref", "--verify", "--quiet", `${prefix}main`], runGit).code === 0) {
    def = "main"
  } else if (safeRunGit(["-C", repo, "show-ref", "--verify", "--quiet", `${prefix}master`], runGit).code === 0) {
    def = "master"
  }
  if (!def) return null
  const defRef = `${prefix}${def}`
  if (safeRunGit(["-C", repo, "show-ref", "--verify", "--quiet", defRef], runGit).code !== 0) return null
  return { def, defRef }
}

function evaluateBranchDelete(
  db: Database,
  input: Extract<CleanupAutoInput, { kind: "branch_delete" }>,
): CleanupAutoResult {
  const { repo, branch, run, runGit } = input
  const now = input.now ?? Date.now()
  const skip = (reason: string): CleanupAutoResult => ({
    decision: "skip",
    kind: "branch_delete",
    repo,
    target: branch,
    reason,
  })
  const approve = (proof: string): CleanupAutoResult => ({
    decision: "approve",
    kind: "branch_delete",
    repo,
    target: branch,
    proof,
  })

  if (countRecentAutoCleanups(db, now) >= CLEANUP_AUTO_HOURLY_CAP) return skip("hourly_cap")
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) return skip("protected_branch")

  const tipRes = safeRunGit(["-C", repo, "rev-parse", "--verify", `refs/heads/${branch}`], runGit)
  const tip = tipRes.code === 0 ? tipRes.stdout.trim() : ""
  if (!SHA_RE.test(tip)) return skip("branch_tip_unavailable")

  const fetchRes = runGitNetwork(["-C", repo, "fetch", "--prune", "--quiet", "origin"], runGit)
  if (fetchRes.code !== 0) return skip("fetch_failed")

  const def = resolveDefaultRefViaGit(repo, "origin", runGit)
  if (def && branch === def.def) return skip("protected_branch")

  if (def) {
    const tipRef = `refs/heads/${branch}`
    if (safeRunGit(["-C", repo, "merge-base", "--is-ancestor", tipRef, def.defRef], runGit).code === 0) {
      return approve("merged_in_default")
    }
    const ch = safeRunGit(["-C", repo, "cherry", def.defRef, tipRef], runGit)
    if (ch.code === 0 && ch.stdout.trim()) {
      const lines = ch.stdout.trim().split(/\r?\n/).filter(Boolean)
      if (lines.length > 0 && lines.every((l) => l.startsWith("-"))) {
        return approve("merged_in_default")
      }
    }
    // squashPatchOnDefault pipes diff bytes to `git patch-id --stable` via stdin, which Git lacks; only run on real git.
    if (runGit === spawnGit && squashPatchOnDefault(repo, def.defRef, tipRef)) {
      return approve("merged_in_default")
    }
  }
  if (mergedPrMatchesViaRun(repo, branch, tip, run, runGit)) {
    return approve("merged_pr")
  }

  const lsRes = runGitNetwork(["-C", repo, "ls-remote", "--heads", "origin", `refs/heads/${branch}`], runGit)
  if (lsRes.code === 0) {
    const remoteSha = parseLsRemoteHeads(lsRes.stdout).get(branch)
    if (remoteSha) {
      if (remoteSha.toLowerCase() === tip.toLowerCase()) return approve("pushed_on_origin")
      if (safeRunGit(["-C", repo, "merge-base", "--is-ancestor", tip, remoteSha], runGit).code === 0) {
        return approve("pushed_on_origin")
      }
    }
  }

  return skip("branch_unmerged_unpushed")
}

function evaluateWorktreeRemove(
  db: Database,
  input: Extract<CleanupAutoInput, { kind: "worktree_remove" }>,
): CleanupAutoResult {
  const { repo, path: wtPath, run, runGit } = input
  const now = input.now ?? Date.now()
  const skip = (reason: string): CleanupAutoResult => ({
    decision: "skip",
    kind: "worktree_remove",
    repo,
    target: wtPath,
    reason,
  })
  const approve = (proof: string): CleanupAutoResult => ({
    decision: "approve",
    kind: "worktree_remove",
    repo,
    target: wtPath,
    proof,
  })

  if (countRecentAutoCleanups(db, now) >= CLEANUP_AUTO_HOURLY_CAP) return skip("hourly_cap")

  // -uall: a repo config `status.showUntrackedFiles=no` must not hide untracked files from this check.
  const st = safeRunGit(
    ["-C", wtPath, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
    runGit,
  )
  if (st.code !== 0) return skip("worktree_status_failed")
  if (st.stdout.trim().length > 0) return skip("worktree_dirty")

  // assume-unchanged (lowercase tag) and skip-worktree (`S`) files are invisible to status: their edits would be lost.
  const flagged = safeRunGit(["-C", wtPath, "ls-files", "-v"], runGit)
  if (flagged.code !== 0) return skip("worktree_status_failed")
  if (flagged.stdout.split(/\r?\n/).some((l) => /^[a-zS] /.test(l))) return skip("hidden_tracked_files")

  // Per-worktree refs (refs/worktree/*) are deleted with the worktree; their commits may exist nowhere else.
  const wtRefs = safeRunGit(["-C", wtPath, "for-each-ref", "--format=%(refname)", "refs/worktree/"], runGit)
  if (wtRefs.code !== 0) return skip("worktree_status_failed")
  if (wtRefs.stdout.trim().length > 0) return skip("worktree_refs")

  // Submodule commits are safe only when every submodule is pristine: checked out at the commit
  // recorded in the superproject. `git submodule status --recursive` starts each such line with a
  // space; `+`/`-`/`U` mean local commits, missing checkout, or conflict, so ask instead.
  const subs = safeRunGit(["-C", wtPath, "ls-files", "--stage"], runGit)
  if (subs.code !== 0) return skip("worktree_status_failed")
  const hasGitlinks = subs.stdout.split(/\r?\n/).some((l) => l.startsWith("160000 "))
  if (hasGitlinks) {
    const subStatus = safeRunGit(["-C", wtPath, "submodule", "status", "--recursive"], runGit)
    if (subStatus.code !== 0) return skip("worktree_status_failed")
    for (const line of subStatus.stdout.split(/\r?\n/)) {
      if (!line) continue
      if (!line.startsWith(" ")) return skip("has_submodules")
    }
  }

  // Traditional --ignored collapses a fully ignored dir to `dir/`, so `cfg/.env` shows as `cfg/`. Only known
  // build-output dir names count as rebuildable; any other ignored entry asks Alex.
  const ign = safeRunGit(
    [
      "-C",
      wtPath,
      "-c",
      "core.quotepath=false",
      "-c",
      "status.showUntrackedFiles=normal",
      "status",
      "--porcelain",
      "--ignored",
    ],
    runGit,
  )
  if (ign.code !== 0) return skip("worktree_status_failed")
  for (const raw of ign.stdout.split(/\r?\n/)) {
    if (!raw) continue
    if (!raw.startsWith("!! ")) return skip("worktree_dirty")
    let entry = raw.slice(3)
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1)
    if (!entry.endsWith("/")) return skip("ignored_file")
    const name = entry.slice(0, -1).split("/").pop() ?? ""
    if (!BUILD_OUTPUT_DIRS.has(name)) return skip("ignored_dir_not_build_output")
  }

  const headRes = safeRunGit(["-C", wtPath, "rev-parse", "--verify", "HEAD"], runGit)
  const head = headRes.code === 0 ? headRes.stdout.trim() : ""
  if (!SHA_RE.test(head)) return skip("head_unavailable")

  const brRes = safeRunGit(["-C", wtPath, "symbolic-ref", "--short", "-q", "HEAD"], runGit)
  const branchName = brRes.code === 0 ? brRes.stdout.trim() : ""

  const fetchRes = runGitNetwork(["-C", repo, "fetch", "--prune", "--quiet", "origin"], runGit)
  if (fetchRes.code !== 0) return skip("fetch_failed")

  const def = resolveDefaultRefViaGit(repo, "origin", runGit)
  if (def) {
    if (safeRunGit(["-C", repo, "merge-base", "--is-ancestor", head, def.defRef], runGit).code === 0) {
      return approve("head_in_default")
    }
    const ch = safeRunGit(["-C", repo, "cherry", def.defRef, head], runGit)
    if (ch.code === 0) {
      const lines = ch.stdout.trim().split(/\r?\n/).filter(Boolean)
      if (lines.length > 0 && lines.every((l) => l.startsWith("-"))) {
        return approve("head_cherry_on_default")
      }
    }
    if (runGit === spawnGit && squashPatchOnDefault(repo, def.defRef, head)) {
      return approve("head_squash_on_default")
    }
    if (branchName && !PROTECTED_BRANCHES.has(branchName.toLowerCase()) && branchName !== def.def) {
      if (mergedPrMatchesViaRun(repo, branchName, head, run, runGit)) {
        return approve("head_merged_pr")
      }
    }
  }

  const lsRes = runGitNetwork(["-C", repo, "ls-remote", "--heads", "origin"], runGit)
  if (lsRes.code === 0) {
    const liveHeads = parseLsRemoteHeads(lsRes.stdout)
    for (const sha of liveHeads.values()) {
      if (sha.toLowerCase() === head.toLowerCase()) return approve("head_on_origin")
    }
    const containsRes = safeRunGit(
      [
        "-C",
        repo,
        "for-each-ref",
        "--contains",
        head,
        "--format=%(refname:strip=3) %(objectname)",
        "refs/remotes/origin/",
      ],
      runGit,
    )
    if (containsRes.code === 0) {
      for (const line of containsRes.stdout.split(/\r?\n/)) {
        const sp = line.lastIndexOf(" ")
        if (sp <= 0) continue
        const bname = line.slice(0, sp)
        const localSha = line.slice(sp + 1).trim()
        const liveSha = liveHeads.get(bname)
        if (!liveSha) continue
        if (liveSha.toLowerCase() === localSha.toLowerCase()) return approve("head_on_origin")
        if (safeRunGit(["-C", repo, "merge-base", "--is-ancestor", head, liveSha], runGit).code === 0) {
          return approve("head_on_origin")
        }
      }
    }
  }

  return skip("head_unpushed")
}

function evaluateRemoteBranchDelete(
  db: Database,
  input: Extract<CleanupAutoInput, { kind: "remote_branch_delete" }>,
): CleanupAutoResult {
  const { repo, branch, argsAllowed, run } = input
  const now = input.now ?? Date.now()
  const skip = (reason: string): CleanupAutoResult => ({
    decision: "skip",
    kind: "remote_branch_delete",
    repo,
    target: branch,
    reason,
  })
  const approve = (proof: string): CleanupAutoResult => ({
    decision: "approve",
    kind: "remote_branch_delete",
    repo,
    target: branch,
    proof,
  })

  if (!argsAllowed) return skip("args_not_allowed")
  if (countRecentAutoCleanups(db, now) >= CLEANUP_AUTO_HOURLY_CAP) return skip("hourly_cap")
  if (!REPO_RE.test(repo)) return skip("args_not_allowed")
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) return skip("protected_branch")

  const defRes = runGhForRepo(repo, ["api", `repos/${repo}`, "--jq", ".default_branch"], run).r
  const defaultBranch = defRes.code === 0 ? defRes.stdout.trim() : ""
  if (!defaultBranch) return skip("default_branch_unavailable")
  if (branch === defaultBranch) return skip("protected_branch")

  const protRes = runGhForRepo(repo, ["api", `repos/${repo}/branches/${branch}`, "--jq", ".protected"], run).r
  if (protRes.code !== 0 || protRes.stdout.trim() !== "false") return skip("protected_branch")

  const tipRes = runGhForRepo(repo, ["api", `repos/${repo}/git/ref/heads/${branch}`, "--jq", ".object.sha"], run).r
  const tip = tipRes.code === 0 ? tipRes.stdout.trim() : ""
  if (!SHA_RE.test(tip)) return skip("branch_tip_unavailable")

  const prRes = runGhForRepo(
    repo,
    ["pr", "list", "-R", repo, "--head", branch, "--state", "merged", "--json", "headRefOid"],
    run,
  ).r
  if (prRes.code === 0) {
    try {
      const prs = JSON.parse(prRes.stdout)
      const want = tip.toLowerCase()
      if (
        Array.isArray(prs) &&
        prs.some(
          (p) => p && typeof p === "object" && typeof p.headRefOid === "string" && p.headRefOid.toLowerCase() === want,
        )
      ) {
        return approve("merged_pr")
      }
    } catch {}
  }

  const cmpRes = runGhForRepo(
    repo,
    ["api", `repos/${repo}/compare/${defaultBranch}...${tip}`, "--jq", ".status"],
    run,
  ).r
  const status = cmpRes.code === 0 ? cmpRes.stdout.trim() : ""
  if (status === "identical" || status === "behind") {
    return approve("in_default")
  }

  return skip("remote_branch_unmerged")
}

export async function evaluateCleanupAuto(db: Database, input: CleanupAutoInput): Promise<CleanupAutoResult> {
  try {
    if (input.kind === "branch_delete") return evaluateBranchDelete(db, input)
    if (input.kind === "remote_branch_delete") return evaluateRemoteBranchDelete(db, input)
    return evaluateWorktreeRemove(db, input)
  } catch {
    const target = input.kind === "worktree_remove" ? input.path : input.branch
    return { decision: "skip", kind: input.kind, repo: input.repo, target, reason: "error" }
  }
}
