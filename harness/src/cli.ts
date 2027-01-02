// Terminal approvals (Alex 2026-11-28). `requests` is read-only. `approve` is the human gate:
// the answer is read from the controlling terminal only (never stdin), then Touch ID on macOS, then command().
// An agent's shell has no terminal, and the shell guard (harness-self) denies these verbs for agents.
import type { Database } from "bun:sqlite"
import { closeSync, existsSync, openSync, readSync, statSync, writeSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { isatty } from "node:tty"
import { openLedger, openLedgerReadonly } from "./ledger/db.ts"
import { command } from "./ledger/authority.ts"
import { upsertSession } from "./ledger/journal.ts"
import { openChats } from "./open/chats.ts"
import { reportStatus } from "./proof/report-status.ts"
import { MAX_TRANSFER_INPUT_BYTES, runTransfer } from "./transfer.ts"
import {
  loadReadToken,
  loadSyncConfig,
  newMachineId,
  saveSyncConfig,
  syncConfigPath,
  validateEndpoint,
  validateLedger,
} from "./sync/config.ts"
import { syncOnce, syncStatus } from "./sync/client.ts"
import { fetchHistory, formatHistory, parseHistoryArgs } from "./sync/history.ts"
import { exportAll } from "./sync/export.ts"

const CLI_SESSION = "harness-cli"
const NO_TTY = "approve needs a terminal: run it yourself, not through an agent"
const LINUX_DISABLED =
  "Refused: `harness approve` requires macOS Touch ID and is disabled on this OS. Approve through the question tool, MCP elicitation, or the harness dashboard."

// Strip ANSI CSI/OSC/DCS/2-byte ESC sequences, C0 controls (except \n and \t), C1 controls, and Unicode bidi controls.
const TTY_UNSAFE_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])|[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

export function sanitizeTtyText(text: string): string {
  return text.replace(TTY_UNSAFE_RE, "")
}

class Exit extends Error {
  constructor(
    readonly code: number,
    msg: string,
  ) {
    super(msg)
  }
}

interface OpenRequest {
  id: string
  session_id: string | null
  sha: string
  digest: string
  review_seq: number | null
  created_at: number
}

const openRequests = (db: Database) =>
  db
    .query(
      "select id, session_id, sha, digest, review_seq, created_at from requests where state = 'open' order by created_at, id",
    )
    .all() as OpenRequest[]

function age(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

function requests(db: Database): string {
  const rows = openRequests(db)
  if (!rows.length) return "No open harness requests.\n"
  const out = rows.map(
    (r) =>
      `${r.sha.slice(0, 8)}  ${r.digest.slice(0, 8)}  asked by ${r.session_id ?? "unknown"}  ${age(r.created_at)} ago\n    to approve, run in your terminal: harness approve ${r.sha.slice(0, 8)}`,
  )
  return out.join("\n") + "\n"
}

// ---- the human gate ----

interface Tty {
  ask(prompt: string): string
  say(text: string): void
  close(): void
}

function openTty(): Tty {
  let fd: number
  try {
    fd = openSync("/dev/tty", "r+")
  } catch {
    throw new Exit(2, NO_TTY)
  }
  if (!isatty(fd)) {
    closeSync(fd)
    throw new Exit(2, NO_TTY)
  }
  const say = (text: string) => void writeSync(fd, text)
  return {
    say,
    close: () => closeSync(fd),
    ask(prompt) {
      say(prompt)
      const buf = Buffer.alloc(1)
      const bytes: number[] = []
      for (;;) {
        let n = 0
        try {
          n = readSync(fd, buf, 0, 1, null)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue
          throw new Exit(2, NO_TTY)
        }
        if (n === 0 || buf[0] === 10) break
        if (buf[0] !== 13) bytes.push(buf[0])
      }
      return Buffer.from(bytes).toString("utf8").trim()
    },
  }
}

function touchId(tty: Tty, reason: string): void {
  if (process.platform !== "darwin") {
    throw new Exit(1, LINUX_DISABLED)
  }
  const src = join(import.meta.dir, "..", "bin", "touchid.swift")
  const bin = join(process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness"), "bin", "touchid")
  let argv = ["swift", src, reason]
  // Compile once; a stale binary (older than the source) is rebuilt. Without swiftc, run the script with `swift`.
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(src).mtimeMs) {
    Bun.spawnSync(["mkdir", "-p", join(bin, "..")])
    Bun.spawnSync(["swiftc", "-O", src, "-o", bin], { stdout: "ignore", stderr: "ignore" })
  }
  if (existsSync(bin)) argv = [bin, reason]
  tty.say("Touch ID: confirm on the sensor.\n")
  const p = Bun.spawnSync(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Exit(1, "Touch ID failed. Nothing granted.")
}

// Order matters: terminal, typed confirmation, Touch ID. Nothing is granted before all three pass.
function gate(tty: Tty, summary: string, expected: string, label: string, reason: string): void {
  tty.say(summary)
  const typed = tty.ask(`Type ${label} to approve: `)
  if (typed !== expected) throw new Exit(1, `That is not ${label}. Nothing granted.`)
  touchId(tty, reason)
}

// ---- commands ----

function approve(db: Database, prefix: string | undefined, tty: Tty): string {
  if (process.platform !== "darwin") throw new Exit(1, LINUX_DISABLED)
  if (!prefix || !/^[0-9a-f]{8,40}$/i.test(prefix)) throw new Exit(1, "usage: harness approve <sha8>")
  const matches = openRequests(db).filter((r) => r.sha.startsWith(prefix.toLowerCase()))
  if (matches.length === 0) throw new Exit(1, `No open request with sha ${prefix}. Run: harness requests`)
  if (matches.length > 1) throw new Exit(1, `${matches.length} open requests match ${prefix}. Use a longer sha.`)
  const r = matches[0]
  const sha8 = r.sha.slice(0, 8)
  const digest8 = r.digest.slice(0, 8)
  const review =
    r.review_seq === null
      ? null
      : (db.query("select prompt_text t from journal where seq = ?").get(r.review_seq) as { t: string | null } | null)
          ?.t
  const lines = sanitizeTtyText(review ?? "(no review text journaled)").split("\n")
  const shown =
    lines.slice(0, 15).join("\n") +
    (lines.length > 15 ? `\n... ${lines.length - 15} more lines (full text on the harness page)` : "")
  const asker = sanitizeTtyText(r.session_id ?? "unknown")
  gate(
    tty,
    `\nHarness change ${sha8} (digest ${digest8}), asked by ${asker}, ${age(r.created_at)} ago\n\n${shown}\n\n`,
    digest8,
    `the digest (${digest8})`,
    `Approve harness change ${sha8}`,
  )
  upsertSession(db, { id: CLI_SESSION, tool: "cli", interactive: true })
  const out = command(db, {
    channel: "cli",
    session: CLI_SESSION,
    isRootSession: true,
    text: `HARNESS-OK ${sha8} ${digest8}`,
  })
  if (out.kind !== "grant") throw new Exit(1, "The authority module did not accept this approval. Nothing granted.")
  return `Approved ${sha8} for 30 minutes (token ${out.tokenId}).\n`
}

function parseOpenArgs(args: string[]): { hours: number; dryRun: boolean } {
  let hours = 24
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--dry-run" || a === "-n") {
      dryRun = true
    } else if (a === "--hours" || a.startsWith("--hours=")) {
      const raw = a === "--hours" ? args[++i] : a.slice("--hours=".length)
      if (!raw || !/^\d+$/.test(raw))
        throw new Exit(2, "harness open: --hours must be a whole number between 1 and 720")
      const n = Number(raw)
      if (n < 1 || n > 720) throw new Exit(2, "harness open: --hours must be a whole number between 1 and 720")
      hours = n
    } else {
      throw new Exit(2, `harness open: unknown argument: ${a}`)
    }
  }
  return { hours, dryRun }
}

async function openCmd(db: Database, opts: { hours: number; dryRun: boolean }): Promise<string> {
  let res
  try {
    res = await openChats(db, { hours: opts.hours, dryRun: opts.dryRun })
  } catch (e) {
    throw new Exit(1, e instanceof Error ? e.message : String(e))
  }
  const skippedNote = res.skipped_completed.length ? `, ${res.skipped_completed.length} finished skipped` : ""
  if (res.opened.length === 0) {
    return `Nothing to open (last ${opts.hours}h, ${res.already_open} already open${skippedNote}).\n`
  }
  const lines = res.opened.map((r) => `${r.status}  ${r.id}  ${r.title}  (${r.cwd})`)
  const summary = opts.dryRun
    ? `Dry run: ${res.opened.length} chat(s) to open (last ${opts.hours}h, ${res.already_open} already open${skippedNote}).`
    : `Opened ${res.opened.length} tab(s) in Rex session 'opencode-chats' (${res.rex_session}) (last ${opts.hours}h, ${res.already_open} already open${skippedNote}).`
  return [...lines, summary].join("\n") + "\n"
}

const USAGE =
  "usage: harness requests | approve <sha8> | report-status [--publish] | open [--hours N] [--dry-run] | transfer <prepare|stage|release|activate|cancel|lease-status|renew|reclaim> ... | sync [setup|status|export --out FILE] | history [--limit N] [--machine ID] [--event NAME] [--before MS] [--json]\n"

function reportStatusCommand(args: string[]): number {
  const usage =
    "usage: harness report-status [--publish]\nPreview local results for acastro2/setup HEAD. Use --publish to retry publication.\nLive harness hooks report verified GitHub branch pushes automatically."
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage)
    return 0
  }
  if (args.length && (args.length !== 1 || args[0] !== "--publish")) throw new Error(usage)
  const db = openLedgerReadonly()
  try {
    const out = reportStatus(db, args[0] === "--publish", (program, ...argv) => {
      if (program === "gh" && process.env.HARNESS_NO_GH === "1") throw new Error("GitHub access disabled.")
      const p = Bun.spawnSync([program, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30000 })
      if (p.exitCode !== 0) throw new Error(`${program} failed while reporting local status.`)
      return p.stdout.toString()
    })
    console.log(out)
    return 0
  } finally {
    db.close()
  }
}

async function historyCommand(rest: string[]): Promise<number> {
  const opts = parseHistoryArgs(rest)
  const cfg = loadSyncConfig()
  if (!cfg) throw new Error("sync is not configured: run `harness sync setup` first")
  const token = loadReadToken()
  const res = await fetchHistory(cfg, token, opts)
  if (opts.json) process.stdout.write(JSON.stringify(res) + "\n")
  else process.stdout.write(formatHistory(res.rows))
  return 0
}

function parseSyncSetup(args: string[]): { endpoint: string; ledger: string; machine_name: string } {
  let endpoint = ""
  let ledger = "default"
  let machine = hostname()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const val = () => {
      const v = args[++i]
      if (v === undefined) throw new Error(`${a} needs a value`)
      return v
    }
    if (a === "--endpoint" || a.startsWith("--endpoint="))
      endpoint = a === "--endpoint" ? val() : a.slice("--endpoint=".length)
    else if (a === "--ledger" || a.startsWith("--ledger="))
      ledger = a === "--ledger" ? val() : a.slice("--ledger=".length)
    else if (a === "--machine" || a.startsWith("--machine="))
      machine = a === "--machine" ? val() : a.slice("--machine=".length)
    else throw new Error(`harness sync setup: unknown argument: ${a}`)
  }
  if (!endpoint) throw new Error("harness sync setup needs --endpoint URL")
  if (!machine.trim()) throw new Error("--machine must not be empty")
  return { endpoint: validateEndpoint(endpoint), ledger: validateLedger(ledger), machine_name: machine.trim() }
}

async function syncCommand(rest: string[]): Promise<number> {
  const sub = rest[0] ?? "push"
  if (sub === "setup") {
    const opts = parseSyncSetup(rest.slice(1))
    const token = readStdinBounded(8192).trim()
    if (!token) throw new Error("harness sync setup: pipe the machine token on stdin")
    let machineId = newMachineId()
    try {
      const old = loadSyncConfig()
      if (old?.machine_name === opts.machine_name) machineId = old.machine_id
    } catch {}
    saveSyncConfig({
      endpoint: opts.endpoint,
      ledger: opts.ledger,
      machine_id: machineId,
      machine_name: opts.machine_name,
      token,
    })
    process.stdout.write(
      `configured sync: ${opts.endpoint} ledger=${opts.ledger} machine=${opts.machine_name} (${machineId})\nconfig: ${syncConfigPath()}\n`,
    )
    return 0
  }
  if (sub === "status") {
    const db = openLedgerReadonly()
    try {
      const s = syncStatus(db)
      const lines = [
        `sync: ${s.configured ? "configured" : "not configured"}`,
        ...(s.endpoint ? [`endpoint: ${s.endpoint}`] : []),
        ...(s.ledger ? [`ledger: ${s.ledger}`] : []),
        ...(s.machine_id ? [`machine_id: ${s.machine_id}`] : []),
        `stream_id: ${s.stream_id ?? "(new stream on first push)"}`,
        `pending: ${s.pending_journal} journal, ${s.pending_state} state`,
        `last_success_at: ${s.last_success_at ? new Date(Number(s.last_success_at)).toISOString() : "never"}`,
        `last_error: ${s.last_error || "none"}`,
      ]
      process.stdout.write(lines.join("\n") + "\n")
    } finally {
      db.close()
    }
    return 0
  }
  if (sub === "export") {
    let out = ""
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i]!
      if (a === "--out" || a.startsWith("--out=")) {
        const v = a === "--out" ? rest[++i] : a.slice("--out=".length)
        if (!v) throw new Error("harness sync export needs --out FILE")
        out = v
      } else {
        throw new Error(`harness sync export: unknown argument: ${a}`)
      }
    }
    if (!out) throw new Error("usage: harness sync export --out FILE")
    const cfg = loadSyncConfig()
    if (!cfg) throw new Error("sync is not configured: run `harness sync setup` first")
    const token = loadReadToken()
    const r = await exportAll(cfg, token, out)
    process.stdout.write(`export: ${r.journal} journal, ${r.state} state, ${r.streams} stream(s), chain ok\n`)
    return 0
  }
  if (sub !== "push") {
    throw new Error(
      "usage: harness sync [push|status|export --out FILE] | harness sync setup --endpoint URL [--ledger NAME] [--machine NAME]",
    )
  }
  const db = openLedger()
  try {
    const r = await syncOnce(db)
    process.stdout.write(
      `sync: pushed ${r.journal} journal, ${r.state} state in ${r.batches} batch(es); ${r.remaining} pending\n`,
    )
    return 0
  } finally {
    db.close()
  }
}

function readStdinBounded(limit: number): string {
  const chunks: Buffer[] = []
  const buf = Buffer.alloc(8192)
  let total = 0
  for (;;) {
    let n = 0
    try {
      n = readSync(0, buf, 0, buf.length, null)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue
      if ((e as NodeJS.ErrnoException).code === "EOF") break
      throw e
    }
    if (n === 0) break
    total += n
    if (total > limit) throw new Error(`transfer input exceeds ${limit} bytes`)
    chunks.push(Buffer.from(buf.subarray(0, n)))
  }
  return Buffer.concat(chunks, total).toString("utf8")
}

export function main(argv: string[]): number | Promise<number> {
  const [verb, ...rest] = argv
  if (verb === "report-status") {
    try {
      return reportStatusCommand(rest)
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e))
      return 1
    }
  }
  if (verb === "sync" || verb === "history") {
    return (verb === "sync" ? syncCommand(rest) : historyCommand(rest)).catch((e) => {
      process.stderr.write((e instanceof Error ? e.message : String(e)) + "\n")
      return 1
    })
  }
  if (verb === "transfer") {
    try {
      const needsInput =
        (rest[0] === "stage" && rest.length === 4) ||
        (rest[0] === "release" && rest.length === 3) ||
        (rest[0] === "activate" && rest.length === 3)
      const input = needsInput ? readStdinBounded(MAX_TRANSFER_INPUT_BYTES) : ""
      const out = runTransfer(rest, input)
      process.stdout.write(JSON.stringify(out) + "\n")
      return 0
    } catch (e) {
      process.stderr.write((e instanceof Error ? e.message : String(e)) + "\n")
      return 1
    }
  }
  if (verb !== "requests" && verb !== "approve" && verb !== "open") {
    process.stderr.write(USAGE)
    return 1
  }
  try {
    if (verb === "approve" && process.platform !== "darwin") {
      throw new Exit(1, LINUX_DISABLED)
    }
    const openOpts = verb === "open" ? parseOpenArgs(rest) : null
    const tty = verb === "approve" ? openTty() : null
    try {
      let db: Database
      try {
        db = verb === "open" ? openLedgerReadonly() : openLedger()
      } catch (e) {
        throw new Exit(1, e instanceof Error ? e.message : String(e))
      }
      if (verb === "open") {
        return openCmd(db, openOpts!)
          .then((out) => {
            process.stdout.write(out)
            return 0
          })
          .catch((e) => {
            if (e instanceof Exit) {
              process.stderr.write(e.message + "\n")
              return e.code
            }
            throw e
          })
          .finally(() => {
            db.close()
          })
      }
      try {
        const out = verb === "requests" ? requests(db) : approve(db, rest[0], tty!)
        process.stdout.write(out)
      } finally {
        db.close()
      }
    } finally {
      tty?.close()
    }
    return 0
  } catch (e) {
    if (e instanceof Exit) {
      process.stderr.write(e.message + "\n")
      return e.code
    }
    throw e
  }
}

if (import.meta.main) Promise.resolve(main(process.argv.slice(2))).then((c) => process.exit(c))
