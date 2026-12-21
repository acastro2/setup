// Anti-over-engineering guards: non-goals + compaction reset nudge, new-surface, workstream-cap.
// Every test uses a temp HARNESS_STATE_DIR. Never the real ledger.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append } from "../src/ledger/journal.ts"
import { seed } from "../src/ledger/registry.ts"
import { compactState } from "../src/policies/compact.ts"
import type { HarnessEvent } from "../src/types.ts"
import { workstreamUpdate } from "../src/worktree/lifecycle.ts"

let dir: string
let repo: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-anti-oe-"))
  repo = join(dir, "repo")
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  closeCore()
  db = openLedger()
  seed(db) // journal.rule_id references rules(id)
  db.query("insert or ignore into sessions(id, tool, started_at) values(?, 'opencode', ?)").run(S, Date.now())
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const S = "s_root"

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: S,
  parentSession: null,
  cwd: repo,
  time: Date.now(),
  ...over,
})

const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}

describe("non_goals and the compaction reset nudge", () => {
  test("Given a fresh ledger, When it opens, Then workstreams has a non_goals column", () => {
    const cols = (db.query("pragma table_info(workstreams)").all() as { name: string }[]).map((c) => c.name)
    expect(cols).toContain("non_goals")
  })

  test("Given workstream_update with nonGoals, When the session compacts, Then the restored state lists the non-goals", () => {
    workstreamUpdate(db, { session: S, objective: "Ship MVP", nonGoals: "Do not build runbooks-provider" } as any)
    const row = db.query("select non_goals from workstreams where owner_session_id = ?").get(S) as { non_goals: string | null }
    expect(row.non_goals).toBe("Do not build runbooks-provider")

    const out = compactState({ db, ev: ev({ event: "session.start", source: "compact" } as any), turn: 1 })
    expect(out?.text).toContain("Non-goals (do not build): Do not build runbooks-provider")
  })

  test("Given 10 earlier compactions, When the session compacts again, Then it is told to start fresh from HANDOFF.md", () => {
    workstreamUpdate(db, { session: S, objective: "Ship MVP" })
    const compactEv = ev({ event: "session.start", source: "compact" } as any)
    const before = compactState({ db, ev: compactEv, turn: 1 })
    expect(before?.text).not.toContain("HANDOFF.md")

    for (let i = 0; i < 10; i++) {
      append(db, { session_id: S, turn: 1, event: "inject", rule_id: "compact-state", outcome: "inject", reason: `compact ${i}` })
    }
    const out = compactState({ db, ev: compactEv, turn: 1 })
    expect(out?.text).toContain("HANDOFF.md")
    expect(out?.text.toLowerCase()).toContain("fresh session")
  })
})

describe("new-surface guard", () => {
  beforeEach(() => {
    mkdirSync(join(repo, "services/existing"), { recursive: true })
    writeFileSync(join(repo, "services/existing/index.ts"), "export {}\n")
    git("init", "-q")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    git("add", ".")
    git("commit", "-q", "-m", "init")
  })

  const write = (rel: string) => decide(ev({ toolName: "write", input: { path: join(repo, rel), content: "x" } }))

  test("Given a tracked directory, When a new file is written inside it, Then allow", async () => {
    const d = await write("services/existing/helper.ts")
    expect(d.outcome).toBe("allow")
  })

  for (const rel of ["services/brand-new/index.ts", ".sre/tf/brand-new/main.tf", "apps/brand-new/app.ts"]) {
    test(`Given no question answered, When a brand-new surface ${rel} is written, Then deny new-surface`, async () => {
      await decide(ev({ event: "prompt", prompt: "build it" }))
      const d = await write(rel)
      expect(d.outcome).toBe("deny")
      expect(d.ruleId).toBe("new-surface")
    })
  }

  test("Given Alex answered a question, When a brand-new surface is written, Then allow", async () => {
    await decide(ev({ event: "prompt", prompt: "build it" }))
    append(db, { session_id: S, turn: 1, event: "question.answered" })
    const d = await write("services/brand-new/index.ts")
    expect(d.outcome).toBe("allow")
  })
})

describe("workstream-cap guard", () => {
  const PROMPT = [
    "OBJECTIVE: do one small thing",
    "AC-1: it works",
    "ACCEPTANCE: true",
    "HARNESS-CONTRACT v1",
  ].join("\n")

  const spawn = (agent: string, extra: Record<string, unknown> = {}) =>
    decide(
      ev({
        toolName: "subagent",
        input: { agent, model: "cursor/gemini-4-hydrogen#High", description: "Do thing", prompt: PROMPT, ...extra },
      }),
    )
  const general = () => spawn("general")
  const fill = async (n: number) => {
    for (let i = 0; i < n; i++) expect((await general()).outcome).toBe("allow")
  }

  test("Given 8 general spawns in one prompt, When the 9th comes, Then deny workstream-cap", async () => {
    await decide(ev({ event: "prompt", prompt: "go" }))
    await fill(8)
    const d = await general()
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("workstream-cap")
  })

  test("Given the cap is reached, When babysitter, verifier or ask-claude spawn, Then allow (not counted)", async () => {
    await decide(ev({ event: "prompt", prompt: "go" }))
    await fill(8)
    for (const agent of ["babysitter", "verifier", "ask-claude"]) {
      expect((await spawn(agent)).outcome).toBe("allow")
    }
  })

  test("Given steering calls with sessionID, When mixed with spawns, Then they do not count and are allowed at the cap", async () => {
    await decide(ev({ event: "prompt", prompt: "go" }))
    await fill(4)
    for (let i = 0; i < 4; i++) expect((await spawn("general", { sessionID: "ses_worker" })).outcome).toBe("allow")
    await fill(4)
    expect((await spawn("general", { sessionID: "ses_worker" })).outcome).toBe("allow")
    const d = await general()
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("workstream-cap")
  })

  test("Given the cap is reached, When a new prompt or an answered question arrives, Then the count resets", async () => {
    await decide(ev({ event: "prompt", prompt: "go" }))
    await fill(8)
    expect((await general()).outcome).toBe("deny")

    await decide(ev({ event: "prompt", prompt: "again" }))
    await fill(8)
    expect((await general()).outcome).toBe("deny")

    append(db, { session_id: S, turn: 2, event: "question.answered" })
    expect((await general()).outcome).toBe("allow")
  })
})
