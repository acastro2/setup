// tool.after: the PR watch hook, the question journal, and question-tool grant binding (OpenCode and Claude Code).
import { grant } from "../ledger/authority.ts"
import { addWatch } from "../waker/waker.ts"
import { toolKind } from "../turn.ts"
import { guardJevRepeat } from "./contracts.ts"
import { hasPendingQuestion, isWorker, pendingOverride } from "./root.ts"
import { allow, q1, toolData, type Env, type Out } from "./util.ts"
import { isRealWorkTool, outwardHints, realWork, tracksOutward } from "./links.ts"
import { handleOverrideQuestion } from "./override.ts"

const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/
const OC_PREFIX = "User has answered your questions: "
const OC_SUFFIX = ". You can now continue with the user's answers in mind."

interface OfferData {
  offer_id: string
  kind: "merge" | "harness"
  target: string
  request_id: string | null
  header: string
  question: string
  options: string[]
  descriptions: string[]
  yes_label: string
  session: string
  time: number
}

function parseOpenCodeText(text: string, qTexts: string[]): Map<string, string> | null {
  if (!qTexts.length || new Set(qTexts).size !== qTexts.length) return null
  if (!text.startsWith(OC_PREFIX) || !text.endsWith(OC_SUFFIX)) return null
  const body = text.slice(OC_PREFIX.length, text.length - OC_SUFFIX.length)
  const firstHead = `"${qTexts[0]}"="`
  if (!body.startsWith(firstHead) || !body.endsWith('"')) return null

  const out = new Map<string, string>()
  if (qTexts.length === 1) {
    out.set(qTexts[0]!, body.slice(firstHead.length, -1))
    return out
  }

  let pos = firstHead.length
  for (let i = 0; i < qTexts.length; i++) {
    if (i === qTexts.length - 1) {
      const ans = body.slice(pos, -1)
      // Unescaped quotes in a multi-question OpenCode string make answer boundaries ambiguous.
      if (ans.includes('"')) return null
      out.set(qTexts[i]!, ans)
    } else {
      const sep = `", "${qTexts[i + 1]}"="`
      const idx = body.indexOf(sep, pos)
      if (idx < 0 || body.indexOf(sep, idx + sep.length) >= 0) return null
      const ans = body.slice(pos, idx)
      if (ans.includes('"')) return null
      out.set(qTexts[i]!, ans)
      pos = idx + sep.length
    }
  }
  return out
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function sameQuestion(a: unknown, b: unknown): boolean {
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  if (a.header !== b.header || a.question !== b.question) return false
  if (a.multiSelect === true || b.multiSelect === true) return false
  if (!Array.isArray(a.options) || !Array.isArray(b.options) || a.options.length !== b.options.length) return false
  for (let i = 0; i < a.options.length; i++) {
    const ao = a.options[i]
    const bo = b.options[i]
    if (!isPlainObject(ao) || !isPlainObject(bo)) return false
    if (ao.label !== bo.label || ao.description !== bo.description) return false
  }
  return true
}

// Extract { question -> answer } from Claude Code AskUserQuestion PostToolUse tool_response
// ({ questions, answers, annotations?, response?, afkTimeoutMs?, is_error? }). Any parse doubt returns null.
export function parseClaudeAnswers(
  output: string | undefined,
  rawQs: unknown[],
  qTexts: string[],
): Map<string, string> | null {
  if (!output) return null
  const trimmed = output.trim()
  if (!trimmed.startsWith("{")) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  if (parsed.is_error === true) return null
  // Auto-resolved timeout or freeform reply instead of picking an option: never grant.
  if (parsed.afkTimeoutMs != null) return null
  if (parsed.response != null) return null

  if (!Array.isArray(parsed.questions) || parsed.questions.length !== rawQs.length) return null
  for (let i = 0; i < rawQs.length; i++) {
    if (!sameQuestion(rawQs[i], parsed.questions[i])) return null
  }

  if (!isPlainObject(parsed.answers)) return null
  const qSet = new Set(qTexts)
  for (const k of Object.keys(parsed.answers)) {
    if (!qSet.has(k)) return null
  }

  let annotations: Record<string, unknown> | undefined
  if (parsed.annotations !== undefined) {
    if (!isPlainObject(parsed.annotations)) return null
    annotations = parsed.annotations
  }

  const out = new Map<string, string>()
  for (const qText of qTexts) {
    const ann = annotations && Object.hasOwn(annotations, qText) ? annotations[qText] : undefined
    if (ann !== undefined) {
      if (!isPlainObject(ann)) return null
      if (ann.unanswered != null && ann.unanswered !== false && ann.unanswered !== "") continue
      if (ann.notes != null && ann.notes !== "") continue
    }
    if (Object.hasOwn(parsed.answers, qText)) {
      const ans = parsed.answers[qText]
      if (typeof ans === "string") out.set(qText, ans)
    }
  }
  return out
}

// Extract { question -> answer } from ev.output for OpenCode. Any parse doubt returns null (no grant).
export function parseOpenCodeAnswers(output: string | undefined, qTexts: string[]): Map<string, string> | null {
  if (!output) return null
  const trimmed = output.trim()
  if (trimmed.startsWith("{")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>

    // OpenCode V2 question tool raw output (opencode.tool.question): { answers: string[][] }, one array per question,
    // in the input's order. flatten() picks result.output first, so this is what tool.after sees (seen live 2026-11-30).
    if (Array.isArray(obj.answers)) {
      const arr = obj.answers as unknown[]
      if (arr.length !== qTexts.length) return null
      const out = new Map<string, string>()
      arr.forEach((a, i) => {
        if (Array.isArray(a) && a.length === 1 && typeof a[0] === "string") out.set(qTexts[i]!, a[0])
      })
      return out
    }

    // OpenCode V2 execute.after result when flattened via JSON.stringify:
    // { content: [{ type: "text", text: "User has answered..." }], metadata?: { answers?: string[][] } }.
    if (Array.isArray(obj.content)) {
      const text = (obj.content as any[])
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n")
      const fromText = parseOpenCodeText(text, qTexts)
      const metaAns = (obj.metadata as any)?.answers
      if (Array.isArray(metaAns)) {
        if (!fromText || metaAns.length !== qTexts.length) return null
        for (let i = 0; i < qTexts.length; i++) {
          const arr = metaAns[i]
          if (!Array.isArray(arr) || arr.length !== 1 || typeof arr[0] !== "string") {
            fromText.delete(qTexts[i]!)
            continue
          }
          if (fromText.get(qTexts[i]!) !== arr[0]) return null
        }
      }
      return fromText
    }

    return null
  }
  return parseOpenCodeText(output, qTexts)
}

function parseOffer(raw: string | null): OfferData | null {
  if (!raw) return null
  let d: any
  try {
    d = JSON.parse(raw)
  } catch {
    return null
  }
  if (
    !d ||
    typeof d.offer_id !== "string" ||
    (d.kind !== "merge" && d.kind !== "harness") ||
    typeof d.target !== "string" ||
    (d.request_id !== null && typeof d.request_id !== "string") ||
    typeof d.header !== "string" ||
    typeof d.question !== "string" ||
    !Array.isArray(d.options) ||
    !d.options.length ||
    d.options.some((o: unknown) => typeof o !== "string") ||
    !Array.isArray(d.descriptions) ||
    d.descriptions.length !== d.options.length ||
    d.descriptions.some((x: unknown) => typeof x !== "string") ||
    typeof d.yes_label !== "string" ||
    typeof d.session !== "string" ||
    typeof d.time !== "number"
  ) {
    return null
  }
  return d as OfferData
}

function grantFromQuestion(env: Env): { token_id: string; target: string; offer_id: string }[] {
  const { db, ev } = env
  if (ev.failed) return []
  if (ev.tool === "claude" && ev.toolName !== "askuserquestion") return []
  if (ev.tool === "opencode" && ev.toolName !== "question") return []
  if (ev.tool !== "claude" && ev.tool !== "opencode") return []

  // Only a root session may mint grants (never a worker or Claude subagent).
  if (isWorker(db, ev)) return []

  const rawQs = Array.isArray((ev.input as any)?.questions) ? ((ev.input as any).questions as unknown[]) : []
  if (!rawQs.length) return []
  const qTexts: string[] = []
  for (const q of rawQs) {
    if (!q || typeof q !== "object" || typeof (q as any).question !== "string") return []
    qTexts.push((q as any).question)
  }
  if (new Set(qTexts).size !== qTexts.length) return []

  const answers =
    ev.tool === "claude" ? parseClaudeAnswers(ev.output, rawQs, qTexts) : parseOpenCodeAnswers(ev.output, qTexts)
  if (!answers) return []

  // No offer window: a question can be answered whenever Alex taps it (live 2026-12-03: a Yes 7 h later was dropped).
  // Only the grant expires, 2 min from the tap; each offer grants once, for the exact question shown.
  const rows = db
    .query("select data_json from journal where session_id = ? and event = 'grant.offer' order by seq desc")
    .all(ev.session) as { data_json: string | null }[]
  if (!rows.length) return []
  const offers = rows
    .map((r) => parseOffer(r.data_json))
    .filter((o): o is OfferData => o !== null && o.session === ev.session)
  if (!offers.length) return []

  const usedOffer = (offerId: string): boolean =>
    !!q1(
      db,
      "select 1 as x from journal where event = 'grant' and json_extract(data_json, '$.offer_id') = ? limit 1",
      offerId,
    )

  const granted: { token_id: string; target: string; offer_id: string }[] = []
  for (const item of rawQs) {
    const q = item as Record<string, any>
    if (q.multiple === true || q.multiSelect === true) continue
    if (typeof q.header !== "string" || !Array.isArray(q.options)) continue
    const labels: string[] = []
    const descs: string[] = []
    let badOpt = false
    for (const o of q.options) {
      if (
        !o ||
        typeof o !== "object" ||
        typeof (o as any).label !== "string" ||
        typeof (o as any).description !== "string" ||
        (o as any).preview !== undefined
      ) {
        badOpt = true
        break
      }
      labels.push((o as any).label)
      descs.push((o as any).description)
    }
    if (badOpt) continue

    const match = offers.find(
      (o) =>
        o.header === q.header &&
        o.question === q.question &&
        o.options.length === labels.length &&
        o.options.every((l, idx) => l === labels[idx]) &&
        o.descriptions.every((desc, idx) => desc === descs[idx]) &&
        !usedOffer(o.offer_id),
    )
    if (!match) continue

    const answer = answers.get(q.question)
    if (answer !== match.yes_label) continue

    if (match.kind === "harness") {
      if (!match.request_id) continue
      const req = q1<{ state: string }>(db, "select state from requests where id = ?", match.request_id)
      if (req?.state !== "open") continue
    }

    const cmd = grant(
      db,
      {
        channel: "question",
        session: ev.session,
        isRootSession: true,
        text: `${match.question} = ${answer}`,
        now: ev.time,
      },
      `${match.target} (${answer})`,
      ev.time,
      {
        kind: match.kind,
        requestId: match.request_id ?? undefined,
        target: match.target,
        offerId: match.offer_id,
      },
    )
    if (cmd.kind === "grant") {
      granted.push({ token_id: cmd.tokenId, target: match.target, offer_id: match.offer_id })
    }
  }
  return granted
}

export function afterTool(env: Env): Out {
  const { db, ev } = env
  const base = toolData(ev)
  const created = new Set<string>()
  if (tracksOutward(ev.toolName)) base.outward = outwardHints(ev, db, (url) => created.add(url))
  if (ev.toolName === "shell" || isRealWorkTool(ev.toolName)) base.real_work = realWork(ev, db)
  const kind = toolKind(ev.toolName)
  const jev = guardJevRepeat(env)

  // One shell call can create several PRs. Keep the journal's single watch field.
  for (const url of created) {
    const m = PR_URL.exec(url)
    if (!m) continue
    const target = `${m[1]}#${m[2]}`
    addWatch(db, { session: ev.session, kind: "pr", target })
    base.watch ??= target
  }

  // A question tool call that got its answer.
  if (kind === "question") {
    const granted = grantFromQuestion(env)
    if (granted.length) base.grants = granted
    const override = handleOverrideQuestion(env, { parseClaudeAnswers, parseOpenCodeAnswers })
    if (override.data) base.override = override.data
    // An override question is not a general answered question: never reset caps or satisfy new-surface.
    if (override.overrideQuestion || pendingOverride(db, ev.session)) base.override_question = true
    const contexts: string[] = []
    if (granted.length)
      contexts.push(
        granted
          .map((g) => `harness: grant recorded for ${g.target}, valid 2 min, single use. Run the action now.`)
          .join("\n"),
      )
    if (override.context) contexts.push(override.context)
    const context = contexts.length ? contexts.join("\n") : undefined
    const decision = context ? { outcome: "allow" as const, context } : { outcome: "allow" as const }
    if (hasPendingQuestion(db, ev.session)) return { decision, event: "question.answered", data: base }
    return { decision, data: base }
  }

  if (jev) return { ...jev, data: { ...base, ...jev.data } }
  return allow({ data: base })
}
