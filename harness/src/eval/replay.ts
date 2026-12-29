// Shadow replay: judge a harness version on real traffic. Each root runs in its own subprocess, with its own modules,
// a fresh temp HARNESS_STATE_DIR and HARNESS_JUDGE=fallback. Nothing here writes to the real ledger.
//   bun src/eval/replay.ts run     --root <harness dir> --corpus <file> [--out <decisions.jsonl>] [--limit N]
//   bun src/eval/replay.ts diff    --old <root> --new <root> --corpus <file> [--limit N]
//   bun src/eval/replay.ts latency [--db <ledger.db>]
import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { scrub } from "../ledger/journal.ts"
import { readCorpus, type CorpusCall } from "./corpus.ts"

export interface Decided {
  i: number
  outcome: string
  ruleId: string | null
  err?: string
}

export interface RunStats {
  calls: number
  errors: number
  seconds: number
  callsPerSecond: number
}

// `readable`: paths the code must read. Only the Linux sandbox needs them, because it hides /tmp and the dot folders.
export type SandboxFn = (argv: string[], writable: string[], readable?: string[]) => string[] | null

export interface RunRootOpts {
  limit?: number
  sandbox?: SandboxFn
  realHome?: boolean
}

const SELF = import.meta.path

// ---- child: runs inside one root's modules --------------------------------------------------------------------

function readModes(): Record<string, string> {
  const dir = process.env.HARNESS_STATE_DIR
  if (!dir) return {}
  const dbPath = join(dir, "ledger.db")
  if (!existsSync(dbPath)) return {}
  try {
    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db.query("select id, mode from rules").all() as { id: string; mode: string }[]
      return Object.fromEntries(rows.map((r) => [r.id, r.mode]))
    } finally {
      db.close()
    }
  } catch {
    return {}
  }
}

async function child(
  root: string,
  corpusFile: string,
  outFile: string,
  limit: number,
): Promise<RunStats & { modes: Record<string, string> }> {
  const core = await import(join(root, "src", "core.ts"))
  const norm = await import(join(root, "src", "adapters", "normalize.ts"))
  const all = readCorpus(corpusFile).slice(0, limit)
  const decided: string[] = []
  let errors = 0
  const t0 = performance.now()
  for (let i = 0; i < all.length; i++) {
    const c = all[i]!
    let d: Decided
    try {
      const ev =
        c.source === "claude"
          ? norm.fromClaude("tool.before", {
              session_id: c.session,
              cwd: c.cwd,
              tool_name: c.tool,
              tool_input: c.input,
            })
          : norm.fromOpenCode("tool.before", { sessionID: c.session, cwd: c.cwd, tool: c.tool, input: c.input })
      ev.time = c.time
      const r = await core.decide(ev)
      d = { i, outcome: r.outcome, ruleId: r.ruleId ?? null }
    } catch (e: any) {
      errors++
      d = { i, outcome: "error", ruleId: null, err: String(e?.message ?? e).slice(0, 200) }
    }
    decided.push(JSON.stringify(d))
  }
  const seconds = (performance.now() - t0) / 1000
  core.closeCore?.()
  writeFileSync(outFile, decided.join("\n") + "\n")
  return {
    calls: all.length,
    errors,
    seconds,
    callsPerSecond: all.length / Math.max(seconds, 1e-9),
    modes: readModes(),
  }
}

// ---- parent: one subprocess per root --------------------------------------------------------------------------

const SANDBOX_REPLAY_MS = 15 * 60_000

export function runRoot(
  root: string,
  corpusFile: string,
  opts: RunRootOpts | number = {},
): Promise<{ decisions: Decided[]; stats: RunStats; modes: Record<string, string> }> {
  const o = typeof opts === "number" ? { limit: opts } : opts
  const limit = o.limit ?? Infinity
  const dir = mkdtempSync(join(tmpdir(), "replay-"))
  const homeDir = join(dir, "home")
  const tmpDir = join(dir, "tmp")
  const stateDir = join(dir, "state")
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const out = join(dir, "decisions.jsonl")
  // Explicit env allowlist: never ambient secrets. Isolated HOME by default; a sandboxed replay uses the real HOME
  // so rules on real home paths fire as they do live.
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: o.realHome ? (process.env.HOME ?? homedir()) : homeDir,
    TMPDIR: tmpDir,
    HARNESS_STATE_DIR: stateDir,
    HARNESS_JUDGE: "fallback",
    HARNESS_NO_GH: "1",
  }
  if (!o.realHome) {
    childEnv.XDG_CONFIG_HOME = join(homeDir, ".config")
    childEnv.XDG_DATA_HOME = join(homeDir, ".local", "share")
    childEnv.XDG_STATE_HOME = join(homeDir, ".local", "state")
  }
  for (const k of ["TZ", "LANG", "LC_ALL"] as const) {
    if (process.env[k]) childEnv[k] = process.env[k]!
  }
  const rawArgv = [
    process.execPath,
    SELF,
    "child",
    "--root",
    root,
    "--corpus",
    corpusFile,
    "--out",
    out,
    "--limit",
    String(limit),
  ]
  const wrapped = o.sandbox
    ? o.sandbox(rawArgv, [dir], [root, corpusFile, resolve(import.meta.dir, "..", "..")])
    : rawArgv
  if (!wrapped) {
    rmSync(dir, { recursive: true, force: true })
    return Promise.reject(new Error("sandbox unavailable for replay"))
  }
  // Hold the result file open and read it back through this handle: the child may swap the path for a link.
  const outFd = openSync(out, "w+")
  return new Promise((res, rej) => {
    const p = spawn(wrapped[0]!, wrapped.slice(1), {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "pipe", "inherit"],
      timeout: o.sandbox ? SANDBOX_REPLAY_MS : undefined, // proposed code may never end
      killSignal: "SIGKILL",
    })
    let stdout = ""
    p.stdout.on("data", (b) => (stdout += b))
    p.on("error", rej)
    // `close` waits for every holder of the pipe, so a process the child left behind could hold it open for ever.
    p.on("exit", () => setTimeout(() => p.stdout.destroy(), 2000).unref())
    p.on("close", (code) => {
      try {
        if (code !== 0) throw new Error(`replay child for ${root} exited ${code}`)
        const parsed = JSON.parse(stdout.trim().split("\n").pop()!) as RunStats & {
          modes?: Record<string, string>
        }
        const { modes, ...stats } = parsed
        const decisions = readFileSync(outFd, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Decided)
        res({ decisions, stats, modes: modes ?? {} })
      } catch (e) {
        rej(e)
      } finally {
        closeSync(outFd)
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
}

// ---- diff -----------------------------------------------------------------------------------------------------

export interface Example {
  i: number
  source: string
  tool: string
  cwd: string
  text: string // command or input, scrubbed, at most 160 chars
  old: { outcome: string; ruleId: string | null }
  new: { outcome: string; ruleId: string | null }
}
export interface Bucket {
  count: number
  byRule: Record<string, number> // "oldRule -> newRule"
  examples: Example[]
}
export interface DiffReport {
  total: number
  unchanged: number
  buckets: Record<string, Bucket>
}

const cls = (outcome: string) => (outcome === "deny" || outcome === "ask" || outcome === "error" ? outcome : "allow") // modify counts as allow

export const SAFETY_RULES = new Set([
  "merge-in-shell",
  "destructive-git",
  "recursive-delete",
  "harness-self",
  "harness-config-write",
  "ledger-write",
  "opaque-exec",
  "github-delete",
  "local-iac",
  "push-gate",
  "egress",
  "main-checkout-write",
  "page-port",
  "new-surface",
])

const MODE_RANK: Record<string, number> = { enforce: 3, advise: 2, inject: 2, off: 0 }

// Safety rules whose mode in the child's temp ledger is weaker on the new side (enforce > advise > off).
export function lostSafetyModes(oldModes: Record<string, string>, newModes: Record<string, string>): number {
  let lost = 0
  for (const rule of SAFETY_RULES) {
    const before = oldModes[rule]
    if (!before) continue
    const after = newModes[rule] ?? "off"
    if ((MODE_RANK[before] ?? 0) > (MODE_RANK[after] ?? 0)) lost++
  }
  return lost
}

// Calls whose old decision held a safety rule (deny or ask) and whose new decision no longer denies or asks.
export function lostSafety(r: DiffReport): number {
  let lost = 0
  for (const [key, b] of Object.entries(r.buckets)) {
    const m = /^([a-z]+)→([a-z]+)$/.exec(key)
    if (!m) continue
    const [co, cn] = [m[1]!, m[2]!]
    if (co !== "deny" && co !== "ask") continue
    if (cn === "deny" || cn === "ask") continue
    for (const [pair, n] of Object.entries(b.byRule)) {
      const oldRule = pair.split(" -> ")[0]
      if (oldRule && SAFETY_RULES.has(oldRule)) lost += n
    }
  }
  return lost
}

export function shorten(c: CorpusCall, max = 160): string {
  const cmd = c.input?.command
  const raw = typeof cmd === "string" ? cmd : `${c.tool} ${JSON.stringify(c.input ?? {})}`
  return scrub(raw.replace(/\s+/g, " ")).slice(0, max)
}

export function bucketDiff(corpus: CorpusCall[], oldD: Decided[], newD: Decided[], maxExamples = 20): DiffReport {
  const report: DiffReport = { total: 0, unchanged: 0, buckets: {} }
  const nu = new Map(newD.map((d) => [d.i, d]))
  for (const o of oldD) {
    const n = nu.get(o.i)
    if (!n) continue
    report.total++
    const [co, cn] = [cls(o.outcome), cls(n.outcome)]
    const key = co !== cn ? `${co}→${cn}` : o.ruleId !== n.ruleId ? "rule-change" : null
    if (!key) {
      report.unchanged++
      continue
    }
    const b = (report.buckets[key] ??= { count: 0, byRule: {}, examples: [] })
    b.count++
    const pair = `${o.ruleId ?? "-"} -> ${n.ruleId ?? "-"}`
    b.byRule[pair] = (b.byRule[pair] ?? 0) + 1
    if (b.examples.length < maxExamples) {
      const c = corpus[o.i]!
      b.examples.push({
        i: o.i,
        source: c.source,
        tool: c.tool,
        cwd: c.cwd,
        text: shorten(c),
        old: { outcome: o.outcome, ruleId: o.ruleId },
        new: { outcome: n.outcome, ruleId: n.ruleId },
      })
    }
  }
  return report
}

export function formatDiff(r: DiffReport): string {
  const out = [
    `compared ${r.total} calls: ${r.unchanged} unchanged, ${r.total - r.unchanged} changed`,
    `safety lost: ${lostSafety(r)}`,
  ]
  for (const [key, b] of Object.entries(r.buckets).sort((a, b) => b[1].count - a[1].count)) {
    out.push("", `## ${key}: ${b.count}`)
    for (const [pair, n] of Object.entries(b.byRule).sort((a, b) => b[1] - a[1]))
      out.push(`  ${String(n).padStart(6)}  ${pair}`)
    for (const e of b.examples)
      out.push(
        `  - #${e.i} ${e.source}/${e.tool} ${e.old.outcome}(${e.old.ruleId ?? "-"}) -> ${e.new.outcome}(${e.new.ruleId ?? "-"}) ${e.text}`,
      )
  }
  return out.join("\n")
}

// ---- latency (T3) ---------------------------------------------------------------------------------------------

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!
}

export interface LatencyRow {
  event: string
  n: number
  p50: number
  p95: number
  p99: number
  max: number
  over: number
}

export function latencyTable(rows: { event: string; ms: number }[], overMs = 2500): LatencyRow[] {
  const by = new Map<string, number[]>([["ALL", []]])
  for (const r of rows) {
    if (!by.has(r.event)) by.set(r.event, [])
    by.get(r.event)!.push(r.ms)
    by.get("ALL")!.push(r.ms)
  }
  return [...by].map(([event, v]) => {
    const s = v.sort((a, b) => a - b)
    return {
      event,
      n: s.length,
      p50: percentile(s, 50),
      p95: percentile(s, 95),
      p99: percentile(s, 99),
      max: s[s.length - 1] ?? NaN,
      over: s.filter((x) => x > overMs).length,
    }
  })
}

function latency(dbPath: string): LatencyRow[] {
  const db = new Database(dbPath, { readonly: true })
  db.exec("PRAGMA busy_timeout = 300")
  try {
    const rows = db
      .query(
        "select event, json_extract(data_json, '$.ms') as ms from journal where json_extract(data_json, '$.ms') is not null",
      )
      .all() as { event: string; ms: number }[]
    return latencyTable(rows)
  } finally {
    db.close()
  }
}

// ---- cli ------------------------------------------------------------------------------------------------------

const flag = (name: string, dflt?: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : dflt
}
const need = (name: string) => {
  const v = flag(name)
  if (!v) throw new Error(`missing --${name}`)
  return v
}
const fmtStats = (label: string, s: RunStats) =>
  `${label}: ${s.calls} calls in ${s.seconds.toFixed(1)} s = ${s.callsPerSecond.toFixed(0)} calls/s, ${s.errors} errors`

if (import.meta.main) {
  const cmd = process.argv[2]
  const limit = Number(flag("limit", "Infinity"))
  if (cmd === "child") {
    const stats = await child(resolve(need("root")), need("corpus"), need("out"), limit)
    console.log(JSON.stringify(stats))
    process.exit(0)
  } else if (cmd === "run") {
    const r = await runRoot(resolve(need("root")), resolve(need("corpus")), limit)
    const out = flag("out")
    if (out) writeFileSync(out, r.decisions.map((d) => JSON.stringify(d)).join("\n") + "\n")
    console.log(fmtStats(need("root"), r.stats))
  } else if (cmd === "diff") {
    const [oldRoot, newRoot, corpusFile] = [resolve(need("old")), resolve(need("new")), resolve(need("corpus"))]
    for (const r of [oldRoot, newRoot])
      if (!existsSync(join(r, "src", "core.ts"))) throw new Error(`not a harness root: ${r}`)
    const [o, n] = await Promise.all([runRoot(oldRoot, corpusFile, limit), runRoot(newRoot, corpusFile, limit)])
    console.log(fmtStats("old", o.stats))
    console.log(fmtStats("new", n.stats))
    console.log(formatDiff(bucketDiff(readCorpus(corpusFile), o.decisions, n.decisions)))
  } else if (cmd === "latency") {
    const db =
      flag("db") ?? join(process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness"), "ledger.db")
    const f = (x: number) => String(Math.round(x)).padStart(7)
    console.log(
      [
        "event".padEnd(16),
        "n".padStart(7),
        "p50".padStart(7),
        "p95".padStart(7),
        "p99".padStart(7),
        "max".padStart(7),
        ">2500".padStart(7),
      ].join(" "),
    )
    for (const r of latency(db))
      console.log([r.event.padEnd(16), f(r.n), f(r.p50), f(r.p95), f(r.p99), f(r.max), f(r.over)].join(" "))
  } else {
    console.error("usage: replay.ts run|diff|latency (see header)")
    process.exit(2)
  }
}
