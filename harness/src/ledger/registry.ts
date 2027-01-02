import type { Database } from "bun:sqlite"
import { getMeta, setMeta } from "./db.ts"
import { append } from "./journal.ts"

export type Mode = "enforce" | "advise" | "inject" | "off"

export interface Rule {
  id: string
  event: string
  module: string
  default_mode: Mode
  ships_in: string // phase number from the spec
  also?: string[] // other events the rule runs on (event is the main one; the page reads event)
}

const rule = (id: string, event: string, module: string, ships_in: string, default_mode: Mode = "enforce"): Rule => ({
  id,
  event,
  module,
  default_mode,
  ships_in,
})

const also = (r: Rule, ...events: string[]): Rule => ({ ...r, also: events })

export const RULES: Rule[] = [
  rule("recursive-delete", "tool.before", "destructive", "1"),
  rule("merge-in-shell", "tool.before", "destructive", "1"),
  rule("destructive-git", "tool.before", "destructive", "1"),
  rule("opaque-exec", "tool.before", "destructive", "1"),
  rule("local-iac", "tool.before", "shell", "9"), // Alex 2026-12-04: no local tofu/terraform, it loads the Mac
  rule("github-delete", "tool.before", "shell", "9"), // Alex 2026-12-13: deny dangerous GitHub DELETEs, route to approve_command
  rule("pr-stack", "tool.before", "shell", "9"), // Alex 2026-12-14: deny unstacked bt-hub PRs to main that overlap an open PR
  rule("long-wait", "tool.before", "shell", "9"), // Alex 2026-12-04: never block > 60 s in foreground shell
  rule("poll-loop", "tool.before", "poll", "9"), // Alex 2026-12-06: deny root polling loops (3rd poll in 10 min) and loop sleeps >= 30 s
  rule("push-gate", "tool.before", "worker", "3"), // enforce by default (review 2026-11-27, D44)
  rule("pr-body", "tool.before", "prbody", "9"), // Alex 2026-12-04: no PR body before the standards are read
  rule("worker-skills", "tool.before", "workerskills", "9"), // OpenCode child general/verifier: load required skills first
  rule("ledger-write", "tool.before", "authority", "1"),
  rule("harness-self", "tool.before", "authority", "1"),
  rule("harness-config-write", "tool.before", "authority", "1"),
  rule("main-checkout-write", "tool.before", "worktree", "5"),
  rule("auto-merge", "tool.before", "worktree", "9", "enforce"), // Alex 2026-12-11: Jev fail-closed auto-merge on allowlisted repos with green CI
  rule("deploy-auto", "tool.before", "worktree", "9", "enforce"), // Alex 2026-12-12: auto-approve tf-production when same-run dev apply OK and prod plan matches dev
  rule("cleanup-auto", "tool.before", "worktree", "9", "enforce"), // Alex 2026-12-13: auto-run proven-safe cleanups (branch -D of merged/pushed branches, worktree remove --force of clean pushed worktrees)
  rule("mcp-session", "tool.before", "mcp", "3"),
  rule("inject-prompting", "prompt", "contracts", "9", "inject"),
  rule("prompt-contract", "stop", "contracts", "9", "advise"),
  rule("scout-isolation", "tool.before", "contracts", "9", "enforce"),
  rule("strict-output", "stop", "contracts", "9", "enforce"),
  rule("jev-confidence", "stop", "contracts", "9", "enforce"),
  rule("jev-quality", "tool.before", "contracts", "9", "advise"),
  rule("jev-repeat", "tool.after", "contracts", "9", "advise"),
  rule("stop-proof", "stop", "stop", "3"),
  rule("stop-links", "stop", "stop", "9"), // Alex 2026-12-04: an outward change needs its URL in the reply
  rule("stop-finish", "stop", "stop", "9"), // Alex 2026-11-30: drives real work to same-turn wrap_up; other send-backs stay capped at SENDBACK_CAP (5)
  rule("spawn-model", "tool.before", "worker", "3"),
  rule("spawn-acceptance", "tool.before", "worker", "3"),
  rule("spawn-lane", "tool.before", "worker", "9"), // Alex 2026-12-04: a worker spawns only on the cheap lane
  rule("round-cap", "tool.before", "worker", "9"), // Alex 2026-12-15: cap worker verify-repair loops at 3 red/partial rounds
  rule("workstream-cap", "tool.before", "worker", "9"), // Alex 2026-12-18: cap new general subagent spawns at 8 per prompt/answered question
  rule("new-surface", "tool.before", "newsurface", "9"), // Alex 2026-12-18: deny brand-new top-level service/app/IaC surfaces without an answered question
  rule("egress", "tool.before", "egress", "9", "advise"), // advisory only (D62)
  rule("page-port", "tool.before", "pageport", "9"), // agents never reach the page (D61)
  rule("turn-budget", "tool.before", "turnbudget", "9", "inject"), // Alex 2026-12-06: cap root-turn work calls (warn once at 80% and 100%, inject by default)
  rule("context-ceiling", "tool.before", "contextceiling", "9", "off"), // Alex 2026-12-08: off by default; OpenCode background_compaction + compact-state handle long sessions
  rule("compact-state", "session.start", "compact", "9", "inject"), // D65
  also(rule("inject-ui", "tool.before", "inject", "7", "inject"), "tool.after"), // OpenCode injects after the edit
  also(rule("inject-coding", "tool.before", "inject", "7", "inject"), "tool.after"),
  also(rule("stale-worker", "tool.after", "staleworker", "5", "inject"), "prompt", "waker"),
  also(rule("worker-runtime", "tool.after", "staleworker", "9", "inject"), "prompt"),
]

const WRONG_LIMIT = 3
const RULES_BY_ID = new Map(RULES.map((r) => [r.id, r]))

function known(id: string): Rule {
  const r = RULES_BY_ID.get(id)
  if (!r) throw new Error(`unknown rule: ${id}`)
  return r
}

// Which rules this build knows, as one short string. seed() runs on every ledger open, i.e. in every hook
// process, and the whole `rules` scan it used to do cost ~5 ms there. A row deleted behind our back is not
// caught by this; only a reset (tests, a fresh ledger) or a change to RULES is.
function fingerprint(rules: Rule[]): string {
  let h = 0
  for (const r of rules) for (let i = 0; i < r.id.length; i++) h = (h * 31 + r.id.charCodeAt(i)) | 0
  return `${rules.length}:${h}`
}

const FINGERPRINT = fingerprint(RULES)

// Inserts rows that are missing. Never updates a stored row, so any process may call it on start (D71).
export function seed(db: Database, rules: Rule[] = RULES): void {
  const fp = rules === RULES ? FINGERPRINT : fingerprint(rules)
  if (getMeta(db, "rules_fingerprint") === fp) return // the common start: nothing to do, one indexed read
  const have = new Set((db.query("select id from rules").all() as { id: string }[]).map((r) => r.id))
  const missing = rules.filter((r) => !have.has(r.id))
  if (!missing.length) {
    setMeta(db, "rules_fingerprint", fp)
    return
  }
  const now = Date.now()
  const ins = db.query(
    "insert or ignore into rules(id, event, module, mode, default_mode, ships_in, wrong_today, updated_at) values(?, ?, ?, ?, ?, ?, 0, ?)",
  )
  db.transaction(() => {
    for (const r of missing) ins.run(r.id, r.event, r.module, r.default_mode, r.default_mode, r.ships_in, now)
    setMeta(db, "rules_fingerprint", fp)
  }).immediate()
}

// Moves a rule Alex never changed (mode == default_mode) to the code default; a mode he set is kept.
// Only apply() calls this: a changed live mode needs his tap (D71). Returns the ids it changed.
export function raiseDefaults(db: Database, rules: Rule[] = RULES): string[] {
  const now = Date.now()
  const raise = db.query(
    "update rules set mode = ?, default_mode = ?, updated_at = ? where id = ? and mode = default_mode and default_mode != ?",
  )
  const changed: string[] = []
  db.transaction(() => {
    for (const r of rules)
      if (raise.run(r.default_mode, r.default_mode, now, r.id, r.default_mode).changes === 1) changed.push(r.id)
  }).immediate()
  return changed
}

let disableEnv: string | undefined
let disableSet = new Set<string>()

function isDisabledByEnv(id: string): boolean {
  const raw = process.env.HARNESS_DISABLE ?? ""
  if (raw !== disableEnv) {
    disableEnv = raw
    disableSet = new Set(
      raw
        ? raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    )
  }
  return disableSet.size > 0 && disableSet.has(id)
}

export function mode(db: Database, id: string): Mode {
  const r = known(id)
  if (isDisabledByEnv(id)) return "off"
  const row = db
    .query(
      "select (select value from schema_meta where key = 'harness_off') as off, (select mode from rules where id = ?) as mode",
    )
    .get(id) as { off: string | null; mode: Mode | null } | null
  if (row?.off === "1") return "off"
  return row?.mode ?? r.default_mode
}

export function setMode(db: Database, id: string, to: Mode): void {
  known(id)
  // A rule that comes back on starts a fresh count, or one more wrong would flip it again (D28).
  const changed = db
    .query(
      "update rules set mode = ?, wrong_today = case when ? = 'enforce' then 0 else wrong_today end, updated_at = ? where id = ?",
    )
    .run(to, to, Date.now(), id).changes
  if (changed !== 1) throw new Error(`rule not seeded: ${id}`)
}

// Marks a send-back as false. Returns today's wrong count for its rule. The third one flips the rule to advise (D28).
export function markWrong(db: Database, sendbackSeq: number, now: number = Date.now()): number {
  return db
    .transaction(() => {
      const sb = db.query("select session_id, rule_id from journal where seq = ?").get(sendbackSeq) as {
        session_id: string | null
        rule_id: string | null
      } | null
      if (!sb?.rule_id) throw new Error(`no rule-tagged journal row at seq ${sendbackSeq}`)

      const day = new Date(now).toISOString().slice(0, 10)
      if (getMeta(db, "wrong_day") !== day) {
        db.query("update rules set wrong_today = 0").run()
        setMeta(db, "wrong_day", day)
      }
      append(db, {
        session_id: sb.session_id,
        event: "harness.wrong",
        rule_id: sb.rule_id,
        data: { sendback_seq: sendbackSeq },
        time: now,
      })
      db.query("update rules set wrong_today = wrong_today + 1, updated_at = ? where id = ?").run(now, sb.rule_id)
      const row = db.query("select wrong_today, mode from rules where id = ?").get(sb.rule_id) as {
        wrong_today: number
        mode: Mode
      }
      if (row.wrong_today >= WRONG_LIMIT && row.mode !== "off") {
        db.query("update rules set mode = 'advise' where id = ?").run(sb.rule_id)
      }
      return row.wrong_today
    })
    .immediate()
}
