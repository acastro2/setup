// Background processes of a session (D20, D22): register them after a shell call, send the agent back
// when one runs unnamed at stop, and kill the unkept ones at session.end.
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { getMeta, setMeta } from "../ledger/db.ts"
import { append, scrub } from "../ledger/journal.ts"
import { git, q1, shortArg, type Env } from "./util.ts"

export interface Sample {
  pid: number
  ppid: number
  rssKb: number
  cpu: number
  ageS: number
  comm: string
  uid?: number // owner, from ps uid=; absent means unknown (never used to allow a kill by itself)
}

// Only these are agents. Anything else (systemd --user, launchd, init, a shell, tmux) is the parent of an orphan
// or of a hook run by hand, and its children are other people's work.
export const AGENT = /^(claude|opencode)$/
export const commName = (c: string | undefined): string => (c ?? "").split("/").pop() ?? ""

// [[dd-]hh:]mm:ss, what macOS prints for `etime`
function etimeSeconds(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim())
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : 0
}

function ps(age: "etimes" | "etime"): Sample[] | null {
  try {
    const r = Bun.spawnSync(["ps", "-A", "-o", `pid=,ppid=,rss=,pcpu=,uid=,${age}=,comm=`], {
      stdout: "pipe",
      stderr: "ignore",
    })
    if (r.exitCode !== 0) return null
    const out: Sample[] = []
    for (const line of r.stdout.toString().split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
      if (m)
        out.push({
          pid: Number(m[1]),
          ppid: Number(m[2]),
          rssKb: Number(m[3]),
          cpu: Number(m[4]),
          uid: Number(m[5]),
          ageS: age === "etimes" ? Number(m[6]) : etimeSeconds(m[6]),
          comm: m[7],
        })
    }
    return out
  } catch {
    return null
  }
}

// Every process on the machine. Linux has etimes; macOS only etime.
export const sampleProcesses = (): Sample[] => ps("etimes") ?? ps("etime") ?? []

const commOfSample = (all: Sample[], pid: number): string => commName(all.find((s) => s.pid === pid)?.comm)

function procComm(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim()
  } catch {
    return ""
  }
}

// The agent process: HARNESS_AGENT_PID, else the hook's parent when it is claude or opencode. 0 means no agent.
// Incident 2026-11-28: an orphaned `bun test` had systemd --user as its parent, and the sweep killed the user
// session. The in-process OpenCode server hosts many sessions, so it is never the agent of one session.
export function agentPid(all: Sample[]): number {
  const n = Number(process.env.HARNESS_AGENT_PID)
  if (Number.isInteger(n) && n > 1) return AGENT.test(commOfSample(all, n)) ? n : 0
  if (AGENT.test(commOfSample(all, process.pid))) return 0 // in-process (the OpenCode plugin)
  return process.ppid > 1 && AGENT.test(commOfSample(all, process.ppid)) ? process.ppid : 0
}

const agentKey = (session: string) => `agent_pid:${session}`

// The agent process of the running hook: HARNESS_AGENT_PID, else the parent when it is claude or opencode.
// When running in-process inside the shared OpenCode server, return 0 so sessions do not share one agent_pid.
export function agentPidOfHook(): number {
  const env = Number(process.env.HARNESS_AGENT_PID)
  if (Number.isInteger(env) && env > 1) return env
  if (AGENT.test(procComm(process.pid))) return 0
  return process.ppid > 1 && AGENT.test(procComm(process.ppid)) ? process.ppid : 0
}

export function setAgentPid(db: Database, session: string, pid: number): void {
  if (Number.isInteger(pid) && pid > 1) setMeta(db, agentKey(session), String(pid))
}

export function getAgentPid(db: Database, session: string): number {
  const n = Number(getMeta(db, agentKey(session)))
  return Number.isInteger(n) && n > 1 ? n : 0
}

// Record this hook's agent for its session: once per prompt, one /proc read.
export function rememberAgentPid(db: Database, session: string): number {
  const pid = agentPidOfHook()
  if (pid > 1) setAgentPid(db, session, pid)
  return pid
}

// pid -> live sessions that recorded this pid as their agent root.
export function liveAgentRoots(db: Database): Map<number, string[]> {
  const rows = db.query("select id from sessions where ended_at is null").all() as { id: string }[]
  const out = new Map<number, string[]>()
  for (const r of rows) {
    const pid = getAgentPid(db, r.id)
    if (pid <= 1) continue
    out.set(pid, [...(out.get(pid) ?? []), r.id])
  }
  return out
}

export const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Everything below root(s), root(s) excluded.
export function descendants(all: Sample[], roots: number | number[]): Set<number> {
  const kids = new Map<number, number[]>()
  for (const s of all) kids.set(s.ppid, [...(kids.get(s.ppid) ?? []), s.pid])
  const seen = new Set<number>()
  const todo = Array.isArray(roots) ? [...roots] : [roots]
  for (let p = todo.pop(); p !== undefined; p = todo.pop())
    for (const k of kids.get(p) ?? []) if (!seen.has(k)) (seen.add(k), todo.push(k))
  return seen
}

// The hook process and every ancestor of it: never a target, or the hook kills itself or its caller.
export function selfAndAncestors(all: Sample[]): Set<number> {
  const parent = new Map(all.map((s) => [s.pid, s.ppid]))
  const out = new Set<number>([process.pid, process.ppid])
  for (let p = parent.get(process.pid); p && p > 1 && !out.has(p); p = parent.get(p)) out.add(p)
  return out
}

// pids of every live keep_process row, and everything below them.
export function keptPids(db: Database, all: Sample[]): Set<number> {
  const rows = db.query("select pid from processes where keep = 1 and ended_at is null").all() as { pid: number }[]
  const out = new Set<number>()
  for (const r of rows) {
    out.add(r.pid)
    for (const d of descendants(all, r.pid)) out.add(d)
  }
  return out
}

// [pid, comm] of every parent of pid, nearest first, up to pid 1. The pid itself is not in it.
export function ancestry(all: Sample[], pid: number): [number, string][] {
  const by = new Map(all.map((s) => [s.pid, s]))
  const out: [number, string][] = []
  const seen = new Set([pid])
  for (let p = by.get(pid)?.ppid; p !== undefined && p > 0 && !seen.has(p); p = by.get(p)?.ppid) {
    seen.add(p)
    out.push([p, commName(by.get(p)?.comm)])
    if (p === 1) break
  }
  return out
}

// Ancestor pids (> 1) of pid, nearest first. The pid itself is not in it.
export function ancestorsOf(all: Sample[], pid: number): number[] {
  return ancestry(all, pid)
    .filter(([p]) => p > 1)
    .map(([p]) => p)
}

const isLinux = process.platform === "linux"

export function readCgroup(pid: number | "self"): string {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8")
  } catch {
    return ""
  }
}

export function cgroupPath(pid: number | "self"): string | null {
  if (!isLinux) return null
  const line = readCgroup(pid)
    .split("\n")
    .find((l) => l.startsWith("0::"))
  return line ? line.slice(3).trim() : null
}

const RECENT_MS = 120_000 // a registered process must have started this close to the tool call
const WINDOW_MARGIN_MS = 1000 // a silent background process may start this long before the call's time stamp
export const START_TOL_MS = 1500 // two reads of one process's start time differ by clock jitter and, on macOS, whole seconds
export const KILL_GRACE_MS = 1500 // spec says 2 s; the adapters time the core out at 2.5 s, so SIGKILL must come earlier
export const SESSION_END_BUDGET_MS = 1700 // total bound for session.end cleanup so journaling completes under DECIDE_TIMEOUT_MS (2.5 s)
export const SWEEP_VICTIM_CAP = 25 // FMEA K2: refuse sweep when too many victims match

const SWEEP_GRACE_MS = 500
const BG_CMD = /\b(nohup|setsid|disown)\b|(?<![&>|])&(?![&>])/
const BG_OUT = /running in background|started in background|moved to background/i
const LISTEN = [
  /listening (?:on|at)\b[^\n]*?(?::|\bport\s+)(\d{2,5})\b/gi,
  /Local:\s+https?:\/\/[^\s]+:(\d{2,5})/g,
  /started server on .*:(\d{2,5})/gi,
  /Serving HTTP on \S+ port (\d{2,5})/g,
]
const CMD_PORT =
  /(?:http\.server\s+|--port[= ]|--listen[= ]|\s-p\s*|(?:localhost|0\.0\.0\.0|127\.0\.0\.1|\*):)(\d{2,5})\b/g
const OUT_PID = [/\bpid[:=\s#]+(\d{2,7})\b/gi, /^\[\d+\]\s+(\d{2,7})\s*$/gm]
const LONE_PID = /^\s*(\d{2,7})\s*$/gm // only with `$!` in the command

export const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16)

export interface Proc {
  cmd: string
  startMs: number
}

const sameProc = (a: Proc, b: Proc): boolean =>
  Math.abs(a.startMs - b.startMs) <= START_TOL_MS && hash(a.cmd) === hash(b.cmd)

function sameStart(db: Database, session: string, pid: number, startedAt: number | null, startMs: number): boolean {
  if (startedAt != null && Math.abs(startMs - startedAt) <= START_TOL_MS) return true
  const rec = q1<{ s: number | null }>(
    db,
    "select json_extract(data_json, '$.startMs') as s from journal where session_id = ? and event = 'process.registered' and json_extract(data_json, '$.pid') = ? order by seq desc limit 1",
    session,
    pid,
  )
  return rec?.s != null && Math.abs(startMs - rec.s) <= START_TOL_MS
}

// When the process started, in epoch ms, or null. Linux: /proc/<pid>/stat field 22 (ticks since boot, 100 per
// second on every mainstream kernel) plus the boot time. macOS: `ps -o lstart=`, with whole-second resolution.
export function startTimeMs(pid: number): number | null {
  try {
    if (isLinux) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) // the name in field 2 may hold spaces
      const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0])
      return Number.isFinite(ticks) && Number.isFinite(uptime)
        ? Math.round(Date.now() - uptime * 1000 + ticks * 10)
        : null
    }
    // lstart prints local time with no zone. Ask for UTC and say so, or a TZ mismatch between this process and
    // ps (bun test runs in UTC) shifts every start by the UTC offset and the process looks hours old.
    const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, TZ: "UTC" },
    })
    const t = Date.parse(`${r.stdout.toString().trim()} UTC`)
    return Number.isNaN(t) ? null : t
  } catch {
    return null
  }
}

// The live process behind a pid, or null: dead, zombie, or owned by someone else.
export function procInfo(pid: number): Proc | null {
  if (!Number.isInteger(pid) || pid <= 1) return null
  try {
    process.kill(pid, 0)
  } catch {
    return null
  }
  try {
    const r = Bun.spawnSync(["ps", "-ww", "-o", "stat=,etime=,args=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    })
    const m = /^\s*(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(r.stdout.toString().split("\n")[0] ?? "")
    if (!m || m[1].startsWith("Z")) return null
    const secs = Number(m[2] ?? 0) * 86400 + Number(m[3] ?? 0) * 3600 + Number(m[4]) * 60 + Number(m[5])
    return { cmd: m[6].trim(), startMs: startTimeMs(pid) ?? Date.now() - secs * 1000 }
  } catch {
    return null
  }
}

// The folder of a process: /proc/<pid>/cwd on Linux, lsof on macOS. Null when unreadable (another user's process).
function cwdOf(pid: number): string | null {
  try {
    if (isLinux) return readlinkSync(`/proc/${pid}/cwd`)
    const r = Bun.spawnSync(["lsof", "-a", "-p", String(pid), "-d", "cwd", "-Fn"], { stdout: "pipe", stderr: "ignore" })
    return /^n(.+)$/m.exec(r.stdout.toString())?.[1] ?? null
  } catch {
    return null
  }
}

// Every TCP listener on the machine, with its port: one `ss` call (lsof on macOS).
// A scan costs ~15 ms, and most tool.after calls that name a port name one nothing listens on (a Docker error,
// a doc URL, a version string), so the result is reused for LISTENER_TTL_MS. A server this call starts is a
// descendant of the agent, which `descendants` still finds, so the cache can only hide a listener outside
// this agent's tree. `silentBackground` asks for a fresh scan: attributing a listener is its whole job.
const LISTENER_TTL_MS = 2000
function listeners(fresh = false): Map<number, number> {
  const cacheFile = join(
    process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness"),
    "listeners.json",
  )
  if (!fresh) {
    try {
      const c = JSON.parse(readFileSync(cacheFile, "utf8")) as { at: number; pids: [number, number][] }
      if (Date.now() - c.at < LISTENER_TTL_MS) return new Map(c.pids)
    } catch {}
  }
  const out = scanListeners()
  try {
    writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), pids: [...out] }))
  } catch {} // the state dir may not exist yet; the scan still answers
  return out
}

function scanListeners(): Map<number, number> {
  const out = new Map<number, number>()
  try {
    if (isLinux) {
      const r = Bun.spawnSync(["ss", "-ltnpH"], { stdout: "pipe", stderr: "ignore" })
      for (const line of r.stdout.toString().split("\n")) {
        const port = Number(/^\S+\s+\S+\s+\S+\s+\S*:(\d+)\s/.exec(line)?.[1])
        for (const m of line.matchAll(/pid=(\d+)/g)) if (port && !out.has(Number(m[1]))) out.set(Number(m[1]), port)
      }
    } else {
      const r = Bun.spawnSync(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], { stdout: "pipe", stderr: "ignore" })
      let pid = 0
      for (const line of r.stdout.toString().split("\n")) {
        if (line.startsWith("p")) pid = Number(line.slice(1))
        else if (line.startsWith("n") && pid && !out.has(pid)) out.set(pid, Number(/:(\d+)$/.exec(line)?.[1]))
      }
    }
  } catch {}
  return out
}

const real = (p: string): string | null => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

function sessionFolderRoots(callCwd: string, repo?: string | null): string[] {
  const top = callCwd ? git(["rev-parse", "--show-toplevel"], callCwd) : { ok: false, out: "" }
  // A shared folder (/, a temp root, $HOME) is no session's folder: under it, one session would claim another's
  // processes (seen in the combined test run: a /tmp call claimed leftovers of other tests).
  const shared = new Set(
    [sep, "/tmp", "/private/tmp", tmpdir(), process.env.TMPDIR ?? "", homedir()].map((p) =>
      p ? (real(p.replace(/\/+$/, "") || sep) ?? p) : "",
    ),
  )
  return [callCwd, top.ok ? top.out : "", repo ?? ""]
    .map((p) => (p ? real(p) : null))
    .filter((p): p is string => !!p && !shared.has(p))
}

function verifiedSessionAgentRoot(db: Database, session: string, all: Sample[]): number {
  const me = typeof process.getuid === "function" ? process.getuid() : -1
  const candidates = [getAgentPid(db, session), agentPid(all)].filter((p) => p > 1)
  for (const root of candidates) {
    const s = all.find((x) => x.pid === root)
    if (!s) continue
    if (me >= 0 && s.uid !== undefined && s.uid !== me) continue
    if (AGENT.test(commName(s.comm))) return root
  }
  return 0
}

function belongsToSession(db: Database, session: string, pid: number, all: Sample[], callCwd = ""): boolean {
  const me = typeof process.getuid === "function" ? process.getuid() : -1
  const s = all.find((x) => x.pid === pid)
  if (s && me >= 0 && s.uid !== undefined && s.uid !== me) return false
  const root = verifiedSessionAgentRoot(db, session, all)
  if (root > 1 && descendants(all, root).has(pid)) return true
  const sess = q1<{ cwd: string | null; repo: string | null }>(
    db,
    "select cwd, repo from sessions where id = ?",
    session,
  )
  const roots = sessionFolderRoots(callCwd || sess?.cwd || "", sess?.repo)
  if (!roots.length) return false
  const cwd = cwdOf(pid)
  const realCwd = cwd ? (real(cwd) ?? cwd) : null
  return !!realCwd && roots.some((r) => realCwd === r || realCwd.startsWith(r + sep))
}

// Ownership gate for the keep_process MCP tool (called before lifecycle.keepProcess).
export function assertCanManageProcess(db: Database, session: string, pid: number, _keep: boolean): void {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`bad pid: ${pid}`)
  const all = sampleProcesses()
  if (selfAndAncestors(all).has(pid)) throw new Error(`cannot manage harness or ancestor pid ${pid}`)
  // Already owned by this session: toggling keep is always allowed.
  if (q1(db, "select 1 as x from processes where session_id = ? and pid = ? and ended_at is null", session, pid)) return

  const cur = procInfo(pid)
  if (!cur) throw new Error(`pid ${pid} is not a live process`)

  // Never let another session touch a process kept by any session (even an ended one).
  const keptByOther = db
    .query(
      `select session_id, started_at from processes
       where pid = ? and keep = 1 and ended_at is null and (session_id is null or session_id != ?)`,
    )
    .all(pid, session) as { session_id: string | null; started_at: number | null }[]
  if (keptByOther.some((o) => !o.session_id || sameStart(db, o.session_id, pid, o.started_at, cur.startMs))) {
    throw new Error(`pid ${pid} is kept by another session`)
  }
  if (keptPids(db, all).has(pid)) {
    throw new Error(`pid ${pid} is inside a kept process tree`)
  }

  // Never let another session claim a process owned by another live session.
  const ownedByOther = db
    .query(
      `select p.session_id, p.started_at from processes p join sessions s on s.id = p.session_id
       where p.pid = ? and p.ended_at is null and p.session_id != ? and s.ended_at is null`,
    )
    .all(pid, session) as { session_id: string; started_at: number | null }[]
  if (ownedByOther.some((o) => sameStart(db, o.session_id, pid, o.started_at, cur.startMs))) {
    throw new Error(`pid ${pid} is owned by another live session`)
  }

  if (!belongsToSession(db, session, pid, all)) {
    throw new Error(`pid ${pid} does not belong to session ${session} (not in its agent tree or session folder)`)
  }
}

// A background shell call prints no PID. Find what it left behind: processes that started in the call's window,
// listen on a TCP port or descend from this agent, and run inside the session's folder (the call's cwd or its git toplevel).
function silentBackground(ev: Env["ev"], input: Record<string, unknown>): Map<number, number | null> {
  const found = new Map<number, number | null>()
  const callCwd = String(input.cwd ?? ev.cwd ?? "")
  if (!callCwd) return found
  const roots = sessionFolderRoots(callCwd)
  if (!roots.length) return found
  const inside = (cwd: string) => roots.some((r) => cwd === r || cwd.startsWith(r + sep))
  const since = ev.time - WINDOW_MARGIN_MS

  const ports = listeners(true)
  // Children of this process and of a verified agent only: an unverified parent may be PID 1 or systemd --user,
  // whose descendants are every process of the user (sweep incident 2026-11-28).
  const procs = sampleProcesses()
  const agent = agentPid(procs)
  const candidates = new Set([...ports.keys(), ...descendants(procs, agent > 1 ? [process.pid, agent] : [process.pid])])
  for (const pid of candidates) {
    if (pid <= 1 || pid === process.pid || pid === process.ppid) continue
    const start = startTimeMs(pid)
    if (start === null || start < since) continue
    const cwd = cwdOf(pid)
    if (cwd && inside(cwd)) found.set(pid, ports.get(pid) ?? null)
  }
  return found
}

const all = (re: RegExp, text: string): number[] => [...text.matchAll(re)].map((m) => Number(m[1])).filter((n) => n > 1)

// tool.after of a shell call: record the background processes and listening servers it left behind.
export function registerShellProcesses(env: Env): void {
  const { db, ev } = env
  if (ev.toolName !== "shell" || ev.failed) return
  const input = (ev.input ?? {}) as Record<string, unknown>
  const command = String(input.command ?? "")
  const out = ev.output ?? ""
  const background =
    input.run_in_background === true || input.background === true || BG_CMD.test(command) || BG_OUT.test(out)

  const ports = new Set<number>(LISTEN.flatMap((re) => all(re, out)))
  const pids = new Map<number, number | null>() // pid -> port
  if (background) {
    for (const p of all(CMD_PORT, command)) ports.add(p)
    for (const re of OUT_PID) for (const pid of all(re, out)) pids.set(pid, null)
    if (command.includes("$!")) for (const pid of all(LONE_PID, out)) pids.set(pid, null)
  }
  // One listener scan for every port named in the output. pidsOnPort() spawned `ss` per port (and `lsof` again
  // when it found nothing), which cost ~100 ms on a dev-server log that names three ports — the whole tool.after
  // budget, on every build or test run whose output prints a URL.
  if (ports.size) for (const [pid, port] of listeners()) if (ports.has(port)) pids.set(pid, port)
  if (input.run_in_background === true || input.background === true) {
    try {
      for (const [pid, port] of silentBackground(ev, input)) if (!pids.has(pid)) pids.set(pid, port)
    } catch {} // never fail the hook
  }

  if (!pids.size) return
  const procs = sampleProcesses()
  const protectedPids = new Set([...selfAndAncestors(procs), ...keptPids(db, procs)])
  const callCwd = String(input.cwd ?? ev.cwd ?? "")

  for (const [pid, port] of pids) {
    if (pid <= 1 || protectedPids.has(pid)) continue
    if (!belongsToSession(db, ev.session, pid, procs, callCwd)) continue
    const info = procInfo(pid)
    if (!info || info.startMs < ev.time - RECENT_MS) continue
    if (q1(db, "select 1 as x from processes where session_id = ? and pid = ? and ended_at is null", ev.session, pid))
      continue
    const others = db
      .query(
        "select session_id, started_at from processes where pid = ? and ended_at is null and session_id is not null and session_id != ? order by id",
      )
      .all(pid, ev.session) as { session_id: string; started_at: number | null }[]
    const owner = others.find((o) => sameStart(db, o.session_id, pid, o.started_at, info.startMs))?.session_id
    if (owner) {
      append(db, {
        session_id: ev.session,
        turn: env.turn,
        time: ev.time,
        event: "process.skipped",
        data: { pid, reason: "registered by another session", owner },
      })
      continue
    }
    db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, ?, 0, ?)").run(
      ev.session,
      pid,
      scrub(info.cmd).slice(0, 300),
      port,
      info.startMs,
    )
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "process.registered",
      data: { pid, port, cmdHash: hash(info.cmd), startMs: info.startMs },
    })
  }
}

export interface ProcRow {
  id: number
  pid: number
  command: string | null
  port: number | null
  keep: number | null
  started_at?: number | null
}

// Is the live process still the one we registered? A reused pid has another command line and another start time.
function same(db: Database, session: string, row: { pid: number; started_at?: number | null }, cur: Proc): boolean {
  const rec = q1<{ h: string | null; s: number | null }>(
    db,
    "select json_extract(data_json, '$.cmdHash') as h, json_extract(data_json, '$.startMs') as s from journal where session_id = ? and event = 'process.registered' and json_extract(data_json, '$.pid') = ? order by seq desc limit 1",
    session,
    row.pid,
  )
  if (rec?.h) return rec.h === hash(cur.cmd) && rec.s != null && Math.abs(cur.startMs - rec.s) <= START_TOL_MS
  return row.started_at != null && Math.abs(cur.startMs - row.started_at) <= START_TOL_MS
}

// True when a registered process row is still live and matches its registered identity (cmdHash + START_TOL_MS).
export function isRegisteredProcessAlive(
  db: Database,
  session: string,
  row: { pid: number; started_at?: number | null },
): boolean {
  const cur = procInfo(row.pid)
  return cur !== null && same(db, session, row, cur)
}

export interface LiveProcess {
  pid: number
  command: string | null
  port: number | null
}

export function liveUnkeptProcesses(db: Database, session: string): LiveProcess[] {
  const procs = db
    .query(
      "select pid, command, port from processes where session_id = ? and ended_at is null and coalesce(keep, 0) = 0 order by id",
    )
    .all(session) as { pid: number | null; command: string | null; port: number | null }[]
  return procs.filter((p): p is LiveProcess => p.pid != null && procInfo(p.pid) !== null)
}

export function liveKeptProcesses(db: Database, session: string): LiveProcess[] {
  const procs = db
    .query(
      "select pid, command, port from processes where session_id = ? and ended_at is null and keep = 1 order by id",
    )
    .all(session) as { pid: number | null; command: string | null; port: number | null }[]
  return procs.filter((p): p is LiveProcess => p.pid != null && procInfo(p.pid) !== null)
}

// This session's unended processes. A dead one gets its ended_at here; a pid with another command is left alone.
function liveRows(db: Database, session: string, now: number): { row: ProcRow; mine: boolean; cur: Proc }[] {
  const rows = db
    .query(
      "select id, pid, command, port, keep, started_at from processes where session_id = ? and ended_at is null order by id",
    )
    .all(session) as ProcRow[]
  const out: { row: ProcRow; mine: boolean; cur: Proc }[] = []
  for (const row of rows) {
    const cur = procInfo(row.pid)
    if (!cur) db.query("update processes set ended_at = ? where id = ?").run(now, row.id)
    else out.push({ row, mine: same(db, session, row, cur), cur })
  }
  return out
}

// What a reply calls a process: the first word that is not an interpreter or a flag.
const describe = (r: ProcRow) =>
  `Process ${shortArg(r.command ?? "unknown", 60)} (PID ${r.pid}${r.port ? `, port ${r.port}` : ""})`

// Journal one kill BEFORE its signal (postmortem 2026-11-28): a kill that takes the hook down is still on record,
// and src/ledger/killaudit.ts can check it. False means no row was written, and the caller must not signal.
function journalKill(
  db: Database,
  a: {
    session: string
    time: number
    all: Sample[]
    agent: number
    via: string
    pid: number
    cur: Proc
    signal: string
    extra?: Record<string, unknown>
  },
): boolean {
  try {
    append(db, {
      session_id: a.session,
      time: a.time,
      event: "process.killed",
      data: {
        pid: a.pid,
        comm: commName(a.all.find((s) => s.pid === a.pid)?.comm) || basename(a.cur.cmd.split(/\s+/)[0] ?? ""),
        cmdHash: hash(a.cur.cmd),
        startMs: a.cur.startMs,
        ancestry: ancestry(a.all, a.pid),
        session: a.session,
        agent: a.agent,
        via: a.via,
        signal: a.signal,
        ...a.extra,
      },
    })
    return true
  } catch {
    return false
  }
}

export type IdentityCheck<S> = { status: "same"; state: S } | { status: "gone" } | { status: "reused"; reason: string }

export interface TwoPhasePlan<T extends { pid: number }, S> {
  graceMs: number
  checkBeforeTerm?: (v: T) => IdentityCheck<S>
  checkBeforeKill: (v: T) => IdentityCheck<S>
  journal: (v: T, signal: "SIGTERM" | "SIGKILL", state: S | undefined) => boolean
  onSkipped?: (v: T, reason: string) => void
  signal?: (pid: number, sig: NodeJS.Signals) => void
}

// Journal-first two-phase termination: journal -> SIGTERM -> grace -> PID-reuse check -> journal -> SIGKILL.
// Shared by endSessionProcesses, sweepAgentChildren, and janitorTick.
export async function terminateTwoPhase<T extends { pid: number }, S = unknown>(
  victims: T[],
  plan: TwoPhasePlan<T, S>,
): Promise<T[]> {
  if (!victims.length) return []
  const send =
    plan.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      try {
        process.kill(pid, sig)
      } catch {}
    })

  const sent: T[] = []
  for (const v of victims) {
    let state: S | undefined
    if (plan.checkBeforeTerm) {
      const check = plan.checkBeforeTerm(v)
      if (check.status === "gone") continue
      if (check.status === "reused") {
        try {
          plan.onSkipped?.(v, check.reason)
        } catch {}
        continue
      }
      state = check.state
    }
    let logged = false
    try {
      logged = plan.journal(v, "SIGTERM", state)
    } catch {
      logged = false
    }
    if (!logged) continue
    sent.push(v)
    send(v.pid, "SIGTERM")
  }

  if (!sent.length) return sent

  const deadline = Date.now() + plan.graceMs
  while (Date.now() < deadline && sent.some((v) => plan.checkBeforeKill(v).status === "same")) {
    await Bun.sleep(50)
  }

  for (const v of sent) {
    const check = plan.checkBeforeKill(v)
    if (check.status === "gone") continue
    if (check.status === "reused") {
      try {
        plan.onSkipped?.(v, check.reason)
      } catch {}
      continue
    }
    let logged = false
    try {
      logged = plan.journal(v, "SIGKILL", check.state)
    } catch {
      logged = false
    }
    if (!logged) continue
    send(v.pid, "SIGKILL")
  }

  return sent
}

// What a kill needs to be journaled and sent: the processes (with the identity read just now) and who they hang below.
interface Victim {
  pid: number
  cur: Proc
  id?: number // processes.id of a registered one
  extra?: Record<string, unknown>
}

export interface EndSessionOpts {
  probe?: (pid: number) => Proc | null
  graceMs?: number
  deadlineMs?: number
}

// SIGTERM each victim, SIGKILL what is left after the grace time. Each signal is journaled first. Returns the victims signalled.
async function terminate(
  db: Database,
  session: string,
  time: number,
  all: Sample[],
  agent: number,
  via: string,
  grace: number,
  victims: Victim[],
  probe: (pid: number) => Proc | null = procInfo,
): Promise<Victim[]> {
  return terminateTwoPhase<Victim, Proc>(victims, {
    graceMs: grace,
    checkBeforeKill: (v) => {
      const left = probe(v.pid)
      if (!left) return { status: "gone" }
      if (!sameProc(left, v.cur)) return { status: "reused", reason: "pid reused before SIGKILL" }
      return { status: "same", state: left }
    },
    journal: (v, signal, state) =>
      journalKill(db, { session, time, all, agent, via, pid: v.pid, cur: state ?? v.cur, signal, extra: v.extra }),
    onSkipped: (v, reason) => {
      append(db, { session_id: session, time, event: "process.skipped", data: { pid: v.pid, reason } })
    },
  })
}

// session.end: SIGTERM each unkept process of the session, SIGKILL what is left after the grace time. Then sweep the
// agent's leftover children; a caller that ends a session from outside its agent (the waker) passes sweep = false.
export async function endSessionProcesses(
  db: Database,
  session: string,
  time: number,
  sweep = true,
  via = "session.end",
  opts: EndSessionOpts = {},
): Promise<number[]> {
  const todo = liveRows(db, session, time)
  const all = todo.length ? sampleProcesses() : []
  const protectedPids = new Set([...selfAndAncestors(all), ...keptPids(db, all)])
  const kill: Victim[] = []
  for (const { row, mine, cur } of todo) {
    if (row.keep) continue
    if (protectedPids.has(row.pid)) {
      append(db, {
        session_id: session,
        time,
        event: "process.skipped",
        data: { pid: row.pid, reason: "protected ancestor or kept process" },
      })
      continue
    }
    if (!mine) {
      append(db, {
        session_id: session,
        time,
        event: "process.skipped",
        data: { pid: row.pid, reason: "pid now runs another command" },
      })
      continue
    }
    const earlier = db
      .query(
        `select p.session_id, p.started_at from processes p left join sessions s on s.id = p.session_id
         where p.pid = ? and p.ended_at is null and p.session_id != ?
           and (p.keep = 1 or (p.id < ? and s.ended_at is null))
         order by p.id`,
      )
      .all(row.pid, session, row.id) as { session_id: string; started_at: number | null }[]
    const owner = earlier.find((o) => sameStart(db, o.session_id, row.pid, o.started_at, cur.startMs))?.session_id
    if (owner) {
      append(db, {
        session_id: session,
        time,
        event: "process.skipped",
        data: { pid: row.pid, reason: "registered by another session", owner },
      })
      continue
    }
    kill.push({ pid: row.pid, cur, id: row.id, extra: { port: row.port } })
  }
  const baseGrace = opts.graceMs ?? KILL_GRACE_MS
  const grace =
    opts.deadlineMs !== undefined
      ? Math.max(0, Math.min(baseGrace, opts.deadlineMs - Date.now() - (sweep ? SWEEP_GRACE_MS : 0)))
      : baseGrace
  const sent = await terminate(db, session, time, all, kill.length ? agentPid(all) : 0, via, grace, kill, opts.probe)
  for (const v of sent)
    if (v.id !== undefined) db.query("update processes set ended_at = ? where id = ?").run(time, v.id)
  const killed = sent.map((v) => v.pid)
  if (sweep) {
    const sweepGrace =
      opts.deadlineMs !== undefined
        ? Math.max(0, Math.min(SWEEP_GRACE_MS, opts.deadlineMs - Date.now()))
        : SWEEP_GRACE_MS
    killed.push(...(await sweepAgentChildren(db, session, time, sweepGrace)))
  }
  return killed
}

function sameOrChildCgroup(agentCg: string, victimCg: string): boolean {
  if (victimCg === agentCg) return true
  if (agentCg === "/") return victimCg.startsWith("/")
  return victimCg.startsWith(`${agentCg}/`)
}

// session.end sweep: what is left below the agent process (hung shells, grep, tail from tool runs). Never the agent,
// the hook or its callers, a kept process, or anything below one. The hook's parent may be claude itself.
async function sweepAgentChildren(
  db: Database,
  session: string,
  time: number,
  graceMs = SWEEP_GRACE_MS,
): Promise<number[]> {
  const all = sampleProcesses()
  const envAgent = Number(process.env.HARNESS_AGENT_PID)
  const agent = agentPid(all)
  if (agent <= 1) {
    if (Number.isInteger(envAgent) && envAgent > 1) {
      try {
        append(db, {
          session_id: session,
          time,
          event: "sweep.refused",
          reason: `HARNESS_AGENT_PID ${envAgent} is not claude or opencode`,
          data: { agent: envAgent, comm: commName(all.find((s) => s.pid === envAgent)?.comm) },
        })
      } catch {}
    }
    return []
  }
  const skip = new Set([...selfAndAncestors(all), ...keptPids(db, all), agent])
  const agentCg = cgroupPath(agent)
  const victims: Victim[] = []
  for (const pid of [...descendants(all, agent)].filter((p) => !skip.has(p))) {
    if (agentCg !== null) {
      const victimCg = cgroupPath(pid)
      if (victimCg !== null && !sameOrChildCgroup(agentCg, victimCg)) {
        try {
          append(db, {
            session_id: session,
            time,
            event: "sweep.refused",
            reason: "victim in another cgroup",
            data: { pid, agent, agentCgroup: agentCg, victimCgroup: victimCg },
          })
        } catch {}
        continue
      }
    }
    const cur = procInfo(pid)
    if (cur) victims.push({ pid, cur })
  }
  if (victims.length > SWEEP_VICTIM_CAP) {
    try {
      append(db, {
        session_id: session,
        time,
        event: "sweep.refused",
        reason: `sweep victim count ${victims.length} exceeds cap ${SWEEP_VICTIM_CAP}`,
        data: { agent, count: victims.length, cap: SWEEP_VICTIM_CAP, pids: victims.slice(0, 30).map((v) => v.pid) },
      })
    } catch {}
    return []
  }
  return (await terminate(db, session, time, all, agent, "sweep", graceMs, victims)).map((v) => v.pid)
}

// session.start: one line for the kept processes still running in this repo. Each is reported once.
export function keptProcessLine(db: Database, session: string, now: number): string | null {
  const repo = q1<{ repo: string | null }>(db, "select repo from sessions where id = ?", session)?.repo
  if (!repo) return null
  const rows = db
    .query(
      `select p.id, p.pid, p.command, p.port, p.keep from processes p join sessions s on s.id = p.session_id
       where s.repo = ? and p.keep = 1 and p.ended_at is null and p.reported_at is null order by p.id`,
    )
    .all(repo) as ProcRow[]
  const live = rows.filter((r) => {
    if (procInfo(r.pid)) return true
    db.query("update processes set ended_at = ? where id = ?").run(now, r.id)
    return false
  })
  if (!live.length) return null
  for (const r of live) db.query("update processes set reported_at = ? where id = ?").run(now, r.id)
  return `Kept processes still running in this repo: ${live.map(describe).join("; ")}. Kill them when Alex is done.`
}
