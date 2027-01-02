// Shared pieces for the policy modules: the result shape, mode gating and small journal queries.
import type { Database } from "bun:sqlite"
import { mode } from "../ledger/registry.ts"
import { scrub } from "../ledger/journal.ts"
import type { Decision, HarnessEvent } from "../types.ts"

export interface Env {
  db: Database
  ev: HarnessEvent
  turn: number // this session's turn: prompts seen so far, counting this one for a prompt event
  // Set by core for a tool.before retry that holds a valid one-time override receipt.
  overrideRules?: ReadonlySet<string>
  overrideSkipped?: string[]
}

// A decision plus what the journal row should say. Unset fields default from the event and the decision.
export interface Out {
  decision: Decision
  event?: string
  ruleId?: string | null
  outcome?: string
  reason?: string
  data?: Record<string, unknown>
}

export const allow = (extra: Partial<Out> = {}): Out => ({ decision: { outcome: "allow" }, ...extra })

// Applies a rule's mode to a hit: off skips (null), advise allows and logs, enforce denies.
export function hit(env: Env, ruleId: string, message: string, data?: Record<string, unknown>): Out | null {
  const m = mode(env.db, ruleId)
  if (m === "off") return null
  // An override skips only this rule for this one call; the caller keeps checking every other rule.
  if (m === "enforce" && env.overrideRules?.has(ruleId)) {
    env.overrideSkipped?.push(ruleId)
    return null
  }
  if (m === "advise")
    return { decision: { outcome: "allow", ruleId }, ruleId, outcome: "advise", reason: message, data }
  return { decision: { outcome: "deny", message, ruleId }, ruleId, reason: message, data }
}

export function git(args: string[], cwd: string, env?: typeof process.env): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "ignore" })
    const text = r.stdout.toString()
    // Exact target checks must retain empty and whitespace-only records.
    return { ok: r.exitCode === 0, out: env ? text.replace(/\n$/, "") : text.trim() }
  } catch {
    return { ok: false, out: "" }
  }
}

export function q1<T>(db: Database, sql: string, ...params: (string | number | null)[]): T | null {
  return db.query(sql).get(...params) as T | null
}

export function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (
      c <= 0x08 ||
      c === 0x0b ||
      c === 0x0c ||
      c === 0x0d ||
      (c >= 0x0e && c <= 0x1f) ||
      c === 0x7f ||
      (c >= 0x80 && c <= 0x9f) ||
      c === 0x061c ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0x2028 ||
      c === 0x2029
    )
      return true
  }
  return false
}

const SHA_G = /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/gi
const EXPLICIT_SECRET_RE =
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[bp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{8,}/i
const URL_USERINFO_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i
const SECRET_NAME = String.raw`(?:keys?|tokens?|secrets?|passwords?|passwd|pwd|pass|passphrase|credentials?|creds?|authorization|auth|bearer|cookies?|apikey|accesskey|secretkey|privatekey|authtoken|accesstoken|refreshtoken|clientsecret|signature|connectionstring)`
const KEY_NAME = String.raw`(?:[A-Za-z0-9]+[_-])*${SECRET_NAME}(?:[_-][A-Za-z0-9]+)*`
const VALUE = String.raw`(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;)\]}]+)`
const ASSIGN_RE = new RegExp(String.raw`(?<![A-Za-z0-9_])["']?${KEY_NAME}["']?\s*[:=]\s*${VALUE}`, "i")
const SECRET_OPTION_RE = new RegExp(
  String.raw`(?:^|[\s"',\[])(?:--?(?:${KEY_NAME}|pass|pwd|user|proxy-user|cookie|bearer)|-u)(?=$|[\s="',\]])|\b(?:${KEY_NAME}|bearer|cookie|credentials|passphrase|pwd)["']?\s+\S|-----BEGIN [A-Z ]*PRIVATE KEY-----`,
  "i",
)
const CAMEL_ASSIGN_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_])["']?[A-Za-z]*${SECRET_NAME}["']?\s*[:=]\s*${VALUE}`,
  "i",
)
const LONG_TOKEN_RE = /(?=[A-Za-z0-9+]*\d)[A-Za-z0-9+]{32,}={0,2}/

// Shared secret detector for review questions and journal fields. A 40/64-hex commit SHA is not a credential.
export function hasSecretLike(s: string): boolean {
  if (!s) return false
  // Escaped code points can conceal credential names in JSON, scripts and URLs.
  // Do not try to guess the caller's decoder or the number of encoding layers.
  if (/\\(?:u(?:[a-f\d]{4}|\{[a-f\d]+\})|x[a-f\d]{2}|[0-7]{3})|%[a-f\d]{2}|&#(?:x[a-f\d]+|\d+);/i.test(s)) return true
  // JSON inside a prompt is quoted again in the review and audit preview. Inspect it before truncation.
  if (s.includes("\\")) s = s.replace(/\\+[nrtbf]/g, " ").replace(/\\+(?=["'/])/g, "")
  if (
    EXPLICIT_SECRET_RE.test(s) ||
    URL_USERINFO_RE.test(s) ||
    SECRET_OPTION_RE.test(s) ||
    ASSIGN_RE.test(s) ||
    CAMEL_ASSIGN_RE.test(s) ||
    hasControl(s)
  )
    return true
  const masked = s.replace(SHA_G, "hash")
  return LONG_TOKEN_RE.test(masked)
}

const REDACTED = "[redacted]"
const safeField = (s: string): string => (hasSecretLike(s) ? REDACTED : s)

// Fail closed: any unsafe string leaf in journal data is dropped whole.
export function sanitizeJournalValue(v: unknown): unknown {
  if (typeof v === "string") return safeField(v)
  if (Array.isArray(v)) return v.map(sanitizeJournalValue)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = Object.create(null)
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = sanitizeJournalValue(x)
    return out
  }
  return v
}

export const shortArg = (s: string, n = 80): string => scrub(s.replace(/\s+/g, " ")).slice(0, n)

export function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim()) ?? "").trim()
}

export interface Todo {
  content: string
  status: string
}

export const isJevTool = (name: string | null | undefined): boolean =>
  !!name && /^(?:mcp:jev:|jev[_.])?ask_jev$/i.test(name)

function safeShellArgInner(command: string): string {
  if (!/\bscout\.ts\b/.test(command)) return command
  const idx = command.indexOf("scout.ts") + "scout.ts".length
  const head = command.slice(0, idx)
  const tail = command.slice(idx).replace(/<<['"]?[A-Za-z_][\w-]*['"]?[\s\S]*$/i, "<<'JSON'\n[scout payload redacted]")
  if (tail !== command.slice(idx)) return head + tail
  const stripped = command.replace(/\{[\s\S]*"(?:check|records)"[\s\S]*\}/i, "[scout payload redacted]")
  return stripped !== command ? stripped : `${head} [scout payload redacted]`
}

// What a tool row carries in data_json: the waker and the stop checks read these fields.
// Any unsafe text is dropped whole; never keep a partial credential value.
export function toolData(ev: HarnessEvent): Record<string, any> {
  const i = (ev.input ?? {}) as Record<string, any>
  const d: Record<string, any> = { tool: ev.toolName }
  if (
    (ev.toolName === "question" || ev.toolName === "askuserquestion") &&
    Array.isArray(i.questions) &&
    i.questions.some(
      (q: any) =>
        /One-time override request \(ref |\(ref [0-9A-Z]{26}\)\.\s+Action:/i.test(String(q?.question ?? "")) ||
        (q?.header === "Allow once" &&
          q.options?.[0]?.description === "Run this exact action one time. All other guards still apply."),
    )
  ) {
    d.arg = "[one-time approval]"
    d.override_question = true
  } else if (isJevTool(ev.toolName)) {
    d.arg = "jev ask_jev [payload redacted]"
  } else if (ev.toolName === "shell") {
    const command = String(i.command ?? "")
    d.arg = hasSecretLike(command) ? REDACTED : shortArg(safeShellArgInner(command), 600)
    if (i.run_in_background === true) d.run_in_background = true
  } else if (typeof i.path === "string") {
    const p = safeField(i.path)
    d.path = p
    d.arg = p
  } else if (
    ev.toolName === "subtask" ||
    (ev.toolName === "subagent" && (!i.agent || String(i.agent).toLowerCase() === "scout"))
  ) {
    // A fork or unnamed agent has no role in its tool arguments. It can still carry a scout's records.
    d.arg = `${i.agent || ev.toolName} [prompt redacted]`
  } else if (ev.toolName === "subagent") {
    d.arg = hasSecretLike(String(i.prompt ?? "")) ? REDACTED : shortArg(safeField(JSON.stringify(i)), 160)
  } else d.arg = shortArg(JSON.stringify(i) ?? "", 160)
  if (Array.isArray(i.todos)) {
    d.todos = i.todos.map((t: any) => {
      const content = String(t?.content ?? t?.text ?? "").slice(0, 200)
      return { content, status: String(t?.status ?? "") }
    })
  }
  if (ev.failed) d.failed = true
  return d
}

// Claude Code keeps todos with TaskCreate/TaskUpdate. The journal keeps each call's input in data.arg
// (scrubbed, cut at 160 chars) but not the created task id, so ids are the creation order, 1-based.
function tasksAfter(db: Database, session: string, afterSeq: number): { seq: number; todos: Todo[] } | null {
  const rows = db
    .query(
      `select seq, data_json from journal
       where session_id = ? and seq > ? and event = 'tool.after'
         and json_extract(data_json, '$.agent_id') is null
         and (data_json like '%"taskcreate"%' or data_json like '%"taskupdate"%') order by seq`,
    )
    .all(session, afterSeq) as { seq: number; data_json: string }[]
  const tasks: { content: string; status: string; gone?: boolean }[] = []
  let last = 0
  for (const r of rows) {
    const d = JSON.parse(r.data_json)
    if (d.failed || (d.tool !== "taskcreate" && d.tool !== "taskupdate")) continue
    let input: Record<string, any> = {}
    try {
      input = JSON.parse(String(d.arg))
    } catch {
      const m = /"(subject|status|taskId)":"((?:[^"\\]|\\.)*)/.exec(String(d.arg)) // cut-off JSON: keep the first field
      if (m) input = { [m[1]!]: m[2] }
    }
    last = r.seq
    if (d.tool === "taskcreate") {
      tasks.push({ content: String(input.subject ?? input.description ?? "").slice(0, 200), status: "pending" })
      continue
    }
    const t = tasks[Number(input.taskId) - 1]
    if (!t) continue
    if (typeof input.subject === "string") t.content = input.subject.slice(0, 200)
    if (input.status === "deleted") t.gone = true
    else if (typeof input.status === "string") t.status = input.status
  }
  if (!last) return null
  return { seq: last, todos: tasks.filter((t) => !t.gone).map(({ content, status }) => ({ content, status })) }
}

// The latest todo list this session wrote: data.todos rows (TodoWrite) or the task rows (Claude Code), newest wins.
export function latestTodos(db: Database, session: string): Todo[] {
  const r = q1<{ seq: number; data_json: string }>(
    db,
    `select seq, data_json from journal
     where session_id = ? and data_json like '%"todos"%'
       and json_extract(data_json, '$.agent_id') is null
     order by seq desc limit 1`,
    session,
  )
  const written = r ? JSON.parse(r.data_json).todos : null
  const tasks = tasksAfter(db, session, 0)
  if (tasks && (!r || tasks.seq > r.seq)) return tasks.todos
  return Array.isArray(written) ? written : []
}
