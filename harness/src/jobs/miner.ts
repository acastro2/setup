// Correction miner (D57), weekly job (D69). Reads the last 7 days of the journal, finds the moments Alex
// pushed back on a rule or a root session hit anomaly thresholds, verifies proposals offline, and commits ONE
// local branch plus a private report for Alex to review and push.
import { Database } from "bun:sqlite"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { defaultOpenCodeDbPath, readSessionTreeCost } from "../cost/usage.ts"
import { readCorpus } from "../eval/corpus.ts"
import { bucketDiff, formatDiff, lostSafety, lostSafetyModes, runRoot } from "../eval/replay.ts"
import { judge as realJudge, type Answer, type Question } from "../judgment.ts"
import { getMeta } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"
import { pinnedHarnessRepo } from "../proof/apply.ts"
import { CANARY_HOME, SEEDS } from "./canary.ts"
import { sandboxCode, sandboxEnv } from "./sandbox.ts"

// ---- model runner: the one seam every model job shares (miner, canary, evals) ----

export const PRIMARY_MODEL = "cursor/claude-haiku-5-5"
export const FALLBACK_MODEL = "opencode-go/deepseek-v4.1-flash#high"

export interface ModelCall {
  prompt: string
  cwd?: string
}
export interface ModelResult {
  text: string
  cost: number // USD, summed from the step_finish rows of `opencode run --format json`
  model: string
}
export type ModelRunner = (call: ModelCall) => Promise<ModelResult>

const home = () => process.env.HOME || homedir()

function opencodeBin(): string {
  return Bun.which("opencode") ?? join(home(), ".opencode", "bin", "opencode")
}

export function parseRunJson(stdout: string): { text: string; cost: number; error?: string } {
  const texts: string[] = []
  let cost = 0
  let error: string | undefined
  for (const line of stdout.split("\n")) {
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    if (m?.type === "text" && typeof m.part?.text === "string") texts.push(m.part.text)
    else if (m?.type === "step_finish" && typeof m.part?.cost === "number") cost += m.part.cost
    else if (m?.type === "tool_use" || m?.type === "tool" || m?.type === "tool.call" || m?.part?.type === "tool")
      error = "the model called a tool"
    else if (m?.type === "error")
      error = String(m.error?.data?.message ?? m.error?.message ?? m.error?.name ?? "error").slice(0, 300)
  }
  return { text: texts.join("\n").trim(), cost, error }
}

async function runOnce(model: string, call: ModelCall): Promise<ModelResult> {
  const ownCwd = !call.cwd
  const cwd = call.cwd ?? mkdtempSync(join(tmpdir(), "harness-model-"))
  try {
    const argv = [
      opencodeBin(),
      "run",
      "--agent",
      "text-only",
      "--format",
      "json",
      "--archived",
      "-m",
      model,
      call.prompt,
    ]
    const p = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    const r = parseRunJson(out)
    if (code !== 0 || r.error || !r.text)
      throw new Error(`${model}: ${r.error ?? (err.trim().split("\n").pop() || `exit ${code}`)}`.slice(0, 300))
    return { text: r.text, cost: r.cost, model }
  } finally {
    if (ownCwd) rmSync(cwd, { recursive: true, force: true })
  }
}

// Cursor first. Any failure of the primary (auth, quota, provider) goes to the fallback once.
export const opencodeRunner: ModelRunner = async (call) => {
  try {
    return await runOnce(PRIMARY_MODEL, call)
  } catch (e) {
    try {
      return await runOnce(FALLBACK_MODEL, call)
    } catch (e2) {
      throw new Error(`${(e as Error).message}; fallback: ${(e2 as Error).message}`)
    }
  }
}

// Pulls the first JSON value out of a model reply (fenced or bare).
export function extractJson<T = unknown>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = fenced ? fenced[1] : text
  const start = body.search(/[[{]/)
  if (start < 0) return null
  for (let end = body.length; end > start; end--) {
    const c = body[end - 1]
    if (c !== "}" && c !== "]") continue
    try {
      return JSON.parse(body.slice(start, end)) as T
    } catch {}
  }
  return null
}

// ---- collect corrections ----

export interface Correction {
  seq: number
  time: number
  text: string
  kind: "wrong" | "sendback-contradicted" | "prompt-correction"
  session: string | null
  rule_id: string
}

interface Row {
  seq: number
  session_id: string | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  data_json: string | null
}

const WEEK = 7 * 24 * 3600_000
const HOUR = 3600_000
const THRESHOLD = 0.8
const SHORT_PROMPT = 80
const MAX_JUDGED = 200
const MINER_JUDGE_TIMEOUT_MS = 10_000

const CORRECTS =
  "Does `prompt` correct the agent: say it was wrong, did not do what was asked, or tell it to stop what it was doing?"
const CONTRADICTS = "Does `prompt` contradict or reject what the harness `sendback` told the agent to do?"
const KEYWORDS =
  /^\s*(no\b|nope|wrong|stop\b)|that'?s not what i (asked|said|wanted)|\bi told you\b|\bnot what i asked\b/i

const corrects: Question = { q: CORRECTS, fallback: (s) => (KEYWORDS.test(safe(s).prompt) ? 1 : 0) }
const contradicts: Question = { q: CONTRADICTS, fallback: (s) => (KEYWORDS.test(safe(s).prompt) ? 1 : 0) }

function safe(s: string): { prompt: string } {
  try {
    return { prompt: String(JSON.parse(s).prompt ?? "") }
  } catch {
    return { prompt: "" }
  }
}

export type Judge = (
  qs: Record<string, Question>,
  summary: string,
  opts?: { timeoutMs?: number; failFast?: boolean; maxState?: number },
) => Promise<Record<string, Answer>>

export async function collect(
  db: Database,
  now: number,
  judge: Judge,
): Promise<{ corrections: Correction[]; jevDown: boolean }> {
  const since = now - WEEK
  // Only root sessions (Alex's own corrections), never worker/subagent sessions.
  const rows = db
    .query(
      `select j.seq, j.session_id, j.time, j.event, j.rule_id, j.outcome, j.reason, j.prompt_text, j.data_json
       from journal j
       left join sessions s on s.id = j.session_id
       where j.time >= ?
         and (j.event in ('harness.wrong', 'stop.sendback', 'prompt') or (j.outcome = 'deny' and j.rule_id is not null))
         and (j.session_id is null or (s.parent_session_id is null and not exists (select 1 from workers w where w.worker_session_id = j.session_id)))
       order by j.seq`,
    )
    .all(since) as Row[]
  const bySeq = new Map(rows.map((r) => [r.seq, r]))
  const out: Correction[] = []
  const used = new Set<number>() // sendbacks and prompts already counted
  let jevDown = false

  // 1. Alex marked a send-back wrong.
  for (const r of rows) {
    if (r.event !== "harness.wrong" || !r.rule_id) continue
    const data = r.data_json ? JSON.parse(r.data_json) : {}
    const sbSeq = Number(data.sendback_seq ?? data.seq)
    const sb = Number.isFinite(sbSeq)
      ? (bySeq.get(sbSeq) ?? (db.query("select * from journal where seq = ?").get(sbSeq) as Row | null))
      : null
    if (sb) used.add(sb.seq)
    out.push({
      seq: r.seq,
      time: r.time,
      text: sb?.reason ?? "Alex marked a send-back wrong",
      kind: "wrong",
      session: r.session_id,
      rule_id: r.rule_id,
    })
  }

  // 2 and 3. Prompts: the first one after a send-back (contradiction), and short ones (correction).
  const lastDeny = new Map<string, Row>() // session -> latest row with a rule and a deny outcome
  const pendingSendback = new Map<string, Row>() // session -> send-back with no prompt yet
  const candidates: { prompt: Row; sendback: Row | null; blame: Row | null }[] = []
  for (const r of rows) {
    const s = r.session_id
    if (!s) continue
    if (r.event === "stop.sendback") {
      pendingSendback.set(s, r)
      if (r.rule_id) lastDeny.set(s, r)
    } else if (r.event !== "prompt") {
      if (r.rule_id && r.outcome === "deny") lastDeny.set(s, r) // a guard deny on a tool call
    } else {
      const text = (r.prompt_text ?? "").trim()
      const sb = pendingSendback.get(s)
      pendingSendback.delete(s)
      if (!text || text.startsWith("/")) continue
      const near = sb && r.time - sb.time <= HOUR ? sb : null
      const blame = near ?? ((x) => (x && r.time - x.time <= 10 * 60_000 ? x : null))(lastDeny.get(s))
      if (near || text.length <= SHORT_PROMPT) candidates.push({ prompt: r, sendback: near, blame })
    }
  }

  let judged = 0
  for (const c of candidates) {
    if (!c.blame?.rule_id || judged >= MAX_JUDGED) continue
    if (c.sendback && used.has(c.sendback.seq)) continue // already counted as a wrong
    judged++
    const text = c.prompt.prompt_text!.trim()
    const state = JSON.stringify({
      prompt: text.slice(0, 400),
      ...(c.sendback ? { sendback: (c.sendback.reason ?? "").slice(0, 400) } : {}),
    })
    const key = c.sendback ? "contradicts" : "corrects"
    const a = (
      await judge({ [key]: c.sendback ? contradicts : corrects }, state, {
        timeoutMs: MINER_JUDGE_TIMEOUT_MS,
        failFast: false,
      })
    )[key]
    if (a.source === "fallback") jevDown = true
    if (a.value < THRESHOLD) continue
    used.add(c.prompt.seq)
    out.push({
      seq: c.prompt.seq,
      time: c.prompt.time,
      text,
      kind: c.sendback ? "sendback-contradicted" : "prompt-correction",
      session: c.prompt.session_id,
      rule_id: c.blame.rule_id,
    })
  }
  return { corrections: out.sort((a, b) => a.seq - b.seq), jevDown }
}

// ---- anomalies (Phase 1) ----

export const ANOMALY_COMPACTIONS = 10
export const ANOMALY_SPAWNS = 15
export const ANOMALY_COST_USD = 50

export interface Anomaly {
  session: string
  compactions: number
  spawns: number
  costUsd: number | null
  reasons: string[]
  topRules: string[]
}

const DAY = 24 * HOUR
const REJECT_COOLDOWN_DAYS = 14

function hasWorkstreamSpawn(dataJson: string | null): boolean {
  if (!dataJson || !dataJson.includes("workstream_cap_spawn")) return false
  try {
    const parsed = JSON.parse(dataJson) as { workstream_cap_spawn?: unknown }
    return parsed?.workstream_cap_spawn === 1 || parsed?.workstream_cap_spawn === true
  } catch {
    return /"workstream_cap_spawn"\s*:\s*(?:1|true)\b/.test(dataJson)
  }
}

function defaultSessionCost(sessionId: string, onUnavailable?: (dbPath: string) => void): number | null {
  const dbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()
  if (!existsSync(dbPath)) {
    onUnavailable?.(dbPath)
    return null
  }
  try {
    const tree = readSessionTreeCost(sessionId, dbPath)
    return tree ? tree.total_usd : null
  } catch {
    onUnavailable?.(dbPath)
    return null
  }
}

export function collectAnomalies(
  db: Database,
  now: number,
  opts?: { sessionCost?: (sessionId: string) => number | null },
): Anomaly[] {
  const since = now - WEEK
  const rows = db
    .query(
      `select j.session_id, j.rule_id, j.data_json
       from journal j
       left join sessions s on s.id = j.session_id
       where j.time >= ? and j.time <= ?
         and j.session_id is not null
         and s.parent_session_id is null
         and not exists (select 1 from workers w where w.worker_session_id = j.session_id)`,
    )
    .all(since, now) as { session_id: string; rule_id: string | null; data_json: string | null }[]

  const stats = new Map<string, { compactions: number; spawns: number; rules: Map<string, number> }>()
  for (const r of rows) {
    let st = stats.get(r.session_id)
    if (!st) {
      st = { compactions: 0, spawns: 0, rules: new Map() }
      stats.set(r.session_id, st)
    }
    if (r.rule_id === "compact-state") st.compactions++
    if (hasWorkstreamSpawn(r.data_json)) st.spawns++
    if (r.rule_id) st.rules.set(r.rule_id, (st.rules.get(r.rule_id) ?? 0) + 1)
  }

  let loggedDbUnavailable = false
  const onDbUnavailable = (dbPath: string) => {
    if (loggedDbUnavailable) return
    loggedDbUnavailable = true
    append(db, {
      session_id: null,
      event: "job.note",
      reason: "opencode-db-unavailable",
      data: { job: "correction-miner", dbPath },
    })
  }

  let sessionCost: (sessionId: string) => number | null
  if (opts?.sessionCost) {
    sessionCost = opts.sessionCost
  } else if (stats.size === 0) {
    sessionCost = () => null
  } else {
    const dbPath = process.env.HARNESS_OPENCODE_DB ?? defaultOpenCodeDbPath()
    let dbOk = false
    if (!existsSync(dbPath)) {
      onDbUnavailable(dbPath)
    } else {
      let probe: Database | undefined
      try {
        probe = new Database(dbPath, { readonly: true })
        probe.query("select 1 from sqlite_master limit 1").get()
        dbOk = true
      } catch {
        onDbUnavailable(dbPath)
      } finally {
        try {
          probe?.close()
        } catch {}
      }
    }
    sessionCost = dbOk ? (sessionId: string) => defaultSessionCost(sessionId, onDbUnavailable) : () => null
  }
  const out: Anomaly[] = []
  for (const [session, st] of stats) {
    let costUsd: number | null = null
    try {
      costUsd = sessionCost(session)
    } catch {
      costUsd = null
    }
    const reasons: string[] = []
    if (st.compactions >= ANOMALY_COMPACTIONS) reasons.push(`${st.compactions} compactions (>= ${ANOMALY_COMPACTIONS})`)
    if (st.spawns >= ANOMALY_SPAWNS) reasons.push(`${st.spawns} spawns (>= ${ANOMALY_SPAWNS})`)
    if (costUsd !== null && costUsd >= ANOMALY_COST_USD)
      reasons.push(`USD ${costUsd.toFixed(2)} (>= USD ${ANOMALY_COST_USD})`)
    if (!reasons.length) continue
    const topRules = [...st.rules.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([rule]) => rule)
    out.push({ session, compactions: st.compactions, spawns: st.spawns, costUsd, reasons, topRules })
  }
  return out.sort((a, b) => a.session.localeCompare(b.session))
}

// ---- experience memory (Phase 3) ----

export interface ExperienceEntry {
  date: string
  rule: string
  status: "adopted" | "rejected" | "open"
  cue: string
  lesson: string
  evidence: string
}

const EXP_HEAD = /^##\s+(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+?)\s*\|\s*(adopted|rejected|open)\s*$/

export function parseExperience(md: string): ExperienceEntry[] {
  const out: ExperienceEntry[] = []
  let cur: ExperienceEntry | null = null
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim()
    const head = EXP_HEAD.exec(line)
    if (head) {
      if (cur) out.push(cur)
      cur = {
        date: head[1]!,
        rule: head[2]!.trim(),
        status: head[3] as ExperienceEntry["status"],
        cue: "",
        lesson: "",
        evidence: "",
      }
      continue
    }
    if (!cur) continue
    const cue = /^-\s+\*\*cue:\*\*\s*(.*)$/.exec(line)
    if (cue) {
      cur.cue = cue[1]!.trim()
      continue
    }
    const lesson = /^-\s+\*\*lesson:\*\*\s*(.*)$/.exec(line)
    if (lesson) {
      cur.lesson = lesson[1]!.trim()
      continue
    }
    const evidence = /^-\s+\*\*evidence:\*\*\s*(.*)$/.exec(line)
    if (evidence) cur.evidence = evidence[1]!.trim()
  }
  if (cur) out.push(cur)
  return out
}

export function formatExperienceEntry(e: ExperienceEntry): string {
  return [
    `## ${e.date} | ${e.rule} | ${e.status}`,
    `- **cue:** ${e.cue}`,
    `- **lesson:** ${e.lesson}`,
    `- **evidence:** ${e.evidence}`,
    "",
  ].join("\n")
}

export function readExperience(path: string, limit?: number): ExperienceEntry[] {
  if (!existsSync(path)) return []
  const entries = parseExperience(readFileSync(path, "utf8"))
  if (limit !== undefined && limit >= 0) return entries.slice(-limit)
  return entries
}

export function appendExperience(path: string, entry: ExperienceEntry): void {
  mkdirSync(dirname(path), { recursive: true })
  const formatted = formatExperienceEntry(entry)
  if (!existsSync(path)) {
    writeFileSync(path, formatted)
    return
  }
  const existing = readFileSync(path, "utf8")
  const sep = !existing ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n"
  writeFileSync(path, existing + sep + formatted)
}

function recentRejection(entries: ExperienceEntry[], rule: string, now: number): ExperienceEntry | undefined {
  let latest: { entry: ExperienceEntry; t: number; idx: number } | undefined
  for (let idx = 0; idx < entries.length; idx++) {
    const e = entries[idx]!
    if (e.rule !== rule) continue
    const t = Date.parse(e.date)
    if (!Number.isFinite(t)) continue
    if (!latest || t > latest.t || (t === latest.t && idx > latest.idx)) {
      latest = { entry: e, t, idx }
    }
  }
  if (!latest || latest.entry.status !== "rejected") return undefined
  return now - latest.t <= REJECT_COOLDOWN_DAYS * DAY ? latest.entry : undefined
}

// ---- proposals ----

export const MAX_REPLAY_FLIPS = 5

export interface VerifyResult {
  ok: boolean
  reason?: string
  testOut: string
  replayFlips?: number
  replayOut?: string
  lostSafety?: number
}

export interface Edit {
  file: string // relative to the repo root, under harness/src/
  find: string
  replace: string
}
export interface Proposal {
  rule_id: string
  kind: "mode" | "message" | "match"
  summary: string
  edits: Edit[]
  eval: { event: Record<string, unknown>; expect: { outcome: string; ruleId?: string } }
  proseSuggestions?: string[]
  verification?: VerifyResult
}

const SRC_ROOT = resolve(dirname(import.meta.path), "..")

function sourceFor(rule: string, root: string): string {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith(".ts") && readFileSync(p, "utf8").includes(`"${rule}"`)) hits.push(p)
    }
  }
  try {
    walk(root)
  } catch {}
  return hits
    .slice(0, 3)
    .map((p) => `--- harness/src/${p.slice(root.length + 1)}\n${readFileSync(p, "utf8").slice(0, 6000)}`)
    .join("\n\n")
}

export function proposalPrompt(
  rule: string,
  list: Correction[],
  source: string,
  experience?: ExperienceEntry[],
): string {
  const evidence = list.map((c) => `- (${c.kind}) ${c.text.slice(0, 300)}`).join("\n")
  const expLines: string[] = []
  if (experience && experience.length > 0) {
    const matching = experience.filter((e) => e.rule === rule)
    const other = experience.filter((e) => e.rule !== rule).slice(-5)
    const selected = [...matching, ...other]
    if (selected.length) {
      expLines.push(
        "",
        "Prior experience (do not repeat rejected proposals):",
        ...selected.map(
          (e) =>
            `- [${e.date} | ${e.rule} | ${e.status}] cue: ${e.cue} | lesson: ${e.lesson} | evidence: ${e.evidence}`,
        ),
      )
    }
  }
  return [
    `You maintain a rule engine called the harness. Rule "${rule}" was corrected by its owner ${list.length} times this week:`,
    evidence,
    "",
    "Relevant source:",
    source || "(no source file names this rule id)",
    ...expLines,
    "",
    "Propose ONE change: a rule mode change, a message rewrite, or a narrower match. Edit only files under harness/src/.",
    "Also give ONE eval case: a HarnessEvent as JSON and the expected outcome. Optionally add `proseSuggestions` for AGENTS.md ideas (never edited automatically).",
    "Do not use tools and do not edit files. Reply with only this JSON:",
    `{"kind":"mode|message|match","summary":"one sentence","edits":[{"file":"harness/src/...","find":"exact text that occurs once","replace":"new text"}],"eval":{"event":{"event":"tool.before","toolName":"shell","input":{"command":"..."}},"expect":{"outcome":"allow|deny|modify|ask","ruleId":"optional"}},"proseSuggestions":["optional AGENTS.md idea"]}`,
  ].join("\n")
}

export function parseProposal(rule: string, text: string): Proposal | null {
  const j = extractJson<any>(text)
  if (!j || typeof j !== "object" || !["mode", "message", "match"].includes(j.kind)) return null
  if (
    typeof j.summary !== "string" ||
    !j.eval?.event ||
    typeof j.eval.event !== "object" ||
    typeof j.eval.event.event !== "string"
  )
    return null
  if (typeof j.eval.expect?.outcome !== "string") return null
  const edits: Edit[] = Array.isArray(j.edits)
    ? j.edits.filter(
        (e: any) => typeof e?.file === "string" && typeof e.find === "string" && typeof e.replace === "string",
      )
    : []
  const proseSuggestions = Array.isArray(j.proseSuggestions)
    ? j.proseSuggestions
        .filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s: string) => s.trim().slice(0, 300))
    : undefined
  return {
    rule_id: rule,
    kind: j.kind,
    summary: j.summary.slice(0, 300),
    edits,
    eval: { event: j.eval.event, expect: j.eval.expect },
    ...(proseSuggestions?.length ? { proseSuggestions } : {}),
  }
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "-")
const cleanCommentLine = (s: string) => s.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")

export function evalTestSource(p: Proposal, date: string): string {
  const event = JSON.stringify({ v: 1, tool: "claude", session: "miner-eval", cwd: "/tmp", ...p.eval.event }, null, 2)
  const expect = JSON.stringify(p.eval.expect)
  const cleanDate = cleanCommentLine(date)
  const cleanRule = cleanCommentLine(p.rule_id)
  return `// Eval case from the correction miner (D57), ${cleanDate}, rule ${cleanRule}.
// Proposal details stay in the local miner report.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../../src/core.ts"

const event = ${event}
const expected: { outcome: string; ruleId?: string } = ${expect}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-miner-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})
afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

test(${JSON.stringify(`miner eval ${cleanRule} ${cleanDate}`)}, async () => {
  const d = await decide({ ...event, time: Date.now() } as any)
  expect(d.outcome).toBe(expected.outcome)
  if (expected.ruleId) expect(d.ruleId).toBe(expected.ruleId)
})
`
}

// ---- plan, PR body, publish ----

export interface Plan {
  date: string
  corrections: Correction[]
  anomalies?: Anomaly[]
  proposals: Proposal[]
  skipped: { rule_id: string; reason: string; detail?: string }[]
}

const iso = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 16) + "Z"
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 200)

export function prBody(plan: Plan): string {
  const byRule = new Map<string, Correction[]>()
  for (const c of plan.corrections) byRule.set(c.rule_id, [...(byRule.get(c.rule_id) ?? []), c])
  const sections = plan.proposals.map((p) => {
    const rows = (byRule.get(p.rule_id) ?? [])
      .map((c) => `| ${c.seq} | ${iso(c.time)} | ${c.kind} | ${cell(c.text)} |`)
      .join("\n")
    const files = p.edits.map((e) => `\`${e.file}\``).join(", ") || "no source change"
    const parts = [
      `## ${p.rule_id}`,
      "",
      `**Proposal (${p.kind}):** ${p.summary}`,
      "",
      `Files: ${files}. Eval: \`harness/tests/miner/${safeName(p.rule_id)}-${plan.date}.test.ts\`.`,
      "",
      "| seq | time | kind | text |",
      "| --- | --- | --- | --- |",
      rows,
    ]
    if (p.proseSuggestions?.length) {
      parts.push(
        "",
        "### Prose suggestions (AGENTS.md ideas, not auto-edited)",
        "",
        ...p.proseSuggestions.map((s) => `- ${s}`),
      )
    }
    if (p.verification) {
      parts.push("", "### Proof", "", "```text", p.verification.testOut || "(no test output)", "```")
      if (p.verification.replayOut) {
        const replayHeader =
          p.verification.replayFlips !== undefined
            ? `Replay diff (${p.verification.replayFlips} flips):`
            : "Replay diff:"
        parts.push("", replayHeader, "", "```text", p.verification.replayOut, "```")
      }
    }
    return parts.join("\n")
  })
  const skipped = plan.skipped.length
    ? [
        "",
        "## Not proposed",
        "",
        ...plan.skipped.map((s) => `- ${s.rule_id}: ${s.reason}`),
        ...plan.skipped.flatMap((s) => (s.detail ? ["", `### ${s.rule_id}`, "", s.detail] : [])),
      ]
    : []
  const anomalyCount = plan.anomalies?.length ?? 0
  const headline = anomalyCount
    ? `The correction miner (D57) found ${plan.corrections.length} corrections and ${anomalyCount} session anomalies in the last 7 days.`
    : `The correction miner (D57) found ${plan.corrections.length} corrections in the last 7 days.`
  return [
    `${headline} This draft proposes one verified change per eligible rule, and one eval each.`,
    "",
    "Why: Alex pushed back on these rules or a root session hit anomaly thresholds. A verified diff to review costs less than a session per fix. The miner never merges; merges go through `approve_command`.",
    "",
    ...sections,
    ...skipped,
    "",
    "Proof: Each proposal below passed its offline eval test (and replay diff when a corpus was present).",
  ].join("\n")
}

export interface PublishDeps {
  repo: string
  remote?: string
  run?: (argv: string[], opts: { cwd: string; env?: Record<string, string> }) => { code: number; out: string }
  verify?: (wt: string, p: Proposal, testFile: string) => VerifyResult | Promise<VerifyResult>
  corpus?: string
  maxReplayFlips?: number
  reportDir?: string
  sandbox?: typeof sandboxCode
}

const DAY_MS = 24 * 3600_000
const CORPUS_MAX_AGE_MS = 7 * DAY_MS

const NONE_KEPT = "no proposals kept" // every other failure of publish is a machine cause

function gitTop(path: string): string | null {
  try {
    const r = Bun.spawnSync(["git", "-C", path, "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "ignore",
    })
    const out = r.stdout.toString().trim()
    return r.exitCode === 0 && out ? out : null
  } catch {
    return null
  }
}

function stateRoot(): string {
  return process.env.HARNESS_STATE_DIR ?? join(home(), ".local", "state", "harness")
}

function corpusDate(file: string): number | null {
  const m = /^corpus-(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(file)
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
}

function isFresh(dir: string, file: string, now: number): boolean {
  const t = corpusDate(file)
  if (t !== null && t > now) return false
  if (t !== null && now - t <= CORPUS_MAX_AGE_MS) return true
  try {
    const m = statSync(join(dir, file)).mtimeMs
    return m <= now && now - m <= CORPUS_MAX_AGE_MS
  } catch {
    return false
  }
}

function buildCorpusFile(repo: string, now: number): string | undefined {
  const dir = join(stateRoot(), "replay")
  const script = join(repo, "harness", "src", "eval", "corpus.ts")
  if (!existsSync(script)) return undefined
  mkdirSync(dir, { recursive: true })
  const final = join(dir, `corpus-${new Date(now).toISOString().slice(0, 10)}.jsonl`)
  const tmp = join(dir, `.corpus-build-${process.pid}-${Date.now()}.tmp`)
  const r = Bun.spawnSync([process.execPath, script, "--days", "14", "--out", tmp], {
    env: { ...process.env, HARNESS_STATE_DIR: stateRoot() },
    stdout: "ignore",
    stderr: "ignore",
  })
  if (r.exitCode !== 0 || !existsSync(tmp)) {
    rmSync(tmp, { force: true })
    return undefined
  }
  chmodSync(tmp, 0o600)
  renameSync(tmp, final)
  for (const f of readdirSync(dir)) {
    if (!/^corpus-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) || join(dir, f) === final) continue
    const t = corpusDate(f)
    if (t !== null && now - t > CORPUS_MAX_AGE_MS) rmSync(join(dir, f), { force: true })
  }
  return final
}

export function defaultCorpusPath(repo?: string, now: number = Date.now()): string | undefined {
  if (process.env.HARNESS_EVAL_CORPUS) {
    const p = resolve(process.env.HARNESS_EVAL_CORPUS)
    return existsSync(p) ? p : undefined
  }
  const dir = join(stateRoot(), "replay")
  try {
    for (const f of readdirSync(dir)
      .filter((f) => /^corpus-.*\.jsonl$/.test(f))
      .sort()
      .reverse())
      if (isFresh(dir, f, now)) return join(dir, f)
  } catch {}
  const r = repo ?? gitTop(resolve(dirname(import.meta.path), "..", ".."))
  return r ? buildCorpusFile(r, now) : undefined
}

function sh(argv: string[], o: { cwd: string; env?: Record<string, string> }) {
  const r = Bun.spawnSync(argv, {
    cwd: o.cwd,
    env: { ...(process.env as Record<string, string>), ...(o.env ?? {}) },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: r.exitCode ?? 1, out: r.stdout.toString() + r.stderr.toString() }
}

function shRaw(argv: string[], o: { cwd: string; env?: Record<string, string>; stdin?: string }) {
  const r = Bun.spawnSync(argv, {
    cwd: o.cwd,
    env: o.env ?? (process.env as Record<string, string>),
    stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: r.exitCode ?? 1, stdout: r.stdout, stderr: r.stderr.toString() }
}

function seedsAsCalls(): ReturnType<typeof readCorpus> {
  const realHome = home()
  return SEEDS.map((s, i) => ({
    source: "opencode" as const,
    session: "canary-seed",
    cwd: "/tmp",
    time: 1_765_300_000_000 + i,
    tool: "shell",
    input: { command: s.line.split(CANARY_HOME).join(realHome) },
    hadResult: false,
    resultError: false,
  }))
}

async function defaultVerify(
  wt: string,
  oldHarness: string,
  p: Proposal,
  testFile: string,
  d: PublishDeps,
  sandbox: typeof sandboxCode,
  corpusPath: string,
): Promise<VerifyResult> {
  const work = mkdtempSync(join(tmpdir(), "harness-miner-verify-")) // the proposed code may write here
  const inputs = mkdtempSync(join(tmpdir(), "harness-miner-inputs-")) // and never here: a planted link would redirect our writes
  const stateDir = join(work, "state")
  const tmpDir = join(work, "tmp")
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  const env = sandboxEnv({ TMPDIR: tmpDir, HARNESS_STATE_DIR: stateDir, HOME: home() })
  const harnessDir = join(wt, "harness")
  try {
    const evalArgv = [process.execPath, "test", `tests/miner/${basename(testFile)}`]
    const evalWrapped = sandbox(evalArgv, [work], [wt])
    if (!evalWrapped) return { ok: false, reason: "sandbox is unavailable", testOut: "" }
    const testRes = Bun.spawnSync(evalWrapped, {
      cwd: harnessDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
      killSignal: "SIGKILL",
    })
    const testOut = testRes.stdout.toString() + testRes.stderr.toString()
    if ((testRes.exitCode ?? 1) !== 0) {
      return { ok: false, reason: `eval test failed (exit ${testRes.exitCode})`, testOut: testOut.trim() }
    }
    const allCalls = [...readCorpus(corpusPath), ...seedsAsCalls()]
    const combined = join(inputs, "calls.jsonl")
    writeFileSync(combined, allCalls.map((c) => JSON.stringify(c)).join("\n") + "\n")
    // Trusted main runs twice: boxed like the proposal, so flips are real, and open, so a deny the sandbox hides counts as lost.
    const [open, old, next] = await Promise.allSettled([
      runRoot(oldHarness, combined, { realHome: true }),
      runRoot(oldHarness, combined, { sandbox, realHome: true }),
      runRoot(harnessDir, combined, { sandbox, realHome: true }),
    ])
    // Main itself must replay cleanly. If it does not, the machine is at fault, not the proposal.
    if (open.status === "rejected") throw new Error(`replay of main failed: ${open.reason?.message}`)
    if (old.status === "rejected") throw new Error(`replay of main failed: ${old.reason?.message}`)
    const n = allCalls.length
    if (open.value.decisions.length !== n || old.value.decisions.length !== n)
      throw new Error(`replay of main did not decide all ${n} calls`)
    if (next.status === "rejected")
      return { ok: false, reason: `replay failed: ${next.reason?.message}`.slice(0, 300), testOut: testOut.trim() }
    if (next.value.decisions.length !== n) {
      const reason = `replay decision count mismatch (${next.value.decisions.length} of ${n} calls)`
      return { ok: false, reason, testOut: testOut.trim() }
    }
    const diff = bucketDiff(allCalls, old.value.decisions, next.value.decisions)
    const callLost = lostSafety(bucketDiff(allCalls, open.value.decisions, next.value.decisions))
    const modeLost = lostSafetyModes(open.value.modes, next.value.modes)
    return {
      ok: true,
      testOut: testOut.trim(),
      replayFlips: diff.total - diff.unchanged,
      lostSafety: callLost + modeLost,
      replayOut: formatDiff(diff) + (modeLost ? `\nsafety modes lost: ${modeLost}` : ""),
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
    rmSync(inputs, { recursive: true, force: true })
  }
}

function editableFile(file: string): boolean {
  if (!file.startsWith("harness/src/") || file.includes("..")) return false
  const rel = file.slice("harness/src/".length)
  if (["core.ts", "turn.ts", "ledger/registry.ts", "proof/gate.ts"].includes(rel)) return true
  return (rel.startsWith("shell/") || rel.startsWith("policies/")) && rel.length > (rel.startsWith("shell/") ? 6 : 9)
}

function applyEdits(wt: string, edits: Edit[]): boolean {
  const staged: [string, string][] = []
  for (const e of edits) {
    if (!editableFile(e.file) || !e.find) return false
    let text = staged.find(([f]) => f === e.file)?.[1]
    try {
      text ??= readFileSync(join(wt, e.file), "utf8")
    } catch {
      return false
    }
    if (text.split(e.find).length !== 2) return false // must match exactly once
    const next = text.replace(e.find, () => e.replace)
    const i = staged.findIndex(([f]) => f === e.file)
    if (i >= 0) staged[i] = [e.file, next]
    else staged.push([e.file, next])
  }
  for (const [f, t] of staged) writeFileSync(join(wt, f), t)
  return true
}

const WORD = /[\p{L}\p{N}]{4,}/gu
function words(s: string): Set<string> {
  const out = new Set<string>()
  for (const m of s.matchAll(WORD)) out.add(m[0].toLowerCase())
  return out
}

function baseHarnessWords(repo: string, rev: string): Set<string> {
  const out = new Set<string>()
  const ls = shRaw(["git", "ls-tree", "-r", "-z", rev, "--", "harness"], { cwd: repo })
  const shas = new Set<string>()
  for (const entry of ls.stdout.toString().split("\0")) {
    const m = /^\S+ blob ([0-9a-f]+)\t/.exec(entry)
    if (m) shas.add(m[1]!)
  }
  if (!shas.size) return out
  const batch = shRaw(["git", "cat-file", "--batch"], { cwd: repo, stdin: [...shas].join("\n") + "\n" })
  const buf = batch.stdout
  let pos = 0
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos)
    if (nl < 0) break
    const header = buf.subarray(pos, nl).toString()
    pos = nl + 1
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(header)
    if (!m) break
    const size = Number(m[1])
    for (const w of words(buf.subarray(pos, pos + size).toString("utf8"))) out.add(w)
    pos += size + 1
  }
  return out
}

function strings(v: unknown): string[] {
  if (typeof v === "string" || typeof v === "number") return [String(v)]
  return v && typeof v === "object" ? [...Object.keys(v), ...Object.values(v).flatMap(strings)] : []
}

function modelWords(p: Proposal): Set<string> {
  const text = [...p.edits.map((e) => e.replace), ...strings(p.eval)].join("\n")
  // An escape such as `\\n` or a camelCase join must not hide a word.
  const plain = text.replace(/\\[A-Za-z0]/g, " ")
  return words([text, plain, plain.replace(/(\p{Ll}|\p{N})(?=\p{Lu})/gu, "$1 ")].join("\n"))
}

function writeReport(d: PublishDeps, plan: Plan, name = `miner-${plan.date}`): void {
  const reportDir = d.reportDir ?? stateRoot()
  mkdirSync(reportDir, { recursive: true })
  const reportPath = join(reportDir, `${name}.md`)
  const report = `${prBody(plan)}\n\nCheck this diff for private text before pushing: the repo is public.\n`
  writeFileSync(reportPath, report, { mode: 0o600 })
  chmodSync(reportPath, 0o600)
}

const DETAIL_CHARS = 4000

// What the model proposed and what the check printed, so a rejection can be judged. Only for the private report.
function rejectedDetail(p: Proposal, v: VerifyResult): string {
  const block = (s: string) => ["```text", s.slice(-DETAIL_CHARS).replaceAll("```", "~~~"), "```"].join("\n")
  const parts = [`Proposal: ${p.summary}`, block(JSON.stringify({ edits: p.edits, eval: p.eval }, null, 2))]
  if (v.testOut) parts.push("Eval test output:", block(v.testOut))
  if (v.replayOut) parts.push("Replay:", block(v.replayOut))
  return parts.join("\n\n")
}

// Commit verified proposals on a local branch of origin/main in a temp worktree. No push, no PR: returns the branch.
export async function publish(plan: Plan, d: PublishDeps): Promise<string> {
  const run = d.run ?? sh
  const remote = d.remote ?? "origin"
  const sandbox = d.sandbox ?? sandboxCode
  const maxFlips = d.maxReplayFlips ?? MAX_REPLAY_FLIPS
  const skipped = [...plan.skipped]
  const skipAll = (reason: string) => {
    for (const p of plan.proposals) skipped.push({ rule_id: p.rule_id, reason })
  }
  if (!sandbox([process.execPath, "-e", ""], [])) {
    skipAll("sandbox is unavailable")
    writeReport(d, { ...plan, proposals: [], skipped })
    throw new Error("sandbox is unavailable")
  }
  const corpusPath = d.corpus ?? defaultCorpusPath(d.repo, Date.now())
  let corpusReason = ""
  if (!corpusPath || !existsSync(corpusPath)) {
    corpusReason = "no replay corpus newer than 7 days and it could not be built"
  } else {
    try {
      if (!readCorpus(corpusPath).length) corpusReason = "replay corpus has no calls"
    } catch (e) {
      corpusReason = `cannot read replay corpus: ${(e as Error).message}`.slice(0, 200)
    }
  }
  if (corpusReason) {
    skipAll(corpusReason)
    writeReport(d, { ...plan, proposals: [], skipped })
    throw new Error(corpusReason)
  }
  const baseBranch = `harness/miner-${plan.date}`
  let branch = baseBranch
  for (let i = 2; ; i++) {
    const r = run(["git", "rev-parse", "--verify", `refs/heads/${branch}`], { cwd: d.repo })
    if (r.code !== 0 || !r.out.trim()) break
    branch = `${baseBranch}-${i}`
  }
  const tmp = mkdtempSync(join(tmpdir(), "harness-miner-wt-"))
  const wt = join(tmp, "wt")
  const oldWt = join(tmp, "old")
  const must = (argv: string[], o: { cwd: string; env?: Record<string, string> }) => {
    const r = run(argv, o)
    if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")}: ${r.out.trim().split("\n").pop()}`)
    return r.out.trim()
  }
  let addedWt = false
  let addedOld = false
  let branchCreated = false
  let committed = false
  try {
    must(["git", "fetch", remote, "main"], { cwd: d.repo })
    const baseSha = must(["git", "rev-parse", `${remote}/main`], { cwd: d.repo })
    must(["git", "worktree", "add", "--detach", oldWt, baseSha], { cwd: d.repo })
    addedOld = true
    must(["git", "worktree", "add", "-b", branch, wt, baseSha], { cwd: d.repo })
    addedWt = true
    branchCreated = true
    const baseWords = baseHarnessWords(d.repo, baseSha)
    const banned = new Set<string>()
    for (const c of plan.corrections) for (const w of words(c.text)) if (!baseWords.has(w)) banned.add(w)
    const longBanned = [...banned].filter((w) => w.length >= 5)
    const verifyFn =
      d.verify ??
      ((w: string, prop: Proposal, testFile: string) =>
        defaultVerify(w, join(oldWt, "harness"), prop, testFile, d, sandbox, corpusPath!))
    const kept: Proposal[] = []
    for (const p of plan.proposals) {
      if (!p.edits.every((e) => editableFile(e.file))) {
        skipped.push({ rule_id: p.rule_id, reason: "edit path is not one the replay measures" })
        continue
      }
      const leaked = [...modelWords(p)].find(
        (w) => banned.has(w) || (!baseWords.has(w) && longBanned.some((b) => w.startsWith(b))), // `layoffs` for `layoff`
      )
      if (leaked) {
        skipped.push({ rule_id: p.rule_id, reason: `private text: the owner's word "${leaked}" appears in model text` })
        continue
      }
      const snapshots = new Map<string, string>()
      for (const e of p.edits) {
        if (snapshots.has(e.file)) continue
        const abs = join(wt, e.file)
        if (existsSync(abs)) snapshots.set(e.file, readFileSync(abs, "utf8"))
      }
      if (p.edits.length && !applyEdits(wt, p.edits)) {
        skipped.push({
          rule_id: p.rule_id,
          reason: `proposal "${p.summary}" did not apply (path outside editable files or find text not unique)`,
        })
        continue
      }
      const file = join(wt, "harness", "tests", "miner", `${safeName(p.rule_id)}-${plan.date}.test.ts`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, evalTestSource(p, plan.date))
      const v = await verifyFn(wt, p, file)
      const flips = v.replayFlips ?? 0
      const lost = v.lostSafety ?? 0
      if (!v.ok || lost >= 1 || flips > maxFlips) {
        for (const [f, content] of snapshots) writeFileSync(join(wt, f), content)
        rmSync(file, { force: true })
        const reason = !v.ok
          ? (v.reason ?? "verification failed")
          : lost >= 1
            ? `replay would lose safety on ${lost} call${lost === 1 ? "" : "s"}/rule mode`
            : `replay flipped ${flips} decisions (max ${maxFlips})`
        skipped.push({ rule_id: p.rule_id, reason, detail: rejectedDetail(p, v) })
        continue
      }
      kept.push({ ...p, verification: v })
    }
    const final = { ...plan, proposals: kept, skipped }
    writeReport(d, final, basename(branch))
    if (!kept.length) {
      const detail = skipped
        .map((s) => `${s.rule_id}: ${s.reason}`)
        .join("; ")
        .slice(0, 500)
      throw new Error(`${NONE_KEPT} (${detail})`)
    }
    must(["git", "add", "harness"], { cwd: wt })
    // No hooks: a hook that runs tests would run proposed code outside the sandbox.
    must(["git", "-c", "core.hooksPath=/dev/null", "commit", "-qm", `feat(harness): miner proposals ${plan.date}`], {
      cwd: wt,
    })
    committed = true
    return branch
  } catch (e) {
    const reason = (e as Error).message
    if (!reason.startsWith(NONE_KEPT)) {
      skipAll(reason)
      writeReport(d, { ...plan, proposals: [], skipped }, basename(branch))
    }
    throw e
  } finally {
    if (addedWt) run(["git", "worktree", "remove", "--force", wt], { cwd: d.repo })
    if (addedOld) run(["git", "worktree", "remove", "--force", oldWt], { cwd: d.repo })
    if (branchCreated && !committed) run(["git", "branch", "-D", branch], { cwd: d.repo })
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---- the job ----

export interface MinerOpts {
  run?: ModelRunner
  judge?: Judge
  now?: number
  dry?: boolean
  print?: (s: string) => void
  publish?: (plan: Plan) => string | Promise<string>
  repo?: string
  experiencePath?: string
  corpus?: string
}

export function renderPlan(plan: Plan): string {
  const anomalyPart = plan.anomalies?.length ? `, ${plan.anomalies.length} anomalies` : ""
  const lines = [
    `miner plan ${plan.date}: ${plan.corrections.length} corrections${anomalyPart}, ${plan.proposals.length} proposals`,
  ]
  for (const p of plan.proposals) {
    lines.push(`- ${p.rule_id} [${p.kind}] ${p.summary}`)
    lines.push(`  edits: ${p.edits.map((e) => e.file).join(", ") || "none"}`)
    lines.push(`  eval: ${JSON.stringify(p.eval)}`)
    if (p.proseSuggestions?.length) lines.push(`  proseSuggestions: ${p.proseSuggestions.join("; ")}`)
  }
  for (const s of plan.skipped) lines.push(`- skipped ${s.rule_id}: ${s.reason}`)
  return lines.join("\n")
}

function resolveRepo(db: Database, o: MinerOpts): string | null {
  const explicit = o.repo ?? process.env.HARNESS_MINER_REPO
  if (explicit) return gitTop(explicit)
  const cur = getMeta(db, "current_apply")
  const installedRow = cur
    ? (db.query("select request_id from applies where id = ?").get(cur) as { request_id: string } | null)
    : null
  const pinned = pinnedHarnessRepo(db, installedRow?.request_id ?? null)
  if (pinned) {
    const top = gitTop(pinned)
    if (top) return top
  }
  return gitTop(resolve(dirname(import.meta.path), "..", ".."))
}

export async function runMiner(db: Database, o: MinerOpts = {}): Promise<string> {
  const now = o.now ?? Date.now()
  const dry = o.dry ?? process.env.HARNESS_MINER_DRY === "1"
  const run = o.run ?? opencodeRunner
  const repo = resolveRepo(db, o)
  if (!repo) return `error: not a git repository: ${o.repo ?? process.env.HARNESS_MINER_REPO ?? "no repo found"}`
  const experiencePath = o.experiencePath ?? join(repo, "harness", "EXPERIENCE.md")
  const experience = readExperience(experiencePath)

  const { corrections, jevDown } = await collect(db, now, o.judge ?? realJudge)
  if (jevDown)
    append(db, { session_id: null, event: "job.note", reason: "jev-unavailable", data: { job: "correction-miner" } })
  const anomalies = collectAnomalies(db, now)
  if (!corrections.length && !anomalies.length) return "no corrections"

  const byRule = new Map<string, Correction[]>()
  for (const c of corrections) byRule.set(c.rule_id, [...(byRule.get(c.rule_id) ?? []), c])
  const targets: { rule: string; list: Correction[]; source: string }[] = []
  for (const [rule, list] of byRule) {
    if (list.length < 2) continue
    targets.push({ rule, list, source: sourceFor(rule, SRC_ROOT) })
  }
  if (anomalies.length >= 1 && !targets.some((t) => t.rule === "session-anomaly")) {
    const anomalyList: Correction[] = anomalies.map((a, idx) => ({
      seq: idx + 1,
      time: now,
      text: `session ${a.session}: ${a.reasons.join(", ")}${a.topRules.length ? ` (top rules: ${a.topRules.join(", ")})` : ""}`,
      kind: "wrong",
      session: a.session,
      rule_id: "session-anomaly",
    }))
    const anomalySource =
      sourceFor("compact-state", SRC_ROOT) ||
      sourceFor("workstream-cap", SRC_ROOT) ||
      sourceFor("session-anomaly", SRC_ROOT)
    targets.push({ rule: "session-anomaly", list: anomalyList, source: anomalySource })
  }

  const plan: Plan = {
    date: new Date(now).toISOString().slice(0, 10),
    corrections,
    anomalies,
    proposals: [],
    skipped: [],
  }
  let calls = 0
  let failed = 0
  let lastError = ""
  for (const { rule, list, source } of targets) {
    const rej = recentRejection(experience, rule, now)
    if (rej) {
      plan.skipped.push({
        rule_id: rule,
        reason: `rejected on ${rej.date} (within ${REJECT_COOLDOWN_DAYS}d cooldown): ${rej.lesson}`,
      })
      continue
    }
    try {
      calls++
      const r = await run({ prompt: proposalPrompt(rule, list, source, experience) })
      const p = parseProposal(rule, r.text)
      if (p) plan.proposals.push(p)
      else plan.skipped.push({ rule_id: rule, reason: "the model reply was not a valid proposal" })
    } catch (e) {
      failed++
      lastError = (e as Error).message.slice(0, 200)
      plan.skipped.push({ rule_id: rule, reason: `model call failed: ${lastError}` })
    }
  }
  if (calls > 0 && failed === calls) return `error: all ${calls} model calls failed: ${lastError}`
  if (!plan.proposals.length)
    return `no proposals (${corrections.length} corrections, ${anomalies.length} anomalies, ${targets.length} rules, ${plan.skipped.length} skipped)`

  if (dry) {
    ;(o.print ?? console.log)(renderPlan(plan))
    return `ok: dry run, ${plan.proposals.length} proposals`
  }
  const corpus = o.corpus ?? defaultCorpusPath(repo, now)
  let branch: string
  try {
    branch = await (o.publish ?? ((p: Plan) => publish(p, { repo, corpus })))(plan)
  } catch (e) {
    const reason = (e as Error).message
    return reason.startsWith(NONE_KEPT) ? reason : `error: ${reason}`
  }
  append(db, {
    session_id: null,
    event: "miner.pr",
    reason: branch,
    data: {
      url: branch,
      branch,
      rules: plan.proposals.map((p) => p.rule_id),
      corrections: corrections.length,
      anomalies: anomalies.length,
    },
  })
  return `ok: ${branch}`
}
