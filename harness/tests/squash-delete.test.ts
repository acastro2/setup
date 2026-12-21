// Squash/rebase-merged branch deletes (local `git branch -D` and remote `git push --delete`)
// through checkShell + shellCtx on real temp repos with a bare origin.
import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { shellCtx } from "../src/shell/ctx"
import { checkShell } from "../src/shell/rules"

function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}

function makeRepo(prefix: string): { root: string; origin: string; work: string } {
  mkdirSync("/tmp/opencode", { recursive: true })
  const root = mkdtempSync(join("/tmp/opencode", prefix))
  const origin = join(root, "origin.git")
  const work = join(root, "work")
  git(["init", "--bare", "-q", "-b", "main", origin], root)
  git(["clone", "-q", origin, work], root)
  git(["config", "user.name", "t"], work)
  git(["config", "user.email", "t@t"], work)
  writeFileSync(join(work, "base.txt"), "base\n")
  git(["add", "."], work)
  git(["commit", "-qm", "base"], work)
  git(["push", "-q", "-u", "origin", "main"], work)
  git(["remote", "set-head", "origin", "-a"], work)
  return { root, origin, work }
}

test("local branch -D allows squash- and rebase-merged branches and denies unsafe deletes", () => {
  const prevNoGh = process.env.HARNESS_NO_GH
  process.env.HARNESS_NO_GH = "1"
  const { root, work } = makeRepo("harness-squash-del-")
  try {
    // 1. Two commits on feat squashed onto origin/main (tip is NOT an ancestor of origin/main).
    git(["checkout", "-qb", "feat"], work)
    writeFileSync(join(work, "f1.txt"), "one\n")
    git(["add", "."], work)
    git(["commit", "-qm", "feat commit 1"], work)
    writeFileSync(join(work, "f2.txt"), "two\n")
    git(["add", "."], work)
    git(["commit", "-qm", "feat commit 2"], work)
    git(["checkout", "-q", "main"], work)
    git(["merge", "--squash", "-q", "feat"], work)
    git(["commit", "-qm", "squash feat"], work)
    git(["push", "-q", "origin", "main"], work)

    // 2. Rebased branch (two commits individually cherry-picked onto origin/main, tip not ancestor).
    git(["checkout", "-qb", "rebased", "HEAD~1"], work)
    writeFileSync(join(work, "r1.txt"), "r1\n")
    git(["add", "."], work)
    git(["commit", "-qm", "rebased 1"], work)
    writeFileSync(join(work, "r2.txt"), "r2\n")
    git(["add", "."], work)
    git(["commit", "-qm", "rebased 2"], work)
    const r2 = git(["rev-parse", "rebased"], work)
    const r1 = git(["rev-parse", "rebased~1"], work)
    git(["checkout", "-q", "main"], work)
    git(["cherry-pick", r1, r2], work)
    git(["push", "-q", "origin", "main"], work)

    // 3. Branch with one commit not on main.
    git(["checkout", "-qb", "unmerged"], work)
    writeFileSync(join(work, "u.txt"), "not landed\n")
    git(["add", "."], work)
    git(["commit", "-qm", "unmerged commit"], work)
    git(["checkout", "-q", "main"], work)

    // 4. Branch whose commit was changed when it landed (same message, different patch).
    git(["checkout", "-qb", "edited"], work)
    writeFileSync(join(work, "e.txt"), "original patch\n")
    git(["add", "."], work)
    git(["commit", "-qm", "land edited"], work)
    git(["checkout", "-q", "main"], work)
    writeFileSync(join(work, "e.txt"), "changed patch\n")
    git(["add", "."], work)
    git(["commit", "-qm", "land edited"], work)
    git(["push", "-q", "origin", "main"], work)

    // 5. Squash-merged branch checked out in a linked worktree.
    git(["checkout", "-qb", "wt-feat"], work)
    writeFileSync(join(work, "w.txt"), "wt\n")
    git(["add", "."], work)
    git(["commit", "-qm", "wt commit"], work)
    git(["checkout", "-q", "main"], work)
    git(["merge", "--squash", "-q", "wt-feat"], work)
    git(["commit", "-qm", "squash wt-feat"], work)
    git(["push", "-q", "origin", "main"], work)
    const wtDir = join(root, "wt")
    git(["worktree", "add", "-q", wtDir, "wt-feat"], work)

    const ctx = shellCtx(work)

    // Allowed: squash-merged and rebase-merged local branches.
    expect(checkShell("git branch -D feat", ctx)).toBeNull()
    expect(checkShell("git branch -d -f feat", ctx)).toBeNull()
    expect(checkShell("git branch --delete --force feat", ctx)).toBeNull()
    expect(checkShell("git branch -D rebased", ctx)).toBeNull()
    expect(checkShell("git branch -D feat rebased", ctx)).toBeNull()

    // Denied: unmerged, changed patch, checked-out in worktree, mixed, dir change, remote flag, default branch, move+force.
    expect(checkShell("git branch -D unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D edited", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D wt-feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D main", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D feat unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git -C /x branch -D feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("cd /tmp && git branch -D feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D -r origin/feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D --remotes origin/feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -D -a feat", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git branch -M feat newname", ctx)?.ruleId).toBe("destructive-git")

    // Checked-out in current worktree is also denied even when merged.
    git(["checkout", "-q", "feat"], work)
    const ctxOnFeat = shellCtx(work)
    expect(checkShell("git branch -D feat", ctxOnFeat)?.ruleId).toBe("destructive-git")
  } finally {
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    rmSync(root, { recursive: true, force: true })
  }
})

test("remote push --delete allows squash-merged origin branch and denies unmerged", () => {
  const prevNoGh = process.env.HARNESS_NO_GH
  process.env.HARNESS_NO_GH = "1"
  const { root, work } = makeRepo("harness-squash-push-")
  try {
    // Two commits pushed to origin/feat, then squashed onto origin/main.
    git(["checkout", "-qb", "feat"], work)
    writeFileSync(join(work, "p1.txt"), "p1\n")
    git(["add", "."], work)
    git(["commit", "-qm", "p1"], work)
    writeFileSync(join(work, "p2.txt"), "p2\n")
    git(["add", "."], work)
    git(["commit", "-qm", "p2"], work)
    git(["push", "-q", "origin", "feat"], work)
    git(["checkout", "-q", "main"], work)
    git(["merge", "--squash", "-q", "feat"], work)
    git(["commit", "-qm", "squash feat"], work)
    git(["push", "-q", "origin", "main"], work)

    // Unmerged remote branch.
    git(["checkout", "-qb", "unmerged"], work)
    writeFileSync(join(work, "u.txt"), "u\n")
    git(["add", "."], work)
    git(["commit", "-qm", "unmerged"], work)
    git(["push", "-q", "origin", "unmerged"], work)
    git(["checkout", "-q", "main"], work)

    const ctx = shellCtx(work)
    expect(checkShell("git push origin --delete feat", ctx)).toBeNull()
    expect(checkShell("git push origin --delete unmerged", ctx)?.ruleId).toBe("destructive-git")
  } finally {
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    rmSync(root, { recursive: true, force: true })
  }
})

test("gh merged-PR headRefOid proves a branch cherry cannot prove", () => {
  const prevNoGh = process.env.HARNESS_NO_GH
  const prevPath = process.env.PATH
  const { root, work } = makeRepo("harness-squash-gh-")
  try {
    // Branch whose patch differs from main (e.g. conflict-resolved during squash merge on GitHub),
    // so neither ancestor nor cherry can prove it.
    git(["checkout", "-qb", "gh-merged"], work)
    writeFileSync(join(work, "g.txt"), "branch version\n")
    git(["add", "."], work)
    git(["commit", "-qm", "gh feature"], work)
    const tip = git(["rev-parse", "refs/heads/gh-merged"], work)
    git(["checkout", "-q", "main"], work)
    writeFileSync(join(work, "g.txt"), "resolved version\n")
    git(["add", "."], work)
    git(["commit", "-qm", "gh feature (#42)"], work)
    git(["push", "-q", "origin", "main"], work)

    const fakeBin = join(root, "bin")
    mkdirSync(fakeBin, { recursive: true })
    const ghPath = join(fakeBin, "gh")

    // Fake gh returning matching headRefOid.
    writeFileSync(ghPath, `#!/bin/sh\nprintf '[{"headRefOid":"%s"}]\\n' "${tip}"\n`)
    chmodSync(ghPath, 0o755)
    process.env.PATH = `${fakeBin}:${prevPath ?? ""}`
    delete process.env.HARNESS_NO_GH

    const ctx = shellCtx(work)
    expect(checkShell("git branch -D gh-merged", ctx)).toBeNull()

    // With HARNESS_NO_GH=1, gh proof is skipped -> denied.
    process.env.HARNESS_NO_GH = "1"
    expect(checkShell("git branch -D gh-merged", ctx)?.ruleId).toBe("destructive-git")
    delete process.env.HARNESS_NO_GH

    // Fake gh returning a different headRefOid -> denied.
    writeFileSync(ghPath, `#!/bin/sh\nprintf '[{"headRefOid":"0000000000000000000000000000000000000000"}]\\n'\n`)
    expect(checkShell("git branch -D gh-merged", ctx)?.ruleId).toBe("destructive-git")
  } finally {
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    rmSync(root, { recursive: true, force: true })
  }
})
