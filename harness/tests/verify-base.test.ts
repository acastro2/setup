// Default base resolution for verify (origin/main -> origin/HEAD -> null) and the read-only wrapups MCP tool.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import { recordWorker } from "../src/policies/worker.ts"
import type { Bundle } from "../src/proof/bundle.ts"
import { runVerify } from "../src/proof/run-verify.ts"
import { TEST_GLOBS, verify } from "../src/proof/verify.ts"

const TMP_ROOT = "/tmp/opencode"
let dir: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function writeAndCommit(repo: string, files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

function initRepo(name: string, branch = "main"): string {
  const repo = join(dir, name)
  mkdirSync(repo, { recursive: true })
  g(repo, "init", "-q", "-b", branch)
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  return repo
}

async function callTool<T>(name: string, args: Record<string, unknown>, session = "s_caller"): Promise<T> {
  const tool = TOOLS.find((t) => t.name === name)
  expect(tool).toBeDefined()
  return (await tool!.run(args, { db, session })) as T
}

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = realpathSync(mkdtempSync(join(TMP_ROOT, "harness-verify-base-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  rmSync(dir, { recursive: true, force: true })
})

describe("verify default base resolution", () => {
  test("MCP verify resolves merge-base against origin/main when no baseSha is given", async () => {
    const bare = join(dir, "origin-main.git")
    mkdirSync(bare, { recursive: true })
    g(bare, "init", "-q", "--bare", "-b", "main")

    const repo = initRepo("repo-main", "main")
    g(repo, "remote", "add", "origin", bare)
    const base = writeAndCommit(repo, { "app.ts": "export const x = 1\n", "tests/app.test.ts": "test 1\n" }, "base")
    g(repo, "push", "-q", "origin", "main")

    g(repo, "switch", "-q", "-c", "feat")
    const head = writeAndCommit(repo, { "app.ts": "export const x = 2\n", "tests/app.test.ts": "test 2\n" }, "feat")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.headSha).toBe(head)
    expect(b.did.base_sha).toBe(base)
    expect(b.did.diff_stat).toContain("app.ts")
    expect(b.did.diff_stat).toContain("tests/app.test.ts")
    expect(b.did.tests_changed).toEqual(["tests/app.test.ts"])
    expect(b.did.test_hashes["tests/app.test.ts"].base).not.toBe(b.did.test_hashes["tests/app.test.ts"].head)
  })

  test("falls back to origin/HEAD when origin/main does not exist", async () => {
    const bare = join(dir, "origin-trunk.git")
    mkdirSync(bare, { recursive: true })
    g(bare, "init", "-q", "--bare", "-b", "trunk")

    const repo = initRepo("repo-trunk", "trunk")
    g(repo, "remote", "add", "origin", bare)
    const base = writeAndCommit(repo, { "app.ts": "v1\n", "tests/a.test.ts": "t1\n" }, "base")
    g(repo, "push", "-q", "origin", "trunk")
    g(repo, "remote", "set-head", "origin", "trunk")

    g(repo, "switch", "-q", "-c", "feat")
    writeAndCommit(repo, { "app.ts": "v2\n", "tests/a.test.ts": "t2\n" }, "feat")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.did.base_sha).toBe(base)
    expect(b.did.diff_stat).toContain("app.ts")
    expect(b.did.tests_changed).toEqual(["tests/a.test.ts"])
  })

  test("keeps base_sha null and empty diff_stat when neither origin/main nor origin/HEAD exists", async () => {
    const repo = initRepo("repo-local", "main")
    writeAndCommit(repo, { "app.ts": "v1\n", "tests/a.test.ts": "t1\n" }, "base")
    writeAndCommit(repo, { "app.ts": "v2\n", "tests/a.test.ts": "t2\n" }, "second")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.did.base_sha).toBeNull()
    expect(b.did.diff_stat).toBe("")
    expect(b.did.tests_changed).toEqual([])
    expect(b.did.test_hashes).toEqual({})
  })
})

// Rule (Alex, 2026-12-18): the repo's ./verify comes from base, never from a worker's head.
describe("verify base ./verify trust boundary", () => {
  const ver = (repo: string, o: { commands: string[]; baseSha: string }) =>
    verify(db, { session: "s_vb", cwd: repo, testGlobs: TEST_GLOBS, ...o })

  function commitFiles(repo: string, files: Record<string, string>, exec: string[] = []): string {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text, { mode: exec.includes(f) ? 0o755 : 0o644 })
    for (const f of exec) chmodSync(join(repo, f), 0o755)
    g(repo, "add", "-A")
    g(repo, "commit", "-q", "-m", "c")
    return g(repo, "rev-parse", "HEAD")
  }

  test("Given a head that weakens ./verify to exit 0 and breaks code.txt, when verify runs, then base's ./verify runs and the verdict is red", async () => {
    const repo = initRepo("repo-base-verify")
    const base = commitFiles(repo, { "code.txt": "right\n", verify: "#!/bin/sh\ngrep -q right code.txt\n" }, ["verify"])
    commitFiles(repo, { "code.txt": "wrong\n", verify: "#!/bin/sh\nexit 0\n" }, ["verify"])

    const b = await ver(repo, { commands: ["test -f code.txt"], baseSha: base })
    expect(b.verdict).toBe("red")
    expect(b.verified.reruns.find((r) => r.command === "./verify")?.exit).not.toBe(0)
  })

  test("Given a ./verify that exists only in head, when verify runs with a base, then it is not executed", async () => {
    const repo = initRepo("repo-head-only-verify")
    const base = commitFiles(repo, { "code.txt": "right\n" })
    commitFiles(repo, { verify: "#!/bin/sh\nexit 1\n" }, ["verify"])

    const b = await ver(repo, { commands: ["test -f code.txt"], baseSha: base })
    expect(b.verified.reruns.map((r) => r.command)).toEqual(["test -f code.txt"])
    expect(b.verdict).not.toBe("red")
  })
})

describe("wrapups MCP tool", () => {
  test("is read-only, returns newest session.wrapup rows scrubbed, and enforces days/limit/target_session", async () => {
    const tool = TOOLS.find((t) => t.name === "wrapups")
    expect(tool).toBeDefined()
    expect(tool!.annotations.readOnlyHint).toBe(true)
    expect(tool!.annotations.destructiveHint).toBe(false)

    const now = Date.now()
    const DAY = 86_400_000
    const secret = "ghp_" + "A".repeat(36)

    upsertSession(db, { id: "s_old", tool: "opencode", repo: "skills", cwd: "/repo" })
    upsertSession(db, { id: "s_a", tool: "opencode", repo: "skills", cwd: "/repo" })
    upsertSession(db, { id: "s_b", tool: "claude", repo: "skills", cwd: "/repo" })

    // Outside default 14-day window (25 days ago)
    append(db, {
      session_id: "s_old",
      event: "session.wrapup",
      time: now - 25 * DAY,
      data: {
        summary: "Older wrapup",
        shipped: [{ what: "Old PR", link: "https://github.com/org/repo/pull/1" }],
        proof: "ok",
        open: [],
        later: [],
      },
    })

    // Inside window: s_a first, then 22 rows for s_b so s_a is beyond default limit 20
    append(db, {
      session_id: "s_a",
      event: "session.wrapup",
      time: now - 2 * DAY,
      data: {
        summary: `Shipped auth with ${secret}`,
        shipped: [{ what: "PR 10", link: "https://github.com/org/repo/pull/10" }],
        proof: `curl passed without ${secret}`,
        open: [{ what: "monitor", owner: "Alex" }],
        later: ["cleanup"],
      },
    })
    for (let i = 1; i <= 22; i++) {
      append(db, {
        session_id: "s_b",
        event: "session.wrapup",
        time: now - DAY + i * 1000,
        data: {
          summary: `Wrapup ${i}`,
          shipped: [{ what: `Item ${i}`, link: `https://github.com/org/repo/pull/${100 + i}` }],
          proof: `check ${i} ok`,
          open: [],
          later: [],
        },
      })
    }

    // Default: days=14, limit=20, newest first
    const def = await callTool<{ days: number; rows: Record<string, any>[] }>("wrapups", {})
    expect(def.days).toBe(14)
    expect(def.rows).toHaveLength(20)
    expect(def.rows[0].summary).toBe("Wrapup 22")
    expect(def.rows[19].summary).toBe("Wrapup 3")

    // Filter by target_session finds s_a even though it is behind 22 newer rows, and scrubs secrets
    const onlyA = await callTool<{ rows: Record<string, any>[] }>("wrapups", { target_session: "s_a" })
    expect(onlyA.rows).toHaveLength(1)
    expect(onlyA.rows[0]).toMatchObject({
      session: "s_a",
      shipped: [{ what: "PR 10", link: "https://github.com/org/repo/pull/10" }],
      open: [{ what: "monitor", owner: "Alex" }],
      later: ["cleanup"],
    })
    expect(typeof onlyA.rows[0].time).toBe("number")
    expect(onlyA.rows[0].summary).not.toContain(secret)
    expect(onlyA.rows[0].summary).toContain("[redacted]")
    expect(onlyA.rows[0].proof).not.toContain(secret)

    // days=30 includes the 25-day-old row
    const wider = await callTool<{ days: number; rows: Record<string, any>[] }>("wrapups", { days: 30, target_session: "s_old" })
    expect(wider.days).toBe(30)
    expect(wider.rows).toHaveLength(1)
    expect(wider.rows[0].summary).toBe("Older wrapup")
  })
})

describe("worker telemetry, retry chains, and worker_outcomes view", () => {
  const spawnEnv = (session: string, cwd: string, prompt: string) => ({
    db,
    turn: 1,
    ev: {
      v: 1 as const,
      event: "tool.before" as const,
      tool: "opencode" as const,
      session,
      cwd,
      time: Date.now(),
      toolName: "subagent",
      input: { agent: "general", model: "cursor/gemini-4-neon#Medium", prompt },
    },
  })

  test("recordWorker resolves cross-repo WORKTREE base_sha/test_hashes, parses ROUTE, and links explicit + auto retries", async () => {
    const parentRepo = initRepo("parent-repo")
    writeAndCommit(parentRepo, { "parent.ts": "export const p = 1\n" }, "parent base")

    const targetRepo = initRepo("target-repo")
    const targetHead = writeAndCommit(targetRepo, { "app.ts": "export const a = 1\n", "tests/a.test.ts": "expect(1)\n" }, "target base")

    upsertSession(db, { id: "s_p1", tool: "opencode", cwd: parentRepo })
    db.query("insert into worktrees(id, session_id, repo, path, branch, state, created_at) values('wt_target', 's_p1', 'target', ?, 'feat-x', 'active', ?)").run(
      targetRepo,
      Date.now(),
    )

    const p1 = [
      "OBJECTIVE: build feature",
      `WORKTREE: \`${targetRepo}\` (branch feat-x)`,
      "ROUTE: L3 feature",
      "ACCEPTANCE:",
      "- `exit 1`",
    ].join("\n")
    recordWorker(spawnEnv("s_p1", parentRepo, p1))

    const w1 = db
      .query("select id, worktree_id, base_sha, test_hashes, complexity, task_kind, retry_of_worker_id from workers where parent_session_id = 's_p1'")
      .get() as Record<string, any>
    expect(w1.worktree_id).toBe("wt_target")
    expect(w1.base_sha).toBe(targetHead)
    expect(Object.keys(JSON.parse(w1.test_hashes))).toEqual(["tests/a.test.ts"])
    expect(w1.complexity).toBe("L3")
    expect(w1.task_kind).toBe("feature")
    expect(w1.retry_of_worker_id).toBeNull()

    // Failing verify produces a red bundle so the next worker on the same worktree auto-links to w1.
    await runVerify(db, w1.id, targetRepo)
    recordWorker(spawnEnv("s_p1", parentRepo, p1))

    const rowsAfterAuto = db.query("select id, retry_of_worker_id from workers where parent_session_id = 's_p1' order by id").all() as {
      id: string
      retry_of_worker_id: string | null
    }[]
    expect(rowsAfterAuto).toHaveLength(2)
    expect(rowsAfterAuto[1].retry_of_worker_id).toBe(w1.id)

    // Explicit RETRY_OF overrides auto-link.
    const p3 = [
      "OBJECTIVE: explicit retry",
      `WORKTREE: ${targetRepo}`,
      "ROUTE: L4 bugfix",
      `RETRY_OF: ${w1.id}`,
      "ACCEPTANCE:",
      "- `test -f app.ts`",
    ].join("\n")
    recordWorker(spawnEnv("s_p1", parentRepo, p3))

    const w3 = db.query("select complexity, task_kind, retry_of_worker_id from workers where parent_session_id = 's_p1' order by id desc limit 1").get() as {
      complexity: string | null
      task_kind: string | null
      retry_of_worker_id: string | null
    }
    expect(w3).toEqual({ complexity: "L4", task_kind: "bugfix", retry_of_worker_id: w1.id })
  })

  test("runVerify stamps opencode.db session_v2 metrics and worker_outcomes returns the joined row", async () => {
    const repo = initRepo("metrics-repo")
    const baseSha = writeAndCommit(repo, { "app.ts": "export const x = 1\n" }, "init")

    const ocDbPath = join(dir, "opencode.db")
    const ocDb = new Database(ocDbPath, { create: true })
    ocDb.exec(`CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      cost REAL,
      time_created INTEGER,
      time_idle INTEGER,
      time_updated INTEGER,
      tokens_input INTEGER,
      tokens_output INTEGER,
      tokens_reasoning INTEGER,
      tokens_cache_read INTEGER,
      tokens_cache_write INTEGER
    )`)
    ocDb
      .query(
        "insert into session_v2 values('ses_worker_1', 0.123456, 1000000, 1045200, 1045500, 1200, 450, 300, 8000, 200)",
      )
      .run()
    ocDb.close()
    process.env.HARNESS_OPENCODE_DB = ocDbPath

    upsertSession(db, { id: "s_p2", tool: "opencode", cwd: repo })
    upsertSession(db, { id: "ses_worker_1", tool: "opencode", parent_session_id: "s_p2", cwd: repo })
    db.query("insert into worktrees(id, session_id, repo, path, branch, state, created_at) values('wt_m', 's_p2', 'metrics', ?, 'feat-m', 'active', ?)").run(
      repo,
      Date.now(),
    )

    const prompt = ["OBJECTIVE: metrics test", `WORKTREE: ${repo}`, "ROUTE: L2 docs", "ACCEPTANCE:", "- `test -f app.ts`"].join("\n")
    recordWorker(spawnEnv("s_p2", repo, prompt))
    const w = db.query("select id from workers where parent_session_id = 's_p2'").get() as { id: string }
    db.query("update workers set worker_session_id = 'ses_worker_1' where id = ?").run(w.id)

    await runVerify(db, w.id, repo)

    const outcome = db.query("select * from worker_outcomes where worker_id = ?").get(w.id) as Record<string, any>
    expect(outcome).toMatchObject({
      worker_id: w.id,
      parent_session_id: "s_p2",
      worker_session_id: "ses_worker_1",
      worktree_id: "wt_m",
      repo: "metrics",
      branch: "feat-m",
      complexity: "L2",
      task_kind: "docs",
      retry_of_worker_id: null,
      base_sha: baseSha,
      cost_usd: 0.1235,
      duration_ms: 45200,
      finished_at: 1045200,
      head_sha: baseSha,
      verdict: "green",
    })
    expect(typeof outcome.bundle_id).toBe("string")
    expect(typeof outcome.verified_at).toBe("number")
    expect(JSON.parse(outcome.tokens_json)).toEqual({
      input: 1200,
      output: 450,
      reasoning: 300,
      cache_read: 8000,
      cache_write: 200,
    })
  })

  test("falls back cleanly when HARNESS_OPENCODE_DB is missing and WORKTREE/ROUTE/RETRY_OF are omitted", async () => {
    const repo = initRepo("fallback-repo")
    const head = writeAndCommit(repo, { "a.txt": "ok\n" }, "init")
    process.env.HARNESS_OPENCODE_DB = join(dir, "does-not-exist.db")

    upsertSession(db, { id: "s_p3", tool: "opencode", cwd: repo })
    upsertSession(db, { id: "ses_worker_missing", tool: "opencode", parent_session_id: "s_p3", cwd: repo })

    recordWorker(spawnEnv("s_p3", repo, "OBJECTIVE: plain spawn\nACCEPTANCE:\n- `test -f a.txt`"))
    const w = db.query("select id from workers where parent_session_id = 's_p3'").get() as { id: string }
    db.query("update workers set worker_session_id = 'ses_worker_missing' where id = ?").run(w.id)

    await runVerify(db, w.id, repo)

    const outcome = db.query("select * from worker_outcomes where worker_id = ?").get(w.id) as Record<string, any>
    expect(outcome).toMatchObject({
      worker_id: w.id,
      base_sha: head,
      complexity: null,
      task_kind: null,
      retry_of_worker_id: null,
      cost_usd: null,
      duration_ms: null,
      finished_at: null,
      tokens_json: null,
      verdict: "green",
    })
  })
})
