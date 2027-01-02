import type { Database } from "bun:sqlite"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { getMeta, setMeta } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { mode, seed } from "../ledger/registry.ts"
import { ulid } from "../ledger/ulid.ts"
import { writeLive } from "./handoff.ts"
import { hash, procInfo } from "../policies/processes.ts"
import { CLEANUP_AUTO_HOURLY_CAP, canonicalPath, countRecentAutoCleanups } from "./cleanup-auto.ts"
import {
  captureLinkedTarget,
  hasSubmoduleMaterial,
  proveWorktreeRemoval,
  sameLinkedTarget,
  type LinkedTarget,
  type ProofGit,
} from "./submodule-proof.ts"

export type Git = (
  args: string[],
  cwd: string,
  env?: Record<string, string>,
) => { ok: boolean; out: string; err: string }

// git is resolved once, from PATH plus the usual install dirs. A hook can run with a stripped PATH (Claude Code
// gives one), and a spawn into a cwd that a worktree removal deleted throws ENOENT posed as "posix_spawn 'git'".
// Both are values here, never exceptions: a live probe on 2026-11-30 saw 29 `land.failed` from the cwd case.
const GIT_PATH = "/usr/local/bin:/usr/bin:/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:/usr/local/git/bin"
const GIT_BIN = Bun.which("git") ?? Bun.which("git", { PATH: GIT_PATH }) ?? null
const noGit = () => `git not found: PATH=${process.env.PATH ?? "(unset)"}, also tried ${GIT_PATH}`

export const spawnGit: Git = (args, cwd, env) => {
  if (!existsSync(cwd)) return { ok: false, out: "", err: `cwd does not exist: ${cwd}` }
  if (!GIT_BIN) return { ok: false, out: "", err: noGit() }
  try {
    const r = Bun.spawnSync([GIT_BIN, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(env ?? {}) },
      stdout: "pipe",
      stderr: "pipe",
    })
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() }
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) }
  }
}

const home = () => process.env.HOME ?? homedir()
export const worktreesRoot = () => join(home(), ".worktrees")

const touch = (db: Database, session: string) => upsertSession(db, { id: session, tool: "unknown" })

// The repo is keyed by its main checkout: from a linked worktree, the common git dir sits in the main one.
function mainCheckout(git: Git, cwd: string): string {
  const r = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd)
  if (!r.ok || !r.out) throw new Error(`not a git repository: ${cwd}`)
  return basename(r.out) === ".git" ? dirname(r.out) : r.out
}

// The live file lives in .harness/. Excluding it keeps the worktree clean, so landing can remove it.
function ensureExclude(git: Git, main: string): void {
  const r = git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], main)
  if (!r.ok) return
  const file = r.out
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  if (text.split(/\r?\n/).some((l) => l.trim() === ".harness/")) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}.harness/\n`)
}

export function worktreeNew(
  db: Database,
  a: { session: string; repoCwd: string; name: string; workstreamId?: string },
  git: Git = spawnGit,
): { id: string; path: string; branch: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a.name) || a.name.includes("..") || a.name.endsWith(".lock")) {
    throw new Error(`bad worktree name "${a.name}": use letters, digits, ".", "_" and "-" only, no slash`)
  }
  const main = mainCheckout(git, a.repoCwd)
  const path = join(worktreesRoot(), basename(main), a.name)
  if (existsSync(path)) throw new Error(`worktree path already exists: ${path}`)
  if (a.workstreamId && !db.query("select 1 from workstreams where id = ?").get(a.workstreamId)) {
    throw new Error(`unknown workstream: ${a.workstreamId}`)
  }

  const base = git(["rev-parse", "--verify", "-q", "origin/HEAD"], main).ok ? "origin/HEAD" : "HEAD"
  mkdirSync(dirname(path), { recursive: true })
  const add = git(["worktree", "add", "--no-track", "-b", a.name, path, base], main)
  if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`)
  ensureExclude(git, main)

  const id = ulid()
  const now = Date.now()
  db.transaction(() => {
    touch(db, a.session)
    let wsId = a.workstreamId
    if (!wsId) {
      wsId = ulid()
      db.query(
        "insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values(?, ?, ?, ?, 'active', ?)",
      ).run(wsId, a.session, main, a.name, now)
    }
    db.query(
      "insert into worktrees(id, workstream_id, session_id, repo, path, branch, state, sync_state, created_at) values(?, ?, ?, ?, ?, ?, 'active', null, ?)",
    ).run(id, wsId, a.session, main, path, a.name, now)
    append(db, {
      session_id: a.session,
      event: "worktree.created",
      data: { id, path, branch: a.name, workstream_id: wsId, repo: main },
    })
  }).immediate()
  writeLive(db, main)
  return { id, path, branch: a.name }
}

// D37: a worktree made by hand under ~/.worktrees/ is recorded on its first write.
export function register(
  db: Database,
  a: { session: string; path: string },
  git: Git = spawnGit,
): { id: string; registered: boolean } {
  const path = resolve(a.path)
  if (!path.startsWith(worktreesRoot() + sep)) throw new Error(`not under ${worktreesRoot()}: ${path}`)
  const known = db.query("select id from worktrees where path = ?").get(path) as { id: string } | null
  if (known) return { id: known.id, registered: false }

  const br = git(["rev-parse", "--abbrev-ref", "HEAD"], path)
  if (!br.ok) throw new Error(`not a git worktree: ${path}`)
  const main = mainCheckout(git, path)
  ensureExclude(git, main)
  const id = ulid()
  db.transaction(() => {
    touch(db, a.session)
    db.query(
      "insert into worktrees(id, workstream_id, session_id, repo, path, branch, state, sync_state, created_at) values(?, null, ?, ?, ?, ?, 'active', null, ?)",
    ).run(id, a.session, main, path, br.out, Date.now())
    append(db, { session_id: a.session, event: "worktree.registered", data: { id, path, branch: br.out, repo: main } })
  }).immediate()
  writeLive(db, main)
  return { id, registered: true }
}

interface WorktreeRow {
  id: string
  workstream_id: string | null
  session_id: string | null
  repo: string
  path: string
  branch: string
  state: string
}

export function proofGitFor(git: Git): ProofGit {
  return (args, cwd, env) => {
    const r = git(args, cwd, {
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      ...(env ?? {}),
    })
    return { code: r.ok ? 0 : 1, stdout: r.out, stderr: r.err }
  }
}

function liveWorktreeOwner(db: Database, path: string): boolean {
  const rows = db
    .query(
      `select w.path from worktrees w join sessions s on s.id = w.session_id
        where w.removed_at is null and coalesce(w.state, '') != 'removed' and s.ended_at is null`,
    )
    .all() as { path: string }[]
  const target = canonicalPath(path)
  return rows.some((r) => canonicalPath(r.path) === target)
}

interface RegisteredRow {
  path: string
  repo: string | null
  branch: string | null
}

function registeredWorktree(
  db: Database,
  a: { repo: string; path: string; worktreeId?: string | null },
): RegisteredRow | null {
  const row = (
    a.worktreeId
      ? db.query("select path, repo, branch, removed_at from worktrees where id = ?").get(a.worktreeId)
      : db.query("select path, repo, branch, removed_at from worktrees where path = ?").get(a.path)
  ) as { path: string; repo: string | null; branch: string | null; removed_at: number | null } | null
  if (!row || row.removed_at !== null) return null
  if (canonicalPath(row.path) !== canonicalPath(a.path)) return null
  if (row.repo && canonicalPath(row.repo) !== canonicalPath(a.repo)) return null
  return { path: row.path, repo: row.repo, branch: row.branch }
}

function branchMatches(row: RegisteredRow, target: LinkedTarget): string | null {
  if (!row.branch || !target.branch || row.branch !== target.branch) return "branch_mismatch"
  return null
}

function sourceState(
  a: { from: "land" | "sweep"; path: string; pushedSha?: string },
  target: LinkedTarget,
  git: Git,
): string | null {
  const env = { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }
  if (a.from === "land") {
    const want = a.pushedSha?.toLowerCase()
    if (!want || target.head !== want) return "pushed_head_mismatch"
  } else {
    const up = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], a.path, env)
    if (!up.ok || !up.out) return "no_upstream"
    const ahead = git(["rev-list", "--count", "@{u}..HEAD"], a.path, env)
    if (!ahead.ok) return "upstream_failed"
    if (Number(ahead.out) !== 0) return "unpushed_commits"
  }
  return null
}

// Shared submodule fallback for land and sweep after ordinary `git worktree remove` fails.
// Read-only when dry: no fetch, no journal row, no removal.
export function tryForceRemoveSubmoduleWorktree(
  db: Database,
  a: {
    repo: string
    path: string
    worktreeId?: string | null
    sessionId: string | null
    from: "land" | "sweep"
    pushedSha?: string
    now?: number
    home?: string
    dry?: boolean
  },
  git: Git = spawnGit,
): { ok: true; proof: string } | { ok: false; reason: string } {
  const dry = a.dry ?? false
  const now = a.now ?? Date.now()
  const proofGit = proofGitFor(git)
  const meta = (): { ok: true; row: RegisteredRow } | { ok: false; reason: string } => {
    const m = mode(db, "cleanup-auto")
    if (m !== "enforce") return { ok: false, reason: `cleanup_auto_${m}` }
    if (countRecentAutoCleanups(db, now) >= CLEANUP_AUTO_HOURLY_CAP) return { ok: false, reason: "hourly_cap" }
    if (liveWorktreeOwner(db, a.path)) return { ok: false, reason: "live_owner" }
    const row = registeredWorktree(db, a)
    if (!row) return { ok: false, reason: "not_registered" }
    return { ok: true, row }
  }
  const firstMeta = meta()
  if (!firstMeta.ok) return firstMeta
  const first = captureLinkedTarget({ repo: a.repo, worktreePath: a.path, runGit: proofGit })
  if (!first.ok) return first
  const firstBranch = branchMatches(firstMeta.row, first.target)
  if (firstBranch) return { ok: false, reason: firstBranch }
  const firstState = sourceState(a, first.target, git)
  if (firstState) return { ok: false, reason: firstState }

  const proof = proveWorktreeRemoval({ repo: a.repo, worktreePath: a.path, runGit: proofGit, home: a.home })
  if (!proof.ok) return proof
  if (!dry && !proof.hadSubmodules) return { ok: false, reason: "not_submodule" }

  // Recheck policy, ownership, registered path/branch, linked identity/branch/head, and source state
  // after the full proof, before any force.
  const secondMeta = meta()
  if (!secondMeta.ok) return secondMeta
  const second = captureLinkedTarget({ repo: a.repo, worktreePath: a.path, runGit: proofGit })
  if (!second.ok) return second
  if (!sameLinkedTarget(first.target, second.target)) return { ok: false, reason: "target_changed" }
  const secondBranch = branchMatches(secondMeta.row, second.target)
  if (secondBranch) return { ok: false, reason: secondBranch }
  const secondState = sourceState(a, second.target, git)
  if (secondState) return { ok: false, reason: secondState }
  if (dry) return { ok: true, proof: proof.proof }

  const rm = git(["worktree", "remove", "--force", a.path], a.repo)
  if (!rm.ok) return { ok: false, reason: `force_remove_failed: ${rm.err || "git worktree remove --force failed"}` }

  const sid = a.sessionId && db.query("select 1 as x from sessions where id = ?").get(a.sessionId) ? a.sessionId : null
  seed(db)
  append(db, {
    session_id: sid,
    event: "cleanup.auto",
    outcome: "allow",
    rule_id: "cleanup-auto",
    data: { kind: "worktree_remove", repo: a.repo, target: a.path, proof: proof.proof, via: a.from },
    time: now,
  })
  return { ok: true, proof: proof.proof }
}

// Never let ordinary removal bypass the proof when module stores or submodule material exist.
export function preflightSubmoduleProof(
  repo: string,
  worktreePath: string,
  git: Git,
  a: { db?: Database; worktreeId?: string | null; pushedSha?: string } = {},
): { material: boolean; reason: string | null } {
  const proofGit = proofGitFor(git)
  const material = hasSubmoduleMaterial({ worktreePath, runGit: proofGit })
  const proof = proveWorktreeRemoval({ repo, worktreePath, runGit: proofGit })
  if (!proof.ok) return { material, reason: proof.reason }
  const target = captureLinkedTarget({ repo, worktreePath, runGit: proofGit })
  if (!target.ok) return { material, reason: target.reason }
  if (a.db) {
    if (liveWorktreeOwner(a.db, worktreePath)) return { material, reason: "live_owner" }
    const row = registeredWorktree(a.db, { repo, path: worktreePath, worktreeId: a.worktreeId })
    if (!row) return { material, reason: "not_registered" }
    const branchErr = branchMatches(row, target.target)
    if (branchErr) return { material, reason: branchErr }
  }
  if (a.pushedSha !== undefined) {
    const want = a.pushedSha.toLowerCase()
    if (!want || target.target.head !== want) return { material, reason: "pushed_head_mismatch" }
  }
  return { material, reason: null }
}

export function land(
  db: Database,
  a: { worktreeId: string; pushedSha: string },
  git: Git = spawnGit,
): { state: "removed" | "held"; ffSkipped?: string; branchKept?: string } {
  const w = db.query("select * from worktrees where id = ?").get(a.worktreeId) as WorktreeRow | null
  if (!w) throw new Error(`unknown worktree: ${a.worktreeId}`)
  const main = w.repo
  const log = (event: string, data: Record<string, unknown>) =>
    append(db, { session_id: w.session_id, event, data: { worktree_id: w.id, sha: a.pushedSha, ...data } })

  db.transaction(() => {
    db.query("update worktrees set state = 'landed' where id = ?").run(w.id)
    if (w.workstream_id) {
      // shortcut: a step has no worktree link in the schema, so the first open step of the workstream is the one that landed.
      const step = db
        .query(
          "select id from workstream_steps where workstream_id = ? and coalesce(state, '') != 'done' order by position, id limit 1",
        )
        .get(w.workstream_id) as { id: string } | null
      if (step)
        db.query("update workstream_steps set state = 'done', done_at = ? where id = ?").run(Date.now(), step.id)
      db.query("update workstreams set updated_at = ? where id = ?").run(Date.now(), w.workstream_id)
    }
    log("worktree.landed", { branch: w.branch })
  }).immediate()

  const ffSkipped = fastForwardMain(db, git, main, (reason) => log("landing.ff-skipped", { reason }))

  let state: "removed" | "held" = "held"
  let branchKept: string | undefined
  if (!existsSync(w.path)) {
    git(["worktree", "prune"], main)
    state = "removed"
  } else {
    const dirty = git(["status", "--porcelain"], w.path)
    if (!dirty.ok || dirty.out !== "") {
      log("landing.held", { reason: dirty.ok ? "worktree has uncommitted changes" : dirty.err })
    } else {
      const ign = git(["status", "--porcelain", "--ignored"], w.path)
      const secret = ign.ok
        ? ign.out.split("\n").find((l) => l.startsWith("!! ") && !l.trimEnd().endsWith("/"))
        : undefined
      if (!ign.ok || secret) {
        log("landing.held", { reason: ign.ok ? `worktree has ignored file: ${secret!.slice(3)}` : ign.err })
      } else {
        const pre = preflightSubmoduleProof(main, w.path, git, {
          db,
          worktreeId: w.id,
          pushedSha: a.pushedSha,
        })
        if (pre.reason) {
          log("landing.held", { reason: pre.reason })
        } else {
          const rm = git(["worktree", "remove", w.path], main)
          let removed = rm.ok
          if (!removed) {
            const forced = tryForceRemoveSubmoduleWorktree(
              db,
              {
                repo: main,
                path: w.path,
                worktreeId: w.id,
                sessionId: w.session_id,
                from: "land",
                pushedSha: a.pushedSha,
              },
              git,
            )
            if (forced.ok) removed = true
            else
              log("landing.held", {
                reason:
                  forced.reason === "not_submodule" ? rm.err : `${rm.err}; submodule force skipped: ${forced.reason}`,
              })
          }
          if (removed) {
            state = "removed"
            const del = git(["branch", "-d", w.branch], main)
            if (!del.ok) {
              branchKept = del.err
              log("landing.branch-kept", { branch: w.branch, reason: del.err })
            }
          }
        }
      }
    }
  }
  db.query("update worktrees set state = ?, removed_at = ? where id = ?").run(
    state,
    state === "removed" ? Date.now() : null,
    w.id,
  )
  log(state === "removed" ? "worktree.removed" : "worktree.held", { path: w.path })
  writeLive(db, main)
  return { state, ...(ffSkipped ? { ffSkipped } : {}), ...(branchKept ? { branchKept } : {}) }
}

const LAND_FETCH_MS = 10 * 60_000

// D26: the harness, not the agent, moves local main. Returns the skip reason, or undefined when it moved.
function fastForwardMain(db: Database, git: Git, main: string, skip: (reason: string) => unknown): string | undefined {
  const bail = (reason: string) => (skip(reason), reason)
  const dirty = git(["status", "--porcelain"], main)
  if (!dirty.ok) return bail(`status failed: ${dirty.err}`)
  if (dirty.out !== "") return bail("main checkout has uncommitted changes")

  const head = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], main)
  if (!head.ok) return bail("origin/HEAD is not set")
  const cur = git(["symbolic-ref", "--short", "HEAD"], main)
  if (!cur.ok || `origin/${cur.out}` !== head.out)
    return bail(`main checkout is not on ${head.out.replace("origin/", "")}`)

  const now = Date.now()
  const fetchKey = `land_fetch:${main}`
  if (now - Number(getMeta(db, fetchKey) ?? 0) >= LAND_FETCH_MS) {
    const fetch = git(["fetch", "-q", "origin"], main)
    if (!fetch.ok) return bail(`fetch failed: ${fetch.err}`)
    setMeta(db, fetchKey, String(now))
  }
  const ff = git(["merge", "--ff-only", head.out], main)
  return ff.ok ? undefined : bail(`ff-only merge failed: ${ff.err}`)
}

export interface WorkstreamUpdate {
  session: string
  workstreamId?: string
  title?: string
  objective?: string
  nonGoals?: string
  state?: string
  steps?: { add?: string[]; done?: string[]; reorder?: string[] }
}

export const OBJECTIVE_MAX = 200

function cleanObjective(o: string | undefined): string | undefined {
  if (o === undefined) return undefined
  const t = o.trim().replace(/\s+/g, " ")
  if (!t) throw new Error("objective must not be empty")
  if (t.length > OBJECTIVE_MAX) throw new Error(`objective is ${t.length} chars; the limit is ${OBJECTIVE_MAX}`)
  return t
}

export function workstreamUpdate(db: Database, a: WorkstreamUpdate) {
  const objective = cleanObjective(a.objective)
  const nonGoals = a.nonGoals === undefined ? undefined : a.nonGoals.trim() || null
  const id = db
    .transaction(() => {
      touch(db, a.session)
      const now = Date.now()
      let ws = a.workstreamId
      if (ws) {
        const row = db.query("select owner_session_id from workstreams where id = ?").get(ws) as {
          owner_session_id: string | null
        } | null
        if (!row) throw new Error(`unknown workstream: ${ws}`)
        if (row.owner_session_id !== a.session)
          throw new Error(`workstream ${ws} belongs to session ${row.owner_session_id}, not ${a.session}`)
      } else {
        const mine = db
          .query(
            "select id from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
          )
          .get(a.session) as { id: string } | null
        if (mine) ws = mine.id
        else {
          const repo = (db
            .query(
              "select repo from worktrees where session_id = ? and repo is not null order by created_at desc limit 1",
            )
            .get(a.session) ?? db.query("select repo from sessions where id = ?").get(a.session)) as {
            repo: string | null
          } | null
          ws = ulid()
          db.query(
            "insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values(?, ?, ?, ?, 'active', ?)",
          ).run(ws, a.session, repo?.repo ?? null, a.title ?? "untitled", now)
        }
      }
      if (a.title !== undefined) db.query("update workstreams set title = ? where id = ?").run(a.title, ws)
      if (objective !== undefined) db.query("update workstreams set objective = ? where id = ?").run(objective, ws)
      if (nonGoals !== undefined) db.query("update workstreams set non_goals = ? where id = ?").run(nonGoals, ws)
      if (a.state !== undefined) db.query("update workstreams set state = ? where id = ?").run(a.state, ws)

      const own = new Set(
        (db.query("select id from workstream_steps where workstream_id = ?").all(ws) as { id: string }[]).map(
          (r) => r.id,
        ),
      )
      const check = (ids: string[]) => {
        for (const s of ids) if (!own.has(s)) throw new Error(`step ${s} is not in workstream ${ws}`)
      }
      for (const text of a.steps?.add ?? []) {
        const next = (
          db
            .query("select coalesce(max(position), 0) + 1 as p from workstream_steps where workstream_id = ?")
            .get(ws) as { p: number }
        ).p
        const sid = ulid()
        db.query(
          "insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, ?, ?, 'todo')",
        ).run(sid, ws, next, text)
        own.add(sid)
      }
      check(a.steps?.done ?? [])
      for (const s of a.steps?.done ?? [])
        db.query("update workstream_steps set state = 'done', done_at = ? where id = ?").run(now, s)
      if (a.steps?.reorder) {
        check(a.steps.reorder)
        const rest = (
          db.query("select id from workstream_steps where workstream_id = ? order by position, id").all(ws) as {
            id: string
          }[]
        )
          .map((r) => r.id)
          .filter((s) => !a.steps!.reorder!.includes(s))
        ;[...new Set(a.steps.reorder), ...rest].forEach((s, i) =>
          db.query("update workstream_steps set position = ? where id = ?").run(i + 1, s),
        )
      }
      db.query("update workstreams set updated_at = ? where id = ?").run(now, ws)
      append(db, {
        session_id: a.session,
        event: "workstream.updated",
        data: { workstream_id: ws, title: a.title, objective, nonGoals, state: a.state, steps: a.steps },
      })
      return ws!
    })
    .immediate()

  const row = db.query("select id, title, objective, non_goals, state, repo from workstreams where id = ?").get(id) as {
    id: string
    title: string | null
    objective: string | null
    non_goals: string | null
    state: string | null
    repo: string | null
  }
  if (row.repo) writeLive(db, row.repo)
  const steps = db
    .query("select id, position, text, state from workstream_steps where workstream_id = ? order by position, id")
    .all(id)
  return { id: row.id, title: row.title, objective: row.objective, nonGoals: row.non_goals, state: row.state, steps }
}

export function closeSessionWorkstreams(db: Database, session: string): string[] {
  const { ids, repos } = db
    .transaction(() => {
      const rows = db
        .query(
          "select id, repo from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at, id",
        )
        .all(session) as { id: string; repo: string | null }[]
      if (!rows.length) return { ids: [] as string[], repos: new Set<string>() }
      touch(db, session)
      const now = Date.now()
      const repos = new Set<string>()
      for (const r of rows) {
        db.query("update workstreams set state = 'done', updated_at = ? where id = ?").run(now, r.id)
        db.query(
          "update workstream_steps set state = 'done', done_at = ? where workstream_id = ? and (state is null or state not in ('done', 'completed'))",
        ).run(now, r.id)
        append(db, { session_id: session, event: "workstream.updated", data: { workstream_id: r.id, state: "done" } })
        if (r.repo) repos.add(r.repo)
      }
      return { ids: rows.map((r) => r.id), repos }
    })
    .immediate()
  for (const repo of repos) writeLive(db, repo)
  return ids
}

export function keepProcess(
  db: Database,
  a: { session: string; pid: number; command?: string; port?: number; keep: boolean },
): { id: number; keep: boolean } {
  // The core kills registered pids at session.end, so pid 0, 1 and negatives must never get in.
  if (!Number.isInteger(a.pid) || a.pid <= 1) throw new Error(`bad pid: ${a.pid}`)
  return db
    .transaction(() => {
      touch(db, a.session)
      const keep = a.keep ? 1 : 0
      const row = db
        .query(
          "select id from processes where session_id = ? and pid = ? and ended_at is null order by id desc limit 1",
        )
        .get(a.session, a.pid) as {
        id: number
      } | null
      let id: number
      if (row) {
        id = row.id
        db.query(
          "update processes set keep = ?, command = coalesce(?, command), port = coalesce(?, port) where id = ?",
        ).run(keep, a.command ?? null, a.port ?? null, id)
      } else {
        // Record the live identity, so session.end and the janitor check pid reuse strictly (FMEA K1), not by a loose command match.
        const cur = procInfo(a.pid)
        id = Number(
          db
            .query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, ?, ?, ?)")
            .run(
              a.session,
              a.pid,
              a.command ?? cur?.cmd.slice(0, 300) ?? null,
              a.port ?? null,
              keep,
              cur?.startMs ?? Date.now(),
            ).lastInsertRowid,
        )
        if (cur)
          append(db, {
            session_id: a.session,
            event: "process.registered",
            data: { pid: a.pid, port: a.port ?? null, cmdHash: hash(cur.cmd), startMs: cur.startMs },
          })
      }
      append(db, {
        session_id: a.session,
        event: "process.keep",
        data: { pid: a.pid, keep: a.keep, command: a.command, port: a.port },
      })
      return { id, keep: a.keep }
    })
    .immediate()
}
