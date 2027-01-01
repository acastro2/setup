import type { Database } from "bun:sqlite"
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { join, sep } from "node:path"
import { append } from "../ledger/journal.ts"

// A repo's committed handoff file, root HANDOFF.md first, then docs/HANDOFF.md. Reads no contents.
// A symlink that resolves outside the checkout does not count.
export function repoHandoffFile(repo: string): "HANDOFF.md" | "docs/HANDOFF.md" | null {
  let root: string
  try {
    root = realpathSync(repo)
  } catch {
    return null
  }
  for (const rel of ["HANDOFF.md", "docs/HANDOFF.md"] as const) {
    const file = join(root, rel)
    try {
      if (!statSync(file).isFile()) continue
      const real = realpathSync(file)
      if (real !== root && !real.startsWith(root + sep)) continue
      return rel
    } catch {
      // absent, unreadable, or broken link: try the next candidate
    }
  }
  return null
}

interface WorkstreamRow {
  id: string
  owner_session_id: string | null
  title: string | null
  objective: string | null
  non_goals: string | null
  state: string | null
  updated_at: number | null
}

// The live view of one repo: every workstream that is not done (D23, D38).
// `repo` is the main checkout path, the same value the worktrees table keeps.
export function renderLive(db: Database, repo: string): string {
  const streams = db
    .query(
      "select id, owner_session_id, title, objective, non_goals, state, updated_at from workstreams where repo = ? and coalesce(state, '') != 'done' order by updated_at, id",
    )
    .all(repo) as WorkstreamRow[]

  const out = [
    `# Live handoff: ${repo}`,
    "",
    "Rendered by the harness. Read only. Change your entry with the `workstream_update` tool.",
    "",
  ]
  if (streams.length === 0) out.push("No live workstreams.")

  for (const w of streams) {
    out.push(`## ${w.title ?? "untitled"} (${w.id})`)
    if (w.objective) out.push(`- Objective: ${w.objective}`)
    if (w.non_goals) out.push(`- Non-goals: ${w.non_goals}`)
    out.push(`- Owner: ${w.owner_session_id ?? "none"}`)
    out.push(`- State: ${w.state ?? "unknown"}`)
    if (w.updated_at) out.push(`- Updated: ${new Date(w.updated_at).toISOString()}`)

    const trees = db
      .query(
        "select path, branch, state, sync_state from worktrees where workstream_id = ? and state != 'removed' order by created_at, id",
      )
      .all(w.id) as { path: string; branch: string; state: string; sync_state: string | null }[]
    out.push("- Worktrees:")
    if (trees.length === 0) out.push("  - none")
    for (const t of trees)
      out.push(`  - \`${t.path}\` on \`${t.branch}\` (${t.state}${t.sync_state ? `, ${t.sync_state}` : ""})`)

    const steps = db
      .query("select id, text, state from workstream_steps where workstream_id = ? order by position, id")
      .all(w.id) as { id: string; text: string; state: string | null }[]
    out.push("- Next steps:")
    if (steps.length === 0) out.push("  - none")
    for (const s of steps) out.push(`  - [${s.state === "done" ? "x" : " "}] ${s.text} (${s.id})`)

    const procs = w.owner_session_id
      ? (db
          .query("select pid, command, port, keep from processes where session_id = ? and ended_at is null order by id")
          .all(w.owner_session_id) as {
          pid: number
          command: string | null
          port: number | null
          keep: number | null
        }[])
      : []
    out.push("- Running processes:")
    if (procs.length === 0) out.push("  - none")
    for (const p of procs) {
      const extra = [p.port ? `port ${p.port}` : "", p.keep ? "kept" : ""].filter(Boolean).join(", ")
      out.push(`  - pid ${p.pid}: ${p.command ?? "unknown"}${extra ? ` (${extra})` : ""}`)
    }
    out.push("")
  }
  return out.join("\n").trimEnd() + "\n"
}

// One journal row per unwritable file per process: it repeats on every turn, and a hook must not flood the ledger.
const liveFailures = new Set<string>()

// Git and the caller can spell the same repo differently on macOS. Only an active
// tree identifies a destination. A past workstream must not hide its live alias.
function registeredRepoKey(db: Database, repo: string): string {
  const active = db.query("select 1 from worktrees where repo = ? and state = 'active' limit 1")
  if (active.get(repo)) return repo
  try {
    const real = realpathSync(repo)
    if (real !== repo && active.get(real)) return real
    if (real.startsWith("/private/")) {
      const alias = real.slice("/private".length)
      if (active.get(alias) && realpathSync(alias) === real) return alias
    }
  } catch {
    // The checkout may have disappeared between registration and this refresh.
  }
  return repo
}

// Writes the rendering into every active worktree of the repo. The file is read only (0444),
// so an agent edits the ledger through the tool, not the file.
// A worktree of another user, a root-owned folder or a tree removed mid-loop makes the write fail (EACCES, ENOTDIR).
// That is not a reason to fail the call: skip it, journal it once, and keep the other trees.
export function writeLive(db: Database, repo: string): string[] {
  const key = registeredRepoKey(db, repo)
  const text = renderLive(db, key)
  const trees = db.query("select path from worktrees where repo = ? and state = 'active'").all(key) as {
    path: string
  }[]
  const written: string[] = []
  for (const t of trees) {
    if (!existsSync(t.path)) continue
    const dir = join(t.path, ".harness")
    const file = join(dir, "HANDOFF.live.md")
    let tmp: string | null = null
    try {
      const realRoot = realpathSync(t.path)
      try {
        if (lstatSync(dir).isSymbolicLink()) throw new Error(`refusing to follow symlink directory: ${dir}`)
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err
      }
      mkdirSync(dir, { recursive: true })
      const dirSt = lstatSync(dir)
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error(`not a real directory: ${dir}`)
      if (realpathSync(dir) !== join(realRoot, ".harness")) throw new Error(`directory escapes worktree: ${dir}`)
      try {
        if (lstatSync(file).isSymbolicLink()) throw new Error(`refusing to follow symlink: ${file}`)
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err
      }
      tmp = join(dir, `.HANDOFF.live.md.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`)
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444)
      try {
        writeSync(fd, text)
        fchmodSync(fd, 0o444)
      } finally {
        closeSync(fd)
      }
      try {
        if (lstatSync(file).isSymbolicLink()) throw new Error(`refusing to follow symlink: ${file}`)
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err
      }
      renameSync(tmp, file)
      tmp = null
      written.push(file)
    } catch (e) {
      if (tmp) {
        try {
          unlinkSync(tmp)
        } catch {}
      }
      if (liveFailures.has(file)) continue
      liveFailures.add(file)
      try {
        append(db, {
          session_id: null,
          event: "live.write_failed",
          reason: `${file}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500),
          data: { path: file },
        })
      } catch {
        // the journal itself is down: nothing left to record this with
      }
    }
  }
  return written
}
