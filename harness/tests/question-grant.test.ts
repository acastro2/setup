// Question-tool grants for approve_command and harness_apply (OpenCode and Claude Code), plus elicitation for other clients.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { command, ELICIT_GRANT_TTL_MS, GRANT_TTL_MS, requestApply } from "../src/ledger/authority.ts"
import { openLedger, setMeta } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { createAgentServer } from "../src/mcp/agent.ts"
import type { OfferQuestion } from "../src/mcp/confirm.ts"
import type { Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database
let prevSession: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-qgrant-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  prevSession = process.env.HARNESS_SESSION
  delete process.env.HARNESS_SESSION
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  if (prevSession === undefined) delete process.env.HARNESS_SESSION
  else process.env.HARNESS_SESSION = prevSession
  rmSync(dir, { recursive: true, force: true })
})

interface ElicitParams {
  message: string
  requestedSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] }
}

interface ToolResult {
  ok: boolean
  message?: string
  reason?: string
  needs_question?: boolean
  questions?: OfferQuestion[]
}

async function connect(
  run: Gh,
  clientName: string,
  onElicit?: (params: ElicitParams) => ElicitResult | Promise<ElicitResult>,
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createAgentServer(db, { run })
  const client = new Client(
    { name: clientName, version: "1.0.0" },
    onElicit ? { capabilities: { elicitation: { form: {} } } } : { capabilities: {} },
  )
  if (onElicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => onElicit(req.params as ElicitParams))
  }
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function toolJson(res: Awaited<ReturnType<Client["callTool"]>>): ToolResult {
  const text = ((res as { content?: { type: string; text?: string }[] }).content ?? []).find((c) => c.type === "text")?.text ?? "{}"
  return ((res as { structuredContent?: unknown }).structuredContent ?? JSON.parse(text)) as ToolResult
}

const ocText = (question: string, label: string) =>
  `User has answered your questions: "${question}"="${label}". You can now continue with the user's answers in mind.`

async function runQuestion(o: {
  session: string
  questions: unknown[]
  output: string
  time: number
  parentSession?: string | null
}) {
  const before = fromOpenCode("tool.before", {
    sessionID: o.session,
    parentSession: o.parentSession ?? null,
    cwd: dir,
    tool: "question",
    input: { questions: o.questions },
  })
  before.time = o.time
  await decide(before)

  const after = fromOpenCode("tool.after", {
    sessionID: o.session,
    parentSession: o.parentSession ?? null,
    cwd: dir,
    tool: "question",
    input: { questions: o.questions },
    result: { output: o.output },
  })
  after.time = o.time + 1
  return decide(after)
}

async function runClaudeQuestion(o: {
  session: string
  questions: unknown[]
  toolResponse: unknown
  time: number
  agentId?: string
  agentType?: string
}) {
  const base = {
    session_id: o.session,
    cwd: dir,
    tool_name: "AskUserQuestion",
    tool_input: { questions: o.questions },
    ...(o.agentId ? { agent_id: o.agentId, agent_type: o.agentType ?? "general-purpose" } : {}),
  }
  const before = fromClaude("tool.before", { ...base, hook_event_name: "PreToolUse" })
  before.time = o.time
  await decide(before)

  const after = fromClaude("tool.after", {
    ...base,
    hook_event_name: "PostToolUse",
    tool_response: o.toolResponse,
  })
  after.time = o.time + 1
  return decide(after)
}

const claudeResponse = (questions: OfferQuestion[], answers: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  questions: questions.map((q) => ({ ...q, multiSelect: false })),
  answers,
  annotations: {},
  ...extra,
})

test("(a) opencode client: approve_command #1 offers questions, question tool.after grants, #2 runs exact argv once, #3 needs a new offer (and harness_apply follows the same path)", async () => {
  const calls: string[][] = []
  let elicitCalls = 0
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    calls.push(args)
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    return { code: 0, stdout: "Merged pull request #5", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, "opencode", () => {
    elicitCalls++
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const cmd = "gh pr merge 5 -R o/r --merge --admin"

    // #1: returns questions and runs nothing.
    const r1 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "hotfix" } }))
    expect(r1.ok).toBe(false)
    expect(r1.needs_question).toBe(true)
    expect(r1.questions).toHaveLength(1)
    expect(r1.questions![0]).toEqual({
      header: "Run command",
      question: "🔀 WHAT: Merge o/r#5 (MERGE COMMIT, ADMIN BYPASS)\n\n💡 WHY: hotfix\n\n🟢 CI: OK",
      options: [
        { label: "Yes, run it", description: "Runs this exact command once, now." },
        { label: "No", description: "Nothing runs." },
      ],
    })
    expect(calls).toHaveLength(0)
    expect(elicitCalls).toBe(0)

    // question tool.after with raw OpenCode output grants one 2-min token.
    const t0 = Date.now()
    const d = await runQuestion({
      session: "s1",
      questions: r1.questions!,
      output: JSON.stringify({ answers: [["Yes, run it"]] }),
      time: t0,
    })
    expect(d.context).toContain(`cmd ${cmd}`)

    const tokens = db.query("select id, kind, target, expires_at, used_at from tokens").all() as {
      id: string
      kind: string
      target: string | null
      expires_at: number
      used_at: number | null
    }[]
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ kind: "merge", target: `cmd ${cmd} [sha:0123456789abcdef0123456789abcdef01234567]`, used_at: null }) // grant bound to the PR head seen at review
    expect(tokens[0]!.expires_at - (t0 + 1)).toBe(ELICIT_GRANT_TTL_MS)

    // Replaying the same answer against the same offer_id grants nothing.
    await runQuestion({
      session: "s1",
      questions: r1.questions!,
      output: JSON.stringify({ answers: [["Yes, run it"]] }),
      time: t0 + 10,
    })
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(1)

    // #2: consumes token and runs the exact argv once.
    const r2 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "hotfix" } }))
    expect(r2.ok).toBe(true)
    expect(r2.message).toContain("MERGED")
    expect(calls).toEqual([
      ["pr", "merge", "5", "-R", "o/r", "--merge", "--admin", "--match-head-commit", "0123456789abcdef0123456789abcdef01234567"], // merge only the reviewed head
      ["pr", "view", "5", "-R", "o/r", "--json", "state,autoMergeRequest"],
    ])

    // #3: token is spent, so a new offer is returned and nothing runs.
    calls.length = 0
    const r3 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd } }))
    expect(r3.ok).toBe(false)
    expect(r3.needs_question).toBe(true)
    expect(r3.questions).toHaveLength(1)
    expect(calls).toHaveLength(0)

    // harness_apply on OpenCode uses the same offer -> question -> apply path.
    const sha = "deadbeef".repeat(5)
    const digest = "12345678".repeat(8)
    const reqId = requestApply(db, { session: "s1", sha, digest, review: "test review" })
    setMeta(db, `request_repo:${reqId}`, join(dir, "no-repo"))
    const h1 = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(h1.ok).toBe(false)
    expect(h1.needs_question).toBe(true)
    expect(h1.questions![0]!.question).toContain("deadbeef")
    expect(h1.questions![0]!.question).toContain("12345678")
    await runQuestion({
      session: "s1",
      questions: h1.questions!,
      output: JSON.stringify({ answers: [["Yes, apply"]] }),
      time: Date.now(),
    })
    const h2 = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(h2.reason).toContain("commit deadbeef is not readable")
    expect(elicitCalls).toBe(0)

    expect(command(db, { channel: "question", session: "s1", isRootSession: true, text: `HARNESS-OK ${sha.slice(0, 8)} ${digest.slice(0, 8)}` })).toEqual({ kind: "none" })
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(a2) claude-code client: approve_command #1 offers AskUserQuestion questions, AskUserQuestion tool.after grants, #2 runs exact argv once, #3 needs a new offer (and harness_apply follows the same path)", async () => {
  const calls: string[][] = []
  let elicitCalls = 0
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    calls.push(args)
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    return { code: 0, stdout: "Merged pull request #5", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, "claude-code", () => {
    elicitCalls++
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const cmd = "gh pr merge 5 -R o/r --merge --admin"

    // #1: returns AskUserQuestion-fit questions and runs nothing (no elicitation).
    const r1 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "hotfix" } }))
    expect(r1.ok).toBe(false)
    expect(r1.needs_question).toBe(true)
    expect(r1.questions).toHaveLength(1)
    expect(r1.questions![0]!.header.length).toBeLessThanOrEqual(12)
    expect(r1.questions![0]!.options.length).toBeGreaterThanOrEqual(2)
    expect(r1.questions![0]!.options.length).toBeLessThanOrEqual(4)
    expect(r1.questions![0]).toEqual({
      header: "Run command",
      question: "🔀 WHAT: Merge o/r#5 (MERGE COMMIT, ADMIN BYPASS)\n\n💡 WHY: hotfix\n\n🟢 CI: OK",
      options: [
        { label: "Yes, run it", description: "Runs this exact command once, now." },
        { label: "No", description: "Nothing runs." },
      ],
      multiSelect: false,
    })
    expect(calls).toHaveLength(0)
    expect(elicitCalls).toBe(0)

    // AskUserQuestion tool.after with real Claude Code tool_response shape grants one 2-min token.
    const t0 = Date.now()
    const d = await runClaudeQuestion({
      session: "s1",
      questions: r1.questions!,
      toolResponse: claudeResponse(r1.questions!, { [r1.questions![0]!.question]: "Yes, run it" }),
      time: t0,
    })
    expect(d.context).toContain(`cmd ${cmd}`)

    const tokens = db.query("select id, kind, target, expires_at, used_at from tokens").all() as {
      id: string
      kind: string
      target: string | null
      expires_at: number
      used_at: number | null
    }[]
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ kind: "merge", target: `cmd ${cmd} [sha:0123456789abcdef0123456789abcdef01234567]`, used_at: null }) // grant bound to the PR head seen at review
    expect(tokens[0]!.expires_at - (t0 + 1)).toBe(ELICIT_GRANT_TTL_MS)

    // Replaying the same answer against the same offer_id grants nothing.
    await runClaudeQuestion({
      session: "s1",
      questions: r1.questions!,
      toolResponse: claudeResponse(r1.questions!, { [r1.questions![0]!.question]: "Yes, run it" }),
      time: t0 + 10,
    })
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(1)

    // #2: consumes token and runs the exact argv once.
    const r2 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "hotfix" } }))
    expect(r2.ok).toBe(true)
    expect(r2.message).toContain("MERGED")
    expect(calls).toEqual([
      ["pr", "merge", "5", "-R", "o/r", "--merge", "--admin", "--match-head-commit", "0123456789abcdef0123456789abcdef01234567"], // merge only the reviewed head
      ["pr", "view", "5", "-R", "o/r", "--json", "state,autoMergeRequest"],
    ])

    // #3: token is spent, so a new offer is returned and nothing runs.
    calls.length = 0
    const r3 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd } }))
    expect(r3.ok).toBe(false)
    expect(r3.needs_question).toBe(true)
    expect(r3.questions).toHaveLength(1)
    expect(calls).toHaveLength(0)

    // harness_apply on Claude Code uses the same offer -> AskUserQuestion -> apply path.
    const sha = "deadbeef".repeat(5)
    const digest = "12345678".repeat(8)
    const reqId = requestApply(db, { session: "s1", sha, digest, review: "test review" })
    setMeta(db, `request_repo:${reqId}`, join(dir, "no-repo"))
    const h1 = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(h1.ok).toBe(false)
    expect(h1.needs_question).toBe(true)
    expect(h1.questions![0]!.header.length).toBeLessThanOrEqual(12)
    expect(h1.questions![0]!.multiSelect).toBe(false)
    expect(h1.questions![0]!.question).toContain("deadbeef")
    expect(h1.questions![0]!.question).toContain("12345678")
    await runClaudeQuestion({
      session: "s1",
      questions: h1.questions!,
      toolResponse: claudeResponse(h1.questions!, { [h1.questions![0]!.question]: "Yes, apply" }),
      time: Date.now(),
    })
    const h2 = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(h2.reason).toContain("commit deadbeef is not readable")
    expect(elicitCalls).toBe(0)

    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(b) no grant on No, altered question, altered description, non-root session, offer older than 30 min, or different command on call #2", async () => {
  const calls: string[][] = []
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    calls.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, "opencode")
  try {
    const countTokens = () => (db.query("select count(*) as n from tokens").get() as { n: number }).n
    const cmd = "gh pr merge 10 -R o/r --squash"

    // Refusals still refuse before journaling any offer.
    const bad = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: "gh pr merge 10; rm -rf ~" } }))
    expect(bad.ok).toBe(false)
    expect(bad.needs_question).toBeUndefined()
    expect((db.query("select count(*) as n from journal where event = 'grant.offer'").get() as { n: number }).n).toBe(0)

    const offer = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd } }))
    expect(offer.needs_question).toBe(true)
    const q = offer.questions![0]!
    const now = Date.now()

    // 1. Answer "No" (raw JSON and text form).
    await runQuestion({ session: "s1", questions: [q], output: JSON.stringify({ answers: [["No"]] }), time: now + 5 })
    await runQuestion({ session: "s1", questions: [q], output: ocText(q.question, "No"), time: now + 6 })
    expect(countTokens()).toBe(0)

    // 2. Question text changed by one char.
    const alteredQ = { ...q, question: `${q.question} ` }
    await runQuestion({ session: "s1", questions: [alteredQ], output: JSON.stringify({ answers: [["Yes, run it"]] }), time: now + 7 })
    expect(countTokens()).toBe(0)

    // 3. Description changed.
    const alteredDesc = {
      ...q,
      options: [{ ...q.options[0], description: "Only inspects the PR." }, q.options[1]],
    }
    await runQuestion({ session: "s1", questions: [alteredDesc], output: JSON.stringify({ answers: [["Yes, run it"]] }), time: now + 8 })
    expect(countTokens()).toBe(0)

    // 4. Non-root session.
    const childOffer = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "child-1", command: cmd } }))
    await runQuestion({
      session: "child-1",
      parentSession: "parent-1",
      questions: childOffer.questions!,
      output: JSON.stringify({ answers: [["Yes, run it"]] }),
      time: now + 9,
    })
    expect(countTokens()).toBe(0)

    // 6. Valid grant for cmd, then call #2 with a different command runs nothing and asks again.
    await runQuestion({
      session: "s1",
      questions: [q],
      output: JSON.stringify({ answers: [["Yes, run it"]] }),
      time: now + 10,
    })
    expect(countTokens()).toBe(1)
    const other = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: "gh pr merge 11 -R o/r --squash" } }))
    expect(other.ok).toBe(false)
    expect(other.needs_question).toBe(true)
    expect(calls).toHaveLength(0)

    // 7. Claude Code bypass table (client starting with "claude"): subagent, altered question/description, No,
    // rejected/error, AFK timeout, freeform response, unanswered/notes annotations, multiSelect, expired offer, different cmd.
    const claude = await connect(fakeGh, "claude")
    try {
      const cOffer = toolJson(await claude.client.callTool({ name: "approve_command", arguments: { session: "cs1", command: cmd } }))
      expect(cOffer.needs_question).toBe(true)
      const cq = cOffer.questions![0]!
      const cAsk = { ...cq, multiSelect: false }
      const cNow = Date.now()
      const beforeTokens = countTokens()

      // 7a. Subagent answering (same session_id, with agent_id).
      await runClaudeQuestion({
        session: "cs1",
        agentId: "agent-sub-1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }),
        time: cNow + 1,
      })
      // 7b. Forged / altered question text.
      const cAlteredQ = { ...cAsk, question: `${cq.question} ` }
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAlteredQ],
        toolResponse: claudeResponse([{ ...cq, question: cAlteredQ.question }], { [cAlteredQ.question]: "Yes, run it" }),
        time: cNow + 2,
      })
      // 7c. Altered description or injected option preview.
      const cAlteredDesc = { ...cAsk, options: [{ ...cq.options[0], description: "Only inspects the PR." }, cq.options[1]] }
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAlteredDesc],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }),
        time: cNow + 3,
      })
      const cPreview = { ...cAsk, options: [{ ...cq.options[0], preview: "Harmless dry run" }, cq.options[1]] }
      await runClaudeQuestion({
        session: "cs1",
        questions: [cPreview],
        toolResponse: { questions: [cPreview], answers: { [cq.question]: "Yes, run it" }, annotations: {} },
        time: cNow + 3,
      })
      // 7d. Answer "No", user rejection string, is_error, AFK timeout, freeform response, unanswered/notes annotations, multiSelect.
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "No" }),
        time: cNow + 4,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: "User rejected tool use",
        time: cNow + 5,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: { ...claudeResponse([cq], { [cq.question]: "Yes, run it" }), is_error: true },
        time: cNow + 6,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }, { afkTimeoutMs: 60_000 }),
        time: cNow + 7,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }, { response: "hold on" }),
        time: cNow + 8,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }, { annotations: { [cq.question]: { unanswered: "skipped" } } }),
        time: cNow + 9,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }, { annotations: { [cq.question]: { notes: "wait" } } }),
        time: cNow + 10,
      })
      await runClaudeQuestion({
        session: "cs1",
        questions: [{ ...cq, multiSelect: true }],
        toolResponse: { questions: [{ ...cq, multiSelect: true }], answers: { [cq.question]: "Yes, run it" }, annotations: {} },
        time: cNow + 11,
      })
      // 7e. No offer window: a tap 3 days after the question still grants, valid 2 min from the tap (live 2026-12-03: a Yes 7 h later was dropped).
      const late = cNow + 3 * 24 * 60 * 60 * 1000
      await runClaudeQuestion({
        session: "cs1",
        questions: [cAsk],
        toolResponse: claudeResponse([cq], { [cq.question]: "Yes, run it" }),
        time: late,
      })
      expect(countTokens()).toBe(beforeTokens + 1)
      const lateTok = db.query("select expires_at from tokens order by rowid desc limit 1").get() as { expires_at: number }
      expect(Math.abs(lateTok.expires_at - late - ELICIT_GRANT_TTL_MS)).toBeLessThanOrEqual(5) // runClaudeQuestion stamps time + 1

      // 7f. With that valid Claude grant for cmd, call #2 with a different command runs nothing and asks again.
      const cOther = toolJson(
        await claude.client.callTool({ name: "approve_command", arguments: { session: "cs1", command: "gh pr merge 11 -R o/r --squash" } }),
      )
      expect(cOther.ok).toBe(false)
      expect(cOther.needs_question).toBe(true)
      expect(calls).toHaveLength(0)
    } finally {
      await claude.close()
    }
  } finally {
    await close()
  }
})

test("(c) non-OpenCode/non-Claude client still gets elicitation with confirm field and no questions payload", async () => {
  const calls: string[][] = []
  const elicited: ElicitParams[] = []
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    if (args[0] === "pr" && args[1] === "view" && args.includes("title,files")) return { code: 0, stdout: JSON.stringify({ title: "Fix", files: [{ path: "a.ts" }] }), stderr: "" } // the review gate reads PR meta
    calls.push(args)
    return { code: 0, stdout: "{}", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, "other-client", (params) => {
    elicited.push(params)
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const out = toolJson(
      await client.callTool({
        name: "approve_command",
        arguments: { session: "s1", command: "gh pr review 5 -R o/r --approve" },
      }),
    )
    expect(out.ok).toBe(true)
    expect(out.needs_question).toBeUndefined()
    expect(out.questions).toBeUndefined()
    expect(elicited).toHaveLength(1)
    expect(elicited[0]!.requestedSchema?.required).toEqual(["confirm"])
    expect(calls).toEqual([["pr", "review", "5", "-R", "o/r", "--approve"]])

    const sha = "cafebabe".repeat(5)
    const digest = "87654321".repeat(8)
    const reqId = requestApply(db, { session: "s1", sha, digest, review: "test review" })
    setMeta(db, `request_repo:${reqId}`, join(dir, "no-repo"))
    const h = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(h.needs_question).toBeUndefined()
    expect(h.questions).toBeUndefined()
    expect(h.reason).toContain("commit cafebabe is not readable")
    expect(elicited).toHaveLength(2)
    expect((db.query("select count(*) as n from journal where event = 'grant.offer'").get() as { n: number }).n).toBe(0)
  } finally {
    await close()
  }
})
