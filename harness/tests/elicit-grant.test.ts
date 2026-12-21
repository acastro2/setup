// MCP elicitation grants: direct client->server confirm-field confirmation for harness_apply and approve_command
// on non-Claude/non-OpenCode clients. Claude Code and OpenCode use the question-tool path (question-grant.test.ts).
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { requestApply } from "../src/ledger/authority.ts"
import { openLedger, setMeta } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { createAgentServer } from "../src/mcp/agent.ts"
import { accountFor, type Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database
let prevSession: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-elicit-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  prevSession = process.env.HARNESS_SESSION
  delete process.env.HARNESS_SESSION
  db = openLedger()
})

afterEach(() => {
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

async function connect(
  run: Gh,
  onElicit?: (params: ElicitParams) => ElicitResult | Promise<ElicitResult>,
  clientName = "other-client",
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

function toolJson(res: Awaited<ReturnType<Client["callTool"]>>): { ok: boolean; message?: string; reason?: string; needs_question?: boolean } {
  const text = ((res as { content?: { type: string; text?: string }[] }).content ?? []).find((c) => c.type === "text")?.text ?? "{}"
  return ((res as { structuredContent?: unknown }).structuredContent ?? JSON.parse(text)) as {
    ok: boolean
    message?: string
    reason?: string
    needs_question?: boolean
  }
}

const noopGh: Gh = () => ({ code: 0, stdout: "", stderr: "" })

test("(a) harness_apply: accept with confirm=true mints channel elicit grant; decline, cancel, and unsupported clients mint nothing", async () => {
  const sha = "deadbeef".repeat(5)
  const digest = "12345678".repeat(8)
  const reqId = requestApply(db, { session: "s1", sha, digest, review: "test review" })
  setMeta(db, `request_repo:${reqId}`, join(dir, "no-repo"))

  // 1. Client without elicitation returns page / CLI fallback and mints nothing.
  const noElicit = await connect(noopGh)
  try {
    const out = toolJson(
      await noElicit.client.callTool({
        name: "harness_apply",
        arguments: { session: "s1", request_id: reqId },
      }),
    )
    expect(out.ok).toBe(false)
    expect(out.message).toContain("harness page")
    expect(out.message).toContain("harness approve deadbeef")
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
  } finally {
    await noElicit.close()
  }

  // 2. decline and cancel mint nothing; accept with confirm=true mints one channel:"elicit" grant.
  const received: ElicitParams[] = []
  const responses: ElicitResult[] = [
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { confirm: true } },
  ]
  let idx = 0
  const { client, close } = await connect(noopGh, (params) => {
    received.push(params)
    return responses[idx++]!
  })
  try {
    for (let i = 0; i < 2; i++) {
      const out = toolJson(
        await client.callTool({
          name: "harness_apply",
          arguments: { session: "s1", request_id: reqId },
        }),
      )
      expect(out.ok).toBe(false)
      expect(out.message).toBe("Alex said No. Nothing was done.")
    }
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
    expect((db.query("select count(*) as n from journal where event = 'elicit.declined'").get() as { n: number }).n).toBe(2)

    const accepted = toolJson(
      await client.callTool({
        name: "harness_apply",
        arguments: { session: "s1", request_id: reqId },
      }),
    )
    // Passed the grant gate into apply(), which stopped safely at the missing temp repo without spending or touching host config.
    expect(accepted.reason).toContain("commit deadbeef is not readable")

    const shown = received[2]!
    expect(shown.requestedSchema?.required).toEqual(["confirm"])
    expect(shown.message).toContain("deadbeef")
    expect(shown.message).toContain("12345678")

    const tokens = db.query("select id, kind, request_id, target from tokens").all() as {
      id: string
      kind: string
      request_id: string | null
      target: string | null
    }[]
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ kind: "harness", request_id: reqId, target: `harness-apply ${reqId}` })

    const grantRow = db
      .query("select data_json from journal where event = 'grant' order by seq desc limit 1")
      .get() as { data_json: string } | null
    expect(JSON.parse(grantRow!.data_json)).toMatchObject({
      channel: "elicit",
      kind: "harness",
      request_id: reqId,
      target: `harness-apply ${reqId}`,
      token_id: tokens[0]!.id,
      message: shown.message,
    })
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(b) approve_command accept with confirm=true shows verbatim command and ADMIN BYPASS, runs exact argv, and reports post-merge state", async () => {
  const calls: string[][] = []
  let received: ElicitParams | null = null
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    calls.push(args)
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    return { code: 0, stdout: "Merged pull request #5", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, (params) => {
    received = params
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const cmd = "gh pr merge 5 -R o/r --merge --admin"
    const out = toolJson(
      await client.callTool({
        name: "approve_command",
        arguments: { session: "s1", command: cmd, reason: "hotfix" },
      }),
    )
    expect(out.ok).toBe(true)
    expect(received!.requestedSchema?.required).toEqual(["confirm"])
    expect(received!.message).not.toContain(cmd)
    expect(received!.message).toContain("ADMIN BYPASS")
    expect(received!.message).toContain("💡 WHY: hotfix")
    expect(received!.message.split("\n")[0]).toBe("🔀 WHAT: Merge o/r#5 (MERGE COMMIT, ADMIN BYPASS)")
    expect(received!.message.split("\n")[2]).toBe("💡 WHY: hotfix")
    expect(received!.message).toContain("🟢 CI: OK")
    expect(calls).toEqual([
      ["pr", "merge", "5", "-R", "o/r", "--merge", "--admin", "--match-head-commit", "0123456789abcdef0123456789abcdef01234567"], // merge only the reviewed head
      ["pr", "view", "5", "-R", "o/r", "--json", "state,autoMergeRequest"],
    ])
    expect(out.message).toContain("MERGED")
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
    const approved = db.query("select data_json from journal where event = 'command.approved'").get() as { data_json: string } | null
    expect(JSON.parse(approved!.data_json)).toMatchObject({
      command: cmd,
      argv: ["gh", "pr", "merge", "5", "-R", "o/r", "--merge", "--admin"],
      message: received!.message,
    })
    const done = db.query("select data_json from journal where event = 'command.done'").get() as { data_json: string } | null
    expect(JSON.parse(done!.data_json)).toMatchObject({ code: 0, state: "MERGED" })
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(e) a client other than Claude Code or OpenCode gets a required confirm field: a bare auto-accept runs nothing, accept + confirm true runs (seen live 2026-12-01)", async () => {
  const calls: string[][] = []
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    if (args[0] === "pr" && args[1] === "view" && args.includes("title,files")) return { code: 0, stdout: JSON.stringify({ title: "Fix", files: [{ path: "a.ts" }] }), stderr: "" } // the review gate reads PR meta
    calls.push(args)
    return { code: 0, stdout: "{}", stderr: "" }
  }
  const answers: ElicitResult[] = [{ action: "accept", content: {} }, { action: "accept" }, { action: "accept", content: { confirm: true } }]
  const shown: ElicitParams[] = []
  const { client, close } = await connect(fakeGh, (p) => (shown.push(p), answers[shown.length - 1]!), "other-client")
  try {
    const run = async () =>
      toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: "gh pr review 5 -R o/r --approve" } }))
    expect((await run()).ok).toBe(false)
    expect((await run()).ok).toBe(false)
    expect(calls).toHaveLength(0)
    expect((await run()).ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(shown[0]!.requestedSchema?.required).toEqual(["confirm"])
  } finally {
    await close()
  }
})

test("(f) claude-code no longer uses elicitation (intentionally inverted: remote/phone cannot render elicitation forms)", async () => {
  let elicitCalls = 0
  const { client, close } = await connect(
    noopGh,
    () => {
      elicitCalls++
      return { action: "accept", content: { confirm: true } }
    },
    "claude-code",
  )
  try {
    const cmdOut = toolJson(
      await client.callTool({ name: "approve_command", arguments: { session: "s1", command: "gh pr review 5 -R o/r --approve" } }),
    )
    expect(cmdOut.ok).toBe(false)
    expect(cmdOut.needs_question).toBe(true)

    const reqId = requestApply(db, { session: "s1", sha: "deadbeef".repeat(5), digest: "12345678".repeat(8), review: "test review" })
    setMeta(db, `request_repo:${reqId}`, join(dir, "no-repo"))
    const applyOut = toolJson(await client.callTool({ name: "harness_apply", arguments: { session: "s1", request_id: reqId } }))
    expect(applyOut.ok).toBe(false)
    expect(applyOut.needs_question).toBe(true)
    expect(elicitCalls).toBe(0)
  } finally {
    await close()
  }
})

test("(c) approve_command refuses shell syntax / non-gh without showing a form; decline and cancel run nothing", async () => {
  const calls: string[][] = []
  let forms = 0
  const responses: ElicitResult[] = [{ action: "decline" }, { action: "cancel" }]
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    calls.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, () => responses[forms++]!)
  try {
    const refused = [
      "gh pr merge 5; rm -rf ~",
      "gh pr merge $(x)",
      "gh pr merge 5 && echo",
      "echo hi",
      "gh deploy",
      "gh alias set x '!rm -rf ~' --shell",
      "gh extension exec foo",
      "gh auth token",
      "gh pr merge 5\necho hi",
    ]
    for (const command of refused) {
      const out = toolJson(
        await client.callTool({
          name: "approve_command",
          arguments: { session: "s1", command },
        }),
      )
      expect(out.ok).toBe(false)
    }
    expect(forms).toBe(0)
    expect(calls).toHaveLength(0)

    for (let i = 0; i < responses.length; i++) {
      const out = toolJson(
        await client.callTool({
          name: "approve_command",
          arguments: { session: "s1", command: "gh pr merge 5 -R o/r --merge" },
        }),
      )
      expect(out.ok).toBe(false)
      expect(out.message).toBe("Alex said No. Nothing was run.")
    }
    expect(forms).toBe(2)
    expect(calls).toHaveLength(0)
    expect((db.query("select count(*) as n from journal where event = 'command.declined'").get() as { n: number }).n).toBe(2)
    expect((db.query("select count(*) as n from journal where event = 'command.approved'").get() as { n: number }).n).toBe(0)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(d) approve_command routes acastro2 repos through the acastro2 token and other repos through the default account", async () => {
  expect(accountFor("acastro2/alex-skills")).toBe("acastro2")
  expect(accountFor("ChamberlainGroup-myQ-Shared/builder-hub")).toBe("alexandre-castro_myqops")
  expect(accountFor("acme/thing")).toBeNull()

  const seen: { args: string[]; token?: string }[] = []
  const fakeGh: Gh = (args, env) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    seen.push({ args, token: env?.GH_TOKEN })
    return { code: 0, stdout: "", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, () => ({ action: "accept", content: { confirm: true } }))
  try {
    const r1 = toolJson(
      await client.callTool({
        name: "approve_command",
        arguments: { session: "s1", command: "gh pr merge 3 -R acastro2/alex-skills --rebase" },
      }),
    )
    expect(r1.ok).toBe(true)
    expect(r1.message).toContain("as acastro2")
    expect(seen.at(-1)?.token).toBe("tok-acastro2")

    const r2 = toolJson(
      await client.callTool({
        name: "approve_command",
        arguments: { session: "s1", command: "gh pr merge 4 -R acme/thing --rebase" },
      }),
    )
    expect(r2.ok).toBe(true)
    expect(seen.at(-1)?.token).toBeUndefined()
  } finally {
    await close()
  }
})
