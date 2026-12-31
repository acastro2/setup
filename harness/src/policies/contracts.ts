// Streamed replies are observation only. Never store raw Jev states or answers here.
import { createHash } from "node:crypto"
import { mode } from "../ledger/registry.ts"
import { nonRoot } from "./root.ts"
import { isReadOnly } from "./spawn.ts"
import { hit, isJevTool, q1, type Env, type Out } from "./util.ts"

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const shortSha = (s: string) => sha(s).slice(0, 16)

const stable = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(",")}}`
}

// ---- strict whole-reply detection ----

const STRICT_WHOLE =
  /\byour\s+(?:entire|whole)\s+(?:reply|response|answer|output)\s+must\s+be\b|\b(?:entire|whole)\s+(?:reply|response|answer|output)\s+must\s+be\b|\bsingle\s+json\s+object\b|\bno\s+other\s+text\b|\b(?:reply|respond|return|output)\s+(?:with\s+)?only\b[^\n]{0,80}\b(?:json|object|array|word|line|text)\b|\bjson\s+only\b|\bonly\s+(?:with\s+)?json\b|\bstrict(?:ly)?\s+(?:json|whole|output|reply|format)\b|\bexactly\s+one\b[^\n]{0,60}\b(?:json|object|reply|answer)\b/i

const ONLY_LITERAL =
  /\b(?:reply|respond|return|output|answer)\s+(?:with\s+)?(?:only|exactly|just)\s+(?:with\s+)?(?:the\s+(?:word|text|line)\s+)?["'`]([^"'`\n]{1,80})["'`]/i
const JSON_REPLY =
  /\b(?:reply|respond|return|output|answer)\s+(?:(?:only|with|just|exactly|one|a|single|valid)\s+)*json\b|\b(?:whole|entire)\s+(?:answer|output|response|reply)\s+must\s+be\b[^.\n]{0,40}\bjson\b|\bjson\s+(?:only|and nothing else)\b|\bstrict(?:ly)?\s+json\b/i

function isStrictWholePrompt(text: string): boolean {
  return STRICT_WHOLE.test(text) || ONLY_LITERAL.test(text) || JSON_REPLY.test(text)
}

// Remove instructions aimed at another agent or a worker task, so the parent's own reply rules are the only ones read.
function parentOutputPrompt(prompt: string): string {
  // Split a handoff from the parent's next instruction before removing worker-only clauses.
  let p = prompt.replace(
    /[;]|\b(?:and\s+)?then\b|,\s*(?=(?:and\s+)?(?:reply|respond|answer|return|output)\b|[^.\n,;]{0,80}\byour (?:reply|response|output|answer)\b)/gi,
    "\n",
  )
  p = p.replace(/\b(?:task|prompt|brief|contract|message|instructions?)\s*(?::|=)\s*(["'`])[\s\S]*?\1/gi, " ")
  p = p.replace(/\b(?:says?|saying|tells?|telling)\b[^.\n]{0,40}?(["'`])[\s\S]*?\1/gi, " ")
  p = p.replace(
    /\b(?:tell|ask|instruct|require|have|make|let|send|give|write|draft|create|compose)\b[^.\n]{0,120}\b(?:worker|scout|subagent|verifier|agent|helper)\b[^.\n]*/gi,
    " ",
  )
  p = p.replace(
    /\b(?:worker|scout|subagent|verifier|helper)\b[^.\n]{0,80}\b(?:must|should|has to|needs to|will|cannot|can't|must not|should not|is not|are not)\b[^.\n]*/gi,
    " ",
  )
  return p
}

const PROMPT_ONLY =
  /\bprompt[- ]only\b|\b(?:return|reply|output|show|give)\b[^\n]{0,40}\b(?:just|only)\b[^\n]{0,20}\bprompt\b|\bjust\s+the\s+prompt\b|\bwrite\s+(?:a|the)?\s*(?:task\s+)?prompt\s+for\b|\bdraft\s+(?:a\s+)?prompt\s+for\b|\bprompt\s+for\s+(?:a|the)\s+(?:worker|scout|subagent|agent)\b/i

function stripTrailingPunctuation(s: string): string {
  return s
    .trim()
    .replace(/[.!?,;:]+$/, "")
    .trim()
}

const NON_LITERAL =
  /^(?:a|an|the|of|to|for|and|or|with|from|that|which|this|it|is|are|be|as|in|on|at|by|something|anything)$/i

// An explicit exact final line or line prefix, never a loose "end with ..." phrase.
function requiredFinalLiteral(prompt: string): string | null {
  const positive = prompt.replace(/\b(?:do not|don't|never|not)\s+(?:end|finish|close)\b[^.\n]*/gi, " ")
  const quoted =
    /\b(?:end|finish|close)\b[^.\n]{0,60}?\bwith\s+(?:the\s+)?(?:exact(?:ly)?\s+)?(?:(?:line|text|word)\b\s*[:=]?\s*)?["'`]([^"'`\n]{1,80})["'`]/i.exec(
      positive,
    )
  if (quoted) return quoted[1]!.trim()
  const bare =
    /\b(?:end|finish|close)\b[^.\n]{0,60}?\bwith\s+(?:the\s+)?(?:exact\s+)?(?:line|text|word)\b\s*[:=]?\s*["'`]?([^\s"'`]{1,40})/i.exec(
      positive,
    )
  if (bare) {
    const lit = stripTrailingPunctuation(bare[1]!)
    if (lit && !NON_LITERAL.test(lit)) return lit
  }
  const lastQuoted =
    /\b(?:last|final)\s+line\s+(?:must|should|has to)\s+be\s*[:=]?\s*(?:exactly\s+)?["'`]([^"'`\n]{1,80})["'`]/i.exec(
      positive,
    )
  if (lastQuoted) return lastQuoted[1]!.trim()
  const lastBare =
    /\b(?:last|final)\s+line\s+(?:must|should|has to)\s+be\s*[:=]?\s*(?:exactly\s+)?["'`]?([^\s"'`]{1,40})/i.exec(
      positive,
    )
  if (lastBare) {
    const lit = stripTrailingPunctuation(lastBare[1]!)
    if (lit && !NON_LITERAL.test(lit)) return lit
  }
  return null
}

const TRIVIAL =
  /^\s*(?:go|ok|okay|yes|no|yep|nope|continue|thanks|thank you|proceed|do it|ship it|run it|retry|again|next|finish|wrap up|status|what next|turn \d+)\b[\s.!?]*$/i
const FOLLOWUP =
  /^\s*(?:also|and|but|now|then|next|same|again|continue|go on|what about|how about|instead|fix that|change that|retry|redo|try again|okay?\b|yes\b|no\b|sure\b|do it\b|go ahead\b|looks good|thanks)\b/i

function isSubstantialPrompt(text: string): boolean {
  const t = text.trim()
  const sentences = t.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim().length > 0).length
  const records = (t.match(/\b[A-Za-z_][\w.-]*\s*=\s*[^\s,;)]+/g) ?? []).length
  const delegation = /\b(?:delegate|subagent|worker|scout|verifier|brief|prompt|contract|criteria|acceptance)\b/i.test(
    t,
  )
  const comparison =
    /\b(?:compare|comparison|versus|vs\.?|which\s+(?:is|one)|better|worse|faster|slower|cheaper|larger|smaller)\b/i.test(
      t,
    ) && /\b(?:and|or|vs\.?|versus)\b/i.test(t)
  // Short requests stay exempt unless they name two input records or compare two items.
  if (t.length < 80) return records >= 2 || comparison
  return t.length >= 200 || sentences >= 2 || records >= 2 || delegation
}

function promptContractExempt(prompt: string, turn: number): boolean {
  const t = prompt.trim()
  if (!t) return true
  if (TRIVIAL.test(t)) return true
  if (isStrictWholePrompt(parentOutputPrompt(t))) return true
  if (PROMPT_ONLY.test(t)) return true
  if (turn > 1) {
    if (FOLLOWUP.test(t)) return true
    if (t.length < 120 && !t.includes("\n")) return true
  }
  return false
}

export const currentTurnPrompt = (env: Env): string =>
  (
    q1<{ prompt_text: string | null }>(
      env.db,
      "select prompt_text from journal where session_id = ? and turn = ? and event in ('prompt', 'question.answered') and prompt_text is not null order by seq desc limit 1",
      env.ev.session,
      env.turn,
    )?.prompt_text ?? ""
  ).trim()

// ---- prompt-contract (stop, advisory) ----

export interface PromptContractIssue {
  status: "missing" | "incomplete" | "ok"
  omitted: number
}

function shortValuesOf(prompt: string): string[] {
  const out = new Set<string>()
  for (const m of prompt.matchAll(/\b[A-Za-z_][\w.-]*\s*=\s*[^\s,;)]+/g))
    out.add(m[0].replace(/\s+/g, "").replace(/[.!?]$/, ""))
  for (const m of prompt.matchAll(/`([^`\n]{1,40})`|"([^"\n]{1,40})"|'([^'\n]{1,40})'/g))
    out.add((m[1] ?? m[2] ?? m[3])!.trim())
  for (const m of prompt.matchAll(/\b\d+(?:\.\d+)?\b/g)) out.add(m[0])
  return [...out].filter((v) => v.length > 0)
}

export function promptContractIssue(
  env: Env,
  visibleText: string | undefined,
  _reply: string,
): PromptContractIssue | null {
  if (nonRoot(env.db, env.ev)) return null
  const prompt = currentTurnPrompt(env)
  if (!prompt) return null
  if (promptContractExempt(prompt, env.turn)) return null
  if (!isSubstantialPrompt(prompt)) return null
  if (typeof visibleText !== "string" || !visibleText.trim()) return null
  const lines = [...visibleText.matchAll(/^\s{0,3}(?:\*\*)?Prompt:(?:\*\*)?\s*(.+)$/gim)].map((m) => m[1]!)
  if (!lines.length) return { status: "missing", omitted: 0 }
  const preview = lines.join("\n").replace(/\s*=\s*/g, "=")
  const values = shortValuesOf(prompt)
  let omitted = 0
  for (const v of values) if (!preview.includes(v)) omitted++
  return omitted > 0 ? { status: "incomplete", omitted } : { status: "ok", omitted: 0 }
}

// ---- strict-output (stop; enforces only on buffered, full-coverage objective violations) ----

export interface StrictOutputIssue {
  status: "invalid" | "unavailable" | "ok"
  coverage: "full" | "last-message" | "unavailable"
  reason: string
}

function validateFinalLine(trimmed: string, required: string): string | null {
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const last = lines.at(-1) ?? ""
  const first = required.trim()
  const matches = (line: string) => (first.endsWith(":") ? line.startsWith(first) : line === first)
  if (matches(last)) return null
  const hasLiteral = lines
    .slice(0, -1)
    .some((l) => (first.endsWith(":") ? l.startsWith(first) : l === first || l.includes(first)))
  if (hasLiteral || last.includes(first)) return "extra_ending"
  return "missing_final_line"
}

function validateStrictText(
  text: string,
  finalLiteral: string | null,
  jsonOutput: boolean,
  jsonObject: boolean,
  onlyLiteral: string | null,
): string | null {
  const trimmed = text.trim()
  if (!trimmed) return "empty"
  if (jsonOutput) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      const starts = trimmed.startsWith("{") || trimmed.startsWith("[")
      if (starts) {
        const close = trimmed.startsWith("{") ? "}" : "]"
        const end = trimmed.lastIndexOf(close)
        if (end > 0 && trimmed.slice(end + 1).trim()) return "extra_ending"
        return "invalid_json"
      }
      return trimmed.includes("{") || trimmed.includes("[") ? "leading_or_trailing_text" : "not_json"
    }
    if (jsonObject && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) return "not_object"
    if (finalLiteral) return validateFinalLine(trimmed, finalLiteral)
    return null
  }
  if (finalLiteral) return validateFinalLine(trimmed, finalLiteral)
  if (onlyLiteral) return trimmed === onlyLiteral ? null : "wrong_text"
  return null
}

export function strictOutputIssue(env: Env, visibleText: string | undefined, reply: string): StrictOutputIssue | null {
  if (nonRoot(env.db, env.ev)) return null
  const rawPrompt = currentTurnPrompt(env)
  if (!rawPrompt) return null
  const prompt = parentOutputPrompt(rawPrompt)
  const finalLiteral = requiredFinalLiteral(prompt)
  if (!isStrictWholePrompt(prompt) && !finalLiteral) return null
  const jsonOutput = JSON_REPLY.test(prompt) || (STRICT_WHOLE.test(prompt) && /\bjson\b/i.test(prompt))
  const jsonObject = /\bjson\s+object\b/i.test(prompt)
  const onlyQuoted = ONLY_LITERAL.exec(prompt)?.[1]
  const onlyBare = /\b(?:only|exactly)\b[^\n"'`]{0,30}\b(?:line|word|text)\b\s*[:=]?\s*["'`]?([^\s"'`]{1,40})/i
    .exec(prompt)?.[1]
    ?.replace(/[.!?,;:]+$/, "")
    ?.trim()
  const onlyLiteral = onlyQuoted ?? (onlyBare && !NON_LITERAL.test(onlyBare) ? onlyBare : null) ?? null
  if (!jsonOutput && !finalLiteral && !onlyLiteral)
    return { status: "unavailable", coverage: "unavailable", reason: "unrecognized_format" }
  if (typeof visibleText === "string" && visibleText.length > 0) {
    const bad = validateStrictText(visibleText, finalLiteral, jsonOutput, jsonObject, onlyLiteral)
    return bad ? { status: "invalid", coverage: "full", reason: bad } : { status: "ok", coverage: "full", reason: "ok" }
  }
  if (reply && reply.trim()) {
    const bad = validateStrictText(reply, finalLiteral, jsonOutput, jsonObject, onlyLiteral)
    if (bad) return { status: "invalid", coverage: "last-message", reason: bad }
  }
  return { status: "unavailable", coverage: "unavailable", reason: "full_turn_text_unavailable" }
}

// ---- scout-isolation (tool.before, enforce) ----

export const SCOUT_ISOLATION_MSG =
  'Native scout blocked for a read-only check of supplied records with explicit privacy or strict whole output. Use the same-host synchronous helper instead: `bun ~/.agents/skills/prompting/scripts/scout.ts opencode <<\'JSON\'` (or `claude`), with only {"check":...,"records":[...]} on stdin and a closing JSON line. Never use argv, a native fallback, background, or fork. Stop if privacy needs tools or the helper cannot isolate.'

const PRIVACY_AGENT = "(?:scout|subagent|agent|helper|assistant|model|worker)"
const PRIVACY_NEG =
  "(?:do not|don't|never|must not|mustn't|should not|shouldn't|cannot|can't|will not|won't|may not|does not|doesn't|is not|are not|isn't|aren't|without)"
const PRIVACY_VERB =
  "(?:give|given|share|shared|pass|passed|show|shown|send|sent|tell|told|include|included|reveal|revealed|provide|provided|expose|exposed|forward|forwarded|leak|leaked|disclose|disclosed|see|seen|get|receive|received|know|view|go|reach|learn)"
const PRIVACY_VERB_BEFORE = new RegExp(
  `\\b${PRIVACY_NEG}\\b[^.\\n]{0,60}?\\b(?:${PRIVACY_VERB}|let|allow)\\b[^.\\n]{0,100}\\b${PRIVACY_AGENT}\\b`,
  "i",
)
const PRIVACY_AGENT_BEFORE = new RegExp(
  `\\b${PRIVACY_AGENT}\\b[^.\\n]{0,60}?\\b${PRIVACY_NEG}\\b[^.\\n]{0,40}?\\b(?:${PRIVACY_VERB}|(?:read|access|use)\\s+(?:my|the private|the confidential))\\b`,
  "i",
)
const PRIVACY_WITHHOLD = new RegExp(
  `\\b(?:withhold|exclude|hide|omit|redact|keep|remove|strip|filter)\\b[^.\\n]{0,80}\\b(?:from|for|out of)\\b[^.\\n]{0,40}\\b(?:${PRIVACY_AGENT}|it|them)\\b`,
  "i",
)
const PRIVACY_PRIVATE = new RegExp(
  `\\b(?:private|confidential|secret|excluded?|hidden)\\b[^.\\n]{0,60}\\b(?:from|to)\\s+(?:the\\s+)?${PRIVACY_AGENT}\\b`,
  "i",
)
const PRIVACY_WITHOUT = new RegExp(
  `\\bwithout\\b[^.\\n]{0,30}\\b${PRIVACY_AGENT}\\b[^.\\n]{0,40}\\b(?:seeing|reading|getting|receiving|knowing|having|accessing|handling)\\b`,
  "i",
)

// Restricting a capability is not withholding a record. Strip only a complete permission clause,
// so a separate exclusion in the same request still applies.
const CAPABILITY = "(?:network|internet|web|file(?:system)?|shell|tool|write|edit)"
const ACCESS_LIMIT = new RegExp(
  `\\b(?:(?:give|grant|provide|allow|let)\\s+(?:the\\s+)?${PRIVACY_AGENT}\\s+(?:with\\s+)?|${PRIVACY_AGENT}\\s+${PRIVACY_NEG}\\s+(?:be given|get|receive|have)\\s+)(?:${CAPABILITY}\\s+access|(?:use|access)\\s+(?:the\\s+)?${CAPABILITY}|access to (?:the )?${CAPABILITY})(?=\\s*(?:[.!?;,\\n]|$))`,
  "gi",
)

function hasPrivacyExclusion(request: string): boolean {
  const text = request.replace(ACCESS_LIMIT, ".")
  return (
    PRIVACY_VERB_BEFORE.test(text) ||
    PRIVACY_AGENT_BEFORE.test(text) ||
    PRIVACY_WITHHOLD.test(text) ||
    PRIVACY_PRIVATE.test(text) ||
    PRIVACY_WITHOUT.test(text)
  )
}

export function guardScoutIsolation(env: Env): Out | null {
  const ev = env.ev
  if (ev.event !== "tool.before") return null
  const i = ev.input ?? {}
  const agent = String(i.agent ?? "").toLowerCase()
  const task = String(i.prompt ?? i.task ?? "")
  if (nonRoot(env.db, ev)) return null
  const rootPrompt = currentTurnPrompt(env)
  const text = `${rootPrompt}\n${task}`
  const isScout = agent === "scout" || (!agent && /\bscout\b/i.test(rootPrompt))
  if (!isScout) return null
  const readOnly = agent === "scout" || isReadOnly(task) || /\bread[- ]only\b/i.test(rootPrompt)
  if (!readOnly) return null
  const supplied =
    /\b[A-Za-z_][\w.-]*\s*=\s*[^\s,;)]+/.test(text) ||
    /(?:^|\n)\s*[[{]/.test(text) ||
    /\b(?:following|these|here are|given|attached|supplied)\b[^\n]{0,30}\b(?:records?|data|entries|values|counts?|rows?|items?)\b/i.test(
      text,
    ) ||
    /\brecords?\s*[:\n]/i.test(text)
  const withhold = hasPrivacyExclusion(text)
  // Parent output rules only; a worker task's own instructions are not the parent's reply contract.
  const strict = isStrictWholePrompt(parentOutputPrompt(rootPrompt))
  if (!supplied || !(withhold || strict)) {
    if (mode(env.db, "scout-isolation") === "off") return null
    return { decision: { outcome: "allow" }, data: { scout_isolation_checked: true } }
  }
  const background = i.run_in_background === true || i.background === true
  const fork = i.fork === true
  return hit(env, "scout-isolation", SCOUT_ISOLATION_MSG, {
    scout_mode: background ? "background" : fork ? "fork" : "native",
    withhold,
    strict,
    scout_isolation_checked: true,
  })
}

// ---- Jev tool observation ----

const advisory = (env: Env, ruleId: string, reason: string, data: Record<string, unknown>): Out | null => {
  const m = mode(env.db, ruleId)
  if (m === "off") return null
  return { decision: { outcome: "allow", ruleId }, ruleId, outcome: "advise", reason, data }
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

function jevRequestFingerprint(i: Record<string, unknown>): { hash: string; state: string; questions: unknown } {
  // Exact request: option order and every input key (including assets) stay as sent.
  const ordered: Record<string, unknown> = {}
  for (const k of Object.keys(i).sort()) ordered[k] = i[k]
  const stateObj = parseMaybeJson(i.state ?? "")
  const state = typeof stateObj === "string" ? stateObj : stable(stateObj)
  const qs = parseMaybeJson(i.questions ?? i.qs ?? {})
  return { hash: sha(JSON.stringify(ordered)), state, questions: qs }
}

function findAnswers(v: unknown, depth = 0): Record<string, any> | null {
  if (!v || depth > 5) return null
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v)
      if (parsed !== v) return findAnswers(parsed, depth + 1)
    } catch {}
    return null
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      const a = findAnswers(x, depth + 1)
      if (a) return a
    }
    return null
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>
    if (o.answers && typeof o.answers === "object" && !Array.isArray(o.answers)) {
      return o.answers as Record<string, any>
    }
    for (const k of ["content", "result", "output", "text"]) {
      if (k in o) {
        const a = findAnswers(o[k], depth + 1)
        if (a) return a
      }
    }
  }
  return null
}

type JevScore = { v: number | null; k: "n" | "c"; h?: string }
const scoreKey = (id: string) => shortSha(id)
const validUnit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1

function jevScores(output: string | undefined): {
  scores: Record<string, JevScore>
  ok: boolean
  invalid: boolean
  unsure: boolean
} {
  const answers = findAnswers(output ?? "")
  const scores: Record<string, JevScore> = {}
  let invalid = false
  let unsure = false
  if (!answers) return { scores, ok: false, invalid, unsure }
  let recognized = 0
  for (const [id, a] of Object.entries(answers)) {
    if (!a || typeof a !== "object") continue
    const o = a as Record<string, unknown>
    if ("noul" in o) {
      if (validUnit(o.noul)) {
        recognized++
        scores[scoreKey(id)] = { v: o.noul, k: "n" }
        if (o.noul > 0.2 && o.noul < 0.8) unsure = true
      } else invalid = true
    } else if (typeof o.choice === "string") {
      recognized++
      const c = o.confidence
      if (validUnit(c)) {
        scores[scoreKey(id)] = { v: c, k: "c", h: shortSha(o.choice) }
        if (c < 0.8) unsure = true
      } else {
        invalid = true
        scores[scoreKey(id)] = { v: null, k: "c", h: shortSha(o.choice) }
      }
    }
  }
  return { scores, ok: recognized > 0, invalid, unsure }
}

const noulBand = (v: number) => (v >= 0.8 ? 2 : v <= 0.2 ? 0 : 1)
const choiceBand = (v: number) => (v >= 0.8 ? 1 : 0)

export function guardJevQuality(env: Env): Out | null {
  const ev = env.ev
  if (ev.event !== "tool.before" || !isJevTool(ev.toolName)) return null
  if (mode(env.db, "jev-quality") === "off") return null
  const i = (ev.input ?? {}) as Record<string, unknown>
  const { hash, state, questions } = jevRequestFingerprint(i)
  const qs = questions && typeof questions === "object" ? (questions as Record<string, any>) : {}
  const flags = new Set<string>()
  const LEADING =
    /\b(?:because|since|given that|clearly|obviously|the evidence (?:shows|says|points)|if (?:yes|no) above|above answer)\b/i
  for (const [id, raw] of Object.entries(qs)) {
    if (!raw || typeof raw !== "object") {
      flags.add("undefined_label")
      continue
    }
    const q = raw as Record<string, any>
    const instruction = String(q.instructions ?? q.q ?? "")
    const criteria = q.criteria
    const isChoice =
      q.type === "choice" ||
      (q.type === undefined && criteria && typeof criteria === "object" && !Array.isArray(criteria))
    if (isChoice) {
      if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) {
        flags.add("undefined_label")
      } else {
        const entries = Object.entries(criteria as Record<string, unknown>)
        if (!entries.length || entries.some(([, desc]) => typeof desc !== "string" || !desc.trim())) {
          flags.add("undefined_label")
        }
        if (
          !entries.some(([label]) =>
            /(none|other|not[_ ]?sure|unknown|neither|no[_ ]?match|new|escape|n\/a|skip)/i.test(label),
          )
        )
          flags.add("possible_missing_escape")
      }
    }
    if (LEADING.test(instruction) || /```|["'`][^"'`]{30,}["'`]/.test(instruction)) flags.add("leading_evidence")
    if (LEADING.test(state)) flags.add("leading_evidence")
    if (!id.trim()) flags.add("undefined_label")
  }
  const data: Record<string, unknown> = {
    jev_request_hash: hash,
    jev_quality_checked: true,
    jev_state_chars: state.length,
    ...(flags.size ? { jev_quality: [...flags] } : {}),
  }
  if (!flags.size) return { decision: { outcome: "allow" }, data }
  return advisory(env, "jev-quality", `Jev question quality: ${[...flags].join(", ")}`, data)
}

export function guardJevRepeat(env: Env): Out | null {
  const ev = env.ev
  if (ev.event !== "tool.after" || !isJevTool(ev.toolName)) return null
  if (mode(env.db, "jev-repeat") === "off") return null
  const i = (ev.input ?? {}) as Record<string, unknown>
  const { hash } = jevRequestFingerprint(i)
  const failed = ev.failed === true
  const summary = jevScores(ev.output)
  const ok = summary.ok && !failed
  const current: Record<string, unknown> = {
    jev_request_hash: hash,
    jev_ok: ok,
    ...(failed ? { jev_failed: true } : {}),
    ...(Object.keys(summary.scores).length ? { jev_scores: summary.scores } : {}),
    ...(summary.invalid ? { jev_invalid_confidence: true } : {}),
    ...(summary.unsure ? { jev_unsure: true } : {}),
  }
  const baseline = (): Out => ({ decision: { outcome: "allow" }, data: current })
  if (!ok || summary.invalid || !ev.session) return baseline()
  const priorRows = env.db
    .query(
      `select seq, data_json from journal
        where session_id = ? and turn = ? and event = 'tool.after'
          and json_extract(data_json, '$.jev_request_hash') = ?
          and json_extract(data_json, '$.jev_ok') = 1
        order by seq asc`,
    )
    .all(ev.session, env.turn, hash) as { seq: number; data_json: string | null }[]
  // First valid result stays the baseline; invalid/missing confidence and failed outputs are skipped.
  let prior: { seq: number; data_json: string | null } | null = null
  let firstScores: Record<string, JevScore> | null = null
  for (const row of priorRows) {
    let d: Record<string, any>
    try {
      d = row.data_json ? (JSON.parse(row.data_json) as Record<string, any>) : {}
    } catch {
      continue
    }
    if (d.jev_ok !== true || d.jev_invalid_confidence === true || d.jev_failed === true) continue
    const scores = d.jev_scores
    if (!scores || typeof scores !== "object" || Array.isArray(scores)) continue
    const valid = Object.values(scores as Record<string, JevScore>).every(
      (s) =>
        s && typeof s === "object" && (s.k === "c" || s.k === "n") && typeof s.v === "number" && Number.isFinite(s.v),
    )
    if (!valid) continue
    prior = row
    firstScores = scores as Record<string, JevScore>
    break
  }
  if (!prior || !firstScores) return baseline()
  let crossed = false
  let disagreed = false
  for (const [k, s] of Object.entries(summary.scores)) {
    const f = firstScores[k]
    if (!f || f.k !== s.k || typeof f.v !== "number" || typeof s.v !== "number") continue
    if (s.k === "c") {
      if (choiceBand(f.v) !== choiceBand(s.v)) crossed = true
      if (f.h !== s.h) disagreed = true
    } else {
      if (noulBand(f.v) !== noulBand(s.v)) crossed = true
    }
  }
  return advisory(
    env,
    "jev-repeat",
    `Jev repeated request${crossed ? " crossed a cutoff" : ""}; first successful result seq ${prior.seq}`,
    {
      ...current,
      jev_repeat: true,
      jev_repeat_of: prior.seq,
      jev_cutoff_crossing: crossed,
      ...(disagreed ? { jev_disagree: true } : {}),
    },
  )
}

export const PROMPTING_TEXT =
  "Prompt construction/delegation: load the `prompting` skill first. Show one reusable `Prompt:` line for a substantial new request before execution, with short input records and values on that line; send each worker only what it needs with the exact inputs; use the same-host stdin scout helper for supplied-record read-only scouts with private exclusions or a strict whole reply."
