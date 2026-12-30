// Load stress for core.decide and conflict-check waste, isolated in temp HOME and ledgers.
//   bun src/eval/stress.ts                 # 1/8/32 processes x 100 calls, then 100 conflict ticks
//   bun src/eval/stress.ts --compare <dir> # same load and conflict ticks for a clean base and current
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { latencyTable } from "./replay.ts"

const SELF = import.meta.path
const ROOT = resolve(import.meta.dir, "..", "..")
const LEVELS = [1, 8, 32]
const CALLS = 100
const CHILD_TIMEOUT_MS = 30_000
const TICK_MS = 5 * 60_000
const H = 3600_000
const DAY = 24 * H

function ulid(n: number): string {
  const chars = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  let x = 1_700_000_000_000 + n
  let head = ""
  for (let k = 0; k < 10; k++) {
    head = chars[x % 32]! + head
    x = Math.floor(x / 32)
  }
  let r = (n + 1) * 0x9e3779b1
  let tail = ""
  for (let k = 0; k < 16; k++) {
    tail += chars[r % 32]!
    r = Math.floor(r / 32) ^ (r * 33)
    r >>>= 0
  }
  return head + tail
}

const ID = {
  dead: ulid(10),
  sib: ulid(11),
  a: ulid(20),
  b: ulid(21),
  reset: ulid(30),
  ra: ulid(31),
  rb: ulid(32),
}
// Long paths that journal scrub() reduces to "[redacted].ts"; raw identity must still distinguish them.
const LONG_FILE = "services/api/v1/handlers/userAccountController.ts"
const LONG_FILE_CHANGED = "services/api/v1/handlers/billingAccountController.ts"
const S = {
  ok: `ses_${ulid(1)}`,
  bad: `ses_${ulid(2)}`,
  reset: `ses_${ulid(3)}`,
  one: `ses_${ulid(4)}`,
  two: `ses_${ulid(5)}`,
  three: `ses_${ulid(6)}`,
}

async function child(level: number, root: string): Promise<void> {
  if (process.env.STRESS_CHILD !== "1" || !process.env.HARNESS_STATE_DIR || !process.env.STRESS_WORK) {
    console.error("child needs the temp HOME/ledger env from the parent driver")
    process.exit(2)
  }
  const core = await import(join(root, "src", "core.ts"))
  const norm = await import(join(root, "src", "adapters", "normalize.ts"))
  const home = process.env.HOME ?? ""
  const work = process.env.STRESS_WORK
  const session = `stress_${level}_${process.pid}`
  const latencies: number[] = []
  let errors = 0
  for (let i = 0; i < CALLS; i++) {
    const ev =
      i % 2 === 0
        ? norm.fromClaude("tool.before", {
            session_id: session,
            cwd: work,
            tool_name: "Read",
            tool_input: { file_path: join(home, "notes.txt") },
          })
        : norm.fromClaude("tool.before", {
            session_id: session,
            cwd: work,
            tool_name: "Bash",
            tool_input: { command: "echo ok" },
          })
    ev.time = Date.now()
    const t0 = performance.now()
    try {
      await core.decide(ev)
      latencies.push(performance.now() - t0)
    } catch {
      errors++
    }
  }
  core.closeCore?.()
  console.log(JSON.stringify({ latencies, errors }))
}

function spawnChild(level: number, root: string, env: Record<string, string>) {
  const p = Bun.spawn([process.execPath, SELF, "child", String(level), root], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      p.kill()
    } catch {
      // already exited
    }
  }, CHILD_TIMEOUT_MS)
  return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(
    ([out, err, code]) => {
      clearTimeout(timer)
      return { out, err, code, timedOut }
    },
  )
}

async function runLevel(root: string, label: string, level: number): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "harness-stress-"))
  const home = join(dir, "home")
  const work = join(dir, "work")
  const state = join(dir, "state")
  const tmp = join(dir, "tmp")
  for (const d of [home, work, state, tmp]) mkdirSync(d, { recursive: true })
  writeFileSync(join(home, "notes.txt"), "ok\n")
  let failed = false
  try {
    const { openLedger: open } = await import(join(root, "src", "ledger", "db.ts"))
    const { seed } = await import(join(root, "src", "ledger", "registry.ts"))
    const init = open(join(state, "ledger.db"))
    seed(init)
    init.close()
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      TMPDIR: tmp,
      HARNESS_STATE_DIR: state,
      HARNESS_JUDGE: "fallback",
      HARNESS_NO_GH: "1",
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      STRESS_WORK: work,
      STRESS_CHILD: "1",
    }
    for (const k of ["TZ", "LANG", "LC_ALL"] as const) if (process.env[k]) env[k] = process.env[k]!
    const t0 = performance.now()
    const outs = await Promise.all(Array.from({ length: level }, () => spawnChild(level, root, env)))
    const seconds = (performance.now() - t0) / 1000
    const latencies: number[] = []
    let errors = 0
    for (const { out, err, code, timedOut } of outs) {
      if (timedOut || code !== 0) {
        errors++
        if (timedOut) console.error(`${label} level=${level}: child timed out after ${CHILD_TIMEOUT_MS}ms`)
        else console.error(err.trim())
        continue
      }
      const line = out.trim().split("\n").pop() ?? "{}"
      const r = JSON.parse(line) as { latencies: number[]; errors: number }
      latencies.push(...r.latencies)
      errors += r.errors
    }
    const { verifyChain } = await import(join(root, "src", "ledger", "journal.ts"))
    const db = new Database(join(state, "ledger.db"), { readonly: true })
    const rows = (db.query("select count(*) as c from journal where event = 'tool.before'").get() as { c: number }).c
    const chain = verifyChain(db).ok
    db.close()
    const calls = level * CALLS
    const lost = rows !== calls || errors > 0 || latencies.length + errors !== calls || !chain
    const stat = latencyTable(latencies.map((ms) => ({ event: "decide", ms }))).find((r) => r.event === "decide")
    const ok = stat?.n ?? 0
    console.log(
      `${label}: level=${level} n=${ok}/${calls} calls/s=${(ok / Math.max(seconds, 1e-9)).toFixed(0)} ` +
        `p50=${(stat?.p50 ?? NaN).toFixed(2)}ms p95=${(stat?.p95 ?? NaN).toFixed(2)}ms ` +
        `p99=${(stat?.p99 ?? NaN).toFixed(2)}ms errors=${errors} rows=${rows} chain=${chain ? "ok" : "bad"} ` +
        `wall=${seconds.toFixed(1)}s`,
    )
    if (lost) {
      console.error(
        `${label} level=${level} failed: errors=${errors} rows=${rows}/${calls} ok=${latencies.length} chain=${chain}`,
      )
      failed = true
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return !failed
}

// ---- conflict ticks -------------------------------------------------------------------------------------------

interface ConflictMetrics {
  fetches: Record<string, number>
  sends: Record<string, number>
  rows: Record<string, number>
}

type GitResult = { code: number; stdout: string; stderr: string }

function fakeGit(
  fetchFails: (path: string) => boolean,
  overlapFiles: () => string[],
  onFetch?: (path: string) => void,
): (cmd: string[]) => Promise<GitResult> {
  return async (cmd) => {
    if (cmd.includes("fetch")) {
      const path = cmd[2] ?? ""
      onFetch?.(path)
      if (fetchFails(path))
        return { code: 128, stdout: "", stderr: `cannot change to '${path}': No such file or directory` }
      return { code: 0, stdout: "", stderr: "" }
    }
    if (cmd.includes("symbolic-ref")) return { code: 0, stdout: "origin/main\n", stderr: "" }
    if (cmd.includes("merge-tree")) {
      if (cmd[cmd.length - 1] === "HEAD") return { code: 0, stdout: "tree\n", stderr: "" }
      const files = overlapFiles()
      return files.length
        ? { code: 1, stdout: `tree\n${files.join("\n")}\n\n`, stderr: "" }
        : { code: 0, stdout: "tree\n", stderr: "" }
    }
    if (cmd.includes("rev-list")) return { code: 0, stdout: "0\n", stderr: "" }
    return { code: 0, stdout: "", stderr: "" }
  }
}

async function freshLedger(root: string, prefix: string) {
  const { openLedger: open } = await import(join(root, "src", "ledger", "db.ts"))
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const db = open(join(dir, "ledger.db"))
  const close = () => {
    try {
      db.close()
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { db, close }
}

function addSession(db: Database, id: string, time: number): void {
  db.query("insert into sessions(id, tool, started_at) values(?, 'opencode', ?)").run(id, time)
}

function addWorktree(
  db: Database,
  id: string,
  w: { session?: string; repo: string; path: string; branch: string },
  time: number,
): void {
  db.query(
    "insert into worktrees(id, session_id, repo, path, branch, state, created_at) values(?,?,?,?,?,'active',?)",
  ).run(id, w.session ?? null, w.repo, w.path, w.branch, time)
}

function countSends(sends: Record<string, number>, unreachable: string) {
  return async (m: { session: string }) => {
    sends[m.session] = (sends[m.session] ?? 0) + 1
    return m.session === unreachable ? { ok: false, via: "unreachable" } : { ok: true, via: "fake" }
  }
}

async function conflictScenario(root: string): Promise<ConflictMetrics> {
  const { db, close } = await freshLedger(root, "harness-conflict-")
  try {
    const base = 1_700_000_000_000
    addSession(db, S.ok, base)
    addSession(db, S.bad, base)
    // Dead checkout first, with a healthy sibling in the same repo.
    addWorktree(db, ID.dead, { session: S.ok, repo: "/repo/dead", path: "/wt/dead", branch: "feat/dead" }, base)
    addWorktree(db, ID.sib, { session: S.ok, repo: "/repo/dead", path: "/wt/sib", branch: "feat/sib" }, base)
    // Separate overlapped pair; one reachable owner and one unreachable owner.
    addWorktree(db, ID.a, { session: S.ok, repo: "/repo/main", path: "/wt/a", branch: "feat/a" }, base)
    addWorktree(db, ID.b, { session: S.bad, repo: "/repo/main", path: "/wt/b", branch: "feat/b" }, base)
    const conflicts = await import(join(root, "src", "waker", "conflicts.ts"))
    const fetches: Record<string, number> = {}
    const sends: Record<string, number> = {}
    const git = fakeGit(
      (p) => p === "/wt/dead",
      () => [LONG_FILE],
      (p) => {
        fetches[p] = (fetches[p] ?? 0) + 1
      },
    )
    const deliver = countSends(sends, S.bad)
    for (let i = 0; i < 100; i++) await conflicts.checkConflicts(db, { git, deliver, now: base + i * TICK_MS })
    const rows: Record<string, number> = {}
    for (const r of db
      .query(
        "select event, count(*) as c from journal where event in ('worktree.sync_failed','conflict.overlap') group by event",
      )
      .all() as { event: string; c: number }[])
      rows[r.event] = r.c
    return { fetches, sends, rows }
  } finally {
    close()
  }
}

async function syncResetCheck(root: string): Promise<{ ok: boolean; detail: string }> {
  const { db, close } = await freshLedger(root, "harness-reset-")
  try {
    const t0 = 1_700_000_000_000
    addSession(db, S.reset, t0)
    addWorktree(db, ID.reset, { session: S.reset, repo: "/repo/r", path: "/wt/r", branch: "feat/r" }, t0)
    const conflicts = await import(join(root, "src", "waker", "conflicts.ts"))
    let fail = true
    let fetches = 0
    const git = fakeGit(
      () => fail,
      () => [],
      () => {
        fetches++
      },
    )
    const deliver = async () => ({ ok: true, via: "fake" })
    const tick = (ms: number) => conflicts.checkConflicts(db, { git, deliver, now: t0 + ms })
    await tick(0) // fail once
    fail = false
    await tick(H) // successful sync resets the fail count
    fail = true
    for (let i = 2; i <= 6; i++) await tick(i * H) // 5 new failures allowed
    await tick(7 * H) // 6th within 24 h skipped
    await tick(26 * H) // 24 h after the first post-reset failure: retry allowed
    const fails = (
      db.query("select count(*) as c from journal where event = 'worktree.sync_failed'").get() as { c: number }
    ).c
    return { ok: fetches === 8 && fails === 7, detail: `fetches=${fetches} sync_failed=${fails} (want 8, 7)` }
  } finally {
    close()
  }
}

async function retry24hCheck(root: string): Promise<{ ok: boolean; detail: string }> {
  const { db, close } = await freshLedger(root, "harness-overlap24-")
  try {
    const t0 = 1_700_000_000_000
    addSession(db, S.one, t0)
    addSession(db, S.two, t0)
    addWorktree(db, ID.ra, { session: S.one, repo: "/repo/o", path: "/wt/ra", branch: "feat/ra" }, t0)
    addWorktree(db, ID.rb, { session: S.two, repo: "/repo/o", path: "/wt/rb", branch: "feat/rb" }, t0)
    const conflicts = await import(join(root, "src", "waker", "conflicts.ts"))
    const sends: Record<string, number> = {}
    const git = fakeGit(
      () => false,
      () => ["r.txt"],
    )
    const deliver = countSends(sends, S.two)
    for (const ms of [0, H, 2 * H, 3 * H, 4 * H, 5 * H, DAY, DAY + 5 * 60_000])
      await conflicts.checkConflicts(db, { git, deliver, now: t0 + ms })
    const ok = sends[S.one] === 1 && sends[S.two] === 6
    return { ok, detail: `sends=${JSON.stringify(sends)} (want reachable 1, unreachable 6)` }
  } finally {
    close()
  }
}

async function overlapChangeCheck(root: string): Promise<{ ok: boolean; detail: string }> {
  const { db, close } = await freshLedger(root, "harness-overlap-")
  try {
    const t0 = 1_700_000_000_000
    for (const id of [S.one, S.two, S.three]) addSession(db, id, t0)
    addWorktree(db, ID.a, { session: S.one, repo: "/repo/m", path: "/wt/a", branch: "feat/a" }, t0)
    addWorktree(db, ID.b, { session: S.two, repo: "/repo/m", path: "/wt/b", branch: "feat/b" }, t0)
    const conflicts = await import(join(root, "src", "waker", "conflicts.ts"))
    let files = [LONG_FILE]
    const sends: Record<string, number> = {}
    const git = fakeGit(
      () => false,
      () => files,
    )
    const deliver = countSends(sends, "")
    const tick = (i: number) => conflicts.checkConflicts(db, { git, deliver, now: t0 + i * TICK_MS })
    await tick(0)
    await tick(1) // unchanged: no new notices
    files = [LONG_FILE_CHANGED]
    await tick(2) // changed files: notify again
    db.query("update worktrees set session_id = ? where id = ?").run(S.three, ID.b)
    await tick(3) // changed owner: notify the new owner
    const ok = sends[S.one] === 2 && sends[S.two] === 2 && sends[S.three] === 1
    return { ok, detail: `sends=${JSON.stringify(sends)}` }
  } finally {
    close()
  }
}

function checkNew(m: ConflictMetrics): string[] {
  const errs: string[] = []
  const dead = m.fetches["/wt/dead"] ?? 0
  const sibling = m.fetches["/wt/sib"] ?? 0
  const overlapRepo = (m.fetches["/wt/a"] ?? 0) + (m.fetches["/wt/b"] ?? 0)
  const okSends = m.sends[S.ok] ?? 0
  const badSends = m.sends[S.bad] ?? 0
  const syncFails = m.rows["worktree.sync_failed"] ?? 0
  const overlapRows = m.rows["conflict.overlap"] ?? 0
  if (dead < 1 || dead > 5) errs.push(`dead worktree fetches ${dead}, want 1..5`)
  if (sibling !== 100) errs.push(`healthy sibling fetches ${sibling}, want 100`)
  if (overlapRepo !== 100) errs.push(`overlap repo fetches ${overlapRepo}, want 100`)
  if (okSends !== 1) errs.push(`reachable owner sends ${okSends}, want 1`)
  if (badSends < 2 || badSends > 5) errs.push(`unreachable owner sends ${badSends}, want 2..5`)
  if (syncFails !== dead) errs.push(`sync_failed rows ${syncFails}, want ${dead}`)
  if (overlapRows > badSends + 1) errs.push(`overlap rows ${overlapRows}, want at most ${badSends + 1}`)
  return errs
}

function harnessDir(root: string): string {
  return resolve(root.endsWith("harness") ? root : join(root, "harness"))
}

async function main(): Promise<void> {
  if (process.argv[2] === "child") {
    await child(Number(process.argv[3] ?? 1), process.argv[4] ?? ROOT)
    return
  }
  let failed = false
  console.log(
    `stress: processes=${LEVELS.join(",")} x ${CALLS} core.decide tool.before calls (temp HOME + ledger per level)`,
  )
  const cmpIdx = process.argv.indexOf("--compare")
  const baseRoot = cmpIdx > 0 && process.argv[cmpIdx + 1] ? harnessDir(process.argv[cmpIdx + 1]!) : null
  const currentRoot = resolve(ROOT)
  if (baseRoot) for (const level of LEVELS) if (!(await runLevel(baseRoot, "base", level))) failed = true
  for (const level of LEVELS) if (!(await runLevel(currentRoot, "current", level))) failed = true

  if (baseRoot) console.log(`conflict base: ${JSON.stringify(await conflictScenario(baseRoot))}`)
  const now = await conflictScenario(currentRoot)
  console.log(`conflict new:  ${JSON.stringify(now)}`)
  const errs = checkNew(now)
  const reset = await syncResetCheck(currentRoot)
  const retry = await retry24hCheck(currentRoot)
  const changed = await overlapChangeCheck(currentRoot)
  console.log(`sync reset: ${reset.ok ? "ok" : "FAIL"} ${reset.detail}`)
  console.log(`retry 24h: ${retry.ok ? "ok" : "FAIL"} ${retry.detail}`)
  console.log(`overlap change: ${changed.ok ? "ok" : "FAIL"} ${changed.detail}`)
  if (!reset.ok) errs.push("sync reset check failed")
  if (!retry.ok) errs.push("retry after 24h check failed")
  if (!changed.ok) errs.push("overlap change check failed")
  if (errs.length) {
    for (const e of errs) console.error(`conflict: ${e}`)
    failed = true
  }
  if (failed) process.exit(1)
}

if (import.meta.main) await main()
