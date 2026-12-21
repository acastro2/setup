// Janitor: kill slow test/build runs, and test/build/dev runs that no live session owns any more.
// Alex 2026-11-30: agents leave vitest and pnpm builds running for minutes and the machine dies. Then a `burn`
// showed 30+ `canon-generate.mjs` and 16 `nodemon.js` aged ~2 h with no agent above them: the old janitor only
// walked live session trees, so an orphan was invisible. And it killed a `git commit` chain because the commit
// message named a runner.
// Alex 2026-12-02: under a 30-agent swarm, CPU contention inflates wall time even when a run is healthy, so
// rule 1 measures process-tree CPU time (60 s) with a 10 min wall-time backstop for hung runs.
//
// Three kinds of target, all decided from the command word of a real shell segment (never a word in a quote):
//  1. in a live session tree: a test or build run using 60 s of CPU, or hung past 10 min wall. The agent is told.
//  2. orphaned (reparented to pid 1 / systemd / init, or still under harness-agents/) with no live session above: a test or build run older than 10 min wall.
//  3. orphaned: a long dev server (nodemon, vite, next dev, playwright-mcp) older than 30 min wall.
// Orphan kills are journaled with reason "orphan" and are never announced, because no session owns them.
// Never signalled: pid 1, systemd/init, the harness and its own scripts, a keep_process tree, another user's process.
import type { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { append } from "../ledger/journal.ts"
import { PARENT_GROUP } from "./cgroup.ts"
import {
  AGENT,
  ancestorsOf,
  ancestry,
  descendants,
  isAlive,
  keptPids,
  liveAgentRoots,
  readCgroup,
  sampleProcesses,
  selfAndAncestors,
  START_TOL_MS,
  startTimeMs,
  terminateTwoPhase,
  type Sample,
} from "./processes.ts"

export const MAX_CPU_S = 60 // a test or build run in a live session tree that uses this much tree CPU is killed
export const MAX_WALL_S = 10 * 60 // a hung test or build run in a live session tree, older than this wall time, is killed
export const ORPHAN_AGE_S = 10 * 60 // an orphaned test or build run, older than this, is killed
export const ORPHAN_DEV_AGE_S = 30 * 60 // an orphaned dev server, older than this, is killed
const ESCALATE_MS = 5_000 // SIGKILL what is still alive this long after SIGTERM
const TELL_MS = 10 * 60_000 // a kill is announced on the next prompt within this window
const CMD_CAP = 200

// A test or build RUN, not every use of the tool: `pnpm install`, `npm run dev`, a `vite` dev server and a
// `docker build` are legitimately slow, so they are never matched here (Alex, 2026-11-30).
const RUNNER_PROGS = /^(vitest|jest|esbuild|webpack|tsc|pytest)$/
// Long-lived dev servers: only killed when orphaned, and only after 30 min.
const DEV_PROGS = /^(vite|nodemon|nodemon\.js|playwright-mcp)$/
// Programs that wrap another command: strip them, then look at the real command word.
const WRAPPERS = new Set([
  "exec",
  "time",
  "timeout",
  "nice",
  "ionice",
  "nohup",
  "sudo",
  "env",
  "command",
  "builtin",
  "stdbuf",
  "setsid",
  "unbuffer",
  "chrt",
  "taskset",
])
const TAKES_VALUE = new Set([
  "-u",
  "-g",
  "-n",
  "-c",
  "-p",
  "-s",
  "-U",
  "-G",
  "--user",
  "--group",
  "--nice",
  "--chdir",
  "--gid",
  "--uid",
])
// The harness's own long-running scripts: a replay or a verify takes minutes on purpose and is never a stray run.
const HARNESS_OWNED =
  /harness\/(?:src\/eval\/(?:replay|corpus)\.ts|src\/proof\/run-verify\.ts|bin\/harness(?:-service)?|src\/cli\.ts)|harness[^\s]*\/canon-generate\.mjs|\/harness-verify-[A-Za-z0-9_-]+/
const REAPER = /^(systemd|init)$/
// `sh -c "npm ci; vitest run"`: the wrapper's tree CPU holds the reaped install too (82 s, seen live 2026-12-04).
// The runner it starts is its own process and is judged on its own tree.
const SHELL_WRAPPER = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-c\s/

const cmdline = (pid: number): string => {
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean)
    if (parts.length) return parts.join(" ").trim()
  } catch {}
  try {
    const r = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
    return r.stdout.toString().trim()
  } catch {
    return ""
  }
}

// Split a shell line at &&, ||, ;, |, & and newlines, outside quotes. A separator inside a quoted string is text.
function segments(line: string): string[] {
  const out: string[] = []
  let cur = ""
  let q = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (q) {
      cur += ch
      if (ch === "\\" && q === '"' && i + 1 < line.length) cur += line[++i]
      else if (ch === q) q = ""
      continue
    }
    if (ch === '"' || ch === "'") {
      q = ch
      cur += ch
      continue
    }
    if (ch === "\\" && i + 1 < line.length) {
      cur += ch + line[++i]
      continue
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") {
      out.push(cur)
      cur = ""
      if ((ch === "|" || ch === "&") && line[i + 1] === ch) i++ // swallow || and &&
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

// Tokens of one segment, with quotes removed. A quoted run stays one token, so `sh -c "bun test"` keeps its body.
function tokens(seg: string): string[] {
  const out: string[] = []
  let cur = ""
  let q = ""
  let has = false
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!
    if (q) {
      if (ch === "\\" && q === '"' && i + 1 < seg.length) cur += seg[++i]
      else if (ch === q) q = ""
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      q = ch
      has = true
      continue
    }
    if (ch === "\\" && i + 1 < seg.length) {
      cur += seg[++i]
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (has || cur) out.push(cur)
      cur = ""
      has = false
      continue
    }
    cur += ch
    has = true
  }
  if (has || cur) out.push(cur)
  return out
}

// The real command of a segment: skip VAR=value, wrappers and their flags/durations.
function command(toks: string[]): string[] {
  let i = 0
  while (i < toks.length) {
    const t = toks[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++
      continue
    }
    const base = t.split("/").pop()!
    if (WRAPPERS.has(base)) {
      i++
      while (i < toks.length) {
        const a = toks[i]!
        if (TAKES_VALUE.has(a)) {
          i += 2
          continue
        }
        if (/^-/.test(a) || /^\d+(?:\.\d+)?[smhd]?$/.test(a) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
          i++
          continue
        }
        break
      }
      continue
    }
    break
  }
  return toks.slice(i)
}

const baseName = (p: string): string => (p.split("/").pop() ?? "").replace(/\.(?:c|m)?js$/, "")

function isRunner(cmd: string[], depth = 0): boolean {
  if (!cmd.length || depth > 3) return false
  const prog = cmd[0]!.split("/").pop()!
  const args = cmd.slice(1)
  if (/^(?:ba|z|da|k)?sh$/.test(prog)) {
    const ci = args.indexOf("-c")
    return ci >= 0 && !!args[ci + 1] && lineIsRunner(args.slice(ci + 1).join(" "), depth + 1)
  }
  if (prog === "git") return false // a git command is never a runner, even when its message names one
  if (/^(npx|bunx|pnpx)$/.test(prog) && args.length) return isRunner(args, depth + 1)
  if (prog === "bun") {
    if (args[0] === "test") return true
    if (args[0] === "run" && args[1] && /^(test|build|cover)/.test(args[1])) return true
    return (args[0] ?? "").includes("node_modules/.bin/")
  }
  if (prog === "node" || prog === "deno") return RUNNER_PROGS.test(baseName(args[0] ?? ""))
  if (RUNNER_PROGS.test(prog)) return true
  if (prog === "playwright" && args[0] === "test") return true
  if (prog === "go" && args[0] === "test") return true
  if (prog === "cargo" && (args[0] === "test" || args[0] === "build")) return true
  if (/^(pnpm|npm|yarn)$/.test(prog)) {
    const sub = args[0] === "run" ? (args[1] ?? "") : (args[0] ?? "")
    if (/^(test|build|cover)/.test(sub)) return true
  }
  if (prog === "make" && args.some((a) => /^(test|build|check)/.test(a))) return true
  return false
}

function isDev(cmd: string[], depth = 0): boolean {
  if (!cmd.length || depth > 3) return false
  const prog = cmd[0]!.split("/").pop()!
  const args = cmd.slice(1)
  if (/^(?:ba|z|da|k)?sh$/.test(prog)) {
    const ci = args.indexOf("-c")
    return ci >= 0 && !!args[ci + 1] && lineIsDev(args.slice(ci + 1).join(" "), depth + 1)
  }
  if (prog === "git") return false
  if (/^(npx|bunx|pnpx)$/.test(prog) && args.length) return isDev(args, depth + 1)
  if (DEV_PROGS.test(prog)) return true
  if (prog === "node" || prog === "deno") return /^(nodemon|vite|playwright-mcp)$/.test(baseName(args[0] ?? ""))
  if (prog === "next" && args[0] === "dev") return true
  if (/^(pnpm|npm|yarn)$/.test(prog)) {
    const sub = args[0] === "run" ? (args[1] ?? "") : (args[0] ?? "")
    if (sub === "dev" || sub === "serve" || sub === "start:dev") return true
  }
  return false
}

// Segments for matching. A `git commit -m "…"` line's remaining text (a message) is not a command, even when
// /proc has dropped the quotes and the message holds `&&` or a runner word; stop at that segment.
function segmentsForMatch(line: string): string[] {
  const out: string[] = []
  for (const s of segments(line)) {
    out.push(s)
    const c = command(tokens(s))
    if (
      c[0] === "git" &&
      (c.includes("commit") || c.includes("merge")) &&
      c.some((a) => /^(-m|--message|-am)$/.test(a))
    )
      break
  }
  return out
}

const lineIsRunner = (line: string, depth = 0): boolean =>
  segmentsForMatch(line).some((s) => isRunner(command(tokens(s)), depth))
const lineIsDev = (line: string, depth = 0): boolean =>
  segmentsForMatch(line).some((s) => isDev(command(tokens(s)), depth))

// Generators and builders by program name. Used ONLY by the orphan sweep: a live session may run these for long.
const GENERATOR_PROGS = /(^|[-_.])(generate|generator|build|compile|bundle|transpile)([-_.]|$)/i
const GENERATOR_NAMES = new Set(["canon-generate.mjs", "check_canon_contract", "docker-buildx"])
const INTERPRETERS = /^(node|bun|deno|python3?|bash|sh|zsh)$/
const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1)
const isGeneratorName = (n: string): boolean => GENERATOR_NAMES.has(n) || GENERATOR_PROGS.test(n)
// The command word, or for an interpreter its script, of any segment. Arguments (`make build`) never count.
const lineIsGenerator = (line: string): boolean =>
  segmentsForMatch(line).some((s) => {
    const c = command(tokens(s))
    if (!c.length) return false
    const prog = base(c[0]!)
    if (isGeneratorName(prog)) return true
    const script = c.slice(1).find((a) => !a.startsWith("-"))
    return INTERPRETERS.test(prog) && !!script && isGeneratorName(base(script))
  })

export const isGenerator = (cmd: string): boolean => !!cmd && lineIsGenerator(cmd)
export const isHeavy = (cmd: string): boolean => !!cmd && lineIsRunner(cmd)
export const isDevServer = (cmd: string): boolean => !!cmd && lineIsDev(cmd)

// Lazy so importing killedLine on hook startup never spawns getconf.
let cachedClkTck: number | null = null
export function clkTck(): number {
  if (cachedClkTck !== null) return cachedClkTck
  try {
    const r = Bun.spawnSync(["getconf", "CLK_TCK"], { stdout: "pipe", stderr: "ignore" })
    const n = Number(r.stdout.toString().trim())
    if (r.exitCode === 0 && Number.isFinite(n) && n > 0) return (cachedClkTck = n)
  } catch {}
  return (cachedClkTck = 100)
}

// CPU ticks (utime+stime+cutime+cstime, fields 14-17) from /proc/<pid>/stat, or null when unreadable.
function procCpuTicks(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const i = stat.lastIndexOf(")")
    if (i < 0) return null
    const f = stat.slice(i + 2).split(" ")
    const total = Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])
    return Number.isFinite(total) ? total : null
  } catch {
    return null
  }
}

// Cumulative CPU seconds of pid and its descendants from /proc/<pid>/stat, or null when pid is unreadable.
// Includes cutime+cstime so short-lived reaped workers still count; reading pid before descendants avoids double-counting.
export function treeCpuS(pid: number, all: Sample[] = sampleProcesses()): number | null {
  const self = procCpuTicks(pid)
  if (self === null) return null
  let ticks = self
  for (const d of descendants(all, pid)) {
    if (d === pid) continue
    const t = procCpuTicks(d)
    if (t !== null) ticks += t
  }
  return ticks / clkTck()
}

export interface JanitorOpts {
  all?: Sample[]
  ageS?: (pid: number) => number | null
  cpuS?: (pid: number) => number | null
  startMs?: (pid: number) => number | null
  cmd?: (pid: number) => string
  cgroup?: (pid: number) => string
  signal?: (pid: number, sig: NodeJS.Signals) => void
  escalateMs?: number
}

export interface Victim {
  pid: number
  cmd: string
  age: number | null
  cpu?: number | null
  trigger?: "cpu" | "wall"
  sessions: string[]
  reason: "session" | "orphan"
  startMs: number | null
  root?: number
  kind?: "generator" // an orphan caught by the generator-name rule
}

// Kill slow test and build runs in live sessions, and test/build/dev runs that no live session owns.
// Returns what was signalled. Never throws.
export async function janitorTick(db: Database, now: number, opts: JanitorOpts = {}): Promise<{ killed: Victim[] }> {
  const all = opts.all ?? sampleProcesses()
  const cmd = opts.cmd ?? cmdline
  const cgroup = opts.cgroup ?? readCgroup
  const byPid = new Map(all.map((s) => [s.pid, s]))
  const getStart =
    opts.startMs ??
    (opts.ageS
      ? (pid: number) => {
          const a = opts.ageS!(pid) ?? byPid.get(pid)?.ageS ?? null
          return a === null ? null : now - a * 1000
        }
      : startTimeMs)
  const cpuS = opts.cpuS ?? ((pid: number) => treeCpuS(pid, all))
  const escalateMs = opts.escalateMs ?? ESCALATE_MS

  let rawRoots: Map<number, string[]>
  try {
    rawRoots = liveAgentRoots(db)
  } catch {
    return { killed: [] }
  }
  // No live session at all: every process on the machine belongs to the user. Never sweep in that state.
  if (!rawRoots.size) return { killed: [] }

  const me = typeof process.getuid === "function" ? process.getuid() : -1
  const owned = (s: Sample): boolean => me >= 0 && s.uid === me

  // Verify every recorded agent root is still a live claude/opencode process owned by this user.
  const roots = new Map<number, string[]>()
  for (const [root, sessions] of rawRoots) {
    const s = byPid.get(root)
    if (!s || !owned(s) || !AGENT.test(base(s.comm))) continue
    roots.set(root, sessions)
  }
  if (!roots.size) return { killed: [] }

  const skip = selfAndAncestors(all)
  try {
    for (const kept of keptPids(db, all)) skip.add(kept) // a process the agent kept (keep_process) is not a stray run
  } catch {}

  // Everything below a live agent root is owned by a session. A pid outside this set has no live session above it.
  const liveTree = new Set<number>()
  for (const root of roots.keys()) {
    liveTree.add(root)
    for (const d of descendants(all, root)) liveTree.add(d)
  }
  for (const root of roots.keys()) {
    skip.add(root)
    for (const a of ancestorsOf(all, root)) skip.add(a)
  }

  const isOrphan = (s: Sample): boolean =>
    s.ppid === 1 || REAPER.test(base(byPid.get(s.ppid)?.comm ?? "")) || cgroup(s.pid).includes(`${PARENT_GROUP}/`)
  const isHarnessOwned = (pid: number): boolean =>
    HARNESS_OWNED.test(cmd(pid)) || ancestorsOf(all, pid).some((a) => HARNESS_OWNED.test(cmd(a)))

  const victims: Victim[] = []
  const seen = new Set<number>()

  // 1. A test or build run in a live session's tree using 60 s of CPU, or hung past 10 min wall. The agent is told.
  for (const [root, sessions] of roots) {
    if (root <= 1) continue
    for (const pid of descendants(all, root)) {
      if (pid <= 1 || skip.has(pid) || seen.has(pid)) continue
      const s = byPid.get(pid)
      if (!s || !owned(s)) continue
      const c = cmd(pid)
      if (!lineIsRunner(c) || isHarnessOwned(pid)) continue // a replay or verify is long on purpose
      if (SHELL_WRAPPER.test(c)) continue
      const start = getStart(pid)
      const cpu = cpuS(pid)
      const age = opts.ageS ? opts.ageS(pid) : start === null ? null : (now - start) / 1000
      const trigger = cpu !== null && cpu >= MAX_CPU_S ? "cpu" : age !== null && age >= MAX_WALL_S ? "wall" : null
      if (!trigger) continue
      seen.add(pid)
      victims.push({
        pid,
        cmd: c.replace(/\s+/g, " ").slice(0, CMD_CAP),
        age,
        cpu,
        trigger,
        sessions,
        reason: "session",
        startMs: start,
        root,
      })
    }
  }

  // 2 and 3. Orphans: reparented to pid 1 / systemd / init, or left inside harness-agents/ with no live session above.
  // Never kill a process with another parent (e.g. a user terminal shell), pid 1, systemd, the harness, a kept tree, or another/unknown user.
  for (const s of all) {
    const pid = s.pid
    if (pid <= 1 || skip.has(pid) || seen.has(pid) || liveTree.has(pid)) continue
    if (!owned(s) || REAPER.test(base(s.comm))) continue
    if (s.ageS < ORPHAN_AGE_S) continue
    if (!isOrphan(s)) continue
    const c = cmd(pid)
    if (!c || isHarnessOwned(pid)) continue
    const orphanRunner = s.ageS >= ORPHAN_AGE_S && lineIsRunner(c)
    const orphanDev = s.ageS >= ORPHAN_DEV_AGE_S && lineIsDev(c)
    const orphanGen = !orphanRunner && !orphanDev && lineIsGenerator(c)
    if (!orphanRunner && !orphanDev && !orphanGen) continue
    seen.add(pid)
    victims.push({
      pid,
      cmd: c.replace(/\s+/g, " ").slice(0, CMD_CAP),
      age: s.ageS,
      sessions: [],
      reason: "orphan",
      startMs: getStart(pid),
      ...(orphanGen ? { kind: "generator" as const } : {}),
    })
  }
  if (!victims.length) return { killed: [] }

  const sent = await terminateTwoPhase<Victim, number>(victims, {
    graceMs: escalateMs,
    signal: opts.signal,
    checkBeforeTerm: (v) => {
      if (v.startMs === null) return { status: "reused", reason: "no start time before SIGTERM" }
      const curStart = getStart(v.pid)
      if (curStart === null) return { status: "gone" }
      if (Math.abs(curStart - v.startMs) > START_TOL_MS)
        return { status: "reused", reason: "pid reused before SIGTERM" }
      return { status: "same", state: curStart }
    },
    checkBeforeKill: (v) => {
      if (!opts.startMs && !isAlive(v.pid)) return { status: "gone" }
      const curStart = getStart(v.pid)
      if (curStart === null || v.startMs === null || Math.abs(curStart - v.startMs) > START_TOL_MS) {
        return { status: "reused", reason: "pid reused before SIGKILL" }
      }
      return { status: "same", state: curStart }
    },
    journal: (v, sig) => {
      const sessionId = v.sessions.length === 1 ? v.sessions[0]! : null
      if (sig === "SIGTERM") {
        append(db, {
          session_id: sessionId,
          time: now,
          event: "heavy.killed",
          data: {
            pid: v.pid,
            startMs: v.startMs,
            ancestry: ancestry(all, v.pid),
            ...(v.root ? { agent: v.root } : {}),
            age: v.age === null ? null : Math.round(v.age),
            ...(v.cpu !== undefined ? { cpu: v.cpu === null ? null : Math.round(v.cpu) } : {}),
            ...(v.trigger ? { trigger: v.trigger } : {}),
            cmd: v.cmd,
            signal: "SIGTERM",
            sessions: v.sessions,
            reason: v.reason,
            ...(v.kind ? { kind: v.kind } : {}),
          },
        })
      } else {
        append(db, {
          session_id: sessionId,
          time: Date.now(),
          event: "heavy.escalated",
          data: {
            pid: v.pid,
            startMs: v.startMs,
            ancestry: ancestry(all, v.pid),
            ...(v.root ? { agent: v.root } : {}),
            cmd: v.cmd,
            signal: "SIGKILL",
            sessions: v.sessions,
            reason: v.reason,
          },
        })
      }
      return true
    },
    onSkipped: (v, reason) => {
      append(db, {
        session_id: v.sessions.length === 1 ? v.sessions[0]! : null,
        time: Date.now(),
        event: "heavy.skipped",
        data: { pid: v.pid, reason },
      })
    },
  })
  return { killed: sent }
}

// The line a session reads on its next prompt: one per kill, once. Null when there is nothing new.
// Orphan kills carry no session, so they are never announced.
export function killedLine(db: Database, session: string, now: number): string | null {
  try {
    const rows = db
      .query("select seq, session_id, data_json from journal where event = 'heavy.killed' and time > ? order by seq")
      .all(now - TELL_MS) as { seq: number; session_id: string | null; data_json: string }[]
    const told = new Set<number>()
    for (const r of db
      .query("select data_json from journal where session_id = ? and event = 'heavy.told'")
      .all(session) as {
      data_json: string
    }[]) {
      for (const s of JSON.parse(r.data_json).seqs ?? []) told.add(Number(s))
    }
    const fresh = rows.filter((r) => {
      if (told.has(r.seq)) return false
      const d = JSON.parse(r.data_json)
      return r.session_id === session || (Array.isArray(d.sessions) && d.sessions.includes(session))
    })
    if (!fresh.length) return null
    append(db, { session_id: session, time: now, event: "heavy.told", data: { seqs: fresh.map((r) => r.seq) } })
    const first = JSON.parse(fresh[0]!.data_json) as {
      cmd: string
      age?: number | null
      cpu?: number | null
      trigger?: "cpu" | "wall"
    }
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ""
    const why =
      first.trigger === "cpu" && typeof first.cpu === "number"
        ? `used ${Math.round(first.cpu)} s of CPU`
        : first.trigger === "wall" && typeof first.age === "number"
          ? `ran ${Math.round(first.age / 60)} min`
          : `ran ${Math.round(first.age ?? 0)} s`
    return `harness killed your ${first.cmd} (${why})${more}; tests or builds must stay under ${MAX_CPU_S} s of CPU and ${MAX_WALL_S / 60} min wall`
  } catch {
    return null
  }
}
