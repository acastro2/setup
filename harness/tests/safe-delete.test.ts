// Safe remote branch delete: real repo with a bare origin through checkShell + shellCtx.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { shellCtx } from "../src/shell/ctx"
import { checkShell } from "../src/shell/rules"

function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}

test("remote branch delete allows only merged non-default branches", () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const root = mkdtempSync(join("/tmp/opencode", "harness-safe-delete-"))
  try {
    const origin = join(root, "origin.git")
    const work = join(root, "work")
    git(["init", "--bare", "-q", "-b", "main", origin], root)
    git(["clone", "-q", origin, work], root)
    git(["config", "user.name", "t"], work)
    git(["config", "user.email", "t@t"], work)

    writeFileSync(join(work, "a.txt"), "base\n")
    git(["add", "."], work)
    git(["commit", "-qm", "base"], work)
    git(["push", "-q", "-u", "origin", "main"], work)
    git(["remote", "set-head", "origin", "-a"], work)

    // Merged branch (and a second merged branch for multi-branch delete).
    git(["checkout", "-qb", "merged"], work)
    writeFileSync(join(work, "m.txt"), "merged\n")
    git(["add", "."], work)
    git(["commit", "-qm", "merged"], work)
    git(["push", "-q", "origin", "merged"], work)
    git(["checkout", "-q", "main"], work)
    git(["merge", "-q", "--no-ff", "merged", "-m", "merge merged"], work)
    git(["push", "-q", "origin", "main"], work)

    git(["branch", "merged2", "main"], work)
    git(["push", "-q", "origin", "merged2"], work)

    // Unmerged branch.
    git(["checkout", "-qb", "unmerged"], work)
    writeFileSync(join(work, "u.txt"), "unmerged\n")
    git(["add", "."], work)
    git(["commit", "-qm", "unmerged"], work)
    git(["push", "-q", "origin", "unmerged"], work)
    git(["checkout", "-q", "main"], work)

    const ctx = shellCtx(work)

    // Merged branch deletes allowed across spellings.
    expect(checkShell("git push origin --delete merged", ctx)).toBeNull()
    expect(checkShell("git push origin -d merged", ctx)).toBeNull()
    expect(checkShell("git push origin :merged", ctx)).toBeNull()
    expect(checkShell("git push origin --delete merged merged2", ctx)).toBeNull()

    // Unmerged, mixed, missing, force, and default branch deletes denied.
    expect(checkShell("git push origin --delete unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin :unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin --delete merged unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin --delete main", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin :main", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin --delete HEAD", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin --delete nonexistent", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push -f origin --delete merged", ctx)?.ruleId).toBe("destructive-git")

    // Fallback when refs/remotes/origin/HEAD is absent: origin/main still resolves, main stays denied.
    git(["symbolic-ref", "-d", "refs/remotes/origin/HEAD"], work)
    expect(checkShell("git push origin --delete merged", ctx)).toBeNull()
    expect(checkShell("git push origin --delete unmerged", ctx)?.ruleId).toBe("destructive-git")
    expect(checkShell("git push origin --delete main", ctx)?.ruleId).toBe("destructive-git")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
