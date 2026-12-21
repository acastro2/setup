// Dead-state sweep: an idle session is closed and a late hook reopens it; an orphan worktree is removed only
// when it is clean and fully pushed. The git fixtures are real repositories in a temp dir, so `worktree remove`
// and `@{u}` are the real ones, not fakes.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore } from "../src/core.ts"
import { closeIdleSessions, sweepTick } from "../src/jobs/sweep.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { ulid } from "../src/ledger/ulid.ts"
import { spawnGit } from "../src/worktree/lifecycle.ts"

const HOUR = 3600_000
let dir: string
let db: Database
let root: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-sweep-db-"))
  root = mkdtempSync(join(tmpdir(), "harness-sweep-git-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})

const git = (args: string[], cwd: string) => {
  const r = spawnGit(args, cwd)
  if (!r.ok) throw new Error(`${args.join(" ")}: ${r.err}`)
  return r.out
}

// A real repo with a bare origin, so a worktree branch can have an upstream.
function repo(): string {
  const origin = join(root, "origin.git")
  const main = join(root, "main")
  git(["init", "--bare", "-q", origin], root)
  git(["clone", "-q", origin, main], root)
  writeFileSync(join(main, "a.txt"), "a\n")
  writeFileSync(join(main, ".gitignore"), ".env\n") // so a `.env` is ignored, not merely untracked
  git(["add", "."], main)
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], main)
  git(["push", "-q", "-u", "origin", "HEAD"], main)
  return main
}

function worktree(main: string, name: string): string {
  const path = join(root, name)
  git(["worktree", "add", "-q", "-b", name, path], main)
  git(["push", "-q", "-u", "origin", name], path)
  return path
}

function session(id: string, opts: { ended?: boolean; ageMs?: number } = {}): void {
  upsertSession(db, { id, tool: "claude", cwd: "/tmp" })
  if (opts.ageMs) db.query("update sessions set started_at = ? where id = ?").run(Date.now() - opts.ageMs, id)
  if (opts.ended) db.query("update sessions set ended_at = ? where id = ?").run(Date.now(), id)
}

// A recorded worktree row, as `register` would write it.
function row(sessionId: string | null, main: string, path: string): string {
  const id = ulid()
  db.query(
    "insert into worktrees(id, session_id, repo, path, branch, state, created_at) values(?, ?, ?, ?, 'b', 'active', ?)",
  ).run(id, sessionId, main, path, Date.now())
  return id
}

const ended = (id: string) => !!(db.query("select ended_at from sessions where id = ?").get(id) as { ended_at: number | null }).ended_at
const removedAt = (id: string) =>
  (db.query("select removed_at from worktrees where id = ?").get(id) as { removed_at: number | null }).removed_at
const count = (sql: string, ...a: (string | number)[]) => (db.query(sql).get(...a) as { n: number }).n

test("a hook after the sweep reopens the session, and its worktree is never swept", () => {
  const main = repo()
  const path = worktree(main, "late")
  session("late", { ageMs: 7 * HOUR })
  const id = row("late", main, path)
  expect(closeIdleSessions(db, Date.now())).toEqual(["late"])

  upsertSession(db, { id: "late", tool: "claude", cwd: "/tmp" })
  expect(ended("late")).toBe(false)

  const r = sweepTick(db, Date.now())
  expect(r.removed).toEqual([])
  expect(existsSync(path)).toBe(true)
  expect(removedAt(id)).toBeNull()
})

test("a clean orphan worktree with nothing unpushed is removed, and its row is marked", () => {
  const main = repo()
  const path = worktree(main, "clean")
  session("done", { ended: true })
  const id = row("done", main, path)

  const r = sweepTick(db, Date.now())
  expect(r.removed).toEqual([path])
  expect(existsSync(path)).toBe(false)
  expect(removedAt(id)).not.toBeNull()
  expect(
    db.query("select reason from journal where event = 'worktree.swept' and json_extract(data_json, '$.worktree_id') = ?").get(id),
  ).toEqual({ reason: "clean" })
})

test("an orphan worktree that is dirty, unpushed or holds an ignored file is kept, with one row a day", () => {
  const main = repo()
  const dirty = worktree(main, "dirty")
  const ahead = worktree(main, "ahead")
  const secrets = worktree(main, "secrets")
  writeFileSync(join(dirty, "b.txt"), "b\n")
  writeFileSync(join(ahead, "c.txt"), "c\n")
  writeFileSync(join(secrets, ".env"), "TOKEN=1\n") // ignored by git, deleted by `worktree remove`
  git(["add", "."], ahead)
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "two"], ahead)
  session("orphan", { ended: true })
  row("orphan", main, dirty)
  row("orphan", main, ahead)
  row("orphan", main, secrets)

  const r = sweepTick(db, Date.now())
  expect(r.removed).toEqual([])
  expect(r.kept.map((k) => k.reason).sort()).toEqual(["1 unpushed commit(s)", "ignored file: .env", "uncommitted changes"])
  expect(existsSync(dirty) && existsSync(ahead) && existsSync(join(secrets, ".env"))).toBe(true)

  sweepTick(db, Date.now() + 60_000) // the next sweep must not repeat the rows
  expect(count("select count(*) n from journal where event = 'worktree.kept'")).toBe(3)
})
