import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkChain } from "../../src/sync/export.ts"

const PORT = 8797
const BASE = `http://127.0.0.1:${PORT}`
const LEDGER = "probe"
const MACHINE_ID = "m_probe"
const STREAM = "probe-stream"
const ARCHIVE_MAX_ROWS = 12

const harnessDir = join(import.meta.dir, "..", "..")
const repoRoot = join(harnessDir, "..")
const cloudDir = join(harnessDir, "cloud")

const activeProcs = new Set<ChildProcess>()

function killAll(): void {
  for (const p of activeProcs) {
    try {
      if (p.pid) process.kill(-p.pid, "SIGKILL")
    } catch {
      try {
        p.kill("SIGKILL")
      } catch {}
    }
  }
  activeProcs.clear()
}
process.on("exit", killAll)
process.on("SIGINT", () => {
  killAll()
  process.exit(130)
})
process.on("SIGTERM", () => {
  killAll()
  process.exit(143)
})

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

const machineToken = `probe-machine-${randomBytes(8).toString("hex")}`
const readToken = `probe-read-${randomBytes(8).toString("hex")}`
const syncTokens = JSON.stringify({ [sha256(machineToken)]: MACHINE_ID })
const readTokens = JSON.stringify([sha256(readToken)])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tail(text: string, lines = 40): string {
  return text.split("\n").slice(-lines).join("\n")
}

function cfCommand(): string {
  return process.env.CF_BIN || "cf"
}

function stageWorkerDir(runDir: string, srcDir: string, archiveMax: string): void {
  mkdirSync(runDir, { recursive: true })
  for (const file of ["package.json", "cloudflare.config.ts", "vite.config.ts"]) {
    copyFileSync(join(cloudDir, file), join(runDir, file))
  }
  const nodeModules = join(cloudDir, "node_modules")
  if (!existsSync(nodeModules)) {
    throw new Error(`missing ${nodeModules}; run \`cd harness/cloud && bun install\` first`)
  }
  symlinkSync(nodeModules, join(runDir, "node_modules"), "dir")
  symlinkSync(srcDir, join(runDir, "src"), "dir")
  const devVars = [
    `SYNC_TOKENS=${syncTokens}`,
    `READ_TOKENS=${readTokens}`,
    `ARCHIVE_MAX_ROWS=${archiveMax}`,
    "",
  ].join("\n")
  writeFileSync(join(runDir, ".dev.vars"), devVars, "utf8")
}

async function startWorker(cwd: string, persistDir: string, archiveMax: string, label: string): Promise<ChildProcess> {
  const args = [
    "dev",
    "--",
    "--host",
    "127.0.0.1",
    "--port",
    String(PORT),
    "--strictPort",
  ]
  const proc = spawn(cfCommand(), args, {
    cwd,
    env: { ...process.env, CI: "1", CF_PERSIST_TO: persistDir, ARCHIVE_MAX_ROWS: archiveMax, NO_COLOR: "1" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  activeProcs.add(proc)
  let log = ""
  let exited = false
  let exitInfo = ""
  proc.stdout?.on("data", (d) => {
    log += String(d)
  })
  proc.stderr?.on("data", (d) => {
    log += String(d)
  })
  proc.on("exit", (code, signal) => {
    exited = true
    exitInfo = `code ${code}, signal ${signal}`
    activeProcs.delete(proc)
  })
  const deadline = Date.now() + 60_000
  for (;;) {
    if (exited) throw new Error(`${label} cf dev exited before it was ready (${exitInfo}):\n${tail(log)}`)
    try {
      const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) })
      if (res.ok) return proc
    } catch {}
    if (Date.now() > deadline) {
      await stopWorker(proc)
      throw new Error(`${label} cf dev did not become ready in 60s:\n${tail(log)}`)
    }
    await sleep(200)
  }
}

async function stopWorker(proc: ChildProcess | null): Promise<void> {
  if (!proc) return
  activeProcs.delete(proc)
  if (proc.exitCode !== null) {
    await waitPortClosed()
    return
  }
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()))
  try {
    if (proc.pid) process.kill(-proc.pid, "SIGTERM")
    else proc.kill("SIGTERM")
  } catch {
    try {
      proc.kill("SIGTERM")
    } catch {}
  }
  await Promise.race([exited, sleep(3000)])
  if (proc.exitCode === null) {
    try {
      if (proc.pid) process.kill(-proc.pid, "SIGKILL")
      else proc.kill("SIGKILL")
    } catch {
      try {
        proc.kill("SIGKILL")
      } catch {}
    }
    await Promise.race([exited, sleep(1000)])
  }
  await waitPortClosed()
}

async function waitPortClosed(): Promise<void> {
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(500) })
    } catch {
      return
    }
    if (Date.now() > deadline) return
    await sleep(150)
  }
}

type ProbeRow = {
  outbox_seq: number
  seq: number
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  args_hash: string | null
  output_hash: string | null
  data_json: string | null
  prev_hash: string
  row_hash: string
}

const ANCHOR = "0".repeat(64)
const BASE_TIME = Date.UTC(2026, 11, 18, 10, 0, 0)
const EVENTS: Record<number, string> = {
  1: "prompt",
  2: "probe.event",
  3: "stop",
  4: "prompt",
  5: "probe.event",
  6: "stop",
  7: "prompt",
  8: "stop",
  9: "probe.event",
  10: "prompt",
  11: "prompt",
  12: "stop",
  13: "probe.event",
  14: "prompt",
}
let prevHash = ANCHOR

function timeFor(seq: number): number {
  return BASE_TIME + seq * 1000
}

function makeNextRow(seq: number): ProbeRow {
  const event = EVENTS[seq] ?? "prompt"
  const time = timeFor(seq)
  const prev = prevHash
  const rowHash = sha256(`${seq}|${prev}|${event}|${time}`)
  prevHash = rowHash
  return {
    outbox_seq: seq,
    seq,
    session_id: "probe-session",
    turn: null,
    time,
    event,
    rule_id: null,
    outcome: null,
    reason: null,
    prompt_text: `probe row ${seq}`,
    args_hash: sha256(`args-${seq}`),
    output_hash: sha256(`out-${seq}`),
    data_json: null,
    prev_hash: prev,
    row_hash: rowHash,
  }
}

function previewRow(seq: number, prev: string): ProbeRow {
  const event = EVENTS[seq] ?? "prompt"
  const time = timeFor(seq)
  const rowHash = sha256(`${seq}|${prev}|${event}|${time}`)
  return {
    outbox_seq: seq,
    seq,
    session_id: "probe-session",
    turn: null,
    time,
    event,
    rule_id: null,
    outcome: null,
    reason: null,
    prompt_text: `probe row ${seq}`,
    args_hash: sha256(`args-${seq}`),
    output_hash: sha256(`out-${seq}`),
    data_json: null,
    prev_hash: prev,
    row_hash: rowHash,
  }
}

async function http(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers["content-type"] = "application/json"
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, body, text }
}

async function ingest(rows: ProbeRow[], label: string, expectStatus = 200): Promise<{ status: number; body: any }> {
  const res = await http("POST", `/v1/ledgers/${LEDGER}/ingest`, {
    token: machineToken,
    body: { stream_id: STREAM, journal: rows, state: [] },
  })
  if (res.status !== expectStatus) {
    throw new Error(`${label}: expected HTTP ${expectStatus}, got ${res.status}: ${res.text.slice(0, 300)}`)
  }
  return { status: res.status, body: res.body }
}

async function status(): Promise<any> {
  const res = await http("GET", `/v1/ledgers/${LEDGER}/status`, { token: readToken })
  if (res.status !== 200) throw new Error(`status failed HTTP ${res.status}: ${res.text.slice(0, 300)}`)
  return res.body
}

async function history(query: Record<string, string | number>): Promise<any> {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) q.set(k, String(v))
  const res = await http("GET", `/v1/ledgers/${LEDGER}/history?${q.toString()}`, { token: readToken })
  if (res.status !== 200) throw new Error(`history failed HTTP ${res.status}: ${res.text.slice(0, 300)}`)
  return res.body
}

async function exportPage(query: Record<string, string | number>): Promise<any> {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) q.set(k, String(v))
  const res = await http("GET", `/v1/ledgers/${LEDGER}/export?${q.toString()}`, { token: readToken })
  if (res.status !== 200) throw new Error(`export failed HTTP ${res.status}: ${res.text.slice(0, 300)}`)
  return res.body
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function main(): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "harness-sync-probe-"))
  const persistDir = join(tempRoot, "state")
  const legacyRoot = join(tempRoot, "legacy")
  mkdirSync(persistDir, { recursive: true })
  mkdirSync(legacyRoot, { recursive: true })
  let worker: ChildProcess | null = null
  try {
    const archive = spawnSync("git", ["-C", repoRoot, "archive", "origin/main", "harness"], { maxBuffer: 256 * 1024 * 1024 })
    if (archive.error) throw new Error(`phase A git archive failed: ${archive.error.message}`)
    if (archive.status !== 0) throw new Error(`phase A git archive failed: ${archive.stderr?.toString()}`)
    const tar = spawnSync("tar", ["-x", "-C", legacyRoot], { input: archive.stdout, maxBuffer: 64 * 1024 * 1024 })
    if (tar.error) throw new Error(`phase A tar extract failed: ${tar.error.message}`)
    if (tar.status !== 0) throw new Error(`phase A tar extract failed: ${tar.stderr?.toString()}`)
    const legacySrcDir = join(legacyRoot, "harness", "cloud", "src")
    if (!existsSync(join(legacySrcDir, "index.ts"))) {
      throw new Error("phase A could not find origin/main harness/cloud/src/index.ts")
    }
    const phaseADir = join(tempRoot, "phase-a")
    stageWorkerDir(phaseADir, legacySrcDir, "500000")

    console.log("phase A: starting origin/main worker")
    worker = await startWorker(phaseADir, persistDir, "500000", "phase A")

    const rows1to6: ProbeRow[] = []
    for (let seq = 1; seq <= 6; seq++) rows1to6.push(makeNextRow(seq))
    for (let b = 0; b < 3; b++) {
      const batch = rows1to6.slice(b * 2, b * 2 + 2)
      const res = await ingest(batch, `phase A batch ${b + 1}`)
      assert(res.body?.journal_accepted === 2, `phase A batch ${b + 1}: expected 2 accepted, got ${JSON.stringify(res.body)}`)
    }
    await stopWorker(worker)
    worker = null
    console.log("phase A: seeded 3 legacy manifests")

    const phaseBDir = join(tempRoot, "phase-b")
    stageWorkerDir(phaseBDir, join(cloudDir, "src"), String(ARCHIVE_MAX_ROWS))

    console.log("phase B: starting worktree worker")
    worker = await startWorker(phaseBDir, persistDir, String(ARCHIVE_MAX_ROWS), "phase B")

    const rows7to10 = [7, 8, 9, 10].map((seq) => makeNextRow(seq))
    const ingestFirst = await ingest(rows7to10, "phase B first batch")
    assert(ingestFirst.body?.journal_accepted === 4, `phase B first batch: expected 4 accepted, got ${JSON.stringify(ingestFirst.body)}`)

    const stA = await status()
    assert(stA.legacy_batches_pending === 0, `(a) legacy_batches_pending is ${stA.legacy_batches_pending}, expected 0`)
    const histA = await history({ limit: 50, machine_id: MACHINE_ID })
    const seqsA = new Set<number>(histA.rows.map((r: any) => Number(r.local_seq)))
    for (let seq = 1; seq <= 6; seq++) assert(seqsA.has(seq), `(a) phase A row seq ${seq} missing from history`)
    assert(seqsA.has(10), "(a) newest ingested row seq 10 missing from history")
    console.log("(a) ok: legacy_batches_pending=0, phase A rows 1-6 in history")

    const histB = await history({ limit: 2, machine_id: MACHINE_ID })
    const seqsB = histB.rows.map((r: any) => Number(r.local_seq))
    assert(seqsB.length === 2 && seqsB[0] === 10 && seqsB[1] === 9, `(b) expected seqs [10,9], got ${JSON.stringify(seqsB)}`)
    console.log("(b) ok: history?limit=2 returned seqs [10,9]")

    const histC = await history({ limit: 50, machine_id: MACHINE_ID, event: "probe.event" })
    const seqsC = histC.rows.map((r: any) => Number(r.local_seq))
    assert(
      seqsC.length === 3 && seqsC.every((n: number) => n === 9 || n === 5 || n === 2) && histC.rows.every((r: any) => r.event === "probe.event"),
      `(c) event filter returned ${JSON.stringify(seqsC)}`,
    )
    console.log("(c) ok: event=probe.event returned seqs [9,5,2] only")

    const stBeforeRetry = await status()
    const retry = await ingest(rows7to10, "phase B retry")
    assert(retry.body?.journal_duplicates === 4, `(d) expected 4 duplicates, got ${JSON.stringify(retry.body)}`)
    assert(retry.body?.journal_accepted === 0, `(d) expected 0 accepted, got ${JSON.stringify(retry.body)}`)
    const stAfterRetry = await status()
    assert(
      stAfterRetry.journal_rows === stBeforeRetry.journal_rows && stAfterRetry.state_rows === stBeforeRetry.state_rows,
      `(d) status row counts changed: ${JSON.stringify(stBeforeRetry)} -> ${JSON.stringify(stAfterRetry)}`,
    )
    console.log(`(d) ok: retry returned 4 duplicates and journal_rows stayed ${stAfterRetry.journal_rows}`)

    const gapRow = previewRow(12, rows7to10[rows7to10.length - 1]!.row_hash)
    const gap = await ingest([gapRow], "phase B gap", 409)
    assert(typeof gap.body?.error === "string" && gap.body.error.includes("gap"), `(e) expected gap error, got ${JSON.stringify(gap.body)}`)
    const stAfterGap = await status()
    assert(stAfterGap.journal_rows === stAfterRetry.journal_rows, "(e) gap ingest changed journal_rows")
    console.log("(e) ok: gap batch returned HTTP 409 and wrote nothing")

    const rows11to14 = [11, 12, 13, 14].map((seq) => makeNextRow(seq))
    const ingestLast = await ingest(rows11to14, "phase B last batch")
    assert(ingestLast.body?.journal_accepted === 4, `(f) expected 4 accepted, got ${JSON.stringify(ingestLast.body)}`)
    const stF = await status()
    assert(stF.archived_rows > 0, `(f) archived_rows is ${stF.archived_rows}, expected > 0`)
    const oldestTime = timeFor(1)
    const histF = await history({ limit: 50, machine_id: MACHINE_ID, before: oldestTime + 1 })
    const seqsF = histF.rows.map((r: any) => Number(r.local_seq))
    assert(seqsF.includes(1), `(f) oldest row seq 1 missing from before query: ${JSON.stringify(seqsF)}`)
    console.log(`(f) ok: archived_rows=${stF.archived_rows}, oldest row seq 1 returned via before`)

    const exported: any[] = []
    let afterSeq = 0
    for (let pages = 0; ; pages++) {
      assert(pages < 100, "(g) export paging did not finish")
      const page = await exportPage({ kind: "journal", machine_id: MACHINE_ID, stream_id: STREAM, after_seq: afterSeq, limit: 5 })
      assert(Array.isArray(page.rows), "(g) export rows is not an array")
      for (const row of page.rows) exported.push(row)
      const next = page.next_after_seq
      if (next === null) break
      assert(typeof next === "number" && next > afterSeq, `(g) export next_after_seq did not advance: ${next} after ${afterSeq}`)
      afterSeq = next
    }
    const exportSeqs = exported.map((r) => Number(r.local_seq))
    assert(exportSeqs.length === 14, `(g) export returned ${exportSeqs.length} rows, expected 14`)
    for (let i = 0; i < 14; i++) assert(exportSeqs[i] === i + 1, `(g) export seqs not ascending/unique: ${JSON.stringify(exportSeqs)}`)
    const chainErr = checkChain(null, exported as Array<{ local_seq: number; prev_hash: string; row_hash: string }>)
    assert(chainErr === null, `(g) checkChain failed: ${chainErr}`)
    console.log("(g) ok: export returned seqs 1-14 once, ascending, checkChain null")

    await stopWorker(worker)
    worker = null
    console.log("PROBE-OK")
  } finally {
    if (worker) await stopWorker(worker)
    killAll()
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch {}
  }
}

main().catch((e) => {
  console.error(`PROBE-FAIL: ${e instanceof Error ? e.message : String(e)}`)
  killAll()
  process.exitCode = 1
})
