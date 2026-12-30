// A commit of the tree a verifier will judge, keeping uncommitted and untracked non-ignored files in a ref
// under refs/harness/verified/. Built in a temporary index and bounded by a timeout so a spawn never stalls.
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TIMEOUT_MS = 5000
const GIT_PATH = "/usr/local/bin:/usr/bin:/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:/usr/local/git/bin"
const GIT_BIN = Bun.which("git") ?? Bun.which("git", { PATH: GIT_PATH }) ?? null
const HEX = /^[0-9a-f]{40,64}$/i

export interface VerifiedSnapshot {
  worktree: string
  head: string
  snapshot: string
}

export function snapshotForVerify(dir: string, timeoutMs = TIMEOUT_MS): VerifiedSnapshot | null {
  if (!dir || !existsSync(dir) || !GIT_BIN) return null
  let worktree: string
  try {
    worktree = realpathSync(dir)
  } catch {
    return null
  }
  const deadline = Date.now() + timeoutMs
  const tmp = mkdtempSync(join(tmpdir(), "harness-verify-snap-"))
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(tmp, "index"),
    GIT_AUTHOR_NAME: "harness",
    GIT_AUTHOR_EMAIL: "harness@localhost",
    GIT_COMMITTER_NAME: "harness",
    GIT_COMMITTER_EMAIL: "harness@localhost",
    GIT_TERMINAL_PROMPT: "0",
  }
  let cwd = worktree
  const run = (args: string[]): string | null => {
    const left = deadline - Date.now()
    if (left <= 0) return null
    try {
      const r = Bun.spawnSync([GIT_BIN!, ...args], { cwd, env, stdout: "pipe", stderr: "pipe", timeout: left })
      if (r.exitCode !== 0) return null
      return r.stdout.toString().trim()
    } catch {
      return null
    }
  }
  try {
    if (run(["rev-parse", "--is-inside-work-tree"]) !== "true") return null
    const top = run(["rev-parse", "--show-toplevel"])
    if (!top) return null
    cwd = top
    const head = run(["rev-parse", "HEAD"])
    if (!head || !HEX.test(head)) return null
    if (run(["read-tree", "HEAD"]) === null) return null
    if (run(["add", "-A"]) === null) return null
    const tree = run(["write-tree"])
    if (!tree || !HEX.test(tree)) return null
    const snapshot = run(["commit-tree", tree, "-p", head, "-m", "harness verified snapshot"])
    if (!snapshot || !HEX.test(snapshot)) return null
    if (run(["update-ref", `refs/harness/verified/${snapshot}`, snapshot]) === null) return null
    return { worktree, head, snapshot }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
