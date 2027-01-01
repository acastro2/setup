import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fromClaude } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { ulid } from "../src/ledger/ulid.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import { query } from "../src/mcp/query.ts"
import { objectiveLine } from "../src/policies/objective.ts"
import { SENDBACK_CAP } from "../src/policies/stop.ts"
import type { HarnessEvent } from "../src/types.ts"

const WRAPUP_NUDGE_MSG =
  "[stop-finish] You finished real work. Call wrap_up with a summary, what shipped (with links), the proof, and anything open, then start your final reply with its overview (first line: 🏁 WRAPPED UP)."

let dir: string
let db: Database
const spawnedPids: number[] = []

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-wrap-up-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_OPENCODE_DB = join(dir, "missing-opencode.db")
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_DISABLE = "stop-links" // this file tests stop-finish and wrap_up; stop-links has its own probe
  closeCore()
  db = openLedger()
})

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_JEV_MCP
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent> & { agentId?: string }): HarnessEvent =>
  ({
    v: 1,
    event: "stop",
    tool: "opencode",
    session: "s_root",
    parentSession: null,
    cwd: "/tmp/opencode",
    time: Date.now(),
    ...over,
  }) as HarnessEvent

async function callWrapUp(session: string, args: Record<string, unknown>): Promise<{ ok: boolean; overview?: string; message?: string }> {
  const tool = TOOLS.find((t) => t.name === "wrap_up")
  expect(tool).toBeDefined()
  return (await tool!.run(args, { db, session })) as { ok: boolean; overview?: string; message?: string }
}

const baseArgs = () => ({
  summary: "Shipped wrap_up tool and stop-finish wrap-up nudge",
  shipped: [
    { what: "wrap_up MCP tool", link: "https://github.com/org/repo/pull/42" },
    { what: "Local commit on feat-wrap-up", no_link_reason: "local commit only, not pushed" },
  ],
  no_docs_reason: "test fixture",
  proof: "bun test tests/wrap-up.test.ts -> all pass",
  open: [] as { what: string; owner: string }[],
  later: [] as string[],
})

test("refuses wrap_up for a worker/child session and for an in-flight Claude agent_id", async () => {
  await decide(ev({ event: "prompt", session: "s_root", prompt: "start" }))
  upsertSession(db, { id: "s_child", tool: "opencode", parent_session_id: "s_root" })

  const childRes = await callWrapUp("s_child", baseArgs())
  expect(childRes.ok).toBe(false)
  expect(childRes.message).toMatch(/root session/i)

  // Worker listed only in workers table is also refused.
  upsertSession(db, { id: "s_worker_row", tool: "opencode" })
  db.query("insert into workers(id, parent_session_id, worker_session_id) values(?, ?, ?)").run(ulid(), "s_root", "s_worker_row")
  const workerRes = await callWrapUp("s_worker_row", baseArgs())
  expect(workerRes.ok).toBe(false)
  expect(workerRes.message).toMatch(/root session/i)

  // Claude subagent shares parent's session_id and carries agent_id on tool.before.
  await decide(
    ev({
      tool: "claude",
      event: "tool.before",
      session: "s_root",
      toolName: "mcp:harness:wrap_up",
      input: { session: "s_root" },
      agentId: "agent-sub-7",
    }),
  )
  const claudeSubRes = await callWrapUp("s_root", baseArgs())
  expect(claudeSubRes.ok).toBe(false)
  expect(claudeSubRes.message).toContain("agent-sub-7")

  const rows = db.query("select 1 from journal where event = 'session.wrapup'").all()
  expect(rows).toHaveLength(0)
})

test("refuses wrap_up while live worker or unkept process exists, allows kept process and appends it to open", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "go", time: now }))

  // Live worker row blocks wrap_up and is named in the refusal.
  upsertSession(db, { id: "w_live_1", tool: "opencode", parent_session_id: "s_root" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(now),
    "s_root",
    "w_live_1",
    now,
    "tool.before",
  )

  const liveWorkerRes = await callWrapUp("s_root", baseArgs())
  expect(liveWorkerRes.ok).toBe(false)
  expect(liveWorkerRes.message).toContain("w_live_1")

  // Stop the worker, but start a real unkept process -> still refused and names PID.
  db.query("update workers set last_active_event = 'stop' where worker_session_id = ?").run("w_live_1")
  const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  spawnedPids.push(proc.pid)
  db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, ?, 0, ?)").run(
    "s_root",
    proc.pid,
    "bun run dev",
    4321,
    now,
  )

  const unkeptRes = await callWrapUp("s_root", baseArgs())
  expect(unkeptRes.ok).toBe(false)
  expect(unkeptRes.message).toContain(String(proc.pid))
  expect(unkeptRes.message).toContain("bun run dev")

  // Mark the process kept (keep = 1) -> wrap_up succeeds and appends it to open.
  db.query("update processes set keep = 1 where session_id = ? and pid = ?").run("s_root", proc.pid)
  const okRes = await callWrapUp("s_root", baseArgs())
  expect(okRes.ok).toBe(true)
  expect(okRes.overview).toContain(`kept process bun run dev (PID ${proc.pid}, port 4321)`)

  const row = db.query("select data_json from journal where session_id = ? and event = 'session.wrapup'").get("s_root") as {
    data_json: string
  }
  const data = JSON.parse(row.data_json)
  expect(data.open).toEqual([{ what: `kept process bun run dev (PID ${proc.pid}, port 4321)`, owner: "Alex" }])
})

test("validates wrap_up inputs (summary length <= 300, shipped needs link or no_link_reason)", async () => {
  await decide(ev({ event: "prompt", session: "s_root", prompt: "go" }))

  const tooLong = await callWrapUp("s_root", { ...baseArgs(), summary: "x".repeat(301) })
  expect(tooLong.ok).toBe(false)
  expect(tooLong.message).toMatch(/300/)

  const missingLink = await callWrapUp("s_root", { ...baseArgs(), shipped: [{ what: "mystery change" }] })
  expect(missingLink.ok).toBe(false)
  expect(missingLink.message).toMatch(/link|no_link_reason/i)
})

test("success closes session workstreams, journals session.wrapup, and returns Markdown overview with links", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "ship feature", time: now }))
  upsertSession(db, { id: "s_other", tool: "opencode" })

  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_1",
    "s_root",
    null,
    "Wrap up",
    "Ship wrap_up",
    now,
  )
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'blocked', ?)").run(
    "ws_2",
    "s_root",
    null,
    "Followup",
    "Second stream",
    now + 1,
  )
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_other",
    "s_other",
    null,
    "Other",
    "Not mine",
    now,
  )

  const summary = "Shipped wrap_up tool\nand stop-finish wrap-up nudge"
  const proof = "bun test tests/wrap-up.test.ts\r\n->\rall pass"
  const res = await callWrapUp("s_root", { ...baseArgs(), summary, proof })
  expect(res.ok).toBe(true)
  expect(res.overview!.split("\n")[0]).toBe("🏁 WRAPPED UP: Shipped wrap_up tool and stop-finish wrap-up nudge")
  expect(res.overview).toContain("https://github.com/org/repo/pull/42")
  expect(res.overview).toContain("local commit only, not pushed")
  expect(res.overview!.split("\n")[1]).toBe("Proof: bun test tests/wrap-up.test.ts -> all pass")
  expect(res.overview!.split("\n").length).toBeLessThanOrEqual(6)
  expect(res.overview).not.toContain("###")
  expect(res.overview).not.toContain("Open:")
  expect(res.overview).not.toContain("Later:")

  const states = Object.fromEntries(
    (db.query("select id, state from workstreams").all() as { id: string; state: string }[]).map((r) => [r.id, r.state]),
  )
  expect(states).toEqual({ ws_1: "done", ws_2: "done", ws_other: "active" })

  const row = db
    .query("select turn, data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { turn: number; data_json: string }
  expect(row.turn).toBe(1)
  const data = JSON.parse(row.data_json)
  expect(data.turn).toBe(1)
  expect(data.summary).toBe(summary)
  expect(data.shipped).toHaveLength(2)
  expect(data.proof).toBe(proof)
  expect(data.open).toEqual([])
  expect(data.later).toEqual([])
  expect(data.workstreams_closed.sort()).toEqual(["ws_1", "ws_2"])
})

test("after wrap_up, wait_own/announced stops are allowed, focus/stale/objective nudges are suppressed in same turn, stop-proof stays on, and next prompt restores nudges", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "turn 1", time: now }))
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_1",
    "s_root",
    null,
    "Task",
    "Ship wrap_up",
    now,
  )

  for (let i = 1; i <= 39; i++) {
    await decide(ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + i }))
  }

  const wrapped = await callWrapUp("s_root", baseArgs())
  expect(wrapped.ok).toBe(true)

  // Even if an active workstream or stale worker row appears during the wrapped turn, nudges stay silenced.
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_after",
    "s_root",
    null,
    "Extra",
    "Should stay hidden until next prompt",
    now + 50,
  )
  expect(objectiveLine(db, "s_root")).toBeNull()

  const staleBorn = now - 35 * 60_000
  upsertSession(db, { id: "w_stale", tool: "opencode", parent_session_id: "s_root" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(staleBorn),
    "s_root",
    "w_stale",
    staleBorn,
    "tool.before",
  )

  // 40th tool.after in turn 1: both focus nudge and stale-worker injection are suppressed.
  const t40 = await decide(
    ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + 60 }),
  )
  expect(t40.context).toBeUndefined()
  expect(db.query("select 1 from journal where session_id = ? and turn = 1 and event in ('focus.nudge', 'worker.stale')").all("s_root")).toHaveLength(0)

  // Stops with announced or wait_own replies are allowed once wrapped this turn.
  const sAnnounced = await decide(ev({ event: "stop", session: "s_root", reply: "Next I'll check the logs.", time: now + 70 }))
  expect(sAnnounced.outcome).toBe("allow")

  const sWaitOwn = await decide(ev({ event: "stop", session: "s_root", reply: "The worker is still running the checks.", time: now + 80 }))
  expect(sWaitOwn.outcome).toBe("allow")

  // Hard guard: stop-proof still denies an unverified code edit + done claim.
  await decide(ev({ event: "tool.after", session: "s_root", toolName: "edit", input: { path: "/tmp/opencode/app.ts" }, time: now + 85 }))
  const sProof = await decide(ev({ event: "stop", session: "s_root", reply: "Done, fixed app.ts.", time: now + 90 }))
  expect(sProof.outcome).toBe("deny")
  expect(sProof.ruleId).toBe("stop-proof")

  // New prompt from Alex bumps the turn -> root focus nudge fires again on the 40th tool of turn 2.
  await decide(ev({ event: "prompt", session: "s_root", prompt: "turn 2", time: now + 1000 }))
  expect(objectiveLine(db, "s_root")).toBe("Workstream objective: Should stay hidden until next prompt")

  let nudged = false
  for (let i = 1; i <= 40; i++) {
    const d = await decide(
      ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + 1000 + i }),
    )
    if (i === 40) {
      expect(d.context).toContain("40 tools this turn")
      nudged = true
    }
  }
  expect(nudged).toBe(true)
})

test("Given real work and no wrap_up, When the root keeps finishing past the cap, Then it is still sent back with new guidance; chat-only is allowed", async () => {
  const now = Date.now()
  const pastCap = async (session: string, reply: string) => {
    for (let i = 0; i < SENDBACK_CAP + 2; i++) {
      const d = await decide(ev({ event: "stop", session, reply, time: now + 20 + i }))
      expect(d.outcome).toBe("deny")
      expect(d.ruleId).toBe("stop-finish")
      if (i === 0) {
        expect(d.message).toBe(WRAPUP_NUDGE_MSG)
        continue
      }
      // A repeated miss changes the approach: it is not the first reminder again, and it asks for the missing proof.
      expect(d.message).not.toBe(WRAPUP_NUDGE_MSG)
      expect(d.message).toContain("wrap_up")
      expect(d.message).toMatch(/proof/i)
    }
  }

  // A reply that only announces the next step, after a commit: its first guidance may differ, the cap must not apply.
  await decide(ev({ event: "prompt", session: "s_announced", prompt: "ship it", time: now }))
  await decide(ev({ event: "tool.after", session: "s_announced", toolName: "shell", input: { command: "git commit -am fix" }, time: now + 10 }))
  let firstAnnounced: string | undefined
  for (let i = 0; i <= SENDBACK_CAP; i++) {
    const d = await decide(
      ev({ event: "stop", session: "s_announced", reply: "Next I will run the deploy.", stopActive: i > 0, time: now + 20 + i }),
    )
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
    if (i === 0) firstAnnounced = d.message
    else expect(d.message).not.toBe(firstAnnounced)
  }

  // 1. Shell push real work
  await decide(ev({ event: "prompt", session: "s_shell", prompt: "push the fix", time: now }))
  await decide(
    ev({
      event: "tool.after",
      session: "s_shell",
      toolName: "shell",
      input: { command: "git push origin feat-wrap-up" },
      time: now + 10,
    }),
  )
  await pastCap("s_shell", "Pushed the fix to feat-wrap-up.")

  // 2. Worker spawned this turn
  await decide(ev({ event: "prompt", session: "s_worker_parent", prompt: "delegate", time: now }))
  db.query("insert into workers(id, parent_session_id) values(?, ?)").run(ulid(now + 5), "s_worker_parent")
  await pastCap("s_worker_parent", "All set.")

  // 3. Bundle recorded this turn
  await decide(ev({ event: "prompt", session: "s_bundle", prompt: "verify", time: now }))
  append(db, { session_id: "s_bundle", event: "bundle", outcome: "green", data: { bundleId: ulid(now + 5), verdict: "green" }, time: now + 5 })
  await pastCap("s_bundle", "Verified green.")

  // 4. approve_command tool.after this turn
  await decide(ev({ event: "prompt", session: "s_approve", prompt: "merge", time: now }))
  await decide(
    ev({
      event: "tool.after",
      session: "s_approve",
      toolName: "mcp:harness:approve_command",
      input: { command: "gh pr merge 10 -R a/b --squash" },
      time: now + 10,
    }),
  )
  await pastCap("s_approve", "PR #10 merged.")

  // 5. Chat-only turn (no real work): done-stop allowed immediately
  await decide(ev({ event: "prompt", session: "s_chat", prompt: "what does wrap_up do?", time: now }))
  await decide(ev({ event: "tool.after", session: "s_chat", toolName: "read", input: { path: "/tmp/opencode/README.md" }, time: now + 5 }))
  const chatStop = await decide(ev({ event: "stop", session: "s_chat", reply: "It closes workstreams and silences nudges.", time: now + 10 }))
  expect(chatStop.outcome).toBe("allow")
})

// A root turn with real work (a commit: no URL or proof-bundle rule applies to it).
async function committed(session: string): Promise<number> {
  const now = Date.now()
  await decide(ev({ event: "prompt", session, prompt: "fix it", time: now }))
  await decide(ev({ event: "tool.after", session, toolName: "shell", input: { command: "git commit -am fix" }, time: now + 1 }))
  return now
}

test.each([
  ["the docs are missing", () => {}, { ...baseArgs(), no_docs_reason: undefined }, /\bdocs?\b/i],
  [
    "no verifier ran after a green worker verdict",
    () => append(db, { session_id: "s_root", event: "worker.verified", outcome: "green", data: { workerId: "w1", verdict: "green" } }),
    baseArgs(),
    /verifier/i,
  ],
])("Given wrap_up was refused because %s, When the root finishes again, Then the reminder names that failure", async (_, arrange, args, failure) => {
  const now = await committed("s_root")
  const stop = (at: number) => decide(ev({ event: "stop", reply: "All done.", time: now + at }))
  expect((await stop(10)).message).toBe(WRAPUP_NUDGE_MSG)
  arrange()
  expect((await callWrapUp("s_root", args)).ok).toBe(false)

  const again = await stop(20)
  expect(again.outcome).toBe("deny")
  expect(again.ruleId).toBe("stop-finish")
  expect(again.message).toMatch(failure)
})

test("Given real work, When the root ends with an empty reply, Then it is sent to wrap_up past the cap; a chat-only empty reply is allowed", async () => {
  const now = await committed("s_root")
  for (let i = 0; i <= SENDBACK_CAP; i++) {
    const d = await decide(ev({ event: "stop", reply: "", time: now + 10 + i }))
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
    expect(d.message).toContain("wrap_up")
  }
  await decide(ev({ event: "prompt", session: "s_chat", prompt: "hello", time: now }))
  expect((await decide(ev({ event: "stop", session: "s_chat", reply: "", time: now + 10 }))).outcome).toBe("allow")
})

test("Given an unproven done claim, When the root keeps finishing, Then only the wrap-up reminder repeats past the cap", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "fix it", time: now }))
  await decide(ev({ event: "tool.after", toolName: "edit", input: { path: "/tmp/opencode/app.ts" }, time: now + 1 }))
  const stop = (at: number) => decide(ev({ event: "stop", reply: "Done, fixed app.ts.", time: now + at }))
  expect((await stop(10)).message).toContain("[stop-proof]")

  for (let i = 1; i <= SENDBACK_CAP; i++) {
    const d = await stop(10 + i)
    expect(d.outcome).toBe("deny")
    expect(d.message).not.toContain("[stop-proof]")
  }
})

test.each([
  [
    "asks Alex a question",
    async (now: number) => {
      await decide(ev({ event: "tool.before", toolName: "question", input: { questions: [] }, time: now + 100 }))
    },
  ],
  [
    "waits on a live background worker",
    async (now: number) => {
      upsertSession(db, { id: "w_live", tool: "opencode", parent_session_id: "s_root" })
      db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
        ulid(now),
        "s_root",
        "w_live",
        now + 100,
        "tool.before",
      )
    },
  ],
  [
    "has wrapped up",
    async () => {
      expect((await callWrapUp("s_root", baseArgs())).ok).toBe(true)
    },
  ],
])("Given reminders past the cap, When the root %s, Then the stop is allowed", async (_, exception) => {
  const now = await committed("s_root")
  const stop = (at: number) => decide(ev({ event: "stop", reply: "All done.", time: now + at }))
  for (let i = 0; i <= SENDBACK_CAP; i++) expect((await stop(10 + i)).outcome).toBe("deny")

  await exception(now)
  expect((await stop(200)).outcome).toBe("allow")
})

// One background subagent from spawn to finish, as OpenCode drives it: the harness records the worker row itself.
// Every agent gets the same prompt, so only the recorded agent name can tell them apart.
async function finishedWorker(parent: string, agent: string, time: number): Promise<void> {
  const child = `ses_${agent}_${parent}`
  const spawn = {
    session: parent,
    toolName: "subagent",
    input: { agent, model: "cursor/gemini-helium#High", prompt: "Read-only research: find where the stop nudge is decided." },
  }
  expect((await decide(ev({ ...spawn, event: "tool.before", time }))).outcome).toBe("allow")
  await decide(ev({ ...spawn, event: "tool.after", output: `Started in the background.\nsessionID: ${child}`, time: time + 1 }))
  const own = { session: child, parentSession: parent, agentType: agent }
  await decide(ev({ ...own, event: "tool.after", toolName: "read", input: { path: "/tmp/opencode/README.md" }, time: time + 2 }))
  await decide(ev({ ...own, event: "stop", reply: "Findings: the nudge is decided in stop.ts.", time: time + 3 }))
}

// No done-claim word in the reply: stop-proof stays quiet, so only stop-finish can answer.
const RESEARCH_REPLY = "The research is finished: the nudge is decided in stop.ts."

test("Given a turn whose only work is a finished scout, When the root reports the findings, Then no wrap-up nudge", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_research", prompt: "where is the nudge decided", time: now }))
  await finishedWorker("s_research", "scout", now + 10)

  const stop = await decide(ev({ event: "stop", session: "s_research", reply: RESEARCH_REPLY, time: now + 20 }))
  expect(stop.message).toBeUndefined()
  expect(stop.outcome).toBe("allow")
})

// Claude Code runs a foreground subagent inside the parent's session and names it only by agent_id and agent_type.
test.each(["Explore", "verifier"])(
  "Given a turn whose only work is a finished Claude %s subagent, When it and the root finish, Then no wrap-up nudge",
  async (role) => {
    const claude = (name: "prompt" | "tool.before" | "tool.after" | "stop", data: object) =>
      decide(fromClaude(name, { session_id: "s_claude", cwd: "/tmp/opencode", ...data }))
    await claude("prompt", { prompt: "where is the nudge decided" })
    const spawn = {
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      tool_input: { subagent_type: role, model: "haiku", prompt: "Read-only: find where the stop nudge is decided." },
    }
    expect((await claude("tool.before", spawn)).outcome).not.toBe("deny")
    const child = { agent_id: "a1", agent_type: role }
    await claude("tool.after", { ...child, tool_name: "Read", tool_input: { file_path: "/tmp/opencode/README.md" } })
    const childStop = await claude("stop", { ...child, last_assistant_message: RESEARCH_REPLY })
    await claude("tool.after", { ...spawn, tool_response: { status: "completed", agentId: "a1" } })
    const rootStop = await claude("stop", { last_assistant_message: RESEARCH_REPLY })

    expect([childStop.outcome, rootStop.outcome]).toEqual(["allow", "allow"])
  },
)

test.each([
  ["a general worker", (s: string, time: number) => finishedWorker(s, "general", time)],
  ["a worker of an unknown agent", (s: string, time: number) => finishedWorker(s, "release-bot", time)],
  [
    "a push",
    async (s: string, time: number) => {
      await decide(ev({ event: "tool.after", session: s, toolName: "shell", input: { command: "git push origin feat" }, time }))
    },
  ],
  [
    "a root edit",
    async (s: string, time: number) => {
      await decide(ev({ event: "tool.after", session: s, toolName: "edit", input: { path: "/tmp/opencode/app.ts" }, time }))
    },
  ],
  [
    "a git commit",
    async (s: string, time: number) => {
      await decide(ev({ event: "tool.after", session: s, toolName: "shell", input: { command: "git commit -am fix" }, time }))
    },
  ],
])("Given a finished scout and %s, When the root reports done, Then the wrap-up nudge stays", async (_, work) => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_mixed", prompt: "research then finish it", time: now }))
  await finishedWorker("s_mixed", "scout", now + 10)
  await work("s_mixed", now + 20)

  const stop = await decide(ev({ event: "stop", session: "s_mixed", reply: RESEARCH_REPLY, time: now + 30 }))
  expect(stop.message).toBe(WRAPUP_NUDGE_MSG)
  expect(stop.ruleId).toBe("stop-finish")
})

test("refuses wrap_up when Jev outcome <= 0.2 without writing or closing workstreams, and allows when outcome is high", async () => {
  const fakeJevPath = join(dir, "fake-jev.ts")
  const outcomeFile = join(dir, "outcome.txt")
  writeFileSync(
    fakeJevPath,
    `#!${process.execPath}
const fs = require("node:fs")
const rl = require("node:readline").createInterface({ input: process.stdin })
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
rl.on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: { outcome: { noul: Number(fs.readFileSync(${JSON.stringify(outcomeFile)}, "utf8")) } } }) }] })
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE

  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "give Dan access to Meter", time: now }))
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_meter",
    "s_root",
    null,
    "Meter access",
    "Give Dan access to Meter",
    now,
  )

  const meterArgs = {
    summary: "No change was needed",
    shipped: [{ what: "Checked Dan's Meter access", no_link_reason: "no change was needed" }],
    no_docs_reason: "no change was needed",
    proof: "The prod Cognito pool has the user ... ECS services run 1/1 ... URL returns 302 ... api/main.py:216 gives the reader role to any Hub user.",
    open: [],
    later: [],
  }

  writeFileSync(outcomeFile, "0.05")
  const refused = await callWrapUp("s_root", meterArgs)
  expect(refused.ok).toBe(false)
  expect(refused.message).toContain("wrap up means the change is live in production")

  expect(db.query("select 1 from journal where session_id = ? and event = 'session.wrapup'").all("s_root")).toHaveLength(0)
  const refusedRow = db
    .query("select data_json from journal where session_id = ? and event = 'wrapup.refused'")
    .get("s_root") as { data_json: string } | null
  expect(refusedRow).not.toBeNull()
  expect(JSON.parse(refusedRow!.data_json)).toEqual({ p: 0.05, source: "jev" })
  const wsBefore = db.query("select state from workstreams where id = 'ws_meter'").get() as { state: string }
  expect(wsBefore.state).toBe("active")

  writeFileSync(outcomeFile, "0.95")
  const allowed = await callWrapUp("s_root", meterArgs)
  expect(allowed.ok).toBe(true)

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  expect(JSON.parse(row.data_json).outcome_p).toBe(0.95)
  const wsAfter = db.query("select state from workstreams where id = 'ws_meter'").get() as { state: string }
  expect(wsAfter.state).toBe("done")
})

function gitRun(cwd: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
  })
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  }
  return r.stdout.toString().trim()
}

function makeTempRepo(root: string): { origin: string; work: string } {
  const origin = join(root, "origin.git")
  const work = join(root, "work")
  mkdirSync(origin, { recursive: true })
  gitRun(origin, ["init", "--bare", "-q", "-b", "main"])
  gitRun(root, ["clone", "-q", origin, work])
  gitRun(work, ["config", "user.email", "test@example.com"])
  gitRun(work, ["config", "user.name", "Test User"])
  return { origin, work }
}

function setupFakeJev(root: string): string {
  const fakeJevPath = join(root, "fake-jev-docs.ts")
  const answersFile = join(root, "jev-answers.json")
  writeFileSync(
    fakeJevPath,
    `#!${process.execPath}
const fs = require("node:fs")
const rl = require("node:readline").createInterface({ input: process.stdin })
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
rl.on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") {
    const answers = JSON.parse(fs.readFileSync(${JSON.stringify(answersFile)}, "utf8"))
    send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers }) }] })
  }
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE
  return answersFile
}

test("docs gate refuses missing docs, uncommitted, committed-not-pushed, and old docs; passes pushed doc under Jev fallback", async () => {
  const now = Date.now()
  const oldSec = Math.floor(now / 1000) - 3600
  const { work } = makeTempRepo(dir)

  // Old doc committed and pushed before the session started.
  mkdirSync(join(work, "docs"), { recursive: true })
  writeFileSync(join(work, "docs/old.md"), "# Old\nPre-session doc.\n")
  gitRun(work, ["add", "docs/old.md"])
  gitRun(work, ["commit", "-q", "-m", "old doc"], {
    GIT_AUTHOR_DATE: `@${oldSec} +0000`,
    GIT_COMMITTER_DATE: `@${oldSec} +0000`,
  })
  gitRun(work, ["push", "-q", "-u", "origin", "main"])

  await decide(ev({ event: "prompt", session: "s_root", cwd: work, prompt: "ship feature and docs", time: now }))

  const coreArgs = {
    summary: "Shipped wrap_up docs gate",
    shipped: [{ what: "wrap_up docs gate", link: "https://github.com/org/repo/pull/99" }],
    proof: "bun test tests/wrap-up.test.ts -> passed",
  }

  // 1. No docs and no no_docs_reason -> refused.
  const noDocs = await callWrapUp("s_root", coreArgs)
  expect(noDocs.ok).toBe(false)
  expect(noDocs.message).toBe(
    "Docs are part of done. List the docs you wrote and pushed (docs: [{repo, path}]), or give no_docs_reason.",
  )

  // 2. Doc committed & pushed before session -> refused as not changed in this session.
  const oldDoc = await callWrapUp("s_root", { ...coreArgs, docs: [{ repo: work, path: "docs/old.md" }] })
  expect(oldDoc.ok).toBe(false)
  expect(oldDoc.message).toContain("docs/old.md")
  expect(oldDoc.message).toContain("not changed in this session")

  // 3. Uncommitted doc -> refused as not committed.
  writeFileSync(join(work, "docs/guide.md"), "# Guide\nNew behavior and commands.\n")
  const uncommitted = await callWrapUp("s_root", { ...coreArgs, docs: [{ repo: work, path: "docs/guide.md" }] })
  expect(uncommitted.ok).toBe(false)
  expect(uncommitted.message).toContain("docs/guide.md")
  expect(uncommitted.message).toContain("not committed")

  // 4. Committed locally but not pushed -> refused as not pushed.
  gitRun(work, ["add", "docs/guide.md"])
  gitRun(work, ["commit", "-q", "-m", "add guide"])
  const notPushed = await callWrapUp("s_root", { ...coreArgs, docs: [{ repo: work, path: "docs/guide.md" }] })
  expect(notPushed.ok).toBe(false)
  expect(notPushed.message).toContain("docs/guide.md")
  expect(notPushed.message).toContain("not pushed")

  // 5. Pushed to origin under HARNESS_JUDGE=fallback -> passes without Jev refusal and notes Jev unavailable.
  gitRun(work, ["push", "-q", "origin", "main"])
  const fallbackOk = await callWrapUp("s_root", { ...coreArgs, docs: [{ repo: work, path: "docs/guide.md" }] })
  expect(fallbackOk.ok).toBe(true)
  expect(fallbackOk.overview).not.toContain("### Docs")
  expect(fallbackOk.overview).not.toContain("docs/guide.md")
  expect(fallbackOk.overview).not.toContain("Docs: Jev unavailable, not scored")

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  const data = JSON.parse(row.data_json)
  expect(data.docs).toHaveLength(1)
  expect(data.docs[0].path).toBe("docs/guide.md")
  expect(data.scores).toBeNull()
  expect(data.no_docs_reason).toBeNull()
})

test("docs gate refuses when fake Jev returns agents 0.1 and passes when scores are 0.9", async () => {
  const answersFile = setupFakeJev(dir)
  const now = Date.now()
  const { work } = makeTempRepo(dir)

  await decide(ev({ event: "prompt", session: "s_root", cwd: work, prompt: "ship feature and docs", time: now }))

  mkdirSync(join(work, "docs"), { recursive: true })
  writeFileSync(join(work, "docs/guide.md"), "# Guide\nWhat changed, why, paths, commands.\n")
  gitRun(work, ["add", "docs/guide.md"])
  gitRun(work, ["commit", "-q", "-m", "add guide"])
  gitRun(work, ["push", "-q", "-u", "origin", "main"])
  const sha = gitRun(work, ["rev-parse", "HEAD"])

  const args = {
    summary: "Shipped wrap_up docs gate",
    shipped: [{ what: "wrap_up docs gate", link: "https://github.com/org/repo/pull/99" }],
    docs: [{ repo: work, path: "docs/guide.md" }],
    proof: "bun test tests/wrap-up.test.ts -> passed",
  }

  writeFileSync(
    answersFile,
    JSON.stringify({
      outcome: { noul: 0.9 },
      people: { noul: 0.9 },
      agents: { noul: 0.1 },
      covers: { noul: 0.9 },
    }),
  )
  const refused = await callWrapUp("s_root", args)
  expect(refused.ok).toBe(false)
  const whyLine = refused.message!.split("\n").find((l) => l.startsWith("Why:"))
  expect(whyLine).toBeDefined()
  expect(whyLine).toContain("people 0.90, agents 0.10, covers 0.90")
  expect(whyLine).toContain("agents")
  expect(db.query("select 1 from journal where session_id = ? and event = 'session.wrapup'").all("s_root")).toHaveLength(0)

  writeFileSync(
    answersFile,
    JSON.stringify({
      outcome: { noul: 0.9 },
      people: { noul: 0.9 },
      agents: { noul: 0.9 },
      covers: { noul: 0.9 },
    }),
  )
  const passed = await callWrapUp("s_root", args)
  expect(passed.ok).toBe(true)
  expect(passed.overview).not.toContain("### Docs")
  expect(passed.overview).not.toContain("docs/guide.md")
  expect(passed.overview).not.toContain("Scores:")

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  const data = JSON.parse(row.data_json)
  expect(data.docs).toEqual([{ repo: work, path: "docs/guide.md", sha }])
  expect(data.scores).toEqual({ people: 0.9, agents: 0.9, covers: 0.9 })
  expect(data.no_docs_reason).toBeNull()
})

test("no_docs_reason is refused at 0.1 and accepted at 0.9", async () => {
  const answersFile = setupFakeJev(dir)
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "typo fix", time: now }))

  const args = {
    summary: "Fixed comment typo",
    shipped: [{ what: "Fixed typo in comment", link: "https://github.com/org/repo/pull/100" }],
    no_docs_reason: "internal comment typo only; no behavior, rule, interface, command, or process change",
    proof: "bun test -> passed",
  }

  writeFileSync(answersFile, JSON.stringify({ outcome: { noul: 0.9 }, no_docs: { noul: 0.1 } }))
  const refused = await callWrapUp("s_root", args)
  expect(refused.ok).toBe(false)
  expect(refused.message).toContain("Why: no_docs 0.10")
  expect(db.query("select 1 from journal where session_id = ? and event = 'session.wrapup'").all("s_root")).toHaveLength(0)

  writeFileSync(answersFile, JSON.stringify({ outcome: { noul: 0.9 }, no_docs: { noul: 0.9 } }))
  const passed = await callWrapUp("s_root", args)
  expect(passed.ok).toBe(true)
  expect(passed.overview).not.toContain("### Docs")
  expect(passed.overview).not.toContain("no_docs 0.90")

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  const data = JSON.parse(row.data_json)
  expect(data.docs).toEqual([])
  expect(data.scores).toEqual({ no_docs: 0.9 })
  expect(data.no_docs_reason).toBe(args.no_docs_reason)
})

function makeOpenCodeDb(path: string): Database {
  const odb = new Database(path)
  odb.exec(`
    create table session_v2 (
      id text primary key,
      parent_id text,
      cost real default 0 not null,
      model text,
      tokens_input integer default 0 not null,
      tokens_output integer default 0 not null,
      tokens_cache_read integer default 0 not null,
      tokens_cache_write integer default 0 not null
    );
  `)
  return odb
}

test("keeps session costs and estimates in the shipped query, not in the terminal overview", async () => {
  const odbPath = join(dir, "opencode.db")
  const odb = makeOpenCodeDb(odbPath)
  odb
    .query(
      "insert into session_v2(id, parent_id, cost, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write) values(?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("s_root", null, 4.25, JSON.stringify({ id: "gemini-4-neon", providerID: "cursor", variant: "Medium" }), 1000, 500, 0, 0)
  odb
    .query(
      "insert into session_v2(id, parent_id, cost, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write) values(?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("w_1", "s_root", 1.5, JSON.stringify({ id: "gemini-4-hydrogen", providerID: "cursor", variant: "High" }), 500, 200, 0, 0)
  odb
    .query(
      "insert into session_v2(id, parent_id, cost, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write) values(?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("w_2", "w_1", 0, JSON.stringify({ id: "opus", providerID: "claude-agent", variant: "medium" }), 100_000, 20_000, 0, 0)
  odb
    .query(
      "insert into session_v2(id, parent_id, cost, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write) values(?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("s_other", null, 99.99, JSON.stringify({ id: "gemini-4-neon", providerID: "cursor", variant: "Medium" }), 1000, 500, 0, 0)
  odb.close()

  process.env.HARNESS_OPENCODE_DB = odbPath
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "ship cost", time: now }))

  const res = await callWrapUp("s_root", baseArgs())
  expect(res.ok).toBe(true)
  expect(res.overview).not.toContain("### Cost")
  expect(res.overview).not.toContain("$4.25 driver")
  expect(res.overview).not.toContain("across 2 workers")
  expect(res.overview).not.toContain("estimated Claude")

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  const data = JSON.parse(row.data_json)
  expect(data.cost).toBeDefined()
  expect(data.cost.driver_usd).toBe(4.25)
  expect(data.cost.worker_count).toBe(2)
  expect(data.cost.estimated_claude_usd).toBeGreaterThan(0)
  expect(data.cost.workers_usd).toBe(Math.round((1.5 + data.cost.estimated_claude_usd) * 10_000) / 10_000)
  expect(data.cost.total_usd).toBe(Math.round((4.25 + data.cost.workers_usd) * 10_000) / 10_000)
  expect(data.cost.delta_usd).toBeUndefined()
  expect(data.cost.source).toBe("opencode.db")

  const shipped = query(db, { report: "shipped" }, now + 1000) as { rows: { session: string; cost?: unknown }[] }
  expect(shipped.rows[0]?.session).toBe("s_root")
  expect(shipped.rows[0]?.cost).toEqual(data.cost)
})

test("computes delta_usd on subsequent wrap_up in same session and omits Cost when opencode.db is missing", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_missing", prompt: "no db", time: now }))
  const noDbRes = await callWrapUp("s_missing", baseArgs())
  expect(noDbRes.ok).toBe(true)
  expect(noDbRes.overview).not.toContain("### Cost")
  const noDbRow = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_missing") as { data_json: string }
  expect(JSON.parse(noDbRow.data_json).cost).toBeUndefined()

  const odbPath = join(dir, "opencode-delta.db")
  const odb = makeOpenCodeDb(odbPath)
  odb
    .query("insert into session_v2(id, parent_id, cost, model) values(?, ?, ?, ?)")
    .run("s_delta", null, 3.0, JSON.stringify({ id: "gemini-4-neon", providerID: "cursor" }))
  odb.close()

  process.env.HARNESS_OPENCODE_DB = odbPath
  await decide(ev({ event: "prompt", session: "s_delta", prompt: "turn 1", time: now + 10 }))
  const first = await callWrapUp("s_delta", baseArgs())
  expect(first.ok).toBe(true)
  expect(first.overview).not.toContain("$3.00")
  expect(first.overview).not.toContain("since last wrap-up")

  const odb2 = new Database(odbPath)
  odb2.query("update session_v2 set cost = 5.4 where id = 's_delta'").run()
  odb2
    .query("insert into session_v2(id, parent_id, cost, model) values(?, ?, ?, ?)")
    .run("w_d1", "s_delta", 0.6, JSON.stringify({ id: "gemini-4-hydrogen", providerID: "cursor" }))
  odb2.close()

  await decide(ev({ event: "prompt", session: "s_delta", prompt: "turn 2", time: now + 100 }))
  const second = await callWrapUp("s_delta", baseArgs())
  expect(second.ok).toBe(true)
  expect(second.overview).not.toContain("since last wrap-up")

  const rows = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup' order by seq asc")
    .all("s_delta") as { data_json: string }[]
  expect(rows).toHaveLength(2)
  expect(JSON.parse(rows[0]!.data_json).cost.delta_usd).toBeUndefined()
  expect(JSON.parse(rows[1]!.data_json).cost.total_usd).toBe(6)
  expect(JSON.parse(rows[1]!.data_json).cost.delta_usd).toBe(3)
})
