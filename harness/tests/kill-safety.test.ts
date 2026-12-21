// Kill safety: never SIGKILL a reused pid (processes.ts terminate and janitor.ts escalate),
// and never let one session claim or kill a listener another live session registered first.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { setAgentPid } from "../src/policies/cgroup.ts"
import { janitorTick } from "../src/policies/janitor.ts"
import { endSessionProcesses, procInfo, registerShellProcesses, type Proc } from "../src/policies/processes.ts"
import type { Sample } from "../src/policies/processes.ts"

const TMP_BASE = "/tmp/opencode"
let dir: string
let db: Database
const spawned: { pid: number; kill: (sig?: number | NodeJS.Signals) => void }[] = []

function track<T extends { pid: number; kill: (sig?: number | NodeJS.Signals) => void }>(proc: T): T {
  spawned.push(proc)
  return proc
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = fn()
    if (v) return v
    await Bun.sleep(20)
  }
  throw new Error("timed out waiting for condition")
}

function shellAfter(session: string, command: string, output: string) {
  return {
    v: 1,
    event: "tool.after",
    tool: "claude",
    session,
    cwd: dir,
    time: Date.now(),
    toolName: "shell",
    input: { command, cwd: dir },
    output,
    failed: false,
  } as never
}

beforeEach(() => {
  mkdirSync(TMP_BASE, { recursive: true })
  dir = mkdtempSync(join(TMP_BASE, "harness-kill-safety-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
})

afterEach(() => {
  for (const p of spawned.splice(0)) {
    try {
      p.kill("SIGKILL")
    } catch {}
    try {
      process.kill(p.pid, "SIGKILL")
    } catch {}
  }
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

test("terminate skips SIGKILL and journals process.skipped when pid identity changes before SIGKILL", async () => {
  upsertSession(db, { id: "s-term", tool: "claude", cwd: dir })
  const child = track(Bun.spawn(["sh", "-c", 'trap "" TERM; exec sleep 30'], { cwd: dir, stdout: "ignore", stderr: "ignore" }))
  // Wait until exec sleep 30 has replaced sh so the TERM trap is active and cmd is stable.
  const info = await waitFor(() => {
    const p = procInfo(child.pid)
    return p && /\bsleep\s+30\b/.test(p.cmd) && !p.cmd.includes("trap") ? p : null
  })

  registerShellProcesses({ db, ev: shellAfter("s-term", "sleep 30 &", `pid: ${child.pid}`), turn: 1 })
  expect(db.query("select pid from processes where session_id = 's-term' and ended_at is null").all()).toHaveLength(1)

  const shiftedProbe = (pid: number): Proc | null => {
    const p = procInfo(pid)
    return p && pid === child.pid ? { ...p, startMs: p.startMs + 60_000 } : p
  }
  await endSessionProcesses(db, "s-term", Date.now(), false, "session.end", { probe: shiftedProbe, graceMs: 100 })

  // Child ignored SIGTERM and must NOT have received SIGKILL because identity differed.
  expect(procInfo(child.pid)).not.toBeNull()

  const kills = (
    db.query("select data_json from journal where session_id = 's-term' and event = 'process.killed'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(kills.some((k) => k.pid === child.pid && k.signal === "SIGTERM")).toBe(true)
  expect(kills.some((k) => k.pid === child.pid && k.signal === "SIGKILL")).toBe(false)

  const skips = (
    db.query("select data_json from journal where session_id = 's-term' and event = 'process.skipped'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(skips).toContainEqual({ pid: child.pid, reason: "pid reused before SIGKILL" })

  // Same check for command mismatch with unchanged startMs.
  upsertSession(db, { id: "s-term-cmd", tool: "claude", cwd: dir })
  db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, null, 0, ?)").run(
    "s-term-cmd",
    child.pid,
    info.cmd,
    info.startMs,
  )
  append(db, {
    session_id: "s-term-cmd",
    time: Date.now(),
    event: "process.registered",
    data: { pid: child.pid, port: null, cmdHash: createHash("sha256").update(info.cmd).digest("hex").slice(0, 16), startMs: info.startMs },
  })
  const renamedProbe = (pid: number): Proc | null => {
    const p = procInfo(pid)
    return p && pid === child.pid ? { ...p, cmd: "unrelated-daemon --serve" } : p
  }
  await endSessionProcesses(db, "s-term-cmd", Date.now(), false, "session.end", { probe: renamedProbe, graceMs: 100 })
  expect(procInfo(child.pid)).not.toBeNull()
  const cmdSkips = (
    db.query("select data_json from journal where session_id = 's-term-cmd' and event = 'process.skipped'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(cmdSkips).toContainEqual({ pid: child.pid, reason: "pid reused before SIGKILL" })

  // Control: when identity matches, SIGKILL still kills the child.
  upsertSession(db, { id: "s-term-ok", tool: "claude", cwd: dir })
  db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, null, 0, ?)").run(
    "s-term-ok",
    child.pid,
    info.cmd,
    info.startMs,
  )
  append(db, {
    session_id: "s-term-ok",
    time: Date.now(),
    event: "process.registered",
    data: { pid: child.pid, port: null, cmdHash: createHash("sha256").update(info.cmd).digest("hex").slice(0, 16), startMs: info.startMs },
  })
  await endSessionProcesses(db, "s-term-ok", Date.now(), false, "session.end", { graceMs: 150 })
  await waitFor(() => (procInfo(child.pid) === null ? true : null), 1000)
  const okKills = (
    db.query("select data_json from journal where session_id = 's-term-ok' and event = 'process.killed'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(okKills.map((k) => k.signal)).toEqual(["SIGTERM", "SIGKILL"])
})

test("janitor skips SIGKILL and journals heavy.skipped when victim startMs changes before escalate; unchanged victim is still SIGKILLed", async () => {
  const ROOT = 9100
  upsertSession(db, { id: "s-jan", tool: "claude", cwd: dir })
  setAgentPid(db, "s-jan", ROOT)

  // Real harmless children so alive(pid) is true on both old and new code; injected signal never touches them.
  const reused = track(Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }))
  const unchanged = track(Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }))
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  const now = Date.now()
  const all: Sample[] = [
    { pid: ROOT, ppid: 1, rssKb: 0, cpu: 0, ageS: 500, comm: "claude", uid },
    { pid: reused.pid, ppid: ROOT, rssKb: 0, cpu: 0, ageS: 90, comm: "node", uid },
    { pid: unchanged.pid, ppid: ROOT, rssKb: 0, cpu: 0, ageS: 90, comm: "node", uid },
  ]

  const starts = new Map<number, number>([
    [reused.pid, now - 90_000],
    [unchanged.pid, now - 90_000],
  ])
  const signals: [number, NodeJS.Signals][] = []

  await janitorTick(db, now, {
    all,
    ageS: () => 90,
    cpuS: () => 90,
    cmd: () => "node /repo/node_modules/.bin/vitest run",
    cgroup: () => "",
    startMs: (pid: number) => starts.get(pid) ?? null,
    signal: (pid, sig) => {
      signals.push([pid, sig])
      if (sig === "SIGTERM" && pid === reused.pid) starts.set(pid, now) // reused pid started just now
    },
    escalateMs: 0,
  })

  expect(signals).toContainEqual([reused.pid, "SIGTERM"])
  expect(signals).not.toContainEqual([reused.pid, "SIGKILL"])
  expect(signals).toContainEqual([unchanged.pid, "SIGTERM"])
  expect(signals).toContainEqual([unchanged.pid, "SIGKILL"])

  const skipped = (
    db.query("select data_json from journal where event = 'heavy.skipped'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(skipped).toContainEqual({ pid: reused.pid, reason: "pid reused before SIGKILL" })

  const escalated = (
    db.query("select data_json from journal where event = 'heavy.escalated'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(escalated.map((e) => e.pid)).toEqual([unchanged.pid])
})

test("cross-session listener claim: B gets no row and cannot kill A's live listener, while A's session.end kills it", async () => {
  upsertSession(db, { id: "sessA", tool: "claude", cwd: dir })
  upsertSession(db, { id: "sessB", tool: "claude", cwd: dir })

  const server = track(
    Bun.spawn(
      [process.execPath, "-e", 'const s = Bun.serve({ port: 0, fetch: () => new Response("ok") }); console.log(s.port); setInterval(() => {}, 60000)'],
      { cwd: dir, stdout: "pipe", stderr: "ignore" },
    ),
  )
  const reader = server.stdout.getReader()
  let out = ""
  while (!out.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) break
    out += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  const port = Number(out.trim().split("\n")[0])
  expect(port).toBeGreaterThan(0)
  const info = await waitFor(() => procInfo(server.pid))

  // Session A registers the listener.
  registerShellProcesses({ db, ev: shellAfter("sessA", "bun server.ts", `Local: http://localhost:${port}/`), turn: 1 })
  const rowsA = db.query("select id, pid, port from processes where session_id = 'sessA' and ended_at is null").all() as {
    id: number
    pid: number
    port: number
  }[]
  expect(rowsA).toHaveLength(1)
  expect(rowsA[0]!.pid).toBe(server.pid)

  // Session B's tool.after names the same port: B must get no row and journal process.skipped.
  registerShellProcesses({ db, ev: shellAfter("sessB", "curl localhost", `Local: http://localhost:${port}/`), turn: 1 })
  expect(db.query("select id from processes where session_id = 'sessB'").all()).toHaveLength(0)
  const skipsB = (
    db.query("select data_json from journal where session_id = 'sessB' and event = 'process.skipped'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(skipsB).toContainEqual({ pid: server.pid, reason: "registered by another session", owner: "sessA" })

  // B ending does not signal A's server.
  await endSessionProcesses(db, "sessB", Date.now(), false)
  expect(procInfo(server.pid)).not.toBeNull()

  // Defense-in-depth: even if B already had a higher-id row for the same pid, B's endSessionProcesses
  // skips it while A is still live.
  db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, ?, 0, ?)").run(
    "sessB",
    server.pid,
    info.cmd,
    port,
    info.startMs,
  )
  append(db, {
    session_id: "sessB",
    time: Date.now(),
    event: "process.registered",
    data: { pid: server.pid, port, cmdHash: createHash("sha256").update(info.cmd).digest("hex").slice(0, 16), startMs: info.startMs },
  })
  await endSessionProcesses(db, "sessB", Date.now(), false)
  expect(procInfo(server.pid)).not.toBeNull()
  const skipsBEnd = (
    db.query("select data_json from journal where session_id = 'sessB' and event = 'process.skipped'").all() as { data_json: string }[]
  ).map((r) => JSON.parse(r.data_json))
  expect(skipsBEnd.filter((s) => s.pid === server.pid && s.reason === "registered by another session" && s.owner === "sessA")).toHaveLength(2)

  // Session A ending still kills the listener.
  await endSessionProcesses(db, "sessA", Date.now(), false)
  await waitFor(() => (procInfo(server.pid) === null ? true : null), 2000)
})

test("keep_process records the live start time and command hash, so the strict pid-reuse check applies (K1)", async () => {
  const { keepProcess } = await import("../src/worktree/lifecycle.ts")
  upsertSession(db, { id: "s-keep", tool: "claude", cwd: dir })
  const child = track(Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }))
  const info = await waitFor(() => procInfo(child.pid))
  keepProcess(db, { session: "s-keep", pid: child.pid, command: "dev server", keep: false })
  const row = db.query("select started_at from processes where session_id = 's-keep' and pid = ?").get(child.pid) as { started_at: number }
  expect(Math.abs(row.started_at - info.startMs)).toBeLessThanOrEqual(1500)
  const reg = db.query("select data_json from journal where session_id = 's-keep' and event = 'process.registered'").get() as { data_json: string } | null
  expect(reg && JSON.parse(reg.data_json)).toMatchObject({
    pid: child.pid,
    cmdHash: createHash("sha256").update(info.cmd).digest("hex").slice(0, 16),
  })
})
