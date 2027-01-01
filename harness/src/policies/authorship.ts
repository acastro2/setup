// Commit authorship tracking: records session/model/agent metadata for each successful `git commit`
// in the ledger journal (`commit.created`) and as a compact JSON commit note under `refs/notes/harness`.
// Own format on purpose: the git-ai standard owns `refs/notes/ai` with a line-level format; never write there.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { append } from "../ledger/journal.ts"
import { cdDir, parse } from "../shell/parse.ts"
import { toolKind } from "../turn.ts"
import type { HarnessEvent } from "../types.ts"
import type { Git } from "../worktree/lifecycle.ts"
import { parentSessionOf } from "./root.ts"
import { q1, type Env } from "./util.ts"

export const NOTES_REF = "harness"
const HEX40 = /^[0-9a-f]{40}$/i
const MAX_GIT_CHECKS = 200
const DAY = 86_400_000
const GIT_TIMEOUT_MS = 2000
const GIT_PATH = "/usr/local/bin:/usr/bin:/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:/usr/local/git/bin"
const GIT_BIN = Bun.which("git") ?? Bun.which("git", { PATH: GIT_PATH }) ?? null

// Bounded git spawn so a hung git process cannot block tool.before or tool.after.
const spawnGitTimeout: Git = (args, cwd) => {
  if (!existsSync(cwd)) return { ok: false, out: "", err: `cwd does not exist: ${cwd}` }
  if (!GIT_BIN) return { ok: false, out: "", err: `git not found: PATH=${process.env.PATH ?? "(unset)"}` }
  try {
    const r = Bun.spawnSync([GIT_BIN, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    })
    const err = r.stderr.toString().trim()
    if (r.exitCode === 0) return { ok: true, out: r.stdout.toString().trim(), err }
    return {
      ok: false,
      out: r.stdout.toString().trim(),
      err: err || (r.signalCode ? `git killed by ${r.signalCode} (timeout ${GIT_TIMEOUT_MS}ms)` : ""),
    }
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) }
  }
}

const COMMIT_VALUE_FLAGS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--fixup",
  "--squash",
  "--author",
  "--date",
  "-t",
  "--template",
  "--trailer",
  "--cleanup",
  "-U",
  "--unified",
  "--inter-hunk-context",
  "--pathspec-from-file",
])

export const gitHelp = (arg: string): boolean => arg === "--help" || arg === "--help-all" || arg === "-h"

// Guards inspect a heredoc if any shell occurs on its line. For action
// evidence, isolate the command that reads it, including its downstream pipe.
// Leave ambiguous headers (e.g. several bodies) to the conservative parser.
export function parseActions(command: string) {
  // The guard unwraps unknown programs followed by `--` as launchers.
  // These two take text, like echo; do not execute or unwrap their arguments.
  command = command.replace(/(^|[;&|(\n])([ \t]*)(?:\/[^\s;|&()]*\/)?(?:logger|print)(?=\s)/g, "$1$2echo")
  if (!command.includes("<<")) return parse(command)
  const lines = command.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.includes("<<")) continue
    const tokens = [
      ...line.matchAll(
        /\\.|'[^']*'|"(?:\\.|[^"\\])*"|<<<|<<-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;|&<>()'"]+))|[<>]&|&>|&&|\|\||\|&|[;&|]/g,
      ),
    ]
    const docs = tokens.filter((m) => m[0].startsWith("<<") && m[0] !== "<<<")
    if (docs.length !== 1) continue
    const doc = docs[0]!
    const delimiter = doc[1] ?? doc[2] ?? doc[3]
    let end = i + 1
    while (end < lines.length && lines[end]!.replace(/^\t+/, "") !== delimiter) end++
    if (end === lines.length) break
    const before = tokens.findLast((t) => t.index < doc.index && /^(?:&&?|\|\|?|\|&|;)$/.test(t[0]))
    const after = tokens.find((t) => t.index > doc.index && /^(?:&&?|\|\||;)$/.test(t[0]))
    if (after) lines[end] += "\n" + line.slice(after.index + after[0].length)
    const head = line.slice(0, after?.index)
    lines[i] = before ? head.slice(0, before.index) + "\n" + head.slice(before.index + before[0].length) : head
    i = end
  }
  return parse(lines.join("\n"))
}

// Git accepts unique long-option prefixes, including for flags that consume
// the next word. Keep ambiguous prefixes unchanged rather than guessing.
export function gitOptions(values: ReadonlySet<string>, switches: string): (name: string) => string {
  const names = [...values, "--dry-run", "--no-dry-run", ...switches.split(" ")]
  const prefixes = new Map<string, string>()
  for (const name of names) {
    if (!name.startsWith("--")) continue
    for (let i = 3; i < name.length; i++) {
      const prefix = name.slice(0, i)
      prefixes.set(prefix, prefixes.has(prefix) ? prefix : name)
    }
  }
  return (name) => prefixes.get(name) ?? name
}

const commitOption = gitOptions(
  COMMIT_VALUE_FLAGS,
  "--short --porcelain --long --post-rewrite --patch --pathspec-file-nul --all --amend --ahead-behind --interactive --include --untracked-files --reset-author --signoff --status --gpg-sign --branch --edit --only --verify --verbose --quiet --null",
)

// Git accepts -am VALUE as well as -m VALUE. Optional -S and -u values must be attached.
export function commitWrites(args: string[]): boolean {
  let dry = false
  let nul = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") break
    if (gitHelp(arg)) return false
    if (arg.startsWith("--")) {
      const name = commitOption(arg.split("=", 1)[0]!)
      if (name === "--dry-run") dry = true
      if (name === "--no-dry-run") dry = false
      if (name === "--null") nul = true
      if (name === "--no-null") nul = false
      if (name === "--long" || name === "--short" || name === "--porcelain") return false
      if (!arg.includes("=") && COMMIT_VALUE_FLAGS.has(name)) i++
    } else if (arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === "h") return false
        if (arg[j] === "z") nul = true
        if (arg[j] === "S" || arg[j] === "u") break
        if (COMMIT_VALUE_FLAGS.has(`-${arg[j]}`)) {
          if (j === arg.length - 1) i++
          break
        }
      }
    }
  }
  // -z implies porcelain output, which in turn implies a dry run.
  return !dry && !nul
}

export interface CommitAuthorship {
  sha: string
  repo: string | null
  branch: string | null
  session_id: string
  model: string | null
  agent: string | null
  parent_session_id: string | null
}

// Extract target directories for real `git commit` invocations in a shell command.
export function commitDirs(command: string, cwd: string): string[] {
  const dirs: string[] = []
  const P = parseActions(command)
  for (const [n, a] of P.commands.entries()) {
    if (a[0] !== "git") continue
    let dir = cdDir(P.dirs[n], cwd)
    let i = 1
    for (; i < a.length; i++) {
      const w = a[i]!
      if (gitHelp(w) || w === "--version" || w === "-v") break
      if (w === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i]!)
      else if (w.startsWith("-C") && w.length > 2) dir = resolve(dir, w.slice(2))
      else if (w === "-c" || w === "--git-dir" || w === "--work-tree" || w === "--namespace") i++
      else if (!w.startsWith("-")) break
    }
    if (a[i] !== "commit") continue

    if (!commitWrites(a.slice(i + 1))) continue
    if (dirs[dirs.length - 1] !== dir) dirs.push(dir)
  }
  return dirs
}

// Key the repo by its main checkout so commits across linked worktrees share the same repo key.
function resolveRepo(git: Git, dir: string): string | null {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir)
  if (common.ok && common.out) {
    return basename(common.out) === ".git" ? dirname(common.out) : common.out
  }
  const top = git(["rev-parse", "--show-toplevel"], dir)
  return top.ok && top.out ? top.out : null
}

function resolveIdentity(
  db: Database,
  ev: HarnessEvent,
): { model: string | null; agent: string | null; parent_session_id: string | null } {
  const sess = q1<{ model: string | null }>(db, "select model from sessions where id = ?", ev.session)
  const workerKey = ev.agentId ?? ev.session
  const worker = q1<{ model: string | null; agent: string | null }>(
    db,
    "select model, agent from workers where worker_session_id = ? order by rowid desc limit 1",
    workerKey,
  )
  const model = ev.model?.trim() || sess?.model?.trim() || worker?.model?.trim() || null
  const agent = ev.agentType?.trim() || worker?.agent?.trim() || null
  const parent_session_id = parentSessionOf(db, ev)
  return { model, agent, parent_session_id }
}

export interface CommitHeadSnapshot {
  dir: string
  sha: string | null
}

function commitTargetDirs(ev: HarnessEvent): string[] {
  if (toolKind(ev.toolName) !== "shell") return []
  const input = ev.input as Record<string, unknown> | undefined
  const command = String(input?.command ?? "")
  if (!/\bcommit\b/.test(command)) return []
  const baseCwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : ev.cwd
  try {
    return commitDirs(command, baseCwd)
  } catch {
    return []
  }
}

// Snapshot pre-command HEAD per commit dir on tool.before so tool.after only attributes when HEAD moved.
// Stored as `{ dir, sha }` objects so journal.ts `HASH_KEY` preserves the 40-char hex `sha` without redacting it.
export function snapshotCommitHeads(ev: HarnessEvent, git: Git = spawnGitTimeout): CommitHeadSnapshot[] | null {
  const dirs = commitTargetDirs(ev)
  if (!dirs.length) return null
  const out: CommitHeadSnapshot[] = []
  for (const dir of dirs) {
    try {
      const head = git(["rev-parse", "HEAD"], dir)
      out.push({ dir, sha: head.ok && HEX40.test(head.out) ? head.out : null })
    } catch {
      out.push({ dir, sha: null })
    }
  }
  return out
}

function lookupBeforeHeads(db: Database, ev: HarnessEvent, dirs: string[]): Map<string, string | null> | null {
  const agentKey = ev.agentId ?? ""
  const rows = db
    .query(
      `select data_json from journal
        where session_id = ?
          and event = 'tool.before'
          and json_extract(data_json, '$.commit_heads_before') is not null
          and coalesce(json_extract(data_json, '$.agent_id'), '') = ?
        order by seq desc
        limit 10`,
    )
    .all(ev.session, agentKey) as { data_json: string | null }[]
  const want = new Set(dirs)
  for (const r of rows) {
    if (!r.data_json) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(r.data_json)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
    const list = (parsed as Record<string, unknown>).commit_heads_before
    if (!Array.isArray(list)) continue
    const map = new Map<string, string | null>()
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      if (typeof rec.dir !== "string") continue
      map.set(rec.dir, typeof rec.sha === "string" ? rec.sha : null)
    }
    if (dirs.every((d) => map.has(d)) || [...map.keys()].some((k) => want.has(k))) return map
  }
  return null
}

export function recordCommitAuthorship(env: Env, git: Git = spawnGitTimeout): void {
  const { db, ev, turn } = env
  if (ev.failed) return
  const dirs = commitTargetDirs(ev)
  if (!dirs.length) return

  const beforeHeads = lookupBeforeHeads(db, ev, dirs)
  const seen = new Set<string>()
  for (const dir of dirs) {
    try {
      const head = git(["rev-parse", "HEAD"], dir)
      if (!head.ok || !HEX40.test(head.out)) continue
      const sha = head.out
      if (beforeHeads?.has(dir) && beforeHeads.get(dir) === sha) continue
      const repo = resolveRepo(git, dir)
      const dedupeKey = `${repo ?? dir}:${sha}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)

      const br = git(["rev-parse", "--abbrev-ref", "HEAD"], dir)
      const branch = br.ok && br.out ? br.out : null
      const { model, agent, parent_session_id } = resolveIdentity(db, ev)
      const record: CommitAuthorship = {
        sha,
        repo,
        branch,
        session_id: ev.session,
        model,
        agent,
        parent_session_id,
      }

      append(db, {
        session_id: ev.session,
        turn,
        time: ev.time,
        event: "commit.created",
        outcome: "allow",
        data: record,
      })

      const note = git(["notes", `--ref=${NOTES_REF}`, "add", "-f", "-m", JSON.stringify(record), sha], dir)
      if (!note.ok) {
        append(db, {
          session_id: ev.session,
          turn,
          time: ev.time,
          event: "commit.note_failed",
          outcome: "warn",
          reason: (note.err || "git notes add failed").slice(0, 500),
          data: { sha, repo, ref: NOTES_REF },
        })
      }
    } catch {
      // Never block or fail a commit decision on authorship recording errors.
    }
  }
}

export interface AuthorshipRow {
  model: string | null
  agent: string | null
  commits: number
  sessions: number
  commits_touched_by_later_fix: number
}

interface ParsedCommit {
  seq: number
  sha: string
  repo: string | null
  session_id: string
  model: string | null
  agent: string | null
}

export const AUTHORSHIP_FIX_DEFINITION =
  "commits_touched_by_later_fix counts commits whose changed files overlap a later commit.created in the same repo within the window (computed via git diff-tree when the repo is on disk, capped at 200 newest commits)."

export function authorshipReport(
  db: Database,
  opts: { days: number; limit: number; now: number },
  git: Git = spawnGitTimeout,
): { rows: AuthorshipRow[]; definition: string } {
  const since = opts.now - opts.days * DAY
  const raw = db
    .query(
      `select seq, session_id, data_json from journal
        where event = 'commit.created' and time >= ?
        order by time asc, seq asc`,
    )
    .all(since) as { seq: number; session_id: string | null; data_json: string | null }[]

  const commits: ParsedCommit[] = []
  const seenCommit = new Set<string>()
  for (const r of raw) {
    if (!r.data_json) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(r.data_json)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
    const d = parsed as Record<string, unknown>
    const sha = typeof d.sha === "string" && d.sha ? d.sha : null
    if (!sha) continue
    const repo = typeof d.repo === "string" && d.repo ? d.repo : null
    const key = `${repo ?? ""}:${sha}`
    if (seenCommit.has(key)) continue
    seenCommit.add(key)
    commits.push({
      seq: r.seq,
      sha,
      repo,
      session_id: typeof d.session_id === "string" && d.session_id ? d.session_id : (r.session_id ?? ""),
      model: typeof d.model === "string" && d.model ? d.model : null,
      agent: typeof d.agent === "string" && d.agent ? d.agent : null,
    })
  }

  // Compute changed files for up to MAX_GIT_CHECKS newest commits whose repo exists on disk.
  const filesBySeq = new Map<number, Set<string>>()
  const toCheck = commits.slice(-MAX_GIT_CHECKS)
  const repoExists = new Map<string, boolean>()
  for (const c of toCheck) {
    if (!c.repo) continue
    let ok = repoExists.get(c.repo)
    if (ok === undefined) {
      ok = existsSync(c.repo)
      repoExists.set(c.repo, ok)
    }
    if (!ok) continue
    const res = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", c.sha], c.repo)
    if (!res.ok || !res.out) continue
    const files = new Set(res.out.split(/\r?\n/).filter(Boolean))
    if (files.size) filesBySeq.set(c.seq, files)
  }

  // Group by repo to find commits whose files overlap any later commit in the same repo.
  const byRepo = new Map<string, ParsedCommit[]>()
  for (const c of commits) {
    if (!c.repo) continue
    const list = byRepo.get(c.repo)
    if (list) list.push(c)
    else byRepo.set(c.repo, [c])
  }

  const touchedSeqs = new Set<number>()
  for (const list of byRepo.values()) {
    if (list.length < 2) continue
    for (let i = 0; i < list.length - 1; i++) {
      const f1 = filesBySeq.get(list[i]!.seq)
      if (!f1) continue
      for (let j = i + 1; j < list.length; j++) {
        if (list[j]!.sha === list[i]!.sha) continue
        const f2 = filesBySeq.get(list[j]!.seq)
        if (!f2) continue
        let overlap = false
        for (const f of f1) {
          if (f2.has(f)) {
            overlap = true
            break
          }
        }
        if (overlap) {
          touchedSeqs.add(list[i]!.seq)
          break
        }
      }
    }
  }

  const groups = new Map<
    string,
    { model: string | null; agent: string | null; commits: number; sessions: Set<string>; touched: number }
  >()
  for (const c of commits) {
    const k = `${c.model ?? "\0"}\x01${c.agent ?? "\0"}`
    let g = groups.get(k)
    if (!g) {
      g = { model: c.model, agent: c.agent, commits: 0, sessions: new Set(), touched: 0 }
      groups.set(k, g)
    }
    g.commits++
    if (c.session_id) g.sessions.add(c.session_id)
    if (touchedSeqs.has(c.seq)) g.touched++
  }

  const rows: AuthorshipRow[] = [...groups.values()]
    .map((g) => ({
      model: g.model,
      agent: g.agent,
      commits: g.commits,
      sessions: g.sessions.size,
      commits_touched_by_later_fix: g.touched,
    }))
    .sort((a, b) => {
      if (b.commits !== a.commits) return b.commits - a.commits
      const am = a.model ?? ""
      const bm = b.model ?? ""
      if (am !== bm) return am < bm ? -1 : 1
      const aa = a.agent ?? ""
      const ba = b.agent ?? ""
      return aa < ba ? -1 : aa > ba ? 1 : 0
    })
    .slice(0, opts.limit)

  return { rows, definition: AUTHORSHIP_FIX_DEFINITION }
}
