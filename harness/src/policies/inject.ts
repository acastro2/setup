// Phase 7 injections: text that matters at one moment, sent once per session, each with its own rule id.
//   inject-ui      first edit or write of a UI file
//   inject-coding  first edit or write of a code file when `coding` was not loaded; in a worker, its first tool call
// Claude gets the edit rules on PreToolUse. OpenCode has no before-context channel, so it gets them on that call's tool.after.
import { mode } from "../ledger/registry.ts"
import { toolKind } from "../turn.ts"
import { lastCompaction, type CodingEvidence } from "./coding-evidence.ts"
import { PROMPTING_TEXT } from "./contracts.ts"
import { nonRoot } from "./root.ts"
import { q1, type Env } from "./util.ts"

export interface Injection {
  ruleId: string | null
  text: string
  advise: boolean // the rule is in advise mode: journal it, send nothing
}

const UI_FILE = /\.(tsx|jsx|vue|svelte|css|html|astro)$/i
// shortcut: a list of code extensions. Config and data files (json, yaml, toml) and docs do not count.
const CODE_FILE =
  /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|css|scss|html|py|go|rs|java|kt|rb|php|c|h|cc|cpp|cs|swift|sh|bash|zsh|sql|tf|hcl|lua)$/i

const UI_TEXT =
  "UI file (advisory reminder, not a check): load the `coding` skill's web UI reference and the `visual-design` skill for UI rules and accessibility; take a browse screenshot after the change."
const UNTIL_LOADED =
  "Until it loads: read the code and its callers first; make the smallest change and stay in scope; prove it by running the real path and show the output. Inject dependencies so they stay mockable even without tests (`coding` part 2). Use `testing` to reason, check manually and assess written tests. Inference is not a run. Apply `coding` part 3 to add, keep or prune tests. Only the independent `test-writer` can change tests. Builders must never write or edit a test file by any tool. Never mock the code under test; never weaken or skip a test; read `writing/references/pr-description.md` before any PR body."
const CODING_TEXT = `Code change (advisory reminder; the \`coding\` skill owns the rules): load the \`coding\` skill first. ${UNTIL_LOADED}`
// 91% of worker sessions never loaded `coding` (2026-11-20 to 12-04). A worker's tools are host-specific; tell it at once.
const WORKER_TEXT = `You are a coding worker; your tools are only what this host gives this session. Before you read or edit code, load the \`coding\` skill now; it owns the coding rules. ${UNTIL_LOADED}`

// Claude's agent_id names its tracked worker; OpenCode uses the worker session id.
const actorId = (env: Env): string => env.ev.agentId ?? env.ev.session

const isCodingWorker = (env: Env): boolean =>
  !!q1(
    env.db,
    "select 1 as x from workers where worker_session_id = ? and (agent is null or agent in ('general', 'general-purpose')) and (agent is null or acceptance is not null) limit 1",
    actorId(env),
  )

// Root/OpenCode rows have no agent_id; Claude subagent rows carry theirs.
const actorClause = (env: Env): string =>
  env.ev.agentId ? "json_extract(data_json, '$.agent_id') = ?" : "json_extract(data_json, '$.agent_id') is null"

const actorParams = (env: Env): string[] => (env.ev.agentId ? [env.ev.agentId] : [])

const fired = (env: Env, ruleId: string, afterSeq: number): boolean => {
  const host = ruleId === "inject-coding" ? " and json_extract(data_json, '$.host') = ?" : ""
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and rule_id = ? and seq > ? and ${actorClause(env)}${host} limit 1`,
    env.ev.session,
    ruleId,
    afterSeq,
    ...actorParams(env),
    ...(ruleId === "inject-coding" ? [env.ev.tool] : []),
  )
}

// Credit needs the actor's own recorded successful coding evidence (skill id or whole SKILL.md read).
function codingLoaded(env: Env, afterSeq: number): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and seq > ? and json_extract(data_json, '$.coding.credit') = 1
       and json_extract(data_json, '$.coding.host') = ? and ${actorClause(env)} limit 1`,
    env.ev.session,
    afterSeq,
    env.ev.tool,
    ...actorParams(env),
  )
}

// Which injections this call earns. Each rule shows up once per session.
export function injections(env: Env, coding: CodingEvidence | null = null): Injection[] {
  const { ev, db } = env
  if (!ev.session) return []
  const out: Injection[] = []
  const want = (ruleId: string, text: string, guard?: (afterSeq: number) => boolean) => {
    const m = mode(db, ruleId)
    if (m === "off" || out.some((x) => x.ruleId === ruleId)) return
    const afterSeq = ruleId === "inject-coding" ? lastCompaction(db, ev.session, ev.tool) : 0
    if (fired(env, ruleId, afterSeq)) return
    if (guard && !guard(afterSeq)) return
    out.push({ ruleId, text, advise: m === "advise" })
  }
  const edits = toolKind(ev.toolName) === "edit"
  // Root prompt construction/delegation reminder; workers never get it.
  const PROMPT_RELEVANT =
    /\b(?:delegate|delegation|subagent|worker|scout|verifier|brief|briefing|task prompt|write (?:a )?prompt|draft (?:a )?prompt|prompt for|prompt construction|worker contract|HARNESS-CONTRACT)\b/i
  if (ev.event === "prompt" && !nonRoot(db, ev) && PROMPT_RELEVANT.test(ev.prompt ?? ""))
    want("inject-prompting", PROMPTING_TEXT)
  // Claude: before the edit. OpenCode: after it.
  const editNow = ev.tool === "claude" ? ev.event === "tool.before" : ev.event === "tool.after"
  // A worker's own successful load in this call counts before its journal row is appended.
  const creditNow = coding?.credit === true
  const loaded = (afterSeq: number) => creditNow || codingLoaded(env, afterSeq)
  if (editNow && ev.toolName !== "skill" && isCodingWorker(env))
    want("inject-coding", WORKER_TEXT, (afterSeq) => !loaded(afterSeq))
  if (edits && editNow && !ev.failed) {
    const path = String(ev.input?.path ?? "")
    if (UI_FILE.test(path)) want("inject-ui", UI_TEXT)
    if (CODE_FILE.test(path)) want("inject-coding", CODING_TEXT, (afterSeq) => !loaded(afterSeq))
  }
  return out
}
