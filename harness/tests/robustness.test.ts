// Three live failures on 2026-11-30, one test each: a git spawn into a deleted cwd (29 `land.failed`), a worker
// base that the repo no longer has (`worker.verified` red), and a `.harness` file the process cannot write
// (5 `core.error` EACCES). Each must become a value, never an exception out of the hook.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { verify } from "../src/proof/verify.ts"
import { writeLive } from "../src/worktree/handoff.ts"
import { spawnGit } from "../src/worktree/lifecycle.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-robust-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const g = (cwd: string, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function repo(): string {
  const r = join(dir, "repo")
  mkdirSync(r, { recursive: true })
  g(r, "init", "-q", "-b", "main")
  g(r, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c")
  return r
}

test("spawnGit returns a reason instead of throwing, and does not depend on PATH", () => {
  // A worktree removed while its session is alive: the spawn used to throw, and landed as `land.failed`.
  const r = spawnGit(["status"], join(dir, "deleted-worktree"))
  expect(r.ok).toBe(false)
  expect(r.err).toContain("cwd does not exist")

  // A child process with a PATH that has no git must still run the resolved binary (the hook can get one).
  const top = repo()
  const code = `import {spawnGit} from ${JSON.stringify(join(import.meta.dir, "../src/worktree/lifecycle.ts"))}
    const r = spawnGit(["rev-parse", "--is-inside-work-tree"], ${JSON.stringify(top)}); console.log(r.ok, r.out, r.err)`
  const p = Bun.spawnSync([process.execPath, "-e", code], {
    env: { PATH: "/nonexistent", HOME: process.env.HOME ?? "/tmp" },
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(p.stdout.toString().trim()).toBe("true true")
})

test("verify with a base the repo no longer has is green and names the gap, not red", async () => {
  const r = repo()
  const b = await verify(db, {
    session: "s1",
    cwd: r,
    commands: ["test -e .git"],
    baseSha: "0123456789abcdef0123456789abcdef01234567",
    testGlobs: ["*.test.ts"],
  })
  expect(b.verdict).toBe("green")
  expect(b.knownGaps ?? "").toContain("is not in this repo")
})

test("writeLive skips a worktree it cannot write, journals it once and keeps the others", () => {
  const good = join(dir, "good")
  const bad = join(dir, "bad")
  mkdirSync(good, { recursive: true })
  mkdirSync(bad, { recursive: true })
  writeFileSync(join(bad, ".harness"), "not a directory") // mkdir/…/HANDOFF.live.md now fails with ENOTDIR
  for (const [i, p] of [good, bad].entries())
    db.query(
      "insert into worktrees(id, workstream_id, session_id, repo, path, branch, state, sync_state, created_at) values(?, null, null, ?, ?, ?, 'active', null, ?)",
    ).run(`w${i}`, dir, p, `b${i}`, i)

  expect(writeLive(db, dir)).toEqual([join(good, ".harness/HANDOFF.live.md")])
  writeLive(db, dir) // a second turn must not add a second row
  const rows = db.query("select reason from journal where event = 'live.write_failed'").all() as { reason: string }[]
  expect(rows.length).toBe(1)
  expect(rows[0]!.reason).toContain(join(bad, ".harness/HANDOFF.live.md"))
})
