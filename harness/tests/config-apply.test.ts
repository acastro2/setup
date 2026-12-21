// Security and end-to-end tests for config_request and config_apply.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { getMeta, openLedger, setMeta } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { createAgentServer } from "../src/mcp/agent.ts"
import type { OfferQuestion } from "../src/mcp/confirm.ts"
import { applyConfig, configRequestKey, githubCommitUrl } from "../src/proof/config-apply.ts"
import { checkPath, CONFIG_MSG } from "../src/shell/paths.ts"

const TMP_BASE = "/tmp/opencode"
const ENV_KEYS = ["HARNESS_STATE_DIR", "HARNESS_SESSION", "HARNESS_DISABLE", "HARNESS_CONFIG_REPOS"] as const

let root: string
let stateDir: string
let opencodeOrigin: string
let opencodeRepo: string
let claudeOrigin: string
let claudeRepo: string
let outsideRepo: string
let db: Database
let savedEnv: Record<string, string | undefined>

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function initRepoWithOrigin(originDir: string, workDir: string, files: Record<string, string>): void {
  mkdirSync(originDir, { recursive: true })
  git(originDir, "init", "--bare", "-q", "-b", "main")
  git(root, "clone", "-q", originDir, workDir)
  git(workDir, "config", "user.name", "Alex Test")
  git(workDir, "config", "user.email", "alex@example.com")
  for (const [rel, content] of Object.entries(files)) {
    const full = join(workDir, rel)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
  git(workDir, "add", "-A")
  git(workDir, "commit", "-q", "-m", "initial")
  git(workDir, "push", "-q", "-u", "origin", "main")
}

function diffFor(repo: string, rel: string, nextContent: string): string {
  const full = join(repo, rel)
  const hadFile = Bun.spawnSync(["test", "-e", full]).exitCode === 0
  const prev = hadFile ? readFileSync(full, "utf8") : null
  mkdirSync(join(full, ".."), { recursive: true })
  writeFileSync(full, nextContent)
  const patch = git(repo, "diff", "--", rel) + "\n"
  if (prev !== null) writeFileSync(full, prev)
  else rmSync(full, { force: true })
  return patch
}

interface ElicitParams {
  message: string
  requestedSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] }
}

async function connect(
  clientName: string,
  onElicit?: (params: ElicitParams) => ElicitResult | Promise<ElicitResult>,
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createAgentServer(db)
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

function toolJson<T = Record<string, any>>(res: Awaited<ReturnType<Client["callTool"]>>): T {
  const text = ((res as { content?: { type: string; text?: string }[] }).content ?? []).find((c) => c.type === "text")?.text ?? "{}"
  return ((res as { structuredContent?: unknown }).structuredContent ?? JSON.parse(text)) as T
}

async function answerOpenCodeQuestion(session: string, questions: OfferQuestion[], label: string, time = Date.now()) {
  const before = fromOpenCode("tool.before", { sessionID: session, parentSession: null, cwd: root, tool: "question", input: { questions } })
  before.time = time
  await decide(before)
  const after = fromOpenCode("tool.after", {
    sessionID: session,
    parentSession: null,
    cwd: root,
    tool: "question",
    input: { questions },
    result: { output: JSON.stringify({ answers: [[label]] }) },
  })
  after.time = time + 1
  return decide(after)
}

async function answerClaudeQuestion(session: string, questions: OfferQuestion[], label: string, time = Date.now()) {
  const base = { session_id: session, cwd: root, tool_name: "AskUserQuestion", tool_input: { questions } }
  const before = fromClaude("tool.before", { ...base, hook_event_name: "PreToolUse" })
  before.time = time
  await decide(before)
  const after = fromClaude("tool.after", {
    ...base,
    hook_event_name: "PostToolUse",
    tool_response: {
      questions: questions.map((q) => ({ ...q, multiSelect: false })),
      answers: { [questions[0]!.question]: label },
      annotations: {},
    },
  })
  after.time = time + 1
  return decide(after)
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  mkdirSync(TMP_BASE, { recursive: true })
  root = realpathSync(mkdtempSync(join(TMP_BASE, "harness-config-apply-")))
  stateDir = join(root, "state")
  opencodeOrigin = join(root, "opencode-origin.git")
  opencodeRepo = join(root, "opencode")
  claudeOrigin = join(root, "claude-origin.git")
  claudeRepo = join(root, "claude")
  outsideRepo = join(root, "outside")

  initRepoWithOrigin(opencodeOrigin, opencodeRepo, {
    "opencode.jsonc": '{\n  "plugin": ["local:harness"],\n  "model": "old-model"\n}\n',
    "plugins/x.ts": "export const x = 1\n",
    "AGENTS.md": "# rules\n",
  })
  initRepoWithOrigin(claudeOrigin, claudeRepo, {
    "settings.json": '{\n  "hooks": "harness-hook",\n  "theme": "dark"\n}\n',
  })
  initRepoWithOrigin(join(root, "outside-origin.git"), outsideRepo, {
    "opencode.jsonc": '{\n  "model": "old"\n}\n',
  })

  process.env.HARNESS_STATE_DIR = stateDir
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_SESSION
  process.env.HARNESS_CONFIG_REPOS = `${opencodeRepo}:${claudeRepo}`
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(root, { recursive: true, force: true })
})

test("config_request validates target files, harness self-protection, repo allowlist, symlinks, git state, and patch applicability", async () => {
  const { client, close } = await connect("opencode")
  try {
    // 1. Accepted: root opencode.jsonc diff (even with 'harness' in unchanged context lines).
    const validPatch = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": ["local:harness"],\n  "model": "new-model"\n}\n',
    )
    const ok = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: validPatch, why: "switch default model" },
      }),
    )
    expect(ok.ok).toBe(true)
    expect(ok.requestId).toBeTruthy()
    expect(ok.digest8).toMatch(/^[0-9a-f]{8}$/)
    expect(ok.review).toBe(`Why: switch default model\n\n${validPatch}`)
    expect(
      (db.query("select count(*) as n from journal where event = 'config.requested'").get() as { n: number }).n,
    ).toBe(1)

    // Accepted: root settings.json in claude repo.
    const claudePatch = diffFor(
      claudeRepo,
      "settings.json",
      '{\n  "hooks": "harness-hook",\n  "theme": "light"\n}\n',
    )
    const okClaude = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: claudeRepo, patch: claudePatch, why: "switch theme" },
      }),
    )
    expect(okClaude.ok).toBe(true)

    // 2. Refused: plugins/x.ts and AGENTS.md.
    const pluginPatch = diffFor(opencodeRepo, "plugins/x.ts", "export const x = 2\n")
    const badPlugin = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: pluginPatch, why: "edit plugin" },
      }),
    )
    expect(badPlugin.ok).toBe(false)
    expect(badPlugin.reason).toContain("plugins/x.ts")

    const agentsPatch = diffFor(opencodeRepo, "AGENTS.md", "# hacked\n")
    const badAgents = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: agentsPatch, why: "edit agents" },
      }),
    )
    expect(badAgents.ok).toBe(false)
    expect(badAgents.reason).toContain("AGENTS.md")

    // 3. Refused: added or removed line containing "harness" (case-insensitive).
    const removeHarness = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": [],\n  "model": "old-model"\n}\n',
    )
    const badRemove = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: removeHarness, why: "drop plugin" },
      }),
    )
    expect(badRemove.ok).toBe(false)
    expect(badRemove.reason).toContain("install.ts")

    const addHarness = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": ["local:harness"],\n  "model": "HARNESS-bypass"\n}\n',
    )
    const badAdd = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: addHarness, why: "add line" },
      }),
    )
    expect(badAdd.ok).toBe(false)
    expect(badAdd.reason).toContain("install.ts")

    // 4. Refused: repo outside the allowed list.
    const outsidePatch = diffFor(outsideRepo, "opencode.jsonc", '{\n  "model": "new"\n}\n')
    const badOutside = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: outsideRepo, patch: outsidePatch, why: "outside" },
      }),
    )
    expect(badOutside.ok).toBe(false)
    expect(badOutside.reason).toContain("not an allowed config repo")

    // 5. Refused: symlink at an allowed repo path pointing elsewhere.
    const symlinkedAllowed = join(root, "symlink-opencode")
    symlinkSync(outsideRepo, symlinkedAllowed)
    process.env.HARNESS_CONFIG_REPOS = `${symlinkedAllowed}:${claudeRepo}`
    const badSymlink = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: symlinkedAllowed, patch: outsidePatch, why: "via symlink" },
      }),
    )
    expect(badSymlink.ok).toBe(false)
    expect(badSymlink.reason).toContain("not an allowed config repo")
    process.env.HARNESS_CONFIG_REPOS = `${opencodeRepo}:${claudeRepo}`

    // 6. Refused: patch that does not apply.
    const badApplyPatch = [
      "diff --git a/opencode.jsonc b/opencode.jsonc",
      "--- a/opencode.jsonc",
      "+++ b/opencode.jsonc",
      "@@ -1,3 +1,3 @@",
      " {",
      '-  "model": "does-not-exist"',
      '+  "model": "new-model"',
      " }",
      "",
    ].join("\n")
    const badApply = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: badApplyPatch, why: "stale patch" },
      }),
    )
    expect(badApply.ok).toBe(false)
    expect(badApply.reason).toContain("does not apply")

    // Refused: dirty target file.
    writeFileSync(join(opencodeRepo, "opencode.jsonc"), '{\n  "plugin": ["local:harness"],\n  "model": "dirty"\n}\n')
    const badDirty = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: validPatch, why: "dirty tree" },
      }),
    )
    expect(badDirty.ok).toBe(false)
    expect(badDirty.reason).toContain("dirty")
    git(opencodeRepo, "checkout", "--", "opencode.jsonc")

    // Refused: HEAD behind origin/main.
    const peer = join(root, "peer")
    git(root, "clone", "-q", opencodeOrigin, peer)
    git(peer, "config", "user.name", "Peer")
    git(peer, "config", "user.email", "peer@example.com")
    writeFileSync(join(peer, "AGENTS.md"), "# updated upstream\n")
    git(peer, "add", "AGENTS.md")
    git(peer, "commit", "-q", "-m", "upstream move")
    git(peer, "push", "-q", "origin", "main")
    const badBehind = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: validPatch, why: "behind origin" },
      }),
    )
    expect(badBehind.ok).toBe(false)
    expect(badBehind.reason).toContain("behind origin/main")
  } finally {
    await close()
  }
})

test("config_apply: needs_question without grant, applies/commits/pushes on grant, refuses grant reuse and digest mismatch", async () => {
  const { client, close } = await connect("opencode")
  try {
    const patch = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": ["local:harness"],\n  "model": "new-model"\n}\n',
    )
    const headBefore = git(opencodeRepo, "rev-parse", "HEAD")

    const req = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch, why: "bump default model to new-model" },
      }),
    )
    expect(req.ok).toBe(true)

    // 1. Apply without grant returns needs_question and changes nothing.
    const offer = toolJson(
      await client.callTool({
        name: "config_apply",
        arguments: { session: "s1", request_id: req.requestId },
      }),
    )
    expect(offer.ok).toBe(false)
    expect(offer.needs_question).toBe(true)
    expect(offer.questions).toHaveLength(1)
    expect(offer.questions[0].header).toBe("Apply config")
    expect(offer.questions[0].question).toContain(`🔧 WHAT: Apply config change ${req.digest8} to opencode.jsonc`)
    expect(offer.questions[0].question).toContain(patch.trimEnd())
    expect(offer.questions[0].question).toContain("💡 WHY: bump default model to new-model")
    expect(offer.questions[0].options.map((o: { label: string }) => o.label)).toEqual(["Yes, apply", "No"])
    expect(git(opencodeRepo, "rev-parse", "HEAD")).toBe(headBefore)
    expect(readFileSync(join(opencodeRepo, "opencode.jsonc"), "utf8")).toContain('"old-model"')

    // 2. Grant via question tool, then apply commits and pushes to bare origin.
    await answerOpenCodeQuestion("s1", offer.questions, "Yes, apply")
    const applied = toolJson(
      await client.callTool({
        name: "config_apply",
        arguments: { session: "s1", request_id: req.requestId },
      }),
    )
    expect(applied.ok).toBe(true)
    expect(applied.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(applied.sha).not.toBe(headBefore)
    expect(applied.url).toBeNull() // local bare origin, not github.com

    expect(git(opencodeOrigin, "rev-parse", "refs/heads/main")).toBe(applied.sha)
    expect(git(opencodeRepo, "log", "-1", "--format=%s")).toBe(
      `config: bump default model to new-model (approved by Alex via config_apply ${req.digest8})`,
    )
    expect(readFileSync(join(opencodeRepo, "opencode.jsonc"), "utf8")).toContain('"new-model"')
    expect(
      (db.query("select count(*) as n from journal where event = 'config.applied'").get() as { n: number }).n,
    ).toBe(1)

    // 3. Reusing the grant / request is refused.
    const reuse = toolJson(
      await client.callTool({
        name: "config_apply",
        arguments: { session: "s1", request_id: req.requestId },
      }),
    )
    expect(reuse.ok).toBe(false)
    expect(reuse.reason).toContain("applied")
    expect(reuse.needs_question).toBeUndefined()

    // Even if request state were forced back to open, the consumed token cannot be reused.
    const stored = JSON.parse(getMeta(db, configRequestKey(req.requestId))!)
    setMeta(db, configRequestKey(req.requestId), JSON.stringify({ ...stored, state: "open" }))
    const directReuse = applyConfig(db, { requestId: req.requestId, session: "s1" })
    expect(directReuse.ok).toBe(false)
    if (!directReuse.ok) expect(directReuse.reason).toContain("no valid grant")

    // 4. Changed patch after grant (digest mismatch) is refused and changes nothing.
    const patch2 = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": ["local:harness"],\n  "model": "third-model"\n}\n',
    )
    const req2 = toolJson(
      await client.callTool({
        name: "config_request",
        arguments: { session: "s1", repo: opencodeRepo, patch: patch2, why: "switch to third-model" },
      }),
    )
    expect(req2.ok).toBe(true)
    const offer2 = toolJson(
      await client.callTool({
        name: "config_apply",
        arguments: { session: "s1", request_id: req2.requestId },
      }),
    )
    expect(offer2.needs_question).toBe(true)
    await answerOpenCodeQuestion("s1", offer2.questions, "Yes, apply")

    // Tamper with stored patch after grant was minted.
    const tampered = JSON.parse(getMeta(db, configRequestKey(req2.requestId))!)
    tampered.patch = diffFor(
      opencodeRepo,
      "opencode.jsonc",
      '{\n  "plugin": ["local:harness"],\n  "model": "tampered-model"\n}\n',
    )
    setMeta(db, configRequestKey(req2.requestId), JSON.stringify(tampered))

    const headBeforeTamper = git(opencodeRepo, "rev-parse", "HEAD")
    const mismatch = toolJson(
      await client.callTool({
        name: "config_apply",
        arguments: { session: "s1", request_id: req2.requestId },
      }),
    )
    expect(mismatch.ok).toBe(false)
    expect(mismatch.reason).toContain("digest mismatch")
    expect(mismatch.needs_question).toBeUndefined()
    expect(git(opencodeRepo, "rev-parse", "HEAD")).toBe(headBeforeTamper)
    expect(readFileSync(join(opencodeRepo, "opencode.jsonc"), "utf8")).toContain('"new-model"')

    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("config_apply supports Claude Code AskUserQuestion and non-Claude/non-OpenCode elicitation, github URL helper, and protected CONFIG_MSG", async () => {
  // 1. Claude Code client gets multiSelect: false and applies on AskUserQuestion Yes.
  const claude = await connect("claude-code")
  try {
    const patch = diffFor(claudeRepo, "settings.json", '{\n  "hooks": "harness-hook",\n  "theme": "light"\n}\n')
    const req = toolJson(
      await claude.client.callTool({
        name: "config_request",
        arguments: { session: "cs1", repo: claudeRepo, patch, why: "switch claude theme to light" },
      }),
    )
    expect(req.ok).toBe(true)
    const offer = toolJson(
      await claude.client.callTool({
        name: "config_apply",
        arguments: { session: "cs1", request_id: req.requestId },
      }),
    )
    expect(offer.needs_question).toBe(true)
    expect(offer.questions[0].multiSelect).toBe(false)
    await answerClaudeQuestion("cs1", offer.questions, "Yes, apply")
    const applied = toolJson(
      await claude.client.callTool({
        name: "config_apply",
        arguments: { session: "cs1", request_id: req.requestId },
      }),
    )
    expect(applied.ok).toBe(true)
    expect(git(claudeOrigin, "rev-parse", "refs/heads/main")).toBe(applied.sha)
  } finally {
    await claude.close()
  }

  // 2. Other MCP client uses form elicitation with required confirm field.
  const elicited: ElicitParams[] = []
  const other = await connect("other-client", (params) => {
    elicited.push(params)
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const patch = diffFor(claudeRepo, "settings.json", '{\n  "hooks": "harness-hook",\n  "theme": "solarized"\n}\n')
    const req = toolJson(
      await other.client.callTool({
        name: "config_request",
        arguments: { session: "os1", repo: claudeRepo, patch, why: "solarized theme" },
      }),
    )
    expect(req.ok).toBe(true)
    const applied = toolJson(
      await other.client.callTool({
        name: "config_apply",
        arguments: { session: "os1", request_id: req.requestId },
      }),
    )
    expect(applied.ok).toBe(true)
    expect(elicited).toHaveLength(1)
    expect(elicited[0]!.requestedSchema?.required).toEqual(["confirm"])
    expect(git(claudeOrigin, "rev-parse", "refs/heads/main")).toBe(applied.sha)
  } finally {
    await other.close()
  }

  // 3. GitHub commit URL helper + CONFIG_MSG guard text.
  const sha = "a".repeat(40)
  expect(githubCommitUrl("https://github.com/acastro2/opencode-config.git", sha)).toBe(
    `https://github.com/acastro2/opencode-config/commit/${sha}`,
  )
  expect(githubCommitUrl("git@github.com:acastro2/claude-config.git", sha)).toBe(
    `https://github.com/acastro2/claude-config/commit/${sha}`,
  )
  expect(githubCommitUrl("/tmp/opencode/origin.git", sha)).toBeNull()

  const hit = checkPath("/home/u/.config/opencode/opencode.jsonc", "edit", { home: "/home/u", cwd: "/home/u" })
  expect(hit?.ruleId).toBe("harness-config-write")
  expect(hit?.message).toBe(CONFIG_MSG)
  expect(CONFIG_MSG).toContain("config_request")
  expect(CONFIG_MSG).toContain("config_apply")
})
