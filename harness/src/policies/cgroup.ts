// Machine-wide and per-session resource caps (cgroup v2). Alex 2026-11-30 / 2026-12-02:
// One agent session (opencode serve or claude) can fan out to swarms of up to 30 subagents, so the old 2-core /
// 512-pid per-session cap strangled swarms. Put all sessions under one parent <user manager>/harness-agents/ with
// a machine budget ((nproc - 2) cores, 80% MemTotal, 8192 pids) and each session in harness-agents/harness-<pid>/
// with no per-session cpu.max (fair share via default cpu.weight), 8 GiB memory.max, and 4096 pids.max.
// Best effort: if the parent cannot be created, fall back to the flat layout and caps; never fail a tool call.
import type { Database } from "bun:sqlite"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { cpus, totalmem } from "node:os"
import { join } from "node:path"
import { getMeta, setMeta } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"
import {
  agentPidOfHook,
  cgroupPath,
  getAgentPid,
  isAlive,
  readCgroup,
  rememberAgentPid,
  setAgentPid,
} from "./processes.ts"

export { agentPidOfHook, getAgentPid, isAlive, rememberAgentPid, setAgentPid }

export const PARENT_GROUP = "harness-agents"
export const SUBTREE_CONTROL = "+cpu +memory +pids"

export const MACHINE_CPU_RESERVE = 2 // cores left for the host and non-agent work
export const MACHINE_MEMORY_RATIO = 0.8 // 80% of MemTotal across all agent sessions
export const MACHINE_CPU_MAX = `${Math.max(1, cpus().length - MACHINE_CPU_RESERVE) * 100_000} 100000`
export const MACHINE_MEMORY_MAX = String(Math.floor(totalmem() * MACHINE_MEMORY_RATIO))
export const MACHINE_PIDS_MAX = "8192"

export const MEMORY_MAX = String(8 * 1024 ** 3) // 8 GiB per session (one runaway stays capped)
export const PIDS_MAX = "4096"

export const FALLBACK_CPU_MAX = "200000 100000" // 2 cores (flat fallback when parent cannot be created)
export const FALLBACK_MEMORY_MAX = String(6 * 1024 ** 3) // 6 GiB
export const FALLBACK_PIDS_MAX = "512"

const NOTICE = "cgroup.notice"

// The user manager cgroup: the `user@<uid>.service` ancestor of this process. HARNESS_CGROUP_ROOT overrides it
// (tests, and a host whose manager lives elsewhere). Null when the host has no cgroup v2 user manager.
export function cgroupRoot(): string | null {
  const over = process.env.HARNESS_CGROUP_ROOT
  if (over) return over
  const cg = cgroupPath("self")
  if (!cg) return null
  const parts = cg.split("/").filter(Boolean)
  const i = parts.findIndex((p) => /^user@\d+\.service$/.test(p))
  return i < 0 ? null : join("/sys/fs/cgroup", ...parts.slice(0, i + 1))
}

export const isCapped = (pid: number, nested = true): boolean => {
  const re = nested ? new RegExp(`/${PARENT_GROUP}/harness-${pid}(/|$)`, "m") : new RegExp(`/harness-${pid}(/|$)`, "m")
  return re.test(readCgroup(pid))
}

// Create and cap the machine-wide parent group. Returns its path, or null on failure (caller falls back to flat).
export function ensureParent(root: string): string | null {
  const dir = join(root, PARENT_GROUP)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "cgroup.subtree_control"), SUBTREE_CONTROL)
    writeFileSync(join(dir, "cpu.max"), MACHINE_CPU_MAX)
    writeFileSync(join(dir, "memory.max"), MACHINE_MEMORY_MAX)
    writeFileSync(join(dir, "pids.max"), MACHINE_PIDS_MAX)
    return dir
  } catch {
    return null
  }
}

// Writing one pid to cgroup.procs moves only that process. A session capped in the old flat layout keeps its
// long-lived children there (opencode-pty spawns every agent shell, seen live 2026-12-02), so move them all.
// Best effort per pid: a process that exited in between is skipped.
function moveRest(oldDir: string, newDir: string): void {
  let pids: string[]
  try {
    pids = readFileSync(join(oldDir, "cgroup.procs"), "utf8")
      .split("\n")
      .filter((p) => /^\d+$/.test(p))
  } catch {
    return
  }
  for (const p of pids) {
    try {
      writeFileSync(join(newDir, "cgroup.procs"), p)
    } catch {}
  }
}

// Move one tree root into harness-agents/harness-<pid>/ under the machine budget, falling back to flat caps
// if the parent cannot be created. Idempotent: the same folder is reused.
export function capSession(pid: number, root = cgroupRoot()): { ok: boolean; dir?: string; reason?: string } {
  if (!Number.isInteger(pid) || pid <= 1) return { ok: false, reason: "bad pid" }
  if (!root) return { ok: false, reason: "no cgroup v2 user manager" }
  if (isCapped(pid)) {
    moveRest(join(root, `harness-${pid}`), join(root, PARENT_GROUP, `harness-${pid}`))
    return { ok: true }
  }
  const parent = ensureParent(root)
  if (parent) {
    const dir = join(parent, `harness-${pid}`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "memory.max"), MEMORY_MAX)
      writeFileSync(join(dir, "pids.max"), PIDS_MAX)
      writeFileSync(join(dir, "cgroup.procs"), String(pid))
      moveRest(join(root, `harness-${pid}`), dir)
      return { ok: true, dir }
    } catch (e: any) {
      return { ok: false, dir, reason: String(e?.message ?? e).slice(0, 200) }
    }
  }
  if (isCapped(pid, false)) return { ok: true }
  const dir = join(root, `harness-${pid}`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "cpu.max"), FALLBACK_CPU_MAX)
    writeFileSync(join(dir, "memory.max"), FALLBACK_MEMORY_MAX)
    writeFileSync(join(dir, "pids.max"), FALLBACK_PIDS_MAX)
    writeFileSync(join(dir, "cgroup.procs"), String(pid))
    return { ok: true, dir }
  } catch (e: any) {
    return { ok: false, dir, reason: String(e?.message ?? e).slice(0, 200) }
  }
}

function noticeOnce(db: Database, text: string): void {
  if (getMeta(db, NOTICE) === text) return
  setMeta(db, NOTICE, text)
  try {
    append(db, { session_id: null, event: "cgroup.failed", reason: text })
  } catch {}
}

// Cap every live session whose agent pid is known and alive. Cheap once capped: one /proc read each.
// Never throws: a failure is journaled and the tick moves on.
export function capSessions(db: Database): number {
  try {
    const root = cgroupRoot()
    if (!root) {
      noticeOnce(db, "no cgroup v2 user manager; sessions are not capped")
      return 0
    }
    const rows = db.query("select id from sessions where ended_at is null").all() as { id: string }[]
    const pids = new Set<number>()
    for (const r of rows) {
      const pid = getAgentPid(db, r.id)
      if (pid > 1) pids.add(pid)
    }
    let capped = 0
    for (const pid of pids) {
      if (pid === process.pid || !isAlive(pid)) continue
      if (isCapped(pid)) {
        moveRest(join(root, `harness-${pid}`), join(root, PARENT_GROUP, `harness-${pid}`))
        continue
      }
      const r = capSession(pid, root)
      if (r.ok && r.dir) capped++
      else if (!r.ok)
        append(db, { session_id: null, event: "cgroup.failed", reason: r.reason, data: { pid, dir: r.dir } })
    }
    return capped
  } catch (e: any) {
    try {
      append(db, { session_id: null, event: "cgroup.failed", reason: String(e?.message ?? e).slice(0, 300) })
    } catch {}
    return 0
  }
}
