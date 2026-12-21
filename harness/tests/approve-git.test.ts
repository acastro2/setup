// approve_command git forms: branch -D and worktree remove --force through the question-tool grant flow on real temp repos.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { ELICIT_GRANT_TTL_MS } from "../src/ledger/authority.ts"
import { openLedger } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { createAgentServer } from "../src/mcp/agent.ts"
import type { OfferQuestion } from "../src/mcp/confirm.ts"

let root: string
let stateDir: string
let db: Database
let prevSession: string | undefined

interface ToolResult {
  ok: boolean
  code?: number
  message?: string
  output?: string
  needs_question?: boolean
  questions?: OfferQuestion[]
}

function runGit(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}

function branchExists(repo: string, name: string): boolean {
  const r = Bun.spawnSync(["git", "-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${name}`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  return r.exitCode === 0
}

function setupRepo(base: string) {
  const origin = join(base, "origin.git")
  const repo = join(base, "repo")
  const wtDirty = join(base, "wt-dirty")

  runGit(["init", "--bare", "-q", "-b", "main", origin], base)
  runGit(["clone", "-q", origin, repo], base)
  runGit(["config", "user.name", "t"], repo)
  runGit(["config", "user.email", "t@t"], repo)

  writeFileSync(join(repo, "a.txt"), "base\n")
  runGit(["add", "."], repo)
  runGit(["commit", "-qm", "base"], repo)
  runGit(["push", "-q", "-u", "origin", "main"], repo)
  runGit(["remote", "set-head", "origin", "-a"], repo)

  // Unmerged branch with one commit not on origin/main.
  runGit(["checkout", "-qb", "feat-unmerged"], repo)
  writeFileSync(join(repo, "wip.txt"), "wip\n")
  runGit(["add", "."], repo)
  runGit(["commit", "-qm", "wip unmerged change"], repo)
  runGit(["checkout", "-q", "main"], repo)

  // Merged branch with 0 unmerged commits.
  runGit(["branch", "feat-merged", "main"], repo)

  // Linked worktree with a modified tracked file and an untracked file.
  runGit(["worktree", "add", "-q", "-b", "wt-branch", wtDirty, "main"], repo)
  writeFileSync(join(wtDirty, "a.txt"), "modified in worktree\n")
  writeFileSync(join(wtDirty, "scratch.txt"), "untracked dirty file\n")

  return { origin, repo, wtDirty }
}

async function connect(clientName = "opencode") {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createAgentServer(db)
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities: {} })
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

async function answerQuestion(o: { session: string; questions: unknown[]; label: string; time: number }) {
  const before = fromOpenCode("tool.before", {
    sessionID: o.session,
    parentSession: null,
    cwd: root,
    tool: "question",
    input: { questions: o.questions },
  })
  before.time = o.time
  await decide(before)

  const after = fromOpenCode("tool.after", {
    sessionID: o.session,
    parentSession: null,
    cwd: root,
    tool: "question",
    input: { questions: o.questions },
    result: { output: JSON.stringify({ answers: [[o.label]] }) },
  })
  after.time = o.time + 1
  return decide(after)
}

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  root = realpathSync(mkdtempSync(join("/tmp/opencode", "harness-approve-git-")))
  stateDir = join(root, "state")
  mkdirSync(stateDir, { recursive: true })
  process.env.HARNESS_STATE_DIR = stateDir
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
  rmSync(root, { recursive: true, force: true })
})

test("(a) branch -D: offer lists unmerged commit, grant deletes branch, second call needs a new offer", async () => {
  const { repo } = setupRepo(root)
  const { client, close } = await connect("opencode")
  try {
    const cmd = `git -C ${repo} branch -D feat-unmerged`

    // #1: offer lists the unmerged commit and deletes nothing.
    const r1 = toolJson(
      await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "drop spike" } }),
    )
    expect(r1.ok).toBe(false)
    expect(r1.needs_question).toBe(true)
    expect(r1.questions).toHaveLength(1)
    expect(r1.questions![0]!.header).toBe("Run command")
    expect(r1.questions![0]!.options).toEqual([
      { label: "Yes, run it", description: "Runs this exact command once, now." },
      { label: "No", description: "Nothing runs." },
    ])
    expect(r1.questions![0]!.question).toContain("wip unmerged change")
    expect(r1.questions![0]!.question).toContain("1 unmerged commit")
    expect(r1.questions![0]!.question).toContain("🧹 WHAT: Delete branch feat-unmerged")
    expect(r1.questions![0]!.question).toContain("💡 WHY: drop spike")
    expect(branchExists(repo, "feat-unmerged")).toBe(true)

    // Question answer mints a single-use 2 min grant bound to `cmd <trimmed>`.
    const t0 = Date.now()
    const d = await answerQuestion({ session: "s1", questions: r1.questions!, label: "Yes, run it", time: t0 })
    expect(d.context).toContain(`cmd ${cmd}`)

    const tokens = db.query("select kind, target, expires_at, used_at from tokens").all() as {
      kind: string
      target: string | null
      expires_at: number
      used_at: number | null
    }[]
    expect(tokens).toHaveLength(1)
    const tip = runGit(["rev-parse", "feat-unmerged"], repo) // grant bound to the branch tip seen at review
    expect(tokens[0]).toMatchObject({ kind: "merge", target: `cmd ${cmd} [git:${tip}]`, used_at: null })
    expect(tokens[0]!.expires_at - (t0 + 1)).toBe(ELICIT_GRANT_TTL_MS)

    // #2: consumes the grant and deletes the branch.
    const r2 = toolJson(
      await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd, reason: "drop spike" } }),
    )
    expect(r2.ok).toBe(true)
    expect(r2.code).toBe(0)
    expect(branchExists(repo, "feat-unmerged")).toBe(false)

    // Recreate the branch with a new unpushed commit (cleanup-auto cannot prove it): a second call needs a new offer
    // (token was single-use).
    const wip2 = runGit(["commit-tree", "main^{tree}", "-p", "main", "-m", "wip2"], repo)
    runGit(["branch", "feat-unmerged", wip2], repo)
    const r3 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: cmd } }))
    expect(r3.ok).toBe(false)
    expect(r3.needs_question).toBe(true)
    expect(r3.questions).toHaveLength(1)
    expect(r3.questions![0]!.question).toContain("1 unmerged commit")
    expect(branchExists(repo, "feat-unmerged")).toBe(true)

    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(b) refusals reject without an offer; worktree remove --force lists dirty files and removes worktree after grant", async () => {
  const { origin, repo, wtDirty } = setupRepo(root)
  const { client, close } = await connect("opencode")
  try {
    const refused = [
      "git branch -D feat-unmerged",
      `git -C ${repo} branch -D main`,
      `git -C ${repo} branch -D master`,
      `git -C ${repo} branch -D HEAD`,
      `git -C ${repo} branch -D wt-branch`,
      `git -C ${repo} branch -D does-not-exist`,
      `git -C ${repo} branch -D -r feat-unmerged`,
      `git -C ${repo} branch -D --verbose feat-unmerged`,
      "git reset --hard",
      `git -C ${repo} reset --hard`,
      "git -C x branch -D a b",
      `git -C ${repo} branch -D feat-unmerged feat-merged`,
      `git -C ${repo}/../repo branch -D feat-unmerged`,
      `git -C ${root} branch -D feat-unmerged`,
      `git -C ${origin} branch -D feat-unmerged`,
      `git -C ${repo} worktree remove --force ${join(root, "not-a-worktree")}`,
      `git -C ${repo} worktree remove --force ${repo}`,
      `git -C ${repo} worktree remove --force --force ${wtDirty}`,
      `git -C ${repo} branch -D feat-unmerged; echo pwn`,
    ]

    for (const command of refused) {
      const out = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command } }))
      expect(out.ok, command).toBe(false)
      expect(out.needs_question, command).toBeUndefined()
      expect(out.message, command).toStartWith("Refused:")
    }
    expect((db.query("select count(*) as n from journal where event = 'grant.offer'").get() as { n: number }).n).toBe(0)
    expect(existsSync(wtDirty)).toBe(true)

    // worktree remove --force on a dirty worktree shows the dirty files and removes it after the grant.
    const wtCmd = `git -C ${repo} worktree remove --force ${wtDirty}`
    const w1 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: wtCmd } }))
    expect(w1.ok).toBe(false)
    expect(w1.needs_question).toBe(true)
    expect(w1.questions).toHaveLength(1)
    expect(w1.questions![0]!.header).toBe("Run command")
    expect(w1.questions![0]!.question).toContain("scratch.txt")
    expect(w1.questions![0]!.question).toContain("a.txt")
    expect(w1.questions![0]!.question).toContain("2 ")
    expect(w1.questions![0]!.question).toContain(`🧹 WHAT: Force-remove worktree ${wtDirty}`)
    expect(existsSync(wtDirty)).toBe(true)

    await answerQuestion({ session: "s1", questions: w1.questions!, label: "Yes, run it", time: Date.now() })

    const w2 = toolJson(await client.callTool({ name: "approve_command", arguments: { session: "s1", command: wtCmd } }))
    expect(w2.ok).toBe(true)
    expect(w2.code).toBe(0)
    expect(existsSync(wtDirty)).toBe(false)
    expect(runGit(["-C", repo, "worktree", "list", "--porcelain"], repo)).not.toContain(wtDirty)

    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})
