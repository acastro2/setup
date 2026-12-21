// The real-world ShellCtx for a cwd: repo root, branch, allowlist roots and the git
// tracked-or-ignored test. Shared by guard-lite, the adapters' failure mode and the core.
import { readFileSync, realpathSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { ShellCtx } from "./rules"

function git(args: string[], cwd: string, stdin?: Uint8Array): { ok: boolean; out: string; buf: Uint8Array } {
  try {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdin, stdout: "pipe", stderr: "ignore", timeout: 2000 })
    const buf = r.stdout ?? new Uint8Array()
    return { ok: r.exitCode === 0, out: Buffer.from(buf).toString().trim(), buf }
  } catch {
    return { ok: false, out: "", buf: new Uint8Array() }
  }
}

const isDefaultName = (b: string) => b === "main" || b === "master" || b === "HEAD"

export function resolveDefaultRef(repoRoot: string, remote: string): { def: string; defRef: string } | null {
  const prefix = `refs/remotes/${remote}/`
  const head = git(["symbolic-ref", "--quiet", `${prefix}HEAD`], repoRoot)
  let def: string | null = null
  if (head.ok && head.out.startsWith(prefix)) {
    def = head.out.slice(prefix.length)
  } else if (git(["show-ref", "--verify", "--quiet", `${prefix}main`], repoRoot).ok) {
    def = "main"
  } else if (git(["show-ref", "--verify", "--quiet", `${prefix}master`], repoRoot).ok) {
    def = "master"
  }
  if (!def) return null
  const defRef = `${prefix}${def}`
  if (!git(["show-ref", "--verify", "--quiet", defRef], repoRoot).ok) return null
  return { def, defRef }
}

// Multi-commit squashes combine patches into one commit on D, so per-commit `git cherry` prints "+".
// Compare the branch's combined patch-id against non-merge commits in merge-base..D touching one changed file (read-only).
export function squashPatchOnDefault(repoRoot: string, defRef: string, tipRef: string): boolean {
  const mb = git(["merge-base", defRef, tipRef], repoRoot)
  if (!mb.ok || !mb.out) return false
  const diff = git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", mb.out, tipRef], repoRoot)
  if (!diff.ok || !diff.buf.length) return false
  const pid = git(["patch-id", "--stable"], repoRoot, diff.buf)
  const want = pid.ok ? pid.out.split(/\s+/)[0] : ""
  if (!want || /^0+$/.test(want)) return false
  const names = git(["diff", "--name-only", "--no-renames", "-z", mb.out, tipRef], repoRoot)
  const file = names.ok ? Buffer.from(names.buf).toString().split("\0").find(Boolean) : undefined
  if (!file) return false
  const revs = git(
    ["rev-list", "--no-merges", "--max-count=200", `${mb.out}..${defRef}`, "--", `:(literal)${file}`],
    repoRoot,
  )
  const shas = revs.ok ? revs.out.split("\n").filter(Boolean) : []
  if (!shas.length) return false
  const patches = git(
    ["show", "-p", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--format=commit %H", ...shas],
    repoRoot,
  )
  if (!patches.ok || !patches.buf.length) return false
  const ids = git(["patch-id", "--stable"], repoRoot, patches.buf)
  if (!ids.ok || !ids.out) return false
  return ids.out.split("\n").some((l) => l.startsWith(`${want} `))
}

export function ghMergedPrMatches(repoRoot: string, branchName: string, tipOid: string): boolean {
  if (process.env.HARNESS_NO_GH === "1" || !tipOid) return false
  try {
    const r = Bun.spawnSync(
      ["gh", "pr", "list", "--head", branchName, "--state", "merged", "--json", "headRefOid", "--limit", "5"],
      { cwd: repoRoot, env: process.env, stdout: "pipe", stderr: "ignore", timeout: 1500 }, // inside the 2.5 s hook budget; a timeout means not proven
    )
    if (r.exitCode !== 0) return false
    const prs = JSON.parse(r.stdout?.toString() ?? "")
    if (!Array.isArray(prs)) return false
    const want = tipOid.toLowerCase()
    return prs.some(
      (p) => p && typeof p === "object" && typeof p.headRefOid === "string" && p.headRefOid.toLowerCase() === want,
    )
  } catch {
    return false
  }
}

export function provenMerged(repoRoot: string, remote: string, tipRef: string, branchName: string): boolean {
  if (
    !remote ||
    !tipRef ||
    !branchName ||
    remote.startsWith("-") ||
    tipRef.startsWith("-") ||
    branchName.startsWith("-") ||
    remote.includes("..") ||
    tipRef.includes("..") ||
    branchName.includes("..") ||
    branchName.startsWith("refs/") ||
    isDefaultName(branchName)
  ) {
    return false
  }
  const target = resolveDefaultRef(repoRoot, remote)
  if (!target || branchName === target.def) return false
  const tip = git(["show-ref", "--verify", "--hash", tipRef], repoRoot)
  if (!tip.ok || !tip.out) return false

  if (git(["merge-base", "--is-ancestor", tipRef, target.defRef], repoRoot).ok) return true

  const ch = git(["cherry", target.defRef, tipRef], repoRoot)
  if (ch.ok && ch.out) {
    const lines = ch.out.split("\n").filter(Boolean)
    if (lines.length > 0 && lines.every((l) => l.startsWith("-"))) return true
  }
  if (squashPatchOnDefault(repoRoot, target.defRef, tipRef)) return true

  return ghMergedPrMatches(repoRoot, branchName, tip.out)
}

function mergedOnRemote(repoRoot: string, remote: string, branch: string): boolean {
  if (
    !remote ||
    !branch ||
    remote.startsWith("-") ||
    branch.startsWith("-") ||
    remote.includes("..") ||
    branch.includes("..")
  )
    return false
  const clean = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch
  if (!clean || clean.startsWith("-") || clean.startsWith("refs/") || isDefaultName(clean)) return false
  return provenMerged(repoRoot, remote, `refs/remotes/${remote}/${clean}`, clean)
}

function mergedLocal(repoRoot: string, branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch.startsWith("refs/") || branch.includes("..") || isDefaultName(branch))
    return false
  const wt = git(["worktree", "list", "--porcelain"], repoRoot)
  if (!wt.ok || !wt.out) return false
  const ref = `refs/heads/${branch}`
  if (wt.out.split(/\r?\n/).some((l) => l === `branch ${ref}`)) return false
  return provenMerged(repoRoot, "origin", ref, branch)
}

export const DESTRUCTIVE = ["recursive-delete", "merge-in-shell", "destructive-git", "opaque-exec"] as const

// Fast in-process equivalent of `git rev-parse --show-toplevel` + `git symbolic-ref --short -q HEAD`.
// Falls back to spawning git only when GIT_DIR/GIT_WORK_TREE overrides are set or cwd is inside `.git`.
function probeRepo(cwd: string): { repoRoot: string | null; branch: string | undefined } {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
    const top = git(["rev-parse", "--show-toplevel"], cwd)
    const br = git(["symbolic-ref", "--short", "-q", "HEAD"], cwd)
    return { repoRoot: top.ok && top.out ? top.out : null, branch: br.ok && br.out ? br.out : undefined }
  }
  let dir: string
  try {
    dir = realpathSync(cwd)
  } catch {
    return { repoRoot: null, branch: undefined }
  }
  if (/(?:^|\/)\.git(?:\/|$)/.test(dir)) {
    const top = git(["rev-parse", "--show-toplevel"], cwd)
    const br = git(["symbolic-ref", "--short", "-q", "HEAD"], cwd)
    return { repoRoot: top.ok && top.out ? top.out : null, branch: br.ok && br.out ? br.out : undefined }
  }
  for (;;) {
    const dotGit = join(dir, ".git")
    try {
      const st = statSync(dotGit)
      let gitDir: string | null = null
      if (st.isDirectory()) {
        gitDir = dotGit
      } else if (st.isFile()) {
        const line = readFileSync(dotGit, "utf8").trim()
        if (line.startsWith("gitdir:")) gitDir = resolve(dir, line.slice(7).trim())
      }
      if (gitDir) {
        let branch: string | undefined
        try {
          const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim()
          if (head.startsWith("ref: refs/heads/")) branch = head.slice("ref: refs/heads/".length).trim() || undefined
        } catch {}
        return { repoRoot: dir, branch }
      }
    } catch {}
    const parent = dirname(dir)
    if (parent === dir) return { repoRoot: null, branch: undefined }
    dir = parent
  }
}

export function shellCtx(cwd: string, only?: readonly string[]): ShellCtx {
  const home = process.env.HOME || homedir()
  const { repoRoot, branch } = probeRepo(cwd)
  const roots = [tmpdir(), "/tmp", `${home}/.agents/skill-workspace`]
  if (process.env.TMPDIR) roots.push(process.env.TMPDIR)
  return {
    cwd,
    home,
    repoRoot,
    allowRoots: roots,
    branch,
    isTrackedOrIgnored: (p) =>
      !!repoRoot &&
      (git(["ls-files", "--error-unmatch", "--", p], repoRoot).ok || git(["check-ignore", "-q", "--", p], repoRoot).ok),
    isMergedRemote: (remote, b) => !!repoRoot && mergedOnRemote(repoRoot, remote, b),
    isMergedLocal: (b) => !!repoRoot && mergedLocal(repoRoot, b),
    only,
  }
}
