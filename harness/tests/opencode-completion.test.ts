// How the OpenCode plugin ends a turn: which reply it delivers, how often it answers one completion, and what a
// dead worker counts for. The host context and event stream are the fake; plugin, core and ledger are real.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/adapters/opencode-plugin.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import { listAgents, lookupAgent } from "../src/mcp/roster.ts"
import { liveWorkers } from "../src/policies/wrapup.ts"

const ROOT = "ses_root"
const CHILD = "ses_child"
const OLD = "Opened it: https://github.com/o/r/pull/1"
const FINAL = "Pushed the fix: https://github.com/o/r/pull/2"

let dir: string
let db: Database
let context: any[]
let sent: { sessionID: string; text: string }[]
let disposers: (() => void)[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-occomplete-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_OPENCODE_DB = join(dir, "missing-opencode.db")
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
  context = []
  sent = []
  disposers = []
})

afterEach(() => {
  setSystemTime()
  for (const dispose of disposers) dispose()
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

// One subscription. emit() returns once the plugin asks for the next event, so the handling is over.
async function load() {
  const hooks: Record<string, (e: any) => any> = {}
  const hook = async (name: string, fn: (e: any) => any) => void (hooks[name] = fn)
  let deliver: (r: IteratorResult<any>) => void
  let asked: () => void
  let waiting = new Promise<void>((r) => (asked = r))
  const next = () =>
    new Promise<IteratorResult<any>>((r) => {
      deliver = r
      asked()
    })
  const dispose = await plugin.setup({
    location: { directory: dir },
    permission: { hook },
    tool: { hook },
    session: {
      hook,
      get: async ({ sessionID }: { sessionID: string }) => ({
        location: { directory: dir },
        ...(sessionID === CHILD ? { parentID: ROOT, agent: "general" } : {}),
      }),
      context: async () => context,
      synthetic: async (input: { sessionID: string; text: string }) => void sent.push(input),
    },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next }) }) },
  } as any)
  disposers.push(dispose)
  const emit = async (event: unknown) => {
    await waiting
    waiting = new Promise<void>((r) => (asked = r))
    deliver({ value: event, done: false })
    await waiting
  }
  return { hooks, emit }
}

const execution = (id: string, type = "session.execution.succeeded", sessionID = ROOT, data: object = {}) => ({
  id,
  type,
  created: Date.now(),
  durable: { aggregateID: sessionID, seq: Number(id.split("_")[1]), version: 1 },
  location: { directory: dir },
  data: { sessionID, ...data },
})

const user = (text: string) => ({ type: "user", text })
const assistant = (...content: object[]) => ({ type: "assistant", content })
const text = (t: string) => ({ type: "text", text: t })

type Hooks = Record<string, (e: any) => any>
const ran = (hooks: Hooks, sessionID: string, tool: string, input: object, output = "ok") =>
  hooks["execute.after"]!({ sessionID, id: `call_${tool}`, tool, input, result: { output, content: [] }, status: "completed" })

// An outward change this turn, so the reply the harness reads must carry its URL.
async function pushed(hooks: Hooks) {
  await hooks.prompt!({ sessionID: ROOT, prompt: { text: "push it" } })
  await ran(hooks, ROOT, "shell", { command: "git push origin feat" })
  sent.length = 0
}

const replies = (session: string) =>
  (
    db
      .query(
        "select json_extract(data_json, '$.reply') as reply from journal where session_id = ? and event in ('stop', 'stop.sendback') order by seq",
      )
      .all(session) as { reply: string }[]
  ).map((r) => r.reply)

const linkNudges = () => sent.filter((s) => s.text.includes("[stop-links]"))

test("Given native messages, When a turn completes, Then only that turn's visible reply is delivered", async () => {
  const { hooks, emit } = await load()
  await pushed(hooks)
  context = [
    user("open the PR"),
    assistant(text(OLD)),
    user("push it"),
    assistant(text("Pushing now.")),
    assistant(
      { type: "reasoning", text: "hidden thought https://example.com/secret" },
      { type: "tool", name: "shell", state: { status: "completed", output: "https://example.com/tool" } },
      text(FINAL),
    ),
    { type: "idle", outcome: "succeeded" },
  ]
  await emit(execution("evt_1"))
  expect(replies(ROOT)).toEqual([FINAL])
  expect(linkNudges()).toEqual([])

  // The next turn shows no text yet: an older reply must not stand in for it.
  context.push(user("and now?"), assistant({ type: "tool", name: "read", state: { status: "completed" } }))
  await emit(execution("evt_2"))
  expect(replies(ROOT)).toEqual([FINAL, ""])

  // A woken execution with no user message must not borrow the reply of the execution before its idle marker.
  const toolOnly = assistant({ type: "tool", name: "read", state: { status: "completed" } })
  const idle = { type: "idle", outcome: "succeeded" }
  context = [user("push it"), assistant(text(OLD)), idle, { type: "synthetic", text: "Continue." }, toolOnly, idle]
  await emit(execution("evt_3"))
  // A prompt with only an attachment still starts a new turn.
  context = [user("push it"), assistant(text(OLD)), { type: "user", text: "", files: [{}] }, toolOnly]
  await emit(execution("evt_4"))
  expect(replies(ROOT)).toEqual([FINAL, "", "", ""])
})

test("Given compaction removed the user message, When the turn completes, Then the current reply is delivered", async () => {
  const { hooks, emit } = await load()
  await pushed(hooks)
  context = [
    { type: "compaction", status: "completed", reason: "auto", summary: `Earlier: ${OLD}` },
    { type: "synthetic", text: "Restored session state." },
    assistant(text(FINAL)),
  ]
  await emit(execution("evt_1"))
  expect(replies(ROOT)).toEqual([FINAL])
  expect(linkNudges()).toEqual([])
})

test("Given two subscriptions, When one completion is delivered again, Then one instruction; a new execution may get another", async () => {
  const a = await load()
  const b = await load()
  await pushed(a.hooks)
  context = [user("push it"), assistant(text(FINAL))]
  const done = execution("evt_1")
  await Promise.all([a.emit(done), b.emit(done)])
  await a.emit(done)
  expect(sent).toHaveLength(1)

  context.push({ type: "synthetic", text: sent[0]!.text }, assistant(text(FINAL)))
  await a.emit(execution("evt_2"))
  expect(sent).toHaveLength(2)
})

test.each([
  ["session.execution.failed", { error: { type: "unknown", message: "provider error" } }],
  ["session.execution.interrupted", { reason: "user" }],
])("Given a running worker, When %s arrives for it, Then it is neither live nor successful", async (type, data) => {
  const { hooks, emit } = await load()
  await hooks.prompt!({ sessionID: ROOT, prompt: { text: "delegate" } })
  const spawn = { agent: "general", model: "cursor/gemini-helium#High", prompt: "Read-only research: find the bug." }
  await hooks["execute.before"]!({ sessionID: ROOT, id: "call_subagent", tool: "subagent", input: spawn })
  await ran(hooks, ROOT, "subagent", spawn, `Started in the background.\nsessionID: ${CHILD}`)
  await ran(hooks, CHILD, "read", { filePath: join(dir, "a.txt") })
  await ran(hooks, ROOT, "shell", { command: "git commit -am fix" })

  const wrapUp = async () =>
    (await TOOLS.find((t) => t.name === "wrap_up")!.run(
      {
        summary: "Fixed it",
        shipped: [{ what: "fix", link: "https://github.com/o/r/pull/2" }],
        no_docs_reason: "test fixture",
        proof: "bun test -> passed, exit code 0",
      },
      { db, session: ROOT },
    )) as { ok: boolean; message?: string }
  expect((await wrapUp()).message).toContain(CHILD)
  sent.length = 0

  await emit(execution("evt_1", type, CHILD, data))

  expect(replies(CHILD)).toEqual([])
  expect(sent.filter((s) => s.sessionID === CHILD)).toEqual([])
  const stop = await decide({
    v: 1,
    event: "stop",
    tool: "opencode",
    session: ROOT,
    parentSession: null,
    cwd: dir,
    time: Date.now(),
    reply: "All done.",
  })
  expect(stop.outcome).toBe("deny")
  expect(stop.ruleId).toBe("stop-finish")
  expect((await wrapUp()).ok).toBe(true)
})

test("Given the host's failure event was missed, When the roster is read, Then the worker is not working until it acts again", async () => {
  const { hooks } = await load()
  const started = Date.now()
  await hooks.prompt!({ sessionID: ROOT, prompt: { text: "delegate" } })
  const spawn = { agent: "general", model: "cursor/gemini-helium#High", prompt: "Read-only research: find the bug." }
  await hooks["execute.before"]!({ sessionID: ROOT, id: "call_subagent", tool: "subagent", input: spawn })
  await ran(hooks, ROOT, "subagent", spawn, `Started in the background.\nsessionID: ${CHILD}`)
  await ran(hooks, CHILD, "read", { filePath: join(dir, "a.txt") })

  // The worker as both roster reads show it, and as wrap_up counts it.
  const shown = () => [
    listAgents(db)
      .rows.find((r) => r.session === ROOT)!
      .workers.find((w) => w.session === CHILD)?.status,
    lookupAgent(db, CHILD)?.status,
  ]
  const live = () => liveWorkers(db, ROOT, Date.now()).map((w) => w.session)
  expect(shown()).toEqual(["working", "working"])

  // Only the host's own session metadata says the run failed.
  const failedAt = Date.now()
  process.env.HARNESS_OPENCODE_DB = join(dir, "opencode.db")
  const host = new Database(process.env.HARNESS_OPENCODE_DB)
  host.exec("create table session_v2 (id text primary key, parent_id text, time_busy integer, time_idle integer, idle_outcome text)")
  host.query("insert into session_v2 values (?, ?, ?, ?, 'failed')").run(CHILD, ROOT, started, failedAt)
  host.close()
  expect(live()).toEqual([])
  expect(shown()).not.toContain("working")

  setSystemTime(new Date(failedAt + 1000))
  await ran(hooks, CHILD, "read", { filePath: join(dir, "a.txt") })
  expect(shown()).toEqual(["working", "working"])
  expect(live()).toEqual([CHILD])
})
