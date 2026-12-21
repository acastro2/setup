import type { Database } from "bun:sqlite"
import { append, prune } from "../ledger/journal.ts"
import { checkConflicts } from "../waker/conflicts.ts"
import { wakerTick } from "../waker/waker.ts"
import { janitorTick } from "../policies/janitor.ts"
import { runCanary } from "./canary.ts"
import { runCostDaily, runCostWeekly } from "./cost.ts"
import { runGateReport } from "./gate-report.ts"
import { leaseRenewTick } from "./lease.ts"
import { runMiner } from "./miner.ts"
import { sweepTick } from "./sweep.ts"
import { loadSyncConfig } from "../sync/config.ts"
import { syncOnce } from "../sync/client.ts"

export interface JobDef {
  name: string
  schedule: string // cron expression
  tz?: string // optional IANA timezone; defaults to host local time
  run: () => Promise<string | void>
}

export interface JobStatus {
  name: string
  schedule: string | null
  last_run_at: number | null
  last_result: string | null
  running: boolean
}

const HOUR = 3_600_000
const DAY = 24 * HOUR

type FieldMatcher = (v: number) => boolean

function parseField(expr: string, min: number, max: number, wrapSeven = false): FieldMatcher | null {
  if (expr === "*") return () => true
  if (expr.startsWith("*/")) {
    const step = Number(expr.slice(2))
    if (!Number.isInteger(step) || step <= 0) return null
    return (v) => (v - min) % step === 0
  }
  if (!/^\d+$/.test(expr)) return null
  const n = Number(expr)
  if (n < min || n > max) return null
  const target = wrapSeven && n === 7 ? 0 : n
  return (v) => v === target
}

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const tzFmtCache = new Map<string, Intl.DateTimeFormat>()

function tzFmt(tz: string): Intl.DateTimeFormat {
  let fmt = tzFmtCache.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    })
    tzFmtCache.set(tz, fmt)
  }
  return fmt
}

function timeParts(t: number, tz?: string): { min: number; hour: number; dom: number; mon: number; dow: number } {
  const d = new Date(t)
  if (!tz) {
    return {
      min: d.getMinutes(),
      hour: d.getHours(),
      dom: d.getDate(),
      mon: d.getMonth() + 1,
      dow: d.getDay(),
    }
  }
  let min = 0
  let hour = 0
  let dom = 1
  let mon = 1
  let dow = 0
  for (const p of tzFmt(tz).formatToParts(d)) {
    if (p.type === "minute") min = Number(p.value)
    else if (p.type === "hour") hour = p.value === "24" ? 0 : Number(p.value)
    else if (p.type === "day") dom = Number(p.value)
    else if (p.type === "month") mon = Number(p.value)
    else if (p.type === "weekday") dow = WEEKDAY[p.value] ?? 0
  }
  return { min, hour, dom, mon, dow }
}

interface ParsedSchedule {
  minM: FieldMatcher
  hourM: FieldMatcher
  domM: FieldMatcher
  monM: FieldMatcher
  dowM: FieldMatcher
  bothDays: boolean
}

function parseSchedule(schedule: string): ParsedSchedule | null {
  const parts = schedule.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const minM = parseField(parts[0], 0, 59)
  const hourM = parseField(parts[1], 0, 23)
  const domM = parseField(parts[2], 1, 31)
  const monM = parseField(parts[3], 1, 12)
  const dowM = parseField(parts[4], 0, 7, true)
  if (!minM || !hourM || !domM || !monM || !dowM) return null
  return { minM, hourM, domM, monM, dowM, bothDays: parts[2] !== "*" && parts[4] !== "*" }
}

function matchesAt(s: ParsedSchedule, t: number, tz?: string): boolean {
  const p = timeParts(t, tz)
  if (!s.minM(p.min) || !s.hourM(p.hour) || !s.monM(p.mon)) return false
  const domOk = s.domM(p.dom)
  const dowOk = s.dowM(p.dow)
  return s.bothDays ? domOk || dowOk : domOk && dowOk
}

// Local time zone by default (matching Bun.cron), or an explicit IANA tz such as "America/Chicago".
export function lastFire(schedule: string, now: number, tz?: string): number | null {
  const s = parseSchedule(schedule)
  if (!s) return null
  const start = Math.floor(now / 60_000) * 60_000
  const maxSteps = 8 * 24 * 60
  for (let i = 0; i <= maxSteps; i++) {
    const t = start - i * 60_000
    if (matchesAt(s, t, tz)) return t
  }
  return null
}

export function builtinJobs(db: Database): JobDef[] {
  return [
    {
      name: "prune",
      schedule: "0 3 * * *",
      run: async () => {
        const n = prune(db, 14 * DAY)
        db.exec("PRAGMA incremental_vacuum")
        return `ok: pruned ${n} journal rows`
      },
    },
    {
      name: "waker",
      schedule: "*/2 * * * *",
      run: async () => {
        await wakerTick(db)
        return "ok"
      },
    },
    {
      name: "janitor",
      schedule: "*/2 * * * *",
      run: async () => {
        const { killed } = await janitorTick(db, Date.now())
        return `ok: killed ${killed.length} slow test/build run(s)`
      },
    },
    {
      name: "sweep",
      schedule: "*/30 * * * *",
      run: async () => {
        const r = sweepTick(db, Date.now())
        return `ok: closed ${r.closed.length} idle session(s), removed ${r.removed.length + r.gone.length} worktree(s), kept ${r.kept.length}`
      },
    },
    {
      name: "lease",
      schedule: "*/5 * * * *",
      run: async () => {
        const r = leaseRenewTick(db, Date.now())
        return `ok: renewed ${r.renewed.length} lease(s), expired ${r.expired.length}`
      },
    },
    {
      name: "sync",
      schedule: "* * * * *",
      run: async () => {
        if (!loadSyncConfig()) return "skipped: sync not configured"
        const r = await syncOnce(db)
        return `ok: pushed ${r.journal} journal, ${r.state} state in ${r.batches} batch(es); ${r.remaining} pending`
      },
    },
    {
      name: "conflicts",
      schedule: "*/5 * * * *",
      run: async () => {
        const r = await checkConflicts(db)
        const conflicts = r.filter((x) => x.sync_state === "conflict").length
        const rebased = r.filter((x) => x.rebased).length
        return `ok: checked ${r.length} worktree(s), ${conflicts} conflict(s), ${rebased} rebased`
      },
    },
    { name: "correction-miner", schedule: "0 9 * * 1", run: () => runMiner(db) }, // D57
    { name: "canary", schedule: "0 10 * * 1", run: () => runCanary(db) }, // D63
    { name: "gate-report", schedule: "0 18 * * 5", tz: "America/Chicago", run: () => runGateReport(db) }, // weekly Friday 18:00 America/Chicago; next run Friday 2026-12-11 18:00 America/Chicago
    { name: "cost-daily", schedule: "*/30 * * * *", run: () => runCostDaily(db) },
    { name: "cost-weekly", schedule: "0 8 * * 1", tz: "America/Chicago", run: () => runCostWeekly(db) }, // weekly Monday 08:00 America/Chicago
  ]
}

// The MCP tool reads the table directly: the running `harness serve` owns the schedule and the run state.
export function status(db: Database): Omit<JobStatus, "running">[] {
  return db.query("select name, schedule, last_run_at, last_result from jobs order by name").all() as Omit<
    JobStatus,
    "running"
  >[]
}

// The agent cannot run a job itself. It journals a request, and `harness serve` picks it up (startJobs polls).
export function requestRun(db: Database, name: string): { requested: string } {
  const known = new Set([...builtinJobs(db).map((j) => j.name), ...status(db).map((j) => j.name)])
  if (!known.has(name)) throw new Error(`unknown job: ${name} (known: ${[...known].sort().join(", ")})`)
  append(db, { session_id: null, event: "job.requested", data: { job: name } })
  return { requested: name }
}

export function startJobs(
  db: Database,
  opts: { jobs?: JobDef[]; pollMs?: number } = {},
): { stop(): void; status(): JobStatus[]; runNow(name: string): Promise<string> } {
  const defs = new Map<string, JobDef>()
  for (const j of [...builtinJobs(db), ...(opts.jobs ?? [])]) defs.set(j.name, j)
  const running = new Set<string>()

  const upsert = db.query(
    "insert into jobs(name, schedule) values(?, ?) on conflict(name) do update set schedule = excluded.schedule",
  )
  for (const j of defs.values()) upsert.run(j.name, j.schedule)
  const names = [...defs.keys()]
  if (names.length) db.query(`delete from jobs where name not in (${names.map(() => "?").join(", ")})`).run(...names)
  else db.exec("delete from jobs")

  async function runNow(name: string): Promise<string> {
    const j = defs.get(name)
    if (!j) throw new Error(`unknown job: ${name}`)
    if (running.has(name)) return "skipped: already running"
    running.add(name)
    let result: string
    try {
      result = (await j.run()) ?? "ok"
    } catch (e) {
      result = `error: ${(e as Error).message}`
    } finally {
      running.delete(name)
    }
    try {
      const seq = append(db, {
        session_id: null,
        event: "job.run",
        outcome: result.startsWith("error") ? "error" : "ok",
        reason: result,
        data: { job: name },
      })
      db.query("update jobs set last_run_at = ?, last_result = ?, last_seq = ? where name = ?").run(
        Date.now(),
        result,
        seq,
        name,
      )
    } catch {
      // a locked or closed ledger must not reject or leak running state
    }
    return result
  }

  const crons = [...defs.values()].map((j) => {
    if (!j.tz) return Bun.cron(j.schedule, () => void runNow(j.name))
    const parsed = parseSchedule(j.schedule)
    return Bun.cron("* * * * *", () => {
      if (parsed && matchesAt(parsed, Math.floor(Date.now() / 60_000) * 60_000, j.tz)) void runNow(j.name)
    })
  })

  // A job.requested row newer than the job's last run means an agent asked for a run (job_run_now).
  const pending = db.query(
    `select 1 as x from journal j join jobs b on b.name = ?
     where j.event = 'job.requested' and json_extract(j.data_json, '$.job') = ? and j.time > coalesce(b.last_run_at, 0) limit 1`,
  )
  const lastRun = db.query("select last_run_at from jobs where name = ?")
  function catchUp() {
    const now = Date.now()
    for (const j of defs.values()) {
      if (running.has(j.name)) continue
      const fire = lastFire(j.schedule, now, j.tz)
      if (fire === null) continue
      const prev = lastFire(j.schedule, fire - 60_000, j.tz)
      if (prev !== null && fire - prev <= HOUR) continue
      const row = lastRun.get(j.name) as { last_run_at: number | null } | null
      // A job that never ran waits for its schedule: catch-up must not start a job's first run (correction-miner).
      if (row?.last_run_at == null) continue
      // 5 min slack: a cron run can be stamped just before its fire minute (prune at 02:59:26 for 03:00, 2026-12-01).
      if (fire > (row?.last_run_at ?? 0) + 5 * 60_000) void runNow(j.name)
    }
  }

  catchUp()

  const poll = setInterval(() => {
    try {
      for (const name of defs.keys()) if (!running.has(name) && pending.get(name, name)) void runNow(name)
      catchUp()
    } catch {
      // a locked or closed ledger: try again on the next tick
    }
  }, opts.pollMs ?? 10_000)

  return {
    stop: () => {
      crons.forEach((c) => c.stop())
      clearInterval(poll)
    },
    status: () => status(db).map((r) => ({ ...r, running: running.has(r.name) })),
    runNow,
  }
}
