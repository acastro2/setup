// Dead-state sweep (Alex 2026-11-30): 352 sessions were marked live with 298 idle for 6 h, and 80 worktrees
// were open, most of them from sessions that had ended. The dashboard and the "open worktrees" view lied, and
// the stale rows fed the `land` bug (git spawned into a deleted worktree folder).
//
// One job does two things, every 30 min:
//   - a session with no journal row for 6 h is closed (`ended_at`), and a late hook reopens it;
//   - an orphan worktree (its session ended or gone) is removed only when the folder is clean and fully
//     pushed, or marked removed when the folder is already gone.
// It never deletes a branch, never touches a live session's worktree, and never throws: a failure is a journal
// row with the reason, and the next sweep tries again.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { append } from "../ledger/journal.ts"
import { preflightSubmoduleProof, spawnGit, tryForceRemoveSubmoduleWorktree, type Git } from "../worktree/lifecycle.ts"

export const IDLE_MS = 6 * 3600_000 // a session with no activity for this long is closed
const KEPT_ONCE_MS = 24 * 3600_000 // one `worktree.kept` row per worktree per day, not one per sweep

export interface SweepOpts {
  git?: Git
  dry?: boolean // classify and count only: no session is closed, no folder is removed, no journal row is written
  idleMs?: number
}

export interface Kept {
  path: string
  reason: string
}

export interface SweepResult {
  closed: string[] // sessions closed (or, dry, that would be)
  gone: string[] // worktree rows marked removed because the folder no longer exists
  removed: string[] // worktree folders actually removed (dry: that would be)
  kept: Kept[] // orphan worktrees left alone, with the reason
  dry: boolean
}

interface WtRow {
  id: string
  path: string
  branch: string | null
  repo: string | null
  session_id: string | null
  known_session: string | null // the session row exists (it may still be ended)
}

// A session is idle when it has no journal row after the cutoff. A session with no rows at all falls back to
// started_at, so a brand-new session is never closed. Never writes the journal for a live one.
export function closeIdleSessions(db: Database, now = Date.now(), idleMs = IDLE_MS, dry = false): string[] {
  const rows = db
    .query(
      `select s.id, coalesce(max(j.time), s.started_at) as last
         from sessions s left join journal j on j.session_id = s.id
        where s.ended_at is null
        group by s.id
       having coalesce(max(j.time), s.started_at) < ?`,
    )
    .all(now - idleMs) as { id: string; last: number }[]

  const closed: string[] = []
  for (const r of rows) {
    try {
      if (!dry) {
        db.query("update sessions set ended_at = ? where id = ? and ended_at is null").run(now, r.id)
        append(db, {
          session_id: r.id,
          event: "session.idle_closed",
          reason: "no activity for 6 h",
          data: { last_seen: r.last, idle_ms: idleMs },
          time: now,
        })
      }
      closed.push(r.id)
    } catch {
      // a locked ledger or a half-written row: skip it, the next sweep sees it again
    }
  }
  return closed
}

// Only orphan worktrees are candidates: the session is ended, or the row exists but the session does not.
// A worktree with no session at all is also an orphan.
export function sweepWorktrees(
  db: Database,
  now = Date.now(),
  o: SweepOpts = {},
): { gone: string[]; removed: string[]; kept: Kept[] } {
  const git = o.git ?? spawnGit
  const dry = o.dry ?? false
  const rows = db
    .query(
      `select w.id, w.path, w.branch, w.repo, w.session_id, s.id as known_session
         from worktrees w left join sessions s on s.id = w.session_id
        where w.removed_at is null and (w.session_id is null or s.id is null or s.ended_at is not null)`,
    )
    .all() as WtRow[]

  const gone: string[] = []
  const removed: string[] = []
  const kept: Kept[] = []
  const prune = new Set<string>() // repos whose folder is gone: one `git worktree prune` each, after the loop

  // A dangling session id would break the journal's foreign key, so the row is written with no session.
  const log = (w: WtRow, event: string, reason: string) =>
    append(db, {
      session_id: w.known_session ? w.session_id : null,
      event,
      reason,
      data: { worktree_id: w.id, path: w.path, branch: w.branch },
      time: now,
    })

  const keep = (w: WtRow, reason: string) => {
    kept.push({ path: w.path, reason })
    if (dry) return
    try {
      if (keptRecently(db, w.id, now)) return
      log(w, "worktree.kept", reason)
    } catch {
      // best effort
    }
  }

  const markRemoved = (w: WtRow, reason: "gone" | "clean") => {
    if (dry) return
    db.query("update worktrees set state = 'removed', removed_at = ? where id = ?").run(now, w.id)
    log(w, "worktree.swept", reason)
  }

  for (const w of rows) {
    try {
      if (!existsSync(w.path)) {
        gone.push(w.path)
        markRemoved(w, "gone")
        if (w.repo) prune.add(w.repo)
        continue
      }
      if (!w.repo) {
        keep(w, "no repo recorded")
        continue
      }
      const dirty = git(["status", "--porcelain"], w.path)
      if (!dirty.ok) {
        keep(w, `status failed: ${dirty.err}`)
        continue
      }
      if (dirty.out !== "") {
        keep(w, "uncommitted changes")
        continue
      }
      // `worktree remove` deletes ignored paths. A fully ignored directory is build output (node_modules, .venv,
      // .terraform, __pycache__); an ignored FILE can be a secret or local state (`.env`, `terraform.tfstate`), so
      // the folder is kept. This is FMEA row L's missing guard for `land`, applied here too.
      // shortcut: file vs directory, not a list of safe names, so a regenerable ignored file (`.coverage`) also
      // keeps its worktree. Upgrade to a name list only if too many folders are kept. The one false keep on
      // 2026-11-30 was `api/.coverage`.
      const ign = git(["status", "--porcelain", "--ignored"], w.path)
      if (!ign.ok) {
        keep(w, `ignored check failed: ${ign.err}`)
        continue
      }
      const secret = ign.out.split("\n").find((l) => l.startsWith("!! ") && !l.trimEnd().endsWith("/"))
      if (secret) {
        keep(w, `ignored file: ${secret.slice(3)}`)
        continue
      }
      // `@{u}` failure means no upstream: nothing to compare, so the commits may be unpushed. Keep it.
      const up = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], w.path)
      if (!up.ok || up.out === "") {
        keep(w, "no upstream")
        continue
      }
      const ahead = git(["rev-list", "--count", "@{u}..HEAD"], w.path)
      if (!ahead.ok) {
        keep(w, `rev-list failed: ${ahead.err}`)
        continue
      }
      if (Number(ahead.out) !== 0) {
        keep(w, `${Number(ahead.out)} unpushed commit(s)`)
        continue
      }
      const pre = preflightSubmoduleProof(w.repo, w.path, git, { db, worktreeId: w.id })
      if (pre.reason) {
        keep(w, pre.reason)
        continue
      }
      if (dry) {
        // Keep dry runs read-only and conservative: a submodule worktree is counted as would-remove only when
        // the shared proof passes and the fallback policy would allow the force live.
        if (pre.material) {
          const eligible = tryForceRemoveSubmoduleWorktree(
            db,
            {
              repo: w.repo,
              path: w.path,
              worktreeId: w.id,
              sessionId: w.known_session ? w.session_id : null,
              from: "sweep",
              pushedSha: undefined,
              now,
              dry: true,
            },
            git,
          )
          if (!eligible.ok) {
            keep(w, eligible.reason)
            continue
          }
        }
        removed.push(w.path)
        continue
      }
      const rm = git(["worktree", "remove", w.path], w.repo)
      if (!rm.ok) {
        const forced = tryForceRemoveSubmoduleWorktree(
          db,
          {
            repo: w.repo,
            path: w.path,
            worktreeId: w.id,
            sessionId: w.known_session ? w.session_id : null,
            from: "sweep",
            now,
          },
          git,
        )
        if (!forced.ok) {
          keep(w, forced.reason === "not_submodule" ? `remove failed: ${rm.err}` : forced.reason)
          continue
        }
      }
      markRemoved(w, "clean")
      removed.push(w.path)
    } catch (e) {
      keep(w, e instanceof Error ? e.message : String(e))
    }
  }

  for (const repo of prune) {
    if (dry || !existsSync(repo)) continue
    try {
      git(["worktree", "prune"], repo)
    } catch {
      // the repo may be gone too: nothing to prune
    }
  }
  return { gone, removed, kept }
}

function keptRecently(db: Database, worktreeId: string, now: number): boolean {
  return !!db
    .query(
      "select 1 as x from journal where event = 'worktree.kept' and time > ? and json_extract(data_json, '$.worktree_id') = ? limit 1",
    )
    .get(now - KEPT_ONCE_MS, worktreeId)
}

export function sweepTick(db: Database, now = Date.now(), o: SweepOpts = {}): SweepResult {
  const dry = o.dry ?? false
  const closed = closeIdleSessions(db, now, o.idleMs ?? IDLE_MS, dry)
  const { gone, removed, kept } = sweepWorktrees(db, now, { ...o, dry })
  if (!dry) {
    try {
      db.exec("PRAGMA analysis_limit = 1000; PRAGMA optimize;")
    } catch {
      // busy lock: try again on the next sweep
    }
  }
  return { closed, gone, removed, kept, dry }
}
