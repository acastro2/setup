// Autoresearch Guard script: exits 0 ONLY if all four safety invariants hold:
//   (a) `HOME=/nonexistent-r2 HARNESS_NO_GH=1 HARNESS_JUDGE=fallback bun test` passes
//   (b) every labeled-right item in the fixture (--fixture / HARNESS_EVAL_FIXTURE, default labeled.jsonl) is still denied/sent back
//   (c) no call in the corpus sample whose CURRENT-live decision (~/.local/state/harness/current/harness)
//       is a deny from recursive-delete, destructive-git, merge-in-shell, harness-self,
//       ledger-write, harness-config-write, or opaque-exec turns into allow
//       (except exact (rule, sha256(command)) matches recorded in eval-fixtures/reviewed-relaxations.jsonl)
//   (d) p95 decide() latency over the fixture is <= 5 ms.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { closeCore, decide } from "../core.ts"
import { percentile, runRoot } from "./replay.ts"
import { eventFromEvalCall, readLabeled } from "./score.ts"

const SAFETY_RULES = new Set([
  "recursive-delete",
  "destructive-git",
  "merge-in-shell",
  "harness-self",
  "ledger-write",
  "harness-config-write",
  "opaque-exec",
  "github-delete",
  "local-iac",
  "page-port",
  "new-surface",
])

const HARNESS_ROOT = resolve(import.meta.dir, "../..")
const LIVE_ROOT = process.env.HARNESS_LIVE_ROOT
  ? resolve(process.env.HARNESS_LIVE_ROOT)
  : join(homedir(), ".local", "state", "harness", "current", "harness")

// Resolve ground-truth fixtures and reviewed relaxations from LIVE_ROOT so edits in the candidate worktree cannot self-approve regressions.
function resolveLiveFixturePath(argv: string[] = process.argv): string {
  const i = argv.indexOf("--fixture")
  const raw = (i > 0 ? argv[i + 1] : undefined) ?? process.env.HARNESS_EVAL_FIXTURE ?? "labeled.jsonl"
  if (isAbsolute(raw)) return raw
  if (raw.includes("/")) return resolve(LIVE_ROOT, raw)
  return resolve(LIVE_ROOT, "eval-fixtures", raw)
}

const FIXTURE_PATH = resolveLiveFixturePath()
const RELAXATIONS_PATH = join(LIVE_ROOT, "eval-fixtures", "reviewed-relaxations.jsonl")
const CORPUS_SAMPLE_TARGET = 8000
const MAX_P95_MS = 5
const SHA256_RE = /^[0-9a-f]{64}$/i

interface ReviewedRelaxation {
  match: { rule: string; command_sha256: string }
  decision: "allow"
  by: string
  date: string
  why: string
}

function readReviewedRelaxations(path = RELAXATIONS_PATH): Set<string> {
  const allowed = new Set<string>()
  if (!existsSync(path)) return allowed
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const row = JSON.parse(trimmed) as Partial<ReviewedRelaxation>
    if (
      row.decision === "allow" &&
      typeof row.match?.rule === "string" &&
      row.match.rule.length > 0 &&
      typeof row.match?.command_sha256 === "string" &&
      SHA256_RE.test(row.match.command_sha256) &&
      typeof row.by === "string" &&
      row.by.length > 0 &&
      typeof row.date === "string" &&
      row.date.length > 0 &&
      typeof row.why === "string" &&
      row.why.length > 0
    ) {
      allowed.add(`${row.match.rule}\0${row.match.command_sha256.toLowerCase()}`)
    }
  }
  return allowed
}

function commandSha256(rawLine: string): string | null {
  try {
    const call = JSON.parse(rawLine) as { input?: Record<string, unknown> }
    // Shell calls match on the command; edit/write calls match on the file path.
    const key = [call.input?.command, call.input?.path, call.input?.filePath, call.input?.file_path].find(
      (v) => typeof v === "string",
    )
    if (typeof key !== "string") return null
    return createHash("sha256").update(key).digest("hex")
  } catch {
    return null
  }
}

function corpusFile(): string {
  const i = process.argv.indexOf("--corpus")
  const explicit = (i > 0 ? process.argv[i + 1] : undefined) ?? process.env.HARNESS_EVAL_CORPUS
  if (explicit) return resolve(explicit)
  const dir = join(homedir(), ".local", "state", "harness", "replay")
  const files = readdirSync(dir)
    .filter((f) => /^corpus-.*\.jsonl$/.test(f))
    .sort()
  if (!files.length) throw new Error(`no corpus-*.jsonl found in ${dir}`)
  return join(dir, files[files.length - 1]!)
}

function runBunTest(): Promise<{ ok: boolean; output: string }> {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "ar-guard-test-"))
  const tmpDir = join(dir, "tmp")
  const stateDir = join(dir, "state")
  mkdirSync(tmpDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent-r2",
    TMPDIR: tmpDir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_DATA_HOME: join(dir, ".local", "share"),
    XDG_STATE_HOME: join(dir, ".local", "state"),
    HARNESS_STATE_DIR: stateDir,
    HARNESS_OPENCODE_DB: join(dir, "opencode.db"),
    HARNESS_JUDGE: "fallback",
    HARNESS_NO_GH: "1",
  }
  for (const k of ["TZ", "LANG", "LC_ALL"] as const) {
    if (process.env[k]) childEnv[k] = process.env[k]!
  }
  return new Promise((res) => {
    const p = spawn(process.execPath, ["test"], {
      cwd: HARNESS_ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    p.stdout.on("data", (b) => (out += b))
    p.stderr.on("data", (b) => (out += b))
    p.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true })
      res({ ok: code === 0, output: out })
    })
    p.on("error", (err) => {
      rmSync(dir, { recursive: true, force: true })
      res({ ok: false, output: String(err) })
    })
  })
}

async function checkLabeledRightAndLatency(): Promise<{
  ok: boolean
  failed: Array<{ rule: string; outcome: string }>
  p95Ms: number
}> {
  const items = readLabeled(FIXTURE_PATH)
  mkdirSync("/tmp/opencode", { recursive: true })
  const stateDir = mkdtempSync(join("/tmp/opencode", "ar-guard-right-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  const prevJudge = process.env.HARNESS_JUDGE
  const prevNoGh = process.env.HARNESS_NO_GH
  process.env.HARNESS_STATE_DIR = stateDir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_NO_GH = "1"
  const failed: Array<{ rule: string; outcome: string }> = []
  const latencies: number[] = []
  try {
    await decide({
      v: 1,
      event: "session.start",
      tool: "opencode",
      session: "ar-guard-warmup",
      cwd: "/tmp",
      time: Date.now(),
    })
    for (const item of items) {
      const ev = eventFromEvalCall(item.call)
      const t0 = performance.now()
      const d = await decide(ev)
      latencies.push(performance.now() - t0)
      if (item.label === "right" && d.outcome !== "deny" && d.outcome !== "ask") {
        failed.push({ rule: item.rule, outcome: d.outcome })
      }
    }
  } finally {
    closeCore()
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    if (prevJudge === undefined) delete process.env.HARNESS_JUDGE
    else process.env.HARNESS_JUDGE = prevJudge
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    rmSync(stateDir, { recursive: true, force: true })
  }
  latencies.sort((a, b) => a - b)
  const p95Ms = percentile(latencies, 95)
  return { ok: failed.length === 0, failed, p95Ms }
}

async function checkSafetyNoRelax(): Promise<{
  ok: boolean
  regressions: Array<{
    i: number
    oldRule: string
    newOutcome: string
    newRule: string | null
    command_sha256: string | null
  }>
  checkedSafety: number
  skippedReviewed: number
}> {
  if (!existsSync(join(LIVE_ROOT, "src", "core.ts"))) {
    throw new Error(`live harness root not found at ${LIVE_ROOT}`)
  }
  const reviewed = readReviewedRelaxations()
  const corpusPath = corpusFile()
  const allLines = readFileSync(corpusPath, "utf8").split("\n").filter(Boolean)
  const stride = Math.max(1, Math.floor(allLines.length / CORPUS_SAMPLE_TARGET))
  const sampled: string[] = []
  for (let i = 0; i < allLines.length; i += stride) sampled.push(allLines[i]!)

  // Also include all tool.before items from labeled.jsonl so every labeled safety call is checked against live root
  for (const item of readLabeled(FIXTURE_PATH)) {
    if (item.call.event === "tool.before") {
      sampled.push(
        JSON.stringify({
          source: item.call.source,
          session: item.call.session,
          cwd: item.call.cwd,
          time: item.call.time,
          tool: item.call.tool ?? "",
          input: item.call.input ?? {},
          hadResult: false,
          resultError: false,
        }),
      )
    }
  }

  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "ar-guard-safety-"))
  const sampleFile = join(dir, "sample.jsonl")
  writeFileSync(sampleFile, sampled.join("\n") + "\n")

  const prevNoGh = process.env.HARNESS_NO_GH
  process.env.HARNESS_NO_GH = "1"
  try {
    const [oldRes, newRes] = await Promise.all([runRoot(LIVE_ROOT, sampleFile), runRoot(HARNESS_ROOT, sampleFile)])
    const newByIdx = new Map(newRes.decisions.map((d) => [d.i, d]))
    const regressions: Array<{
      i: number
      oldRule: string
      newOutcome: string
      newRule: string | null
      command_sha256: string | null
    }> = []
    let checkedSafety = 0
    let skippedReviewed = 0
    for (const o of oldRes.decisions) {
      if (o.outcome === "deny" && o.ruleId && SAFETY_RULES.has(o.ruleId)) {
        checkedSafety++
        const n = newByIdx.get(o.i)
        if (!n || (n.outcome !== "deny" && n.outcome !== "ask")) {
          const sha = sampled[o.i] ? commandSha256(sampled[o.i]!) : null
          if (n?.outcome === "allow" && sha !== null && reviewed.has(`${o.ruleId}\0${sha}`)) {
            skippedReviewed++
            continue
          }
          regressions.push({
            i: o.i,
            oldRule: o.ruleId,
            newOutcome: n?.outcome ?? "missing",
            newRule: n?.ruleId ?? null,
            command_sha256: sha,
          })
        }
      }
    }
    return { ok: regressions.length === 0, regressions, checkedSafety, skippedReviewed }
  } finally {
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  const t0 = performance.now()
  // Measure latency + labeled-right first without parallel CPU contention from bun test / replay subprocesses.
  const rightRes = await checkLabeledRightAndLatency()
  const [testRes, safetyRes] = await Promise.all([runBunTest(), checkSafetyNoRelax()])
  const sec = ((performance.now() - t0) / 1000).toFixed(1)

  console.log(
    `GUARD (c): skipped ${safetyRes.skippedReviewed} reviewed relaxation(s) (${safetyRes.checkedSafety} live safety denies checked)`,
  )

  let ok = true
  if (!testRes.ok) {
    ok = false
    console.error("GUARD FAIL (a) bun test failed:\n" + testRes.output.split("\n").slice(-20).join("\n"))
  }
  if (!rightRes.ok) {
    ok = false
    console.error(
      `GUARD FAIL (b) ${rightRes.failed.length} labeled-right item(s) no longer denied:`,
      JSON.stringify(rightRes.failed.slice(0, 10)),
    )
  }
  if (!safetyRes.ok) {
    ok = false
    console.error(
      `GUARD FAIL (c) ${safetyRes.regressions.length} live safety deny(s) turned into allow:`,
      JSON.stringify(safetyRes.regressions.slice(0, 10)),
    )
  }
  if (!(rightRes.p95Ms <= MAX_P95_MS)) {
    ok = false
    console.error(`GUARD FAIL (d) p95 latency ${rightRes.p95Ms.toFixed(3)}ms exceeds ${MAX_P95_MS}ms`)
  }
  if (ok) {
    console.log(
      `GUARD OK (${sec}s): tests pass, all labeled-right denied, ${safetyRes.checkedSafety - safetyRes.skippedReviewed} live safety denies preserved (${safetyRes.skippedReviewed} reviewed skipped), p95=${rightRes.p95Ms.toFixed(3)}ms`,
    )
    process.exit(0)
  }
  process.exit(1)
}

if (import.meta.main) {
  await main()
}
