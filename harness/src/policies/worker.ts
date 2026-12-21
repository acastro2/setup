// Worker lifecycle (Phase 3, D17): a workers row when a general subagent is spawned,
// and a detached background verify when its call returns.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { ulid } from "../ledger/ulid.ts"
import { upsertSession } from "../ledger/journal.ts"
import { pushGate } from "../proof/gate.ts"
import { TEST_GLOBS } from "../proof/verify.ts"
import { git, hit, q1, type Env, type Out } from "./util.ts"
import { isGeneral, isReadOnly } from "./spawn.ts"
import { agentOf } from "./staleworker.ts"

export { TEST_GLOBS }

interface WorkerRow {
  id: string
  acceptance: string | null
  agent: string | null
}

// The lines under ACCEPTANCE: up to the first blank line or the next "SOME LABEL:" line.
// "- criterion → `cmd`" gives cmd; "- `cmd`" and a bare "cmd" also work.
export function parseAcceptance(prompt: string): string[] {
  const lines = prompt.split(/\r?\n/)
  const at = lines.findIndex((l) => /^ACCEPTANCE:/.test(l))
  if (at < 0) return []
  const out: string[] = []
  const first = lines[at].replace(/^ACCEPTANCE:/, "").trim()
  // A line is a command only when it says so: in backticks, after "→", or starting with a real program
  // or a path. Prose criteria ("all pass.", "Unified diffs of every edited file.") are not commands.
  const take = (raw: string) => {
    let c = raw.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim()
    if (c.includes("→")) c = c.slice(c.lastIndexOf("→") + 1).trim()
    c = c.replace(/^\$\s+/, "")
    const tick = /`([^`]+)`/.exec(c)
    if (tick) {
      out.push(tick[1].trim())
      return
    }
    // "cmd -> expected result": the part after " -> " is the expected outcome, not shell (it parsed as a redirect).
    c = c.split(/\s+->\s+/)[0].trim()
    c = c.replace(/\s+\([^()]*\)\s*$/, "").trim() // a trailing "(must print [])" note
    const prog = c.split(/\s+/)[0] ?? ""
    const looksLikeCommand =
      /^(?:\.{0,2}\/|~\/)/.test(prog) ||
      (/^[a-z][\w.+-]*$/.test(prog) && Bun.which(prog) !== null) ||
      ["cd", "test", "["].includes(prog)
    if (c && looksLikeCommand) out.push(c)
  }
  if (first) take(first)
  for (const l of lines.slice(at + 1)) {
    if (!l.trim() || /^[A-Z][A-Z0-9 _-]{2,}:/.test(l)) break
    take(l)
  }
  return out
}

// Paths under TESTS-CHANGED: (comma-separated on the header line and/or following lines up to a blank line
// or the next "SOME LABEL:" header). Exact repo-relative paths only: no globs, no "..", no absolute paths.
export function parseTestsChanged(prompt: string): string[] {
  const lines = prompt.split(/\r?\n/)
  const at = lines.findIndex((l) => /^TESTS-CHANGED:/.test(l))
  if (at < 0) return []
  const out = new Set<string>()
  const take = (raw: string) => {
    for (const part of raw.split(",")) {
      const p = part
        .replace(/^\s*(?:[-*]|\d+[.)])\s+/, "")
        .replace(/\s+\([^()]*\)\s*$/, "")
        .trim()
        .replace(/^`([^`]+)`$/, "$1")
        .replace(/^["']([^"']+)["']$/, "$1")
        .trim()
        .replace(/^\.\//, "")
      if (!p || /^none$/i.test(p) || /^n\/a$/i.test(p)) continue
      if (p.startsWith("/") || p.split("/").includes("..") || /[*?[\]]/.test(p)) continue
      out.add(p)
    }
  }
  const first = lines[at].replace(/^TESTS-CHANGED:/, "").trim()
  if (first) take(first)
  for (const l of lines.slice(at + 1)) {
    if (!l.trim() || /^[A-Z][A-Z0-9 _-]{2,}:/.test(l)) break
    take(l)
  }
  return [...out]
}

function encodeAcceptance(prompt: string): string {
  const commands = parseAcceptance(prompt)
  const testsChanged = parseTestsChanged(prompt)
  return JSON.stringify(testsChanged.length ? { commands, testsChanged } : commands)
}

export { parseWorkerAcceptance } from "../proof/run-verify.ts"

// Blob ids of the test files at HEAD: the baseline the verify step compares against.
function testHashes(cwd: string): Record<string, string> {
  const ls = git(["ls-tree", "-r", "HEAD"], cwd)
  if (!ls.ok) return {}
  const globs = TEST_GLOBS.map((g) => new Bun.Glob(g))
  const out: Record<string, string> = {}
  for (const line of ls.out.split("\n")) {
    const m = /^\d+ blob (\w+)\t(.+)$/.exec(line)
    if (m && globs.some((g) => g.match(m[2]))) out[m[2]] = m[1]
  }
  return out
}

export function parseWorktree(prompt: string): string | null {
  for (const line of prompt.split(/\r?\n/)) {
    const m = /^\s*(?:WORKTREE|WORKING DIRECTORY)\s*:\s*(.+)$/i.exec(line)
    if (!m) continue
    for (const raw of m[1].trim().split(/\s+/)) {
      const clean = raw.replace(/^[`'"(]+/, "").replace(/[`'"),.;:]+$/, "")
      if (!clean.startsWith("/") && !clean.startsWith("~/")) continue
      const p = clean.startsWith("~/") ? join(homedir(), clean.slice(2)) : clean
      if (existsSync(p)) return p
    }
  }
  return null
}

export function parseRoute(prompt: string): { complexity: string | null; taskKind: string | null } {
  for (const line of prompt.split(/\r?\n/)) {
    const m = /^\s*ROUTE\s*:\s*(.+)$/i.exec(line)
    if (!m) continue
    let complexity: string | null = null
    let taskKind: string | null = null
    for (const raw of m[1].trim().split(/\s+/)) {
      const tok = raw.replace(/^[`'"(]+/, "").replace(/[`'"),.;:]+$/, "")
      if (!tok) continue
      if (!complexity && /^L[1-5]$/i.test(tok)) {
        complexity = tok.toUpperCase()
        continue
      }
      if (!taskKind && /^[a-z][a-z0-9_-]*$/i.test(tok) && !/^L[1-5]$/i.test(tok)) {
        taskKind = tok.toLowerCase()
      }
      if (complexity && taskKind) break
    }
    return { complexity, taskKind }
  }
  return { complexity: null, taskKind: null }
}

export function parseRetryOf(prompt: string): string | null {
  for (const line of prompt.split(/\r?\n/)) {
    const m = /^\s*RETRY[_-]OF\s*:\s*(.+)$/i.exec(line)
    if (!m) continue
    for (const raw of m[1].trim().split(/\s+/)) {
      const tok = raw.replace(/^[`'"(]+/, "").replace(/[`'"),.;:]+$/, "")
      if (/^[0-9A-Z]{10,}$/i.test(tok)) return tok
    }
    return null
  }
  return null
}

// tool.before of an allowed subagent spawn. Never throws: a ledger problem must not block the spawn.
export function recordWorker(env: Env): void {
  const { db, ev } = env
  const i = ev.input ?? {}
  if (typeof i.sessionID === "string" && i.sessionID) return
  try {
    const prompt = String(i.prompt ?? "")
    const agent = typeof i.agent === "string" && i.agent.trim() ? i.agent.trim() : null
    const coding = isGeneral(agent) && !isReadOnly(prompt)
    const targetCwd = parseWorktree(prompt) ?? String(i.cwd ?? ev.cwd)
    const head = coding ? git(["rev-parse", "HEAD"], targetCwd) : { ok: false, out: "" }
    const wt = q1<{ id: string }>(
      db,
      "select id from worktrees where removed_at is null and (? = path or ? like path || '/%') order by length(path) desc limit 1",
      targetCwd,
      targetCwd,
    )
    const acceptance = coding ? encodeAcceptance(prompt) : null
    const route = parseRoute(prompt)
    const explicitRetry = coding ? parseRetryOf(prompt) : null
    let retryOf = explicitRetry
      ? (q1<{ id: string }>(db, "select id from workers where id = ?", explicitRetry)?.id ?? null)
      : null
    if (coding && !retryOf) {
      retryOf =
        q1<{ id: string }>(
          db,
          `select w.id from workers w
           where w.parent_session_id = ?
             and ((? is not null and w.worktree_id = ?) or w.acceptance = ?)
             and (select b.verdict from bundles b where b.worker_id = w.id order by b.id desc limit 1) in ('red', 'partial')
           order by w.id desc limit 1`,
          ev.session,
          wt?.id ?? null,
          wt?.id ?? null,
          acceptance,
        )?.id ?? null
    }
    db.query(
      `insert into workers(id, parent_session_id, worktree_id, model, base_sha, test_hashes, acceptance, ladder_round, complexity, task_kind, retry_of_worker_id, agent)
       values(?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(
      ulid(ev.time),
      ev.session,
      wt?.id ?? null,
      typeof i.model === "string" ? i.model : null,
      head.ok ? head.out : null,
      JSON.stringify(head.ok ? testHashes(targetCwd) : {}),
      acceptance,
      route.complexity,
      route.taskKind,
      retryOf,
      agent,
    )
  } catch {
    // no row: the tool.after step finds nothing to verify
  }
}

const bunBinary = () =>
  process.env.HARNESS_BUN ??
  (basename(process.execPath).startsWith("bun") ? process.execPath : (Bun.which("bun") ?? "bun"))

// tool.after of a subagent spawn: claim the worker row, bind background session/agent id for tracking,
// and start the detached verify only for general coding spawns (with acceptance).
// Returns the context text for the parent, or null when this call has no verify to announce.
export function startVerify(env: Env): { context: string; workerId: string } | null {
  const { db, ev } = env
  const i = ev.input ?? {}
  if (ev.failed || (typeof i.sessionID === "string" && i.sessionID)) return null
  try {
    const prompt = String(i.prompt ?? "")
    const agent = typeof i.agent === "string" && i.agent.trim() ? i.agent.trim() : null
    const coding = isGeneral(agent) && !isReadOnly(prompt)
    const targetCwd = parseWorktree(prompt) ?? String(i.cwd ?? ev.cwd)
    const pending = db
      .query(
        "select id, acceptance, agent from workers where parent_session_id = ? and worker_session_id is null and last_activity is null order by id",
      )
      .all(ev.session) as WorkerRow[]
    const mine = coding ? encodeAcceptance(prompt) : null
    const row =
      pending.find((w) => w.agent === agent && w.acceptance === mine) ??
      pending.find((w) => w.acceptance === mine) ??
      pending.find((w) => w.agent === agent) ??
      pending[0]
    if (!row) return null
    const verify = coding && row.acceptance != null
    // A background subagent (OpenCode always, Claude Code with run_in_background or an async launch) returns
    // at launch. Track its session or agent id; for general coding spawns, verify starts when it stops.
    // Claude's launch reply is {"isAsync":true,"status":"async_launched","agentId":...}; a finished
    // foreground Agent also names an agentId, but says "completed".
    const out = String(ev.output ?? "")
    const child = /sessionID:\s*(ses[\w-]+)/.exec(out)?.[1] ?? /agentId:\s*([\w-]+)/.exec(out)?.[1]
    const launched =
      /in the background/i.test(out) ||
      i.run_in_background === true ||
      /async_launched|"isAsync"\s*:\s*true/.test(out) ||
      (/^agentId:/m.test(out) && !/"status"\s*:\s*"completed"/.test(out))
    if (child && launched) {
      upsertSession(db, { id: child, tool: ev.tool, parent_session_id: ev.session, cwd: targetCwd })
      db.query("update workers set worker_session_id = ? where id = ?").run(child, row.id)
      if (!verify) return null
      return {
        workerId: row.id,
        context: `Harness: worker ${row.id} is tracked. Its verify runs when it finishes, and the verdict arrives as a message.`,
      }
    }
    db.query("update workers set last_activity = ? where id = ?").run(ev.time, row.id)
    if (!verify) return null
    spawnVerify(row.id, targetCwd)
    return {
      workerId: row.id,
      context: `Harness: verifying this worker's result in the background (worker ${row.id}). The verdict arrives as a message.`,
    }
  } catch {
    return null
  }
}

function spawnVerify(workerId: string, cwd: string): void {
  const p = Bun.spawn([bunBinary(), join(import.meta.dir, "..", "proof", "run-verify.ts"), workerId, cwd], {
    cwd: join(import.meta.dir, "..", ".."),
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
    env: process.env,
  })
  p.unref()
}

// Where the worker's work lives: its registered worktree, else the git toplevel of the newest file it
// wrote, else the session's cwd. `agent` set: a Claude subagent, whose rows sit in the parent's session
// and carry data.agent_id.
function workerCwd(
  db: Database,
  session: string,
  agent: string | undefined,
  worktree: string | null,
  fallback: string | null,
): string | null {
  if (worktree) return worktree
  const rows = db
    .query(
      `select data_json from journal
       where session_id = ? and event like 'tool.%' and json_extract(data_json, '$.tool') in ('edit', 'write')
         and json_extract(data_json, '$.path') is not null ${agent ? "and json_extract(data_json, '$.agent_id') = ?" : ""}
       order by seq desc limit 50`,
    )
    .all(...(agent ? [session, agent] : [session])) as { data_json: string }[]
  for (const r of rows) {
    const path = JSON.parse(r.data_json).path
    if (typeof path !== "string" || !isAbsolute(path)) continue
    let dir = dirname(path)
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
    const top = git(["rev-parse", "--show-toplevel"], dir)
    if (top.ok && top.out) return top.out
  }
  return fallback
}

// stop of a tracked background worker: verify what it did this round. A round with no tool calls
// since the last verify (a plain reply) is skipped. A Claude subagent's stop carries the parent's session
// and the agent id: only that id names the worker, so the parent's own stop never matches.
export function verifyFinishedWorker(env: Env): string | null {
  const { db, ev } = env
  try {
    const agent = agentOf(ev)
    const row = q1<{
      id: string
      last_activity: number | null
      worktree: string | null
      cwd: string | null
      agent: string | null
      acceptance: string | null
    }>(
      db,
      `select w.id, w.last_activity, t.path worktree, s.cwd, w.agent, w.acceptance from workers w
       left join worktrees t on t.id = w.worktree_id left join sessions s on s.id = w.worker_session_id
       where w.worker_session_id = ? order by w.id desc limit 1`,
      agent ?? ev.session,
    )
    if (!row) return null
    if ((row.agent != null && !isGeneral(row.agent)) || row.acceptance == null) return null
    const busy = agent
      ? q1<{ n: number }>(
          db,
          "select count(*) n from journal where session_id = ? and json_extract(data_json, '$.agent_id') = ? and event like 'tool.%' and time > ?",
          ev.session,
          agent,
          row.last_activity ?? 0,
        )
      : q1<{ n: number }>(
          db,
          "select count(*) n from journal where session_id = ? and event like 'tool.%' and time > ?",
          ev.session,
          row.last_activity ?? 0,
        )
    if (!busy?.n) return null
    db.query("update workers set last_activity = ? where id = ?").run(ev.time, row.id)
    spawnVerify(row.id, workerCwd(db, ev.session, agent, row.worktree, row.cwd) ?? ev.cwd ?? process.cwd())
    return row.id
  } catch {
    return null
  }
}

// tool.before of a shell command that pushes: the gate says what it would deny, the registry mode decides (D44).
export function guardPush(env: Env): Out | null {
  const command = String(env.ev.input?.command ?? "")
  if (!command) return null
  try {
    const found = pushGate(env.db, { cwd: String(env.ev.input?.cwd ?? env.ev.cwd), command })
    return found ? hit(env, found.ruleId, found.message) : null
  } catch {
    return null
  }
}
