// Phase 7 injections: text that matters at one moment, sent once per session, each with its own rule id.
//   inject-ui      first edit or write of a UI file
//   inject-coding  first edit or write of a code file when `coding` was not loaded; in a worker, its first tool call
// Claude gets the edit rules on PreToolUse. OpenCode has no before-context channel, so it gets them on that call's tool.after.
import { mode } from "../ledger/registry.ts"
import { toolKind } from "../turn.ts"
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
  "UI file: load the `coding` skill's web UI reference and check accessibility; take a browse screenshot after the change."
const UNTIL_LOADED =
  "Until it loads: read the code and its callers first; make the smallest change and stay in scope; prove it by running the real path and show the output; add a test only for money, auth, data writes or a bug-fix guard; never weaken or skip a test; read writing/references/pr-description.md before any PR body."
const CODING_TEXT = `Code change: load the \`coding\` skill first (AGENTS.md). ${UNTIL_LOADED}`
// 91% of worker sessions never loaded `coding` (2026-11-20 to 12-04). A worker is a full agent: tell it at once.
const WORKER_TEXT = `You are a worker with every skill and MCP tool the root has, harness included. Load the \`coding\` skill now, before you read or edit code. ${UNTIL_LOADED}`

const isCodingWorker = (env: Env): boolean =>
  !!q1(
    env.db,
    "select 1 as x from workers where worker_session_id = ? and (agent is null or agent in ('general', 'general-purpose')) and (agent is null or acceptance is not null) limit 1",
    env.ev.session,
  )

// A compaction drops the context that loaded `coding`, so inject-coding looks only after the session's last compaction.
const lastCompaction = (env: Env): number =>
  q1<{ seq: number | null }>(
    env.db,
    "select max(seq) as seq from journal where session_id = ? and event = 'session.start' and json_extract(data_json, '$.source') = 'compact'",
    env.ev.session,
  )?.seq ?? 0

const fired = (env: Env, ruleId: string, afterSeq: number): boolean =>
  !!q1(
    env.db,
    "select 1 as x from journal where session_id = ? and rule_id = ? and seq > ? limit 1",
    env.ev.session,
    ruleId,
    afterSeq,
  )

// `coding` counts as loaded when a skill call named it, or its SKILL.md was read.
function codingLoaded(env: Env, afterSeq: number): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and seq > ? and data_json is not null
       and ((data_json like '%"tool":"skill"%' and data_json like '%coding%') or (data_json like '%"tool":"read"%' and data_json like '%coding/SKILL.md%')) limit 1`,
    env.ev.session,
    afterSeq,
  )
}

// Which injections this call earns. Each rule shows up once per session.
export function injections(env: Env): Injection[] {
  const { ev, db } = env
  if (!ev.session) return []
  const out: Injection[] = []
  const want = (ruleId: string, text: string, guard?: (afterSeq: number) => boolean) => {
    const m = mode(db, ruleId)
    if (m === "off" || out.some((x) => x.ruleId === ruleId)) return
    const afterSeq = ruleId === "inject-coding" ? lastCompaction(env) : 0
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
  if (editNow && ev.toolName !== "skill" && isCodingWorker(env))
    want("inject-coding", WORKER_TEXT, (afterSeq) => !codingLoaded(env, afterSeq))
  if (edits && editNow && !ev.failed) {
    const path = String(ev.input?.path ?? "")
    if (UI_FILE.test(path)) want("inject-ui", UI_TEXT)
    if (CODE_FILE.test(path)) want("inject-coding", CODING_TEXT, (afterSeq) => !codingLoaded(env, afterSeq))
  }
  return out
}
