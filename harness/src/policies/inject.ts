// Phase 7 injections: text that matters at one moment, sent once per session, each with its own rule id.
//   inject-ui      first edit or write of a UI file
//   inject-coding  first edit or write of a code file when `coding` was not loaded; in a worker, its first tool call
// Claude gets the edit rules on PreToolUse. OpenCode has no before-context channel, so it gets them on that call's tool.after.
import { mode } from "../ledger/registry.ts"
import { toolKind } from "../turn.ts"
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
const CODING_TEXT = "Code change: load the `coding` skill first (AGENTS.md)."
// 91% of worker sessions never loaded `coding` (2026-11-20 to 12-04). A worker is a full agent: tell it at once.
const WORKER_TEXT =
  "You are a worker with every skill and MCP tool the root has, harness included. Load the `coding` skill now, before you read or edit code."

const isCodingWorker = (env: Env): boolean =>
  !!q1(
    env.db,
    "select 1 as x from workers where worker_session_id = ? and (agent is null or agent in ('general', 'general-purpose')) and (agent is null or acceptance is not null) limit 1",
    env.ev.session,
  )

const fired = (env: Env, ruleId: string): boolean =>
  !!q1(env.db, "select 1 as x from journal where session_id = ? and rule_id = ? limit 1", env.ev.session, ruleId)

// `coding` counts as loaded when a skill call named it, or its SKILL.md was read.
function codingLoaded(env: Env): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and data_json is not null
       and ((data_json like '%"tool":"skill"%' and data_json like '%coding%') or (data_json like '%"tool":"read"%' and data_json like '%coding/SKILL.md%')) limit 1`,
    env.ev.session,
  )
}

// Which injections this call earns. Each rule shows up once per session.
export function injections(env: Env): Injection[] {
  const { ev, db } = env
  if (!ev.session) return []
  const out: Injection[] = []
  const want = (ruleId: string, text: string, guard?: () => boolean) => {
    const m = mode(db, ruleId)
    if (m === "off" || out.some((x) => x.ruleId === ruleId) || fired(env, ruleId)) return
    if (guard && !guard()) return
    out.push({ ruleId, text, advise: m === "advise" })
  }
  const edits = toolKind(ev.toolName) === "edit"
  // Claude: before the edit. OpenCode: after it.
  const editNow = ev.tool === "claude" ? ev.event === "tool.before" : ev.event === "tool.after"
  if (editNow && ev.toolName !== "skill" && isCodingWorker(env))
    want("inject-coding", WORKER_TEXT, () => !codingLoaded(env))
  if (edits && editNow && !ev.failed) {
    const path = String(ev.input?.path ?? "")
    if (UI_FILE.test(path)) want("inject-ui", UI_TEXT)
    if (CODE_FILE.test(path)) want("inject-coding", CODING_TEXT, () => !codingLoaded(env))
  }
  return out
}
