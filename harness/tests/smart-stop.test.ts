import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { ulid } from "../src/ledger/ulid.ts"
import { classifyFinishFallback, SENDBACK_CAP } from "../src/policies/stop.ts"
import type { HarnessEvent } from "../src/types.ts"

const ANNOUNCED_MSG = "You said what you will do next but stopped. Do it now, in this turn."
const WAIT_OWN_MSG =
  "Drive, don't wait. You stopped to wait on your own running work. Do not block on it: do other work now, check it later with one short read (never a watch or a sleep over 60 s), or prove it a faster way."
const ASK_GO_MSG =
  "You asked Alex to say go. If the step is a gh write or a harness apply, call approve_command or harness_apply now: it asks him itself. Otherwise do it."
const SELF_DO_MSG =
  "You are waiting on Alex for something you may be able to do yourself. Check: if you can run it, read it, or send it through approve_command / harness_apply, do that now. Hand it to Alex only if it truly needs him (a sign-in, a review, or his decision), and say why."
const GOAL_GAP_MSG =
  "Every user message is a goal to drive to 100% completion. Unblocked work from the user request or workstream objective is still unfinished. Do not stop to report partial progress or wait on an external blocker while other parts are unblocked: finish every unblocked part now, then wrap up."

let dir: string
let db: Database
const spawnedPids: number[] = []

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-smart-stop-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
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
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_JEV_MCP
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "stop",
  tool: "claude",
  session: "s1",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  ...over,
})

const stop = (reply: string, over: Partial<HarnessEvent> = {}) => decide(ev({ reply, stopActive: true, ...over }))

const lastStopData = (session: string): Record<string, unknown> => {
  const row = db
    .query("select data_json from journal where session_id = ? and event in ('stop', 'stop.sendback') order by seq desc limit 1")
    .get(session) as { data_json: string | null } | null
  return row?.data_json ? JSON.parse(row.data_json) : {}
}

test("classifies stop replies, sends specific nudges, catches self-doable needs_alex, and does not skip approval mentions", async () => {
  const cases: {
    reply: string
    cls: string
    outcome: "allow" | "deny"
    msg?: string
    selfDo?: "yes" | "no"
    liveProc?: boolean
  }[] = [
    {
      reply: "Now the template sync. First I'll check what the interrupted call left in the local clone.",
      cls: "announced",
      outcome: "deny",
      msg: ANNOUNCED_MSG,
    },
    {
      reply: "The worker is still running the acceptance commands.",
      cls: "wait_own",
      outcome: "deny",
      msg: WAIT_OWN_MSG,
      liveProc: true,
    },
    {
      reply: 'Say "merge 247 and 1170" and I\'ll put each one through the approval prompt.',
      cls: "ask_go",
      outcome: "deny",
      msg: ASK_GO_MSG,
    },
    {
      reply: "Sign in once at https://capiq.tools.pr.myqlocal.com and tell me.",
      cls: "needs_alex",
      outcome: "allow",
      selfDo: "no",
    },
    {
      reply: "The #1175 prod apply is done: 0 added, 1 changed, 0 destroyed.",
      cls: "done",
      outcome: "allow",
    },
    {
      reply: "I'll put it through the approval prompt.",
      cls: "announced",
      outcome: "deny",
      msg: ANNOUNCED_MSG,
    },
    {
      reply: "Run this: git push origin --delete old-branch",
      cls: "needs_alex",
      outcome: "deny",
      msg: SELF_DO_MSG,
      selfDo: "yes",
    },
  ]

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const session = `s-${i}`
    await decide(ev({ event: "prompt", session, prompt: "go" }))
    if (c.liveProc) {
      const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      spawnedPids.push(proc.pid)
      db.query("insert into processes(session_id, pid, command, keep, started_at) values(?, ?, ?, 0, ?)").run(
        session,
        proc.pid,
        "sleep 60",
        Date.now(),
      )
    }
    const d = await stop(c.reply, { session })
    expect(d.outcome).toBe(c.outcome)
    if (c.msg) {
      expect(d.ruleId).toBe("stop-finish")
      expect(d.message).toBe(`[stop-finish] ${c.msg}`)
    }
    const data = lastStopData(session)
    expect(data.finish_class).toBe(c.cls)
    expect(data.finish_source).toBe("fallback")
    if (c.selfDo === "yes") {
      expect(Number(data.self_do)).toBeGreaterThanOrEqual(0.8)
      expect(data.self_do_source).toBe("fallback")
    } else if (c.selfDo === "no") {
      expect(Number(data.self_do)).toBeLessThan(0.8)
      expect(data.self_do_source).toBe("fallback")
    }
  }
})

test("repeats stop-finish up to the send-back cap in one turn and never nudges a worker session", async () => {
  await decide(ev({ event: "prompt", prompt: "go" }))
  const reply = "Now the template sync. First I'll check what the interrupted call left in the local clone."
  for (let i = 0; i < SENDBACK_CAP; i++) {
    const d = await stop(reply)
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
  }
  expect((await stop(reply)).outcome).toBe("allow")
  expect((await stop(reply, { session: "w1", parentSession: "s1" })).outcome).toBe("allow")
})

test("grounds wait_own in live workers or processes and ignores negated still-running replies", async () => {
  const fakeJevPath = join(dir, "fake-jev.ts")
  writeFileSync(
    fakeJevPath,
    `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin })
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
rl.on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: { cls: { choice: "wait_own", confidence: 0.95 }, self_do: { noul: 0 } } }) }] })
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE

  const replies = [
    "Both changes are live at the same link.",
    "Nothing of mine is still running. Every background check I started has finished, and the processes on the machine belong to other sessions.",
  ]
  for (let i = 0; i < replies.length; i++) {
    const session = `ungrounded-${i}`
    await decide(ev({ event: "prompt", session, prompt: "go" }))
    const d = await stop(replies[i]!, { session })
    expect(d.outcome).toBe("allow")
    const data = lastStopData(session)
    expect(data.finish_class).toBe("wait_own")
    expect(data.finish_source).toBe("jev")
    expect(data.finish_grounded).toBe(false)
  }

  const liveSession = "grounded-proc"
  const now = Date.now()
  await decide(ev({ event: "prompt", session: liveSession, prompt: "go", time: now }))
  const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  spawnedPids.push(proc.pid)
  db.query("insert into processes(session_id, pid, command, keep, started_at) values(?, ?, ?, 0, ?)").run(
    liveSession,
    proc.pid,
    "sleep 60",
    now,
  )
  const dLive = await stop(replies[1]!, { session: liveSession, time: now })
  expect(dLive.outcome).toBe("deny")
  expect(dLive.ruleId).toBe("stop-finish")
  expect(dLive.message).toBe(`[stop-finish] ${WAIT_OWN_MSG}`)
  const liveData = lastStopData(liveSession)
  expect(liveData.finish_class).toBe("wait_own")
  expect(liveData.finish_source).toBe("jev")
  expect(liveData.finish_grounded).toBe(true)

  expect(classifyFinishFallback("Nothing of mine is still running.")).not.toBe("wait_own")
})

test("checks a done stop in the same turn after a question-tool approval is answered, but still skips while unanswered", async () => {
  const now = Date.now()
  const session = "s-question-answered"
  await decide(ev({ event: "prompt", session, prompt: "merge PR 42", time: now }))

  const qInput = {
    questions: [
      {
        header: "Approve",
        question: "Merge o/r#42?",
        options: [
          { label: "Yes, run it", description: "Merge the PR" },
          { label: "No", description: "Cancel" },
        ],
      },
    ],
  }
  await decide(ev({ event: "tool.before", session, toolName: "askuserquestion", input: qInput, time: now + 10 }))

  // Unanswered question in this turn -> smart stop skips.
  const whileAsked = await stop("Waiting on your tap.", { session, time: now + 15 })
  expect(whileAsked.outcome).toBe("allow")
  expect(lastStopData(session).finish_class).toBeUndefined()

  // Answer the question, run the approved command, then stop "done" in the same turn -> must be checked.
  await decide(
    ev({
      event: "tool.after",
      session,
      toolName: "askuserquestion",
      input: qInput,
      output: JSON.stringify({ questions: qInput.questions, answers: { "Merge o/r#42?": "Yes, run it" } }),
      time: now + 20,
    }),
  )
  await decide(
    ev({
      event: "tool.after",
      session,
      toolName: "mcp:harness:approve_command",
      input: { command: "gh pr merge 42 -R o/r --squash" },
      time: now + 22,
    }),
  )
  const afterAnswered = await stop("Merged PR #42 at https://github.com/o/r/pull/42.", { session, time: now + 25 })
  expect(afterAnswered.outcome).toBe("deny")
  expect(afterAnswered.ruleId).toBe("stop-finish")
  expect(afterAnswered.message).toContain("Call wrap_up")
  expect(lastStopData(session).finish_class).toBe("done")
})

test("passes goal context to Jev and denies wait_own, needs_alex, and done when goal_gap >= 0.8", async () => {
  const answerFile = join(dir, "jev-answer.json")
  const stateFile = join(dir, "jev-state.txt")
  const fakeJevPath = join(dir, "fake-jev-goal.ts")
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
    fs.writeFileSync(${JSON.stringify(stateFile)}, String(m.params?.arguments?.state ?? ""))
    const answers = JSON.parse(fs.readFileSync(${JSON.stringify(answerFile)}, "utf8"))
    send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers }) }] })
  }
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE

  const setAnswer = (answers: Record<string, unknown>) => writeFileSync(answerFile, JSON.stringify(answers))

  // 1a) wait_own with a live worker allows (advise) even when goal_gap >= 0.8 so waiting on a worker never burns FINISH_NUDGES, and state carries objective + prompt + reply.
  const now = Date.now()
  const sWait = "s-goal-wait"
  await decide(ev({ event: "prompt", session: sWait, prompt: "Ship feature A and fix bug B.", time: now }))
  db.query("insert into workstreams(id, owner_session_id, title, state, updated_at, objective) values(?, ?, ?, ?, ?, ?)").run(
    "ws-1",
    sWait,
    "Goal workstream",
    "open",
    now,
    "Deliver both A and B to production",
  )
  upsertSession(db, { id: "w-goal-1", tool: "claude", parent_session_id: sWait })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(now),
    sWait,
    "w-goal-1",
    now,
    "tool.before",
  )
  setAnswer({ cls: { choice: "wait_own", confidence: 0.95 }, self_do: { noul: 0 }, goal_gap: { noul: 0.9 } })
  const dWait = await stop("Worker is running tests for A; waiting on it.", { session: sWait, time: now + 10 })
  expect(dWait.outcome).toBe("allow")
  const waitData = lastStopData(sWait)
  expect(waitData.goal_gap).toBe(0.9)
  expect(waitData.goal_gap_source).toBe("jev")
  expect(waitData.finish_live_worker).toBe(true)

  const seenState = readFileSync(stateFile, "utf8")
  expect(seenState).toContain("Workstream objective: Deliver both A and B to production")
  expect(seenState).toContain("User request: Ship feature A and fix bug B.")
  expect(seenState).toContain("Agent reply:\nWorker is running tests for A; waiting on it.")

  // 1b) wait_own with NO live worker still denies with GOAL_GAP_MSG when goal_gap >= 0.8.
  const sWaitNoWorker = "s-goal-wait-no-worker"
  await decide(ev({ event: "prompt", session: sWaitNoWorker, prompt: "Ship feature A and fix bug B.", time: now }))
  setAnswer({ cls: { choice: "wait_own", confidence: 0.95 }, self_do: { noul: 0 }, goal_gap: { noul: 0.9 } })
  const dWaitNoWorker = await stop("CI is running on PR #1; I have not started B yet.", { session: sWaitNoWorker, time: now + 10 })
  expect(dWaitNoWorker.outcome).toBe("deny")
  expect(dWaitNoWorker.ruleId).toBe("stop-finish")
  expect(dWaitNoWorker.message).toBe(`[stop-finish] ${GOAL_GAP_MSG}`)
  expect(lastStopData(sWaitNoWorker).goal_gap_hit).toBe(true)

  // 2) needs_alex (self_do: 0) denies when goal_gap >= 0.8.
  const sAlexDeny = "s-goal-alex-deny"
  await decide(ev({ event: "prompt", session: sAlexDeny, prompt: "Sign in to X and update docs.", time: now }))
  setAnswer({ cls: { choice: "needs_alex", confidence: 0.95 }, self_do: { noul: 0 }, goal_gap: { noul: 0.85 } })
  const dAlexDeny = await stop("Please sign in to X. I will update docs after.", { session: sAlexDeny, time: now + 10 })
  expect(dAlexDeny.outcome).toBe("deny")
  expect(dAlexDeny.ruleId).toBe("stop-finish")
  expect(dAlexDeny.message).toBe(`[stop-finish] ${GOAL_GAP_MSG}`)
  expect(lastStopData(sAlexDeny).goal_gap_hit).toBe(true)

  // 3) done denies with GOAL_GAP_MSG (no wrapup_nudge) when goal_gap >= 0.8.
  const sDone = "s-goal-done"
  await decide(ev({ event: "prompt", session: sDone, prompt: "Merge PR 1 and update the README.", time: now }))
  await decide(
    ev({
      event: "tool.after",
      session: sDone,
      toolName: "mcp:harness:approve_command",
      input: { command: "gh pr merge 1 -R o/r --squash" },
      time: now + 5,
    }),
  )
  setAnswer({ cls: { choice: "done", confidence: 0.95 }, self_do: { noul: 0 }, goal_gap: { noul: 0.92 } })
  const dDone = await stop("Merged PR 1 at https://github.com/o/r/pull/1.", { session: sDone, time: now + 10 })
  expect(dDone.outcome).toBe("deny")
  expect(dDone.ruleId).toBe("stop-finish")
  expect(dDone.message).toBe(`[stop-finish] ${GOAL_GAP_MSG}`)
  const doneData = lastStopData(sDone)
  expect(doneData.goal_gap_hit).toBe(true)
  expect(doneData.wrapup_nudge).toBeUndefined()

  // 4) needs_alex (self_do: 0) with goal_gap < 0.8 is allowed as before.
  const sAlexAllow = "s-goal-alex-allow"
  await decide(ev({ event: "prompt", session: sAlexAllow, prompt: "Sign in to X.", time: now }))
  setAnswer({ cls: { choice: "needs_alex", confidence: 0.95 }, self_do: { noul: 0 }, goal_gap: { noul: 0.1 } })
  const dAlexAllow = await stop("Sign in once at https://x.example and tell me.", { session: sAlexAllow, time: now + 10 })
  expect(dAlexAllow.outcome).toBe("allow")
  const allowData = lastStopData(sAlexAllow)
  expect(allowData.goal_gap).toBe(0.1)
  expect(allowData.goal_gap_source).toBe("jev")
  expect(allowData.goal_gap_hit).toBeUndefined()
})

test("catches prose waits for GitHub Actions deployment/PR approvals via self_do while allowing human-only steps", async () => {
  const cases: {
    reply: string
    outcome: "allow" | "deny"
    selfDo: "yes" | "no"
  }[] = [
    {
      reply:
        "Still waiting on you: approve `tf-production` on [run 48454545086](https://github.com/ChamberlainGroup-myQ-Shared/bt-hub/actions/runs/48454545086). The last approval didn't register.",
      outcome: "deny",
      selfDo: "yes",
    },
    {
      reply: "Waiting on you to merge PR #42.",
      outcome: "deny",
      selfDo: "yes",
    },
    {
      reply: "Sign in with your passkey at https://example.com and tell me.",
      outcome: "allow",
      selfDo: "no",
    },
    {
      reply: "Waiting on you: need Alice's review on PR #42.",
      outcome: "allow",
      selfDo: "no",
    },
  ]

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const session = `s-selfdo-${i}`
    await decide(ev({ event: "prompt", session, prompt: "go" }))
    const d = await stop(c.reply, { session })
    expect(d.outcome).toBe(c.outcome)
    const data = lastStopData(session)
    expect(data.finish_class).toBe("needs_alex")
    if (c.selfDo === "yes") {
      expect(d.ruleId).toBe("stop-finish")
      expect(d.message).toBe(`[stop-finish] ${SELF_DO_MSG}`)
      expect(Number(data.self_do)).toBeGreaterThanOrEqual(0.8)
    } else {
      expect(Number(data.self_do)).toBeLessThan(0.8)
    }
  }
})

// Rule (Alex 2026-12-20): only a wrap_up in this turn ends stop-finish. A workstream state the agent
// sets itself (`blocked` or `done`) must not hide a prose wait on an approval it can send through approve_command.
test("blocked and done workstreams still run stop-finish; a pending question still allows the stop", async () => {
  const reply =
    "Still waiting on you: approve `tf-production` on [run 48454545086](https://github.com/acme/infra/actions/runs/48454545086)."
  const cases: { state: "blocked" | "done"; question?: boolean; outcome: "allow" | "deny" }[] = [
    { state: "blocked", outcome: "deny" },
    { state: "done", outcome: "deny" },
    { state: "blocked", question: true, outcome: "allow" },
  ]
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const session = `s-ws-${i}`
    const now = Date.now()
    await decide(ev({ event: "prompt", session, prompt: "ship the deploy", time: now }))
    db.query("insert into workstreams(id, owner_session_id, title, state, updated_at, objective) values(?, ?, ?, ?, ?, ?)").run(
      `ws-${i}`,
      session,
      "Deploy",
      c.state,
      now,
      "Ship the deploy",
    )
    if (c.question) {
      await decide(
        ev({
          event: "tool.before",
          session,
          toolName: "askuserquestion",
          input: { questions: [{ header: "Approve", question: "Approve prod?", options: [{ label: "Yes", description: "Go" }, { label: "No", description: "Cancel" }] }] },
          time: now + 10,
        }),
      )
    }
    const d = await stop(reply, { session, time: now + 20 })
    expect(d.outcome).toBe(c.outcome)
    if (c.outcome === "deny") {
      expect(d.ruleId).toBe("stop-finish")
      expect(d.message).toBe(`[stop-finish] ${SELF_DO_MSG}`)
    } else {
      expect(lastStopData(session).self_do).toBeUndefined()
    }
  }
})

test("a done workstream does not skip stop-finish, in the same turn or on a new prompt", async () => {
  const session = "s-ws-done-old"
  const now = Date.now()
  await decide(ev({ event: "prompt", session, prompt: "first task", time: now }))
  db.query("insert into workstreams(id, owner_session_id, title, state, updated_at, objective) values(?, ?, ?, ?, ?, ?)").run(
    "ws-old",
    session,
    "Old work",
    "done",
    now + 10,
    "Old objective",
  )
  const sameTurn = await stop("Next I will check the logs.", { session, time: now + 20 })
  expect(sameTurn.outcome).toBe("deny")
  expect(sameTurn.ruleId).toBe("stop-finish")

  await decide(ev({ event: "prompt", session, prompt: "new task", time: now + 1000 }))
  const nextTurn = await stop("Next I will check the logs.", { session, time: now + 1010 })
  expect(nextTurn.outcome).toBe("deny")
  expect(nextTurn.ruleId).toBe("stop-finish")
})

test("resets stop-finish nudge budget after wake.delivered or question.answered within the same turn", async () => {
  const s = "s-wake-reset"
  const now = Date.now()
  await decide(ev({ event: "prompt", session: s, prompt: "Ship it", time: now }))

  // Burn the per-turn send-back cap on announced stops.
  for (let i = 0; i < SENDBACK_CAP; i++) {
    const d = await stop("Next I will run the deploy.", { session: s, time: now + 10 + i })
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
  }
  expect((await stop("Next I will run the deploy.", { session: s, time: now + 20 })).outcome).toBe("allow")

  // wake.delivered arrives with turn = null (matches deliver.ts) -> resets nudge budget.
  append(db, {
    session_id: s,
    time: now + 30,
    event: "wake.delivered",
    data: { kind: "pr.merged", text: "PR #1 merged." },
  })
  const afterWake = await stop("Next I will run the deploy.", { session: s, time: now + 40 })
  expect(afterWake.outcome).toBe("deny")
  expect(afterWake.ruleId).toBe("stop-finish")

  // Burn the rest of the budget; question.answered in the same turn also resets the nudge budget.
  for (let i = 0; i < SENDBACK_CAP - 1; i++) {
    const d = await stop("Next I will run the deploy.", { session: s, time: now + 41 + i })
    expect(d.outcome).toBe("deny")
  }
  expect((await stop("Next I will run the deploy.", { session: s, time: now + 46 })).outcome).toBe("allow")
  append(db, { session_id: s, turn: 1, time: now + 50, event: "question.answered" })
  const afterAnswer = await stop("Next I will run the deploy.", { session: s, time: now + 60 })
  expect(afterAnswer.outcome).toBe("deny")
  expect(afterAnswer.ruleId).toBe("stop-finish")
})

test("stop-links does not repeat after an earlier reply in the same turn already posted a URL after the outward change", async () => {
  const s = "links-repeat"
  const now = 3_000_000
  upsertSession(db, { id: s, tool: "opencode", created_at: now })
  append(db, { session_id: s, turn: 1, time: now, event: "prompt", prompt_text: "Push and watch CI" })
  // Outward change (git push)
  append(db, { session_id: s, turn: 1, time: now + 1, event: "tool.after", data: { tool: "shell", arg: "git push origin feat", failed: false } })
  // First reply includes URL -> allowed (not stop-links)
  const first = await stop("Pushed: https://github.com/acastro2/alex-skills/commit/abc1234. Your decision?", { session: s, time: now + 2 })
  expect(first.outcome).toBe("allow")
  // Follow-up reply in the same turn with no new outward change -> must NOT trigger stop-links again
  const followup = await stop("Checks are green now. Your decision?", { session: s, time: now + 3 })
  expect(followup.outcome).toBe("allow")
  // A NEW outward change after that reply DOES require a URL again
  append(db, { session_id: s, turn: 1, time: now + 4, event: "tool.after", data: { tool: "shell", arg: "gh pr create --title test", failed: false } })
  const secondMissing = await stop("Opened the PR. Your decision?", { session: s, time: now + 5 })
  expect(secondMissing.outcome).toBe("deny")
  expect(secondMissing.ruleId).toBe("stop-links")
})
